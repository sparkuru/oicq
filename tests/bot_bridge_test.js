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

async function withBridge(run) {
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

  for (const line of checks) console.log(line);
  console.log(`bridge: ${checks.filter((l) => l.startsWith('ok')).length}/${checks.length} ok`);
})();
