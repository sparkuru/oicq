'use strict';
// builtin: bot-bridge — the process boundary from D12.
//
// QQ's main process stays the only place that can talk to the kernel. This
// plugin is the socket the outside world talks to instead: one JSON object per
// line (NDJSON) over a unix socket, which is all a Node/OneBot process needs.
//
//   client → bridge (first line)  {"type":"hello","token":"…","since":123}
//   bridge → client               {"type":"hello","ok":true,"cursor":128}
//   bridge → client               {"type":"event","kind":"message","cursor":129,…}
//   bridge → client               {"type":"gap","from":40,"to":127}
//   client → bridge               {"type":"rpc","id":"1","method":"send.text","params":{…}}
//   bridge → client               {"type":"rpc","id":"1","ok":true,"result":{…}}
//
// Auth: <socket dir>/bot.token, 0600, generated on first use. A connection that
// does not present it within 5 s is closed, and a wrong token closes at once.
//
// Events are numbered with a monotonic cursor and kept in a 500-entry ring: a
// reconnecting client passes `since` and gets the backlog, or an explicit `gap`
// when the window has moved past it — never a silent hole.
//
// Backpressure is one-way: if the client cannot read, events are dropped and
// counted. The QQ process must never block on a bot client.

// No top-level require: builtins are compiled by the host with a fixed
// argument list (api, host), so the modules come from host.require().

const RING_SIZE = 500;
const HELLO_TIMEOUT_MS = 5000;
const HEARTBEAT_MS = 15000;
// Requests stay at the old 1 MiB cap. The write side uses the bot client's
// 4 MiB line budget: a forward.get answer reserves envelope space inside that
// budget, and an event queued behind one is not dropped just because the peer
// is a little slow.
const MAX_REQUEST_BYTES = 1 << 20;
const MAX_LINE_BYTES = 4 << 20;
const KERNEL_WHITELIST = Object.freeze({
  'nodeIKernelMsgService/getAioFirstViewLatestMsgsAndAddActiveChat': true,
  'nodeIKernelMsgService/setMsgRead': true,
  'nodeIKernelMsgService/enterOrExitAio': true,
  'nodeIKernelMsgService/recallMsg': true,
  'nodeIKernelMsgService/getMsgsBySeqAndCount': true,
  'nodeIKernelProfileService/getUserSimpleInfo': true,
  'nodeIKernelRecentContactService/getFirstScreenRecentContactList': true,
  // Identity / membership plumbing (T3.3). Read-only except the scene pair,
  // which only allocates a paging cursor on the kernel side.
  'nodeIKernelGroupService/createMemberListScene': true,
  'nodeIKernelGroupService/getNextMemberList': true,
  'nodeIKernelGroupService/destroyMemberListScene': true,
  'nodeIKernelGroupService/getMemberInfo': true,
  'nodeIKernelGroupService/getGroupList': true,
  'nodeIKernelGroupService/getMemberList': true,
  // Write methods: only the ones an OneBot action needs, added after the lab
  // run proved the name and the argument shape (kernel-api.md «动作方法»).
  'nodeIKernelGroupService/setMemberShutup': true,
  'nodeIKernelGroupService/setMemberShutUp': true,
  'nodeIKernelGroupService/setGroupShutUp': true,
  'nodeIKernelGroupService/getGroupShutUpMemberList': true,
  'nodeIKernelGroupService/getGroupDetailInfo': true,
  'nodeIKernelGroupService/getGroupAllInfo': true,
  'nodeIKernelGroupService/getPrevMemberList': true,
  'nodeIKernelBuddyService/getBuddyList': true,
  'nodeIKernelProfileService/getUserDetailInfo': true,
  'nodeIKernelProfileService/getCoreAndBaseInfo': true,
  getDeviceInfo: true,
});

function tokenPathFor(deps, socketPath) {
  return deps.path.join(deps.path.dirname(socketPath), 'bot.token');
}

function loadOrCreateToken(deps, file, log) {
  try {
    const existing = deps.fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      log('warn', 'bot-bridge token read failed:', error && error.message);
    }
  }
  const token = deps.crypto.randomBytes(24).toString('hex');
  deps.fs.mkdirSync(deps.path.dirname(file), { recursive: true, mode: 0o700 });
  deps.fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

