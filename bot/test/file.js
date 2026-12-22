'use strict';
// P17-C: inbound file segments, get_file and the NapCat download_file_stream
// extension. No QQ and no runtime: a fake bridge speaks the file.get contract
// and the transport tests use only a loopback HTTP/WS server.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const WebSocket = require('ws');

const { OneBot } = require('../src/onebot');
const { attachForwardWebSocket, createHttpServer } = require('../src/transport/http-ws');
const { createReverseClients } = require('../src/transport/reverse-ws');
const { wsStream } = require('../src/transport/stream');

const md5 = (bytes) => crypto.createHash('md5').update(bytes).digest('hex');
const token = (char) => `ofile_${char.repeat(32)}`;
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_FILE = 10 * 1024 * 1024;

const baseMessage = {
  msgId: '7716000000000000300',
  chatType: 2,
  peerUid: '30001',
  senderUid: 'u_PEER',
  senderUin: '10001',
  msgType: 2,
  time: 1796000000,
  seq: '77',
};

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// One bridge that resolves tokens to real cache files. `options.get` can
// answer differently (or badly) for one test without touching the rest.
function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-file-'));
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const entries = new Map();
  const calls = [];
  const bridge = {
    connected: true,
    on() {},
    emit() {},
    async request(method, params, timeout) {
      calls.push({ method, params, timeout });
      if (method !== 'file.get') throw Object.assign(new Error('unknown'), { code: 'unknown-method' });
      if (options.error) throw Object.assign(new Error('boom'), { code: options.error });
      const entry = entries.get(params.file);
      if (options.get) return options.get({ params, entry, cache, calls });
      if (!entry) return { ok: false, code: 'unknown' };
      return { ok: true, file: entry.file, name: entry.name, size: entry.body.length, md5: md5(entry.body) };
    },
  };
  const bot = new OneBot({ bridge });
  bot.self = { uid: 'u_SELF', user_id: 10000 };
  function put(value, body, name = 'original.bin') {
    const file = path.join(cache, `${value.slice(-8)}-${entries.size}.bin`);
    fs.writeFileSync(file, body);
    const entry = { token: value, file, body, name };
    entries.set(value, entry);
    return entry;
  }
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { bot, bridge, calls, cache, dir, entries, put, cleanup };
}

// A stream context that records every frame. `abortAfter` simulates a client
// disappearing after that many frames.
function collect(abortAfter = Infinity) {
  const frames = [];
  return {
    frames,
    context: {
      aborted: () => frames.length >= abortAfter,
      stream: async (data) => {
        frames.push(data);
        return true;
      },
    },
  };
}

function inbox(socket) {
  const queue = [];
  const waiters = [];
  socket.on('message', (raw) => {
    const value = JSON.parse(String(raw));
    if (waiters.length) waiters.shift()(value);
    else queue.push(value);
  });
  return () => (queue.length ? Promise.resolve(queue.shift())
    : withTimeout(new Promise((resolve) => waiters.push(resolve)), 3000, 'ws frame'));
}

function httpJson(port, method, urlPath, body) {
  return withTimeout(new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: body ? { 'content-type': 'application/json' } : {},
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(raw) });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    if (body) request.write(JSON.stringify(body));
    request.end();
  }), 3000, 'http request');
}

