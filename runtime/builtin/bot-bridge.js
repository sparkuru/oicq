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
const MAX_LINE_BYTES = 1 << 20;
const KERNEL_WHITELIST = Object.freeze({
  'nodeIKernelMsgService/getAioFirstViewLatestMsgsAndAddActiveChat': true,
  'nodeIKernelMsgService/setMsgRead': true,
  'nodeIKernelMsgService/enterOrExitAio': true,
  'nodeIKernelMsgService/recallMsg': true,
  'nodeIKernelMsgService/getMsgsBySeqAndCount': true,
  'nodeIKernelProfileService/getUserSimpleInfo': true,
  'nodeIKernelRecentContactService/getFirstScreenRecentContactList': true,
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
    if (socket.writableLength > MAX_LINE_BYTES) return false;
    try {
      return socket.write(line);
    } catch {
      return false;
    }
  }

  function remember(event) {
    ring.push(event);
    if (ring.length > RING_SIZE) ring.shift();
  }

  function broadcast(event) {
    cursor = event.cursor;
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
    'msg.get': async (params) => {
      const message = api.bot.getMessage(params && params.msgId);
      return message ? { ok: true, message } : { ok: false, code: 'not-found' };
    },
    'msg.recent': async (params) => ({
      ok: true,
      messages: api.bot.recentMessages(params && params.peer, (params && params.count) || 20),
    }),
    'peer.resolve': async (params) => api.bot.resolvePeer(params || {}),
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
      store: api.bot.store(),
      identity: api.bot.identity(),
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
      writeLine(client.socket, { type: 'rpc', id, ok: true, result });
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
      if (client.buffer.length > MAX_LINE_BYTES) {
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
    stats: () => bridge.stats(),
    close: () => bridge.close(),
  };
};