function createBridgeServer({ deps, socketPath, token, log, api }) {
  const ring = [];
  let cursor = 0;
  let nextClientId = 1;
  const clients = new Set();
  const stats = { connections: 0, authFailures: 0, dropped: 0, events: 0, rpc: 0 };

  function writeLine(socket, value) {
    if (socket.destroyed) return false;
    const line = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) return false;
    if (socket.writableLength > MAX_LINE_BYTES) return false;
    try {
      // A false return from write() is backpressure, not a failed write: the
      // bytes are queued. Only an exception or the checks above mean the line
      // was refused.
      socket.write(line);
      return true;
    } catch {
      return false;
    }
  }

  function remember(event) {
    ring.push(event);
    if (ring.length > RING_SIZE) ring.shift();
  }

  function broadcast(event) {
    // Host sequence marks UI commit boundaries. The transport also emits
    // lifecycle frames, so its replay cursor must advance independently.
    event = { ...event, origin: event.cursor, cursor: ++cursor };
    remember(event);
    stats.events += 1;
    for (const client of clients) {
      if (!client.ready) continue;
      if (client.socket.writableLength > MAX_LINE_BYTES) {
        client.dropped += 1;
        stats.dropped += 1;
        continue;
      }
      if (!writeLine(client.socket, event)) {
        client.dropped += 1;
        stats.dropped += 1;
      }
    }
  }

  // RPC handlers. Everything the outside world can do passes through here, so
  // the surface is explicit rather than "whatever the plugin API has".
  const handlers = {
    'send.text': async (params) => api.bot.sendText({
      chat: params && params.chat,
      text: params && params.text,
      kind: params && params.kind,
    }),
    'send.image': async (params) => api.bot.sendImage({
      chat: params && params.chat,
      image: params && params.image,
      kind: params && params.kind,
    }),
    // One composer pass: image (optional), mentions (optional), text.
    'send.album': async (params) => api.bot.sendRich({
      chat: params?.chat, kind: params?.kind, steps: params?.steps, album: true,
    }),
    'send.multiline': async (params) => api.bot.sendRich({
      chat: params?.chat, kind: params?.kind, steps: params?.steps, multiline: true,
    }),
    'send.rich': async (params) => api.bot.sendRich({
      chat: params && params.chat,
      text: params && params.text,
      ats: params && params.ats,
      steps: params && params.steps,
      image: params && params.image,
      kind: params && params.kind,
      // Real 19-digit msgId of the message to quote. The UI path needs it to
      // find the row (`.ml-item[id=<msgId>]`); quotes go out only with a text
      // body or an image, same as a normal send.
      replyTo: params && params.replyTo,
    }),
    // Native file/video send (P17). The OneBot front end owns the root
    // restriction and the stable snapshot; the runtime validates size, md5,
    // name and file again before touching the composer.
    'send.attachment': async (params) => (typeof api.bot.sendAttachment === 'function'
      ? api.bot.sendAttachment({
        chat: params && params.chat,
        kind: params && params.kind,
        steps: params && params.steps,
      })
      : { ok: false, code: 'unsupported', detail: 'runtime has no attachment send' }),
    'image.proof': async params => ({
      ok: true, pixels: api.bot.imageProof(params?.path, params?.sha256),
    }),
    'msg.get': async (params) => {
      const message = api.bot.getMessage(params && params.msgId);
      if (message && params?.verifyImages === true) {
        return { ok: true, message, pixels: api.bot.sentProof(message) };
      }
      return message ? { ok: true, message } : { ok: false, code: 'not-found' };
    },
    // Inbound original image: the parameter is the opaque token carried by the
    // image segment, never a path. The registry decides whether it is known,
    // still cached and inside an allowed source root. `imageResolve` is the
    // async variant that may ask the kernel for a not-yet-downloaded original;
    // an older runtime only has the synchronous `imageGet`.
    'image.get': async (params) => (typeof api.bot.imageResolve === 'function'
      ? api.bot.imageResolve(params && params.file)
      : api.bot.imageGet(params && params.file)),
    // Inbound ordinary file: the parameter is the opaque token carried by the
    // file segment's attachmentId, never a path, a file name or a source.
    'file.get': async (params) => (typeof api.bot.fileResolve === 'function'
      ? api.bot.fileResolve(params && params.file)
      : { ok: false, code: 'unsupported', detail: 'runtime has no file registry' }),
    // Inbound voice: the only parameter is the opaque token carried by the
    // audio segment's recordId. No path, name or QQ id can enter the request.
    // The answer is either {ok:true,file,size,md5,format} or {ok:false,code}.
    'record.get': async (params) => {
      if (typeof api.bot.recordResolve !== 'function') return { ok: false, code: 'unsupported' };
      let answer;
      try {
        answer = await api.bot.recordResolve(params && params.file);
      } catch {
        return { ok: false, code: 'failed' };
      }
      if (answer && answer.ok) {
        return {
          ok: true,
          file: answer.file,
          size: answer.size,
          md5: answer.md5,
          format: 'silk',
        };
      }
      return { ok: false, code: (answer && answer.code) || 'failed' };
    },
    // Inbound merged forward: the only parameter is the opaque token. The
    // runtime already holds the peer/root/current source, so a client cannot
    // name a conversation, a root message or a nested node.
    'forward.get': async (params) => {
      if (typeof api.bot.forwardGet !== 'function') return { ok: false, code: 'unsupported' };
      try {
        return await api.bot.forwardGet(params && params.id);
      } catch {
        return { ok: false, code: 'failed' };
      }
    },
    'msg.recent': async (params) => ({
      ok: true,
      messages: api.bot.recentMessages(params && params.peer, (params && params.count) || 20),
    }),
    'peer.resolve': async (params) => api.bot.resolvePeer(params || {}),
    // Identity surface: the OneBot layer needs lists, not just single lookups,
    // and every answer here comes from events the kernel already emitted.
    'peer.self': async () => ({ ok: true, self: api.bot.self() }),
    'group.list': async () => ({ ok: true, groups: api.bot.groups() }),
    'friend.list': async () => ({ ok: true, friends: api.bot.friends() }),
    // Actions that write. Both are thin wrappers over a kernel method whose
    // shape was verified on the lab (kernel-api.md «动作方法»); the OneBot layer
    // only translates parameters and retcodes.
    'message.recall': async (params) => {
      const peer = params && params.peer;
      const msgIds = params && params.msgIds;
      if (!peer || !Array.isArray(msgIds) || msgIds.length === 0) {
        return { ok: false, code: 'bad-params' };
      }
      const response = await api.kernel.call(
        'nodeIKernelMsgService/recallMsg',
        [{ peer, msgIds: msgIds.map(String) }],
        { timeout: (params && params.timeout) || undefined },
      );
      const ok = response.promiseStatue === 'full';
      if (ok) {
        // Ask the kernel to hand the rewritten records back, so the OneBot
        // notice is produced from real data even with no chat window open.
        for (const msgId of msgIds) {
          const message = api.bot.getMessage(String(msgId));
          if (!message) continue;
          await api.bot.refreshAfterRecall({
            chatType: message.chatType,
            peerUid: message.peerUid,
          }, message.seq).catch(() => {});
        }
      }
      return {
        ok,
        promiseStatue: response.promiseStatue,
        result: response.body,
      };
    },
    'group.ban': async (params) => {
      const groupCode = params && params.groupCode;
      const memberUid = params && params.memberUid;
      if (!groupCode || !memberUid) return { ok: false, code: 'bad-params' };
      const response = await api.kernel.call(
        'nodeIKernelGroupService/setMemberShutUp',
        [{
          groupCode: String(groupCode),
          memberUid: String(memberUid),
          shutupTime: Number(params.seconds) || 0,
        }],
        { timeout: (params && params.timeout) || undefined },
      );
      return {
        ok: response.promiseStatue === 'full',
        promiseStatue: response.promiseStatue,
        result: response.body,
      };
    },
    'group.members': async (params) => api.bot.groupMembers(params && params.groupId, {
      refresh: Boolean(params && params.refresh),
      pageSize: params && params.pageSize,
    }),
    'group.coverage': async (params) => ({ ok: true, coverage: api.bot.groupCoverage(params && params.groupId) }),
    'identity.backfill': async (params) => api.bot.backfillProfiles(params && params.limit),
    'identity.pending': async () => ({ ok: true, uids: api.bot.pendingUids() }),
    'identity.stats': async () => ({ ok: true, stats: api.bot.identityStats() }),
    'identity.lastMemberInfo': async () => ({ ok: true, info: api.bot.lastMemberInfo() }),
    'identity.lastGroupAll': async () => ({ ok: true, info: api.bot.lastGroupAll() }),
    // Login surface (T5): state, QR image from the login page, frame-level
    // quick login. No DOM injection, no clicks.
    'login.state': async () => ({ ok: true, ...api.bot.loginStatus() }),
    'login.qr': async () => api.bot.loginQr(),
    'login.quick': async (params) => api.bot.loginQuick(params || {}),
    'login.reconnect': async (params) => api.bot.loginReconnect(params && params.reason),
    // The only manual exit from a kick hold. The socket is 0600 and every
    // connection has already presented bot.token, so this is a local operator
    // action by construction; there is no other way back in on purpose.
    'login.resume': async (params) => api.bot.loginResume(params || {}),
    // Lab hook, gated by bot.login.replayKick: feed a recorded kick frame into
    // the observer. Refuses with `disabled` unless the config says otherwise.
    'login.kickReplay': async (params) => api.bot.loginKickReplay(params && params.frame),
    // Lab hook: driving the real UI from outside needs a way to look at it.
    // `bot.ui.eval` is false by default and the handler is a no-op then.
    'ui.eval': async (params) => api.bot.uiEval(params && params.code),
    'kernel.call': async (params) => {
      const method = params && params.method;
      if (!KERNEL_WHITELIST[method]) return { ok: false, code: 'method-not-allowed', method };
      const response = await api.kernel.call(method, (params && params.args) || [], {
        timeout: (params && params.timeout) || undefined,
      });
      return { ok: true, promiseStatue: response.promiseStatue, body: response.body };
    },
    state: async () => ({
      ok: true,
      mode: api.bot.mode,
      multiline: api.bot.mode === 'bot',
      multilineImage: api.bot.mode === 'bot',
      album: api.bot.mode === 'bot',
      // True only when this runtime actually exposes the native file/video
      // path; an older runtime answers false and the front end stays closed.
      attachment: api.bot.mode === 'bot' && typeof api.bot.sendAttachment === 'function',
      store: api.bot.store(),
      identity: api.bot.identity(),
      image: api.bot.imageSummary(),
      clients: clients.size,
      stats: { ...stats },
    }),
  };

  async function handleRpc(client, message) {
    const id = message.id === undefined ? null : message.id;
    const method = String(message.method || '');
    const handler = handlers[method];
    if (!handler) {
      writeLine(client.socket, { type: 'rpc', id, ok: false, error: { code: 'unknown-method', message: method } });
      return;
    }
    stats.rpc += 1;
    try {
      const result = await handler(message.params || {});
      if (!writeLine(client.socket, { type: 'rpc', id, ok: true, result })) {
        // Never leave a caller waiting for a line the transport refused.
        writeLine(client.socket, { type: 'rpc', id, ok: false, error: { code: 'too-large' } });
      }
    } catch (error) {
      writeLine(client.socket, {
        type: 'rpc',
        id,
        ok: false,
        error: { code: (error && error.code) || 'failed', message: (error && error.message) || String(error) },
      });
    }
  }

  function sendBacklog(client, since) {
    const oldest = ring.length ? ring[0].cursor : cursor;
    if (since < oldest - 1) {
      writeLine(client.socket, { type: 'gap', from: since + 1, to: oldest - 1, cursor });
    }
    for (const event of ring) {
      if (event.cursor > since) writeLine(client.socket, event);
    }
  }

  const server = deps.net.createServer((socket) => {
    stats.connections += 1;
    const client = {
      id: nextClientId++, socket, ready: false, dropped: 0, buffer: '', timer: null,
    };
    clients.add(client);
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('close', () => {
      clients.delete(client);
      if (client.timer) clearTimeout(client.timer);
    });

    client.timer = setTimeout(() => {
      if (!client.ready) socket.destroy();
    }, HELLO_TIMEOUT_MS);
    if (client.timer && typeof client.timer.unref === 'function') client.timer.unref();

    socket.on('data', (chunk) => {
      client.buffer += chunk;
      if (client.buffer.length > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      let index = client.buffer.indexOf('\n');
      while (index !== -1) {
        const line = client.buffer.slice(0, index).trim();
        client.buffer = client.buffer.slice(index + 1);
        index = client.buffer.indexOf('\n');
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          writeLine(socket, { type: 'error', code: 'bad-json' });
          continue;
        }
        if (!client.ready) {
          const presented = typeof message.token === 'string' ? message.token : '';
          const same = presented.length === token.length
            && deps.crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(token));
          if (message.type !== 'hello' || !same) {
            stats.authFailures += 1;
            writeLine(socket, { type: 'hello', ok: false, error: 'auth' });
            socket.destroy();
            return;
          }
          client.ready = true;
          if (client.timer) clearTimeout(client.timer);
          writeLine(socket, {
            type: 'hello',
            ok: true,
            cursor,
            version: 1,
            pid: process.pid,
          });
          const since = Number(message.since);
          if (Number.isFinite(since) && since >= 0) sendBacklog(client, since);
          log('info', 'bot-bridge client', client.id, 'connected');
          continue;
        }
        if (message.type === 'rpc') {
          handleRpc(client, message);
          continue;
        }
        if (message.type === 'ping') {
          writeLine(socket, { type: 'pong', ts: Date.now() });
          continue;
        }
        if (message.type === 'bye') {
          socket.end();
          continue;
        }
        writeLine(socket, { type: 'error', code: 'unknown-message' });
      }
    });
  });

  const heartbeat = setInterval(() => {
    const ping = { type: 'ping', ts: Date.now(), cursor };
    for (const client of clients) {
      if (client.ready) writeLine(client.socket, ping);
    }
  }, HEARTBEAT_MS);
  if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();

  return {
    server,
    broadcast,
    stats: () => ({ ...stats, clients: clients.size, cursor }),
    close: () => new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const client of clients) client.socket.destroy();
      server.close(() => resolve());
    }),
  };
}