async function forwardContext() {
  const ctx = setup();
  const server = createHttpServer({ onebot: ctx.bot, accessToken: '', log() {}, version: 'test' });
  const forward = attachForwardWebSocket({ server, onebot: ctx.bot, accessToken: '', path: '/', log() {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/`);
  const next = inbox(socket);
  await once(socket, 'open');
  return {
    ...ctx,
    port: server.address().port,
    socket,
    next,
    async close() {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close();
        await once(socket, 'close');
      }
      await forward.close();
      await new Promise((resolve) => server.close(resolve));
      ctx.cleanup();
    },
  };
}

module.exports = async function files(check) {
  await check('an inbound file exposes only a valid attachment token and a safe name', () => {
    const bot = new OneBot({ bridge: {} });
    const id = token('a');
    const data = (element) => bot.toMessageEvent({ ...baseMessage, elems: [element] }).message[0].data;
    assert.deepEqual(data({ type: 'file', attachmentId: id, fileName: 'report.pdf', size: 1234 }),
      { file: 'report.pdf', file_id: id, file_size: 1234, size: 1234 });
    // Nothing that is not the exact token shape can become file_id.
    for (const attachmentId of ['ofile_XYZ', '/etc/passwd', `ofile_${'A'.repeat(32)}`, 'x'.repeat(40), undefined, 42]) {
      const segment = data({ type: 'file', attachmentId, fileName: 'a.txt', size: 1 });
      assert.equal(segment.file_id, undefined, String(attachmentId));
    }
    // Display names never carry a path, a control character or a token.
    for (const fileName of ['/etc/passwd', '..\\secret', 'bad\u0000name', token('b'), 'C:\\x.txt']) {
      assert.equal(data({ type: 'file', fileName }).file, '', JSON.stringify(fileName));
    }
    const noSize = data({ type: 'file', fileName: 'a.txt', size: 'many' });
    assert.ok(!('file_size' in noSize) && !('size' in noSize));
  });

  await check('an event and get_msg hand out the same file segment', async () => {
    const id = token('c');
    const message = { ...baseMessage, msgId: '7716000000000000301', chatType: 1, peerUid: 'u_PEER',
      elems: [{ type: 'file', attachmentId: id, fileName: 'doc.txt', size: 9 }] };
    const bot = new OneBot({ bridge: {
      async request(method) {
        if (method === 'msg.get') return { ok: true, message };
        if (method === 'peer.resolve') return { ok: false, code: 'unknown' };
        throw Object.assign(new Error('unknown'), { code: 'unknown-method' });
      },
    } });
    bot.self = { uid: 'u_SELF', user_id: 10000 };
    const event = bot.toOneBotEvents({ kind: 'message', message })[0];
    const fetched = await bot.action('get_msg', { message_id: event.message_id });
    assert.equal(fetched.retcode, 0, JSON.stringify(fetched));
    assert.deepEqual(fetched.data.message, event.message);
    assert.equal(event.message[0].data.file_id, id);
  });

  await check('get_file accepts file_id or file and returns the shared cache path', async () => {
    const ctx = setup();
    try {
      const entry = ctx.put(token('a'), Buffer.from('payload'), 'original.txt');
      for (const params of [{ file_id: entry.token }, { file: entry.token }, { file_id: entry.token, file: entry.token }]) {
        const result = await ctx.bot.action('get_file', params);
        assert.equal(result.retcode, 0, JSON.stringify(result));
        assert.deepEqual(result.data, { file: entry.file });
      }
      assert.equal(ctx.calls.length, 3);
      for (const call of ctx.calls) {
        assert.equal(call.method, 'file.get');
        assert.deepEqual(call.params, { file: entry.token });
        assert.equal(call.timeout, 30000);
      }
    } finally {
      ctx.cleanup();
    }
  });

  await check('get_file refuses paths, missing ids and conflicting tokens before the bridge', async () => {
    const ctx = setup();
    try {
      const a = token('a');
      const b = token('b');
      const cases = [
        [{}, 1400],
        [{ file_id: a, file: b }, 1400],
        [{ file_id: '/etc/passwd' }, 1404],
        [{ file: 'guess.txt' }, 1404],
        [{ file: ` ${a}` }, 1404],
        [{ file_id: 42 }, 1400],
      ];
      for (const [params, retcode] of cases) {
        const result = await ctx.bot.action('get_file', params);
        assert.equal(result.retcode, retcode, JSON.stringify(params));
        assert.equal(result.status, 'failed');
      }
      assert.equal(ctx.calls.length, 0, 'nothing malformed reaches the bridge');
    } finally {
      ctx.cleanup();
    }
  });

  await check('get_file maps bridge failures without leaking a path', async () => {
    for (const [response, retcode] of [
      [{ ok: false, code: 'denied' }, 1403],
      [{ ok: false, code: 'unknown' }, 1404],
      [{ ok: false, code: 'too-large' }, 1403],
      [{ ok: false, code: 'busy' }, 1406],
      [{ ok: false, code: 'timeout' }, 1500],
      [{ ok: false, code: 'cache-error' }, 1500],
      [{ ok: false, code: 'something-new' }, 1500],
      // A bridge code is echoed only when it has the token shape.
      [{ ok: false, code: '/etc/passwd' }, 1500],
    ]) {
      const ctx = setup({ get: () => response });
      try {
        const entry = ctx.put(token('a'), Buffer.from('x'));
        const result = await ctx.bot.action('get_file', { file_id: entry.token });
        assert.equal(result.retcode, retcode, JSON.stringify(response));
        assert.ok(!result.wording.includes(ctx.dir));
        assert.ok(!result.wording.includes('/etc/passwd'));
      } finally {
        ctx.cleanup();
      }
    }
    for (const [code, retcode] of [['unknown-method', 1403], ['rpc-timeout', 1500], ['bridge-disconnected', 1500]]) {
      const ctx = setup({ error: code });
      try {
        const entry = ctx.put(token('a'), Buffer.from('x'));
        const result = await ctx.bot.action('get_file', { file_id: entry.token });
        assert.equal(result.retcode, retcode, code);
        assert.ok(!result.wording.includes(ctx.dir));
      } finally {
        ctx.cleanup();
      }
    }
  });

  await check('get_file rejects links, special files, oversize and mismatched cache entries', async () => {
    const body = Buffer.from('cache bytes');
    const good = (entry) => ({ ok: true, file: entry.file, name: entry.name, size: entry.body.length, md5: md5(entry.body) });
    const variants = [
      ['symlink', ({ entry }) => {
        const link = path.join(path.dirname(entry.file), 'link.bin');
        fs.symlinkSync(entry.file, link);
        return { ...good(entry), file: link };
      }, 1403],
      ['hardlink', ({ entry }) => {
        const link = path.join(path.dirname(entry.file), 'hard.bin');
        fs.linkSync(entry.file, link);
        return { ...good(entry), file: link };
      }, 1403],
      ['directory', ({ entry }) => {
        const directory = path.join(path.dirname(entry.file), 'directory');
        fs.mkdirSync(directory);
        return { ...good(entry), file: directory };
      }, 1403],
      ['oversize', ({ entry }) => {
        const big = path.join(path.dirname(entry.file), 'big.bin');
        const fd = fs.openSync(big, 'w');
        fs.ftruncateSync(fd, MAX_FILE + 1);
        fs.closeSync(fd);
        return { ...good(entry), file: big, size: MAX_FILE };
      }, 1403],
      ['size mismatch', ({ entry }) => ({ ...good(entry), size: entry.body.length + 1 }), 1500],
      ['digest mismatch', ({ entry }) => ({ ...good(entry), md5: 'f'.repeat(32) }), 1500],
      ['missing', ({ entry }) => ({ ...good(entry), file: path.join(path.dirname(entry.file), 'gone.bin') }), 1500],
      ['relative', ({ entry }) => ({ ...good(entry), file: 'relative.bin' }), 1500],
      ['uppercase digest', ({ entry }) => ({ ...good(entry), md5: good(entry).md5.toUpperCase() }), 1500],
      ['no name', ({ entry }) => ({ ...good(entry), name: '' }), 1500],
    ];
    for (const [label, get, retcode] of variants) {
      const ctx = setup({ get });
      try {
        const entry = ctx.put(token('a'), body);
        const result = await ctx.bot.action('get_file', { file_id: entry.token });
        assert.equal(result.retcode, retcode, `${label}: ${JSON.stringify(result)}`);
        assert.equal(result.status, 'failed', label);
        assert.ok(!String(result.wording).includes(ctx.dir), `${label} leaks a path`);
        assert.ok(!String(result.wording).includes(entry.file), `${label} leaks a file`);
      } finally {
        ctx.cleanup();
      }
    }
  });

  await check('download_file_stream frames info, consecutive chunks and the completion', async () => {
    const ctx = setup();
    try {
      const body = Buffer.from('0123456789');
      const entry = ctx.put(token('a'), body);
      const { frames, context } = collect();
      const result = await ctx.bot.action('download_file_stream', { file_id: entry.token, chunk_size: 4 }, context);
      assert.deepEqual(result, { __streamed: true });
      assert.deepEqual(frames[0], { type: 'stream', data_type: 'file_info', file_size: body.length });
      const chunks = frames.filter((frame) => frame.data_type === 'file_chunk');
      assert.deepEqual(chunks.map((chunk) => chunk.index), [0, 1, 2]);
      assert.deepEqual(chunks.map((chunk) => chunk.size), [4, 4, 2]);
      assert.equal(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.data, 'base64'))).toString(), body.toString());
      assert.deepEqual(frames.at(-1),
        { type: 'response', data_type: 'file_complete', total_chunks: 3, total_bytes: 10 });
      assert.equal(frames.length, 5, 'no extra end packet');
    } finally {
      ctx.cleanup();
    }
  });

  await check('download_file_stream defaults to 64 KiB and clamps a huge chunk_size', async () => {
    const ctx = setup();
    try {
      const body = Buffer.alloc(64 * 1024 + 1, 7);
      const entry = ctx.put(token('a'), body);
      const first = collect();
      await ctx.bot.action('download_file_stream', { file: entry.token }, first.context);
      const sizes = first.frames.filter((frame) => frame.data_type === 'file_chunk').map((chunk) => chunk.size);
      assert.deepEqual(sizes, [64 * 1024, 1]);
      const big = Buffer.alloc(1024 * 1024 + 1, 9);
      const second = ctx.put(token('b'), big);
      const clamped = collect();
      await ctx.bot.action('download_file_stream', { file_id: second.token, chunk_size: 99999999 }, clamped.context);
      const clampedSizes = clamped.frames.filter((frame) => frame.data_type === 'file_chunk').map((chunk) => chunk.size);
      assert.deepEqual(clampedSizes, [1024 * 1024, 1]);
    } finally {
      ctx.cleanup();
    }
  });

  await check('download_file_stream stops on disconnect and never completes', async () => {
    const ctx = setup();
    try {
      const entry = ctx.put(token('a'), Buffer.alloc(100, 3));
      const { frames, context } = collect(2); // file_info + one chunk
      await ctx.bot.action('download_file_stream', { file_id: entry.token, chunk_size: 10 }, context);
      assert.equal(frames.length, 2);
      assert.equal(frames[0].data_type, 'file_info');
      assert.equal(frames[1].data_type, 'file_chunk');
      assert.ok(!frames.some((frame) => frame.data_type === 'file_complete'));
    } finally {
      ctx.cleanup();
    }
  });

  await check('two streams run concurrently without sharing state', async () => {
    const ctx = setup();
    try {
      const a = ctx.put(token('a'), Buffer.alloc(200, 1));
      const b = ctx.put(token('b'), Buffer.alloc(300, 2));
      const one = collect();
      const two = collect();
      const [first, second] = await Promise.all([
        ctx.bot.action('download_file_stream', { file_id: a.token, chunk_size: 32 }, one.context),
        ctx.bot.action('download_file_stream', { file_id: b.token, chunk_size: 64 }, two.context),
      ]);
      assert.deepEqual(first, { __streamed: true });
      assert.deepEqual(second, { __streamed: true });
      for (const [frames, size] of [[one.frames, 200], [two.frames, 300]]) {
        assert.equal(frames.at(-1).data_type, 'file_complete');
        assert.equal(frames.at(-1).total_bytes, size);
        const chunks = frames.filter((frame) => frame.data_type === 'file_chunk');
        assert.deepEqual(chunks.map((chunk) => chunk.index), chunks.map((_, index) => index));
        assert.equal(chunks.reduce((sum, chunk) => sum + chunk.size, 0), size);
      }
    } finally {
      ctx.cleanup();
    }
  });

  await check('download_file_stream refuses HTTP, bad tokens, conflicts and bad chunk sizes', async () => {
    const ctx = setup();
    try {
      const entry = ctx.put(token('a'), Buffer.from('abcdef'));
      // No transport context is exactly the HTTP case.
      const httpCase = await ctx.bot.action('download_file_stream', { file_id: entry.token });
      assert.equal(httpCase.retcode, 1403);
      assert.match(httpCase.wording, /stream-unsupported/);
      const cases = [
        [{ file_id: entry.token, file: token('b') }, 1400],
        [{ file_id: '/etc/passwd' }, 1404],
        [{ file: 'name.txt' }, 1404],
        [{}, 1400],
        [{ file_id: entry.token, chunk_size: 0 }, 1400],
        [{ file_id: entry.token, chunk_size: -1 }, 1400],
        [{ file_id: entry.token, chunk_size: 'many' }, 1400],
        [{ file_id: entry.token, chunk_size: 1.5 }, 1400],
      ];
      for (const [params, retcode] of cases) {
        const { frames, context } = collect();
        const result = await ctx.bot.action('download_file_stream', params, context);
        assert.equal(result.retcode, retcode, JSON.stringify(params));
        assert.equal(frames.length, 0, JSON.stringify(params));
      }
      assert.equal(ctx.calls.filter((call) => call.method === 'file.get').length, 0,
        'only the valid token reaches the bridge');
    } finally {
      ctx.cleanup();
    }
  });

  await check('download_file_stream reports a bad cache before any frame', async () => {
    const ctx = setup({ get: ({ entry }) => ({ ok: true, file: entry.file, name: entry.name,
      size: entry.body.length, md5: 'f'.repeat(32) }) });
    try {
      const entry = ctx.put(token('a'), Buffer.from('bytes'));
      const { frames, context } = collect();
      const result = await ctx.bot.action('download_file_stream', { file_id: entry.token }, context);
      assert.equal(result.retcode, 1500);
      assert.match(result.wording, /digest mismatch/);
      assert.ok(!result.wording.includes(ctx.dir));
      assert.equal(frames.length, 0, 'nothing was streamed from an unverified file');
    } finally {
      ctx.cleanup();
    }
  });

  await check('wsStream applies echo, waits for each send and releases on close', async () => {
    const sent = [];
    let inflight = 0;
    let max = 0;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      send(text, callback) {
        inflight += 1;
        max = Math.max(max, inflight);
        sent.push(text);
        setTimeout(() => {
          inflight -= 1;
          callback(null);
        }, 2);
      },
    });
    const context = wsStream(socket, 'e1');
    assert.equal(await context.stream({ n: 1 }), true);
    assert.equal(await context.stream({ n: 2 }), true);
    assert.equal(max, 1, 'a second frame waits for the first callback');
    assert.deepEqual(sent.map((line) => JSON.parse(line)), [
      { status: 'ok', retcode: 0, data: { n: 1 }, echo: 'e1' },
      { status: 'ok', retcode: 0, data: { n: 2 }, echo: 'e1' },
    ]);
    // A pending send resolves false when the peer goes away instead of hanging.
    let pending;
    socket.send = (text, callback) => { pending = callback; };
    const waiting = context.stream({ n: 3 });
    socket.readyState = 3;
    socket.emit('close');
    assert.equal(await waiting, false);
    assert.equal(typeof pending, 'function', 'the send was pending, not resolved by the callback');
    assert.equal(await context.stream({ n: 4 }), false, 'a closed socket refuses further frames');
  });

  await check('forward WS streams with the request echo and no trailing frame', async () => {
    const ctx = await forwardContext();
    try {
      const body = Buffer.from('forward-stream');
      const entry = ctx.put(token('a'), body);
      assert.equal((await ctx.next()).meta_event_type, 'lifecycle');
      ctx.socket.send(JSON.stringify({
        action: 'download_file_stream', params: { file_id: entry.token, chunk_size: 5 }, echo: 'fwd',
      }));
      const chunks = Math.ceil(body.length / 5);
      const frames = [];
      for (let i = 0; i < 1 + chunks + 1; i += 1) frames.push(await ctx.next());
      for (const frame of frames) {
        assert.equal(frame.echo, 'fwd');
        assert.equal(frame.status, 'ok');
        assert.equal(frame.retcode, 0);
      }
      assert.equal(frames[0].data.data_type, 'file_info');
      assert.equal(frames.at(-1).data.data_type, 'file_complete');
      assert.equal(frames.at(-1).data.total_bytes, body.length);
      // The next frame belongs to the next request: no extra end packet.
      ctx.socket.send(JSON.stringify({ action: 'get_version_info', echo: 'after' }));
      const after = await ctx.next();
      assert.equal(after.echo, 'after');
      assert.equal(after.retcode, 0);
    } finally {
      await ctx.close();
    }
  });

  await check('forward WS answers a bad stream request with one failure frame', async () => {
    const ctx = await forwardContext();
    try {
      assert.equal((await ctx.next()).meta_event_type, 'lifecycle');
      ctx.socket.send(JSON.stringify({
        action: 'download_file_stream', params: { file_id: '/etc/passwd' }, echo: 'bad',
      }));
      const frame = await ctx.next();
      assert.equal(frame.echo, 'bad');
      assert.equal(frame.status, 'failed');
      assert.equal(frame.retcode, 1404);
      assert.equal(frame.data, null);
      assert.ok(!JSON.stringify(frame).includes('/etc/passwd'));
    } finally {
      await ctx.close();
    }
  });

  await check('HTTP refuses the stream action but serves get_file', async () => {
    const ctx = await forwardContext();
    try {
      const entry = ctx.put(token('a'), Buffer.from('over http'));
      const streamed = await httpJson(ctx.port, 'POST', '/', {
        action: 'download_file_stream', params: { file_id: entry.token }, echo: 1,
      });
      assert.equal(streamed.status, 200);
      assert.equal(streamed.body.retcode, 1403);
      assert.match(streamed.body.wording, /stream-unsupported/);
      assert.equal(streamed.body.echo, 1);
      const got = await httpJson(ctx.port, 'POST', '/', { action: 'get_file', params: { file_id: entry.token } });
      assert.equal(got.body.retcode, 0, JSON.stringify(got.body));
      assert.deepEqual(got.body.data, { file: entry.file });
    } finally {
      await ctx.close();
    }
  });

  await check('reverse WS streams the same frames', async () => {
    const ctx = setup();
    const { WebSocketServer } = require('ws');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    const connection = new Promise((resolve) => {
      wss.once('connection', (socket) => resolve({ socket, next: inbox(socket) }));
    });
    const reverse = createReverseClients({
      urls: [`ws://127.0.0.1:${wss.address().port}`], accessToken: '', onebot: ctx.bot, log() {},
    });
    try {
      const body = Buffer.from('reverse-stream');
      const entry = ctx.put(token('a'), body);
      const { socket, next } = await connection;
      assert.equal((await next()).meta_event_type, 'lifecycle');
      socket.send(JSON.stringify({
        action: 'download_file_stream', params: { file_id: entry.token, chunk_size: 1000000 }, echo: 0,
      }));
      const frames = [];
      for (let i = 0; i < 3; i += 1) frames.push(await next());
      for (const frame of frames) {
        assert.equal(frame.echo, 0);
        assert.equal(frame.status, 'ok');
        assert.equal(frame.retcode, 0);
      }
      assert.equal(frames[0].data.data_type, 'file_info');
      assert.equal(frames[1].data.data_type, 'file_chunk');
      assert.equal(frames[2].data.data_type, 'file_complete');
      assert.equal(frames[2].data.total_bytes, body.length);
      socket.send(JSON.stringify({ action: 'get_version_info', echo: 'after' }));
      assert.equal((await next()).echo, 'after');
    } finally {
      reverse.close();
      await tick(10);
      await new Promise((resolve) => wss.close(resolve));
      ctx.cleanup();
    }
  });
};
