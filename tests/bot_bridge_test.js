'use strict';
// Harness for runtime/builtin/bot-bridge.js — the NDJSON boundary (T6.2).
//
//   node tests/bot_bridge_test.js
//
// The bridge is loaded exactly the way the host loads a builtin: one function,
// (api, host), returning {status, ...}. Everything below talks to it over a real
// unix socket in a temp dir, so the wire format is what is asserted, not the
// internals.

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Minimal line client: resolves on the next complete JSON line.
function client(socketPath, token) {
  const socket = net.createConnection(socketPath);
  socket.on('error', () => {});
  socket.setEncoding('utf8');
  let buffer = '';
  const queue = [];
  const waiters = [];
  socket.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    }
  });
  return {
    socket,
    send(value) {
      socket.write(`${JSON.stringify(value)}\n`);
    },
    next(timeoutMs = 3000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no frame')), timeoutMs);
        waiters.push((message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
    close() {
      socket.destroy();
    },
    token,
  };
}

async function withBridge(run, botOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-bridge-'));
  const socketPath = path.join(dir, 'bot.sock');
  const readyHandlers = [];
  let emitter = null;
  const api = {
    bot: {
      mode: 'bot',
      socket: socketPath,
      sendText: async () => ({ ok: true, code: 'ok' }),
      sendImage: async () => ({ ok: true, code: 'ok' }),
      getMessage: () => null,
      recentMessages: () => [],
      imageGet: (file) => (file === `oicq-image-${'a'.repeat(32)}`
        ? { ok: true, file: '/shared/oicq/images/x.png' }
        : { ok: false, code: 'unknown', detail: 'unregistered-token' }),
      imageSummary: () => ({ ready: 1 }),
      resolvePeer: () => ({ ok: false, code: 'unknown' }),
      store: () => ({}),
      identity: () => ({}),
      groups: () => [],
      friends: () => [],
      self: () => ({}),
      groupMembers: async () => ({ ok: true, members: [] }),
      groupCoverage: () => ({}),
      backfillProfiles: async () => ({ ok: true }),
      pendingUids: () => [],
      identityStats: () => ({}),
      lastMemberInfo: () => null,
      onEvent: (fn) => {
        emitter = fn;
        return () => {};
      },
      ...botOverrides,
    },
    kernel: { call: async () => ({ promiseStatue: 'full', body: {} }) },
    log: () => {},
    events: {
      on: (name, handler) => {
        if (name === 'ready') readyHandlers.push(handler);
      },
    },
  };
  const host = {
    require: (name) => require(name),
    config: () => ({ bot: { transport: { type: 'unix' } } }),
  };
  // eslint-disable-next-line global-require
  const activate = require(path.join(__dirname, '..', 'runtime', 'builtin', 'bot-bridge.js'));
  const instance = activate(api, host);
  assert.strictEqual(instance.status, 'ok', `bridge status ${instance.status}`);
  const token = fs.readFileSync(path.join(dir, 'bot.token'), 'utf8').trim();
  try {
    await run({
      dir, socketPath, token, instance, readyHandlers, emit: (event) => emitter(event),
    });
  } finally {
    await instance.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  await check('hello carries a numeric cursor and the socket is 0600', async () => {
    await withBridge(async ({ socketPath, token, dir }) => {
      // The listen callback chmods the socket; poll instead of racing it.
      for (let i = 0; i < 40 && (fs.statSync(socketPath).mode & 0o777) !== 0o600; i += 1) {
        await delay(25);
      }
      assert.strictEqual(fs.statSync(socketPath).mode & 0o777, 0o600);
      assert.strictEqual(fs.statSync(path.join(dir, 'bot.token')).mode & 0o777, 0o600);
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      const hello = await c.next();
      assert.strictEqual(hello.ok, true);
      assert.strictEqual(hello.cursor, 0);
      c.close();
    });
  });

  await check('a lifecycle broadcast without a cursor does not poison the sequence', async () => {
    await withBridge(async ({ socketPath, token, readyHandlers }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      // This is exactly what the host does on `events.emit('ready')`: a frame
      // with no cursor field.
      for (const handler of readyHandlers) handler();
      const event = await c.next();
      assert.strictEqual(event.type, 'event');
      assert.strictEqual(event.cursor, 1, `cursor ${event.cursor}`);

      // The next connection must still get a resume point.
      const second = client(socketPath, token);
      second.send({ type: 'hello', token });
      const hello = await second.next();
      assert.strictEqual(typeof hello.cursor, 'number', `hello cursor ${hello.cursor}`);
      assert.strictEqual(hello.cursor, 1);
      second.close();
      c.close();
    });
  });

  await check('host commit sequence survives transport-only lifecycle events', async () => {
    await withBridge(async ({ socketPath, token, readyHandlers, emit }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      for (const handler of readyHandlers) handler();
      await c.next();
      emit({ kind: 'message', cursor: 1, source: 'onAddSendMsg' });
      const frame = await c.next();
      assert.strictEqual(frame.cursor, 2);
      assert.strictEqual(frame.origin, 1);
      c.close();
    });
  });

  await check('since replays the backlog and an old cursor produces a gap', async () => {
    await withBridge(async ({ socketPath, token, emit }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token, since: 0 });
      await c.next();
      for (let i = 0; i < 3; i += 1) {
        emit({ kind: 'state', state: `s${i}` });
      }
      await delay(50);
      const replay = client(socketPath, token);
      replay.send({ type: 'hello', token, since: 1 });
      await replay.next();
      const first = await replay.next();
      assert.strictEqual(first.cursor, 2);
      const second = await replay.next();
      assert.strictEqual(second.cursor, 3);
      replay.close();
      c.close();
    });
  });

  await check('a wrong token is refused and the socket is closed', async () => {
    await withBridge(async ({ socketPath }) => {
      const c = client(socketPath, 'x'.repeat(48));
      c.send({ type: 'hello', token: 'x'.repeat(48) });
      const reply = await c.next();
      assert.strictEqual(reply.ok, false);
      assert.strictEqual(reply.error, 'auth');
      c.close();
    });
  });

  await check('rpc answers unknown methods without killing the connection', async () => {
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'nope', params: {} });
      const reply = await c.next();
      assert.strictEqual(reply.ok, false);
      assert.strictEqual(reply.error.code, 'unknown-method');
      c.send({ type: 'ping' });
      const pong = await c.next();
      assert.strictEqual(pong.type, 'pong');
      c.close();
    });
  });

  await check('image.get resolves a token and refuses anything else', async () => {
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      const good = `oicq-image-${'a'.repeat(32)}`;
      c.send({ type: 'rpc', id: '1', method: 'image.get', params: { file: good } });
      const hit = await c.next();
      assert.deepStrictEqual(hit.result, { ok: true, file: '/shared/oicq/images/x.png' });
      c.send({ type: 'rpc', id: '2', method: 'image.get', params: { file: '/etc/passwd' } });
      const miss = await c.next();
      assert.strictEqual(miss.result.ok, false);
      assert.strictEqual(miss.result.code, 'unknown');
      c.send({ type: 'rpc', id: '3', method: 'state', params: {} });
      const state = await c.next();
      assert.deepStrictEqual(state.result.image, { ready: 1 });
      c.close();
    });
  });

  await check('image.get awaits the async resolver when the host has one', async () => {
    const good = `oicq-image-${'b'.repeat(32)}`;
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'image.get', params: { file: good } });
      const hit = await c.next();
      assert.deepStrictEqual(hit.result, { ok: true, file: '/shared/oicq/images/async.png', waited: true });
      c.close();
    }, {
      imageResolve: async (file) => (file === good
        ? { ok: true, file: '/shared/oicq/images/async.png', waited: true }
        : { ok: false, code: 'unknown', detail: 'unregistered-token' }),
    });
  });

  await check('file.get resolves a registered token and refuses anything else', async () => {
    const good = `ofile_${'c'.repeat(32)}`;
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'file.get', params: { file: good } });
      const hit = await c.next();
      assert.deepStrictEqual(hit.result, {
        ok: true, file: '/shared/oicq/files/x.bin', name: 'x.bin', size: 3, md5: 'd'.repeat(32),
      });
      c.send({ type: 'rpc', id: '2', method: 'file.get', params: { file: '/etc/passwd' } });
      const miss = await c.next();
      assert.strictEqual(miss.result.ok, false);
      assert.strictEqual(miss.result.code, 'unknown');
      c.close();
    }, {
      fileResolve: async (file) => (file === good
        ? { ok: true, file: '/shared/oicq/files/x.bin', name: 'x.bin', size: 3, md5: 'd'.repeat(32) }
        : { ok: false, code: 'unknown', detail: 'unregistered-token' }),
    });
  });

  await check('file.get answers unsupported without a file registry', async () => {
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'file.get', params: { file: `ofile_${'e'.repeat(32)}` } });
      const reply = await c.next();
      assert.strictEqual(reply.result.ok, false);
      assert.strictEqual(reply.result.code, 'unsupported');
      c.close();
    });
  });

  await check('record.get passes only the token and keeps the answer shape', async () => {
    const good = `orec_${'f'.repeat(32)}`;
    const seen = [];
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({
        type: 'rpc', id: '1', method: 'record.get',
        // Extra fields are ignored: only the opaque token is forwarded.
        params: { file: good, path: '/etc/passwd', peer: { chatType: 2, peerUid: 'attacker' } },
      });
      const hit = await c.next();
      assert.deepStrictEqual(hit.result, {
        ok: true,
        file: '/shared/oicq/records/x.silk',
        size: 5,
        md5: 'e'.repeat(32),
        format: 'silk',
      });
      c.send({ type: 'rpc', id: '2', method: 'record.get', params: { file: '/etc/passwd' } });
      const miss = await c.next();
      // A failure is only {ok:false, code}; internal details stay inside.
      assert.deepStrictEqual(miss.result, { ok: false, code: 'unknown' });
      c.close();
    }, {
      recordResolve: async (file) => {
        seen.push(file);
        return file === good
          ? { ok: true, file: '/shared/oicq/records/x.silk', size: 5, md5: 'e'.repeat(32), format: 'silk' }
          : { ok: false, code: 'unknown', detail: 'unregistered-token' };
      },
    });
    assert.deepStrictEqual(seen, [good, '/etc/passwd']);
  });

  await check('record.get answers unsupported without a record registry', async () => {
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'record.get', params: { file: `orec_${'e'.repeat(32)}` } });
      const reply = await c.next();
      assert.deepStrictEqual(reply.result, { ok: false, code: 'unsupported' });
      c.close();
    });
  });

  await check('forward.get passes only the opaque token to the runtime', async () => {
    const good = `ofwd_${'a'.repeat(32)}`;
    const seen = [];
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({
        type: 'rpc', id: '1', method: 'forward.get',
        // Extra source fields are ignored: the runtime owns the registered
        // peer/root/current triple.
        params: { id: good, peer: { chatType: 2, peerUid: 'attacker' }, rootMsgId: '1' },
      });
      const reply = await c.next();
      assert.deepStrictEqual(reply.result, {
        ok: true,
        messages: [{ senderUin: '10002', nickname: 'n', time: 1, elems: [] }],
      });
      c.close();
    }, {
      forwardGet: async (...args) => {
        seen.push(args);
        return { ok: true, messages: [{ senderUin: '10002', nickname: 'n', time: 1, elems: [] }] };
      },
    });
    assert.deepStrictEqual(seen, [[good]]);
  });

  await check('forward.get keeps a short failure shape', async () => {
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'forward.get', params: { id: `ofwd_${'b'.repeat(32)}` } });
      const reply = await c.next();
      assert.deepStrictEqual(reply.result, { ok: false, code: 'expired' });
      c.close();
    }, { forwardGet: async () => ({ ok: false, code: 'expired' }) });
  });

  await check('bridge keeps the request cap and reserves the 4 MiB bot line', async () => {
    await withBridge(async ({ instance }) => {
      assert.strictEqual(instance.limits.requestBytes, 1 << 20);
      assert.ok(instance.limits.lineBytes >= 4 << 20, JSON.stringify(instance.limits));
    });
  });

  await check('a multi-megabyte forward answer stays one line and the connection survives', async () => {
    const payload = 'x'.repeat(2 * 1024 * 1024);
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'forward.get', params: { id: `ofwd_${'c'.repeat(32)}` } });
      const reply = await c.next(10000);
      assert.strictEqual(reply.result.messages[0].elems[0].text.length, payload.length);
      c.send({ type: 'ping' });
      const pong = await c.next();
      assert.strictEqual(pong.type, 'pong');
      c.close();
    }, {
      forwardGet: async () => ({
        ok: true,
        messages: [{ senderUin: '1', nickname: 'n', time: 1, elems: [{ type: 'text', text: payload }] }],
      }),
    });
  });

  await check('send.attachment forwards chat, kind and steps and state advertises it', async () => {
    const seen = [];
    const steps = [{
      type: 'file', path: '/shared/out/report.zip', name: 'report.zip', size: 12, md5: 'a'.repeat(32),
    }];
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({
        type: 'rpc', id: '1', method: 'send.attachment',
        params: { chat: '文件传输助手', kind: 'private', steps },
      });
      const reply = await c.next();
      assert.deepStrictEqual(reply.result, { ok: true, code: 'ok', boundary: { seq: 3 } });
      c.send({ type: 'rpc', id: '2', method: 'state', params: {} });
      const state = await c.next();
      assert.strictEqual(state.result.attachment, true);
      c.close();
    }, {
      sendAttachment: async (spec) => {
        seen.push(spec);
        return { ok: true, code: 'ok', boundary: { seq: 3 } };
      },
    });
    assert.deepStrictEqual(seen, [{ chat: '文件传输助手', kind: 'private', steps }]);
  });

  await check('state.attachment is false when the runtime has no attachment send', async () => {
    await withBridge(async ({ socketPath, token }) => {
      const c = client(socketPath, token);
      c.send({ type: 'hello', token });
      await c.next();
      c.send({ type: 'rpc', id: '1', method: 'state', params: {} });
      const state = await c.next();
      assert.strictEqual(state.result.attachment, false);
      c.send({ type: 'rpc', id: '2', method: 'send.attachment', params: {} });
      const reply = await c.next();
      assert.strictEqual(reply.result.ok, false);
      assert.strictEqual(reply.result.code, 'unsupported');
      c.close();
    });
  });

  for (const line of checks) console.log(line);
  console.log(`bridge: ${checks.filter((l) => l.startsWith('ok')).length}/${checks.length} ok`);
})();