module.exports = function activate(api, host) {
  if (!api.bot || api.bot.mode !== 'bot') {
    return { status: 'disabled', reason: 'bot mode only' };
  }
  const transport = (api.bot && api.bot.socket) || null;
  const config = (host && host.config && host.config()) || {};
  const botConfig = (config && config.bot) || {};
  if (!botConfig.transport || botConfig.transport.type === 'none') {
    return { status: 'disabled', reason: 'bot.transport is none' };
  }
  if (!transport) return { status: 'unavailable', reason: 'no socket path' };

  const log = api.log;
  const deps = {
    fs: host.require('node:fs'),
    net: host.require('node:net'),
    path: host.require('node:path'),
    crypto: host.require('node:crypto'),
  };
  const tokenFile = tokenPathFor(deps, transport);
  let token = null;
  let bridge = null;

  try {
    deps.fs.mkdirSync(deps.path.dirname(transport), { recursive: true, mode: 0o700 });
    try {
      deps.fs.unlinkSync(transport);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    token = loadOrCreateToken(deps, tokenFile, log);
    bridge = createBridgeServer({ deps, socketPath: transport, token, log, api });
    bridge.server.listen(transport, () => {
      try {
        deps.fs.chmodSync(transport, 0o600);
      } catch (error) {
        log('warn', 'bot-bridge chmod failed:', error && error.message);
      }
      log('info', 'bot-bridge listening', transport);
    });
    bridge.server.on('error', (error) => log('warn', 'bot-bridge server:', error && error.message));
    // Data-plane events and lifecycle states go out on the same cursor.
    api.bot.onEvent((event) => bridge.broadcast({ type: 'event', ...event }));
    api.events.on('ready', () => bridge.broadcast({ type: 'event', kind: 'state', state: 'ready' }));
  } catch (error) {
    return { status: 'unavailable', reason: String(error && error.message) };
  }

  return {
    status: 'ok',
    socket: transport,
    // Read-only bounds, useful to a supervisor and to the bridge harness.
    limits: { requestBytes: MAX_REQUEST_BYTES, lineBytes: MAX_LINE_BYTES },
    stats: () => bridge.stats(),
    close: () => bridge.close(),
  };
};
