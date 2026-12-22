'use strict';
// Inbound voice records: segment projection, get_record validation, the
// worker-backed decoder and the bounded WAV cache. No QQ and no runtime: the
// fake bridge speaks the record.get contract and the SILK samples are produced
// locally with silk-wasm.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const silk = require('silk-wasm');

const { OneBot } = require('../src/onebot');
const { RecordCache } = require('../src/record-cache');
const { SilkDecoder } = require('../src/silk-decoder');
const record = require('../src/record');

const md5 = (bytes) => crypto.createHash('md5').update(bytes).digest('hex');
const token = (char) => `orec_${char.repeat(32)}`;
const FIXTURES = path.join(__dirname, 'fixtures');

const samples = new Map();
async function sine(seconds = 0.2) {
  if (samples.has(seconds)) return samples.get(seconds);
  const promise = (async () => {
    const rate = 24000;
    const count = Math.round(rate * seconds);
    const pcm = Buffer.alloc(count * 2);
    for (let i = 0; i < count; i += 1) {
      pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 12000), i * 2);
    }
    const encoded = await silk.encode(pcm, rate);
    const decoded = await silk.decode(encoded.data, rate);
    return { silk: Buffer.from(encoded.data), pcm: Buffer.from(decoded.data) };
  })();
  samples.set(seconds, promise);
  return promise;
}

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-record-'));
  const records = path.join(dir, 'records');
  fs.mkdirSync(records, { mode: 0o700 });
  const calls = [];
  const entries = new Map();
  const bridge = {
    connected: true,
    on() {},
    emit() {},
    async request(method, params, timeout) {
      calls.push({ method, params, timeout });
      if (method !== 'record.get') {
        throw Object.assign(new Error('unknown'), { code: 'unknown-method' });
      }
      if (options.error) throw Object.assign(new Error('boom'), { code: options.error });
      const entry = entries.get(params.file);
      if (options.get) return options.get({ params, entry, records, calls });
      if (!entry) return { ok: false, code: 'unknown' };
      return {
        ok: true,
        file: entry.file,
        size: entry.body.length,
        md5: md5(entry.body),
        format: 'silk',
      };
    },
  };
  const bot = new OneBot({
    bridge,
    recordConfig: { recordCacheCleanupIntervalMs: 0, ...(options.config || {}) },
  });
  bot.self = { uid: 'u_SELF', user_id: 10000 };
  function put(value, body, file) {
    const target = file || path.join(records, `${value}.silk`);
    fs.writeFileSync(target, body, { mode: 0o600 });
    const entry = { token: value, file: target, body };
    entries.set(value, entry);
    return entry;
  }
  function cleanup() {
    bot.recordDecoder.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { bot, bridge, calls, dir, records, entries, put, cleanup };
}

function wavHeader(buffer) {
  assert.equal(buffer.toString('latin1', 0, 4), 'RIFF');
  assert.equal(buffer.readUInt32LE(4), buffer.length - 8);
  assert.equal(buffer.toString('latin1', 8, 12), 'WAVE');
  assert.equal(buffer.toString('latin1', 12, 16), 'fmt ');
  assert.equal(buffer.readUInt32LE(16), 16);
  assert.equal(buffer.readUInt16LE(20), 1, 'PCM');
  assert.equal(buffer.readUInt16LE(22), 1, 'mono');
  assert.equal(buffer.readUInt32LE(24), 24000);
  assert.equal(buffer.readUInt32LE(28), 48000);
  assert.equal(buffer.readUInt16LE(32), 2);
  assert.equal(buffer.readUInt16LE(34), 16);
  assert.equal(buffer.toString('latin1', 36, 40), 'data');
  assert.equal(buffer.readUInt32LE(40), buffer.length - 44);
}

module.exports = async function records(check) {
  await check('a registered voice becomes a record segment and anything else stays [audio]', () => {
    const bot = new OneBot({ bridge: {} });
    const message = (element) => ({
      msgId: '7716000000000000400',
      chatType: 2,
      peerUid: '30001',
      senderUid: 'u_PEER',
      senderUin: '10001',
      msgType: 2,
      time: 1796000000,
      seq: '90',
      elems: [element],
    });
    const registered = bot.toMessageEvent(message({
      type: 'audio', recordId: token('a'), duration: 3.4, size: 4096,
    }));
    assert.deepEqual(registered.message[0], {
      type: 'record',
      data: { file: token('a'), url: '', duration: 3, file_size: 4096, size: 4096 },
    });
    for (const recordId of ['orec_XYZ', `/tmp/${token('b')}.silk`, token('A'), undefined, 42]) {
      const event = bot.toMessageEvent(message({ type: 'audio', recordId, duration: 3, size: 9 }));
      assert.deepEqual(event.message[0], { type: 'text', data: { text: '[audio]' } }, String(recordId));
      assert.ok(!event.raw_message.includes('silk'), event.raw_message);
      assert.ok(!event.raw_message.includes('/tmp'), event.raw_message);
    }
    const odd = bot.toMessageEvent(message({ type: 'audio', recordId: token('c'), duration: -1, size: 'many' }));
    assert.deepEqual(odd.message[0].data, { file: token('c'), url: '' });
  });

  await check('forwarded nodes use the same token-or-tag projection', () => {
    const bot = new OneBot({ bridge: {} });
    const [first, second] = bot.forwardSegments([
      { type: 'audio', recordId: token('d'), duration: 1, size: 20 },
      { type: 'audio', recordId: '/private/voice.silk' },
    ]);
    assert.deepEqual(first, {
      type: 'record',
      data: { file: token('d'), url: '', duration: 1, file_size: 20, size: 20 },
    });
    assert.deepEqual(second, { type: 'text', data: { text: '[audio]' } });
  });

  await check('get_msg exposes the same record segment as the event', async () => {
    const message = {
      msgId: '7716000000000000401',
      chatType: 2,
      peerUid: '30001',
      senderUid: 'u_PEER',
      senderUin: '10001',
      msgType: 2,
      time: 1796000000,
      seq: '91',
      elems: [{ type: 'audio', recordId: token('e'), duration: 2, size: 800 }],
    };
    const bot = new OneBot({
      bridge: {
        async request(method) {
          if (method === 'msg.get') return { ok: true, message };
          throw Object.assign(new Error('unknown'), { code: 'unknown-method' });
        },
      },
    });
    bot.self = { uid: 'u_SELF', user_id: 10000 };
    const short = bot.ids.shortFor(message.msgId);
    const fetched = await bot.action('get_msg', { message_id: short });
    assert.equal(fetched.retcode, 0, JSON.stringify(fetched));
    assert.deepEqual(fetched.data.message[0], {
      type: 'record',
      data: { file: token('e'), url: '', duration: 2, file_size: 800, size: 800 },
    });
  });

  await check('get_record returns the registered SILK path on request', async () => {
    const ctx = setup();
    try {
      const entry = ctx.put(token('a'), (await sine()).silk);
      const response = await ctx.bot.action('get_record', { file: token('a'), out_format: 'silk' });
      assert.equal(response.retcode, 0, JSON.stringify(response));
      assert.deepEqual(response.data, { file: entry.file });
      assert.equal(ctx.calls.length, 1);
      assert.deepEqual(ctx.calls[0].params, { file: token('a') });
      assert.equal(ctx.calls[0].timeout, 30000);
      assert.ok(!fs.existsSync(path.join(ctx.records, `${token('a')}.wav`)));
    } finally {
      ctx.cleanup();
    }
  });

  await check('get_record decodes a real sine to PCM16 mono 24 kHz and reuses the cache', async () => {
    const ctx = setup();
    try {
      const sample = await sine();
      const entry = ctx.put(token('b'), sample.silk);
      const response = await ctx.bot.action('get_record', { file: token('b') });
      assert.equal(response.retcode, 0, JSON.stringify(response));
      const wavPath = path.join(ctx.records, `${token('b')}.wav`);
      assert.equal(response.data.file, wavPath);
      const wav = fs.readFileSync(wavPath);
      wavHeader(wav);
      assert.deepEqual(wav.subarray(44), sample.pcm);
      assert.equal((wav.length - 44) / 2 / 24000, 0.2);
      assert.equal(fs.statSync(wavPath).mode & 0o777, 0o600);
      // The runtime's own entry is untouched.
      assert.equal(fs.readFileSync(entry.file).length, entry.body.length);
      const first = fs.statSync(wavPath);
      await new Promise((resolve) => setTimeout(resolve, 15));
      const again = await ctx.bot.action('get_record', { file: token('b'), out_format: 'wav' });
      assert.equal(again.retcode, 0);
      assert.equal(again.data.file, wavPath);
      assert.equal(fs.statSync(wavPath).ino, first.ino, 'a cache hit must not rewrite the file');
    } finally {
      ctx.cleanup();
    }
  });

  await check('get_record refuses unsupported formats and bad identifiers before the bridge', async () => {
    const ctx = setup();
    try {
      ctx.put(token('a'), (await sine()).silk);
      const cases = [
        [{ file: token('a'), out_format: 'mp3' }, 1403],
        [{ file: token('a'), out_format: 'amr' }, 1403],
        [{ file: token('a'), out_format: 42 }, 1400],
        [{ file: 'orec_XYZ' }, 1404],
        [{ file: '/tmp/voice.silk' }, 1404],
        [{}, 1400],
        [{ file: 42 }, 1400],
      ];
      for (const [params, retcode] of cases) {
        const response = await ctx.bot.action('get_record', params);
        assert.equal(response.retcode, retcode, JSON.stringify(params));
      }
      assert.equal(ctx.calls.length, 0);
    } finally {
      ctx.cleanup();
    }
  });

  await check('get_record validates the bridge answer and the cache entry', async () => {
    const sample = await sine();
    const cases = [
      ['foreign path', ({ entry }) => ({
        ok: true, file: path.join(os.tmpdir(), `${entry.token}.silk`),
        size: entry.body.length, md5: md5(entry.body), format: 'silk',
      }), 1500],
      ['wrong token name', ({ entry, records }) => ({
        ok: true, file: path.join(records, `${token('f')}.silk`),
        size: entry.body.length, md5: md5(entry.body), format: 'silk',
      }), 1500],
      ['not a records directory', ({ entry }) => ({
        ok: true, file: path.join(path.dirname(path.dirname(entry.file)), `${entry.token}.silk`),
        size: entry.body.length, md5: md5(entry.body), format: 'silk',
      }), 1500],
      ['wrong format', ({ entry }) => ({
        ok: true, file: entry.file, size: entry.body.length, md5: md5(entry.body), format: 'wav',
      }), 1500],
      ['size mismatch', ({ entry }) => ({
        ok: true, file: entry.file, size: entry.body.length + 1, md5: md5(entry.body), format: 'silk',
      }), 1500],
      ['digest mismatch', ({ entry }) => ({
        ok: true, file: entry.file, size: entry.body.length, md5: 'a'.repeat(32), format: 'silk',
      }), 1500],
      ['oversized answer', ({ entry }) => ({
        ok: true, file: entry.file, size: record.MAX_RECORD_BYTES + 1,
        md5: md5(entry.body), format: 'silk',
      }), 1403],
      ['missing file', ({ entry, records }) => ({
        ok: true, file: path.join(records, `${entry.token}.silk`),
        size: entry.body.length, md5: md5(entry.body), format: 'silk',
      }), 1500],
    ];
    for (const [name, get, retcode] of cases) {
      const ctx = setup({ get });
      try {
        ctx.put(token('a'), sample.silk);
        if (name === 'missing file') fs.unlinkSync(ctx.entries.get(token('a')).file);
        const response = await ctx.bot.action('get_record', { file: token('a') });
        assert.equal(response.retcode, retcode, `${name}: ${JSON.stringify(response)}`);
        assert.ok(!fs.existsSync(path.join(ctx.records, `${token('a')}.wav`)), name);
      } finally {
        ctx.cleanup();
      }
    }
  });

  await check('get_record refuses linked or non-regular cache names', async () => {
    const sample = await sine();
    const outside = path.join(os.tmpdir(), `oicq-record-outside-${process.pid}-${Date.now()}`);
    fs.writeFileSync(outside, 'outside');
    try {
      for (const kind of ['symlink', 'directory', 'hardlink']) {
        const ctx = setup();
        try {
          ctx.put(token('a'), sample.silk);
          const wav = path.join(ctx.records, `${token('a')}.wav`);
          if (kind === 'symlink') fs.symlinkSync(outside, wav);
          else if (kind === 'directory') fs.mkdirSync(wav);
          else fs.linkSync(outside, wav);
          const response = await ctx.bot.action('get_record', { file: token('a') });
          assert.equal(response.retcode, 1500, `${kind}: ${JSON.stringify(response)}`);
          assert.match(response.wording, /cache-refused/, kind);
        } finally {
          ctx.cleanup();
        }
      }
      assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  await check('a bogus existing WAV is replaced by a verified decode', async () => {
    const ctx = setup();
    try {
      const sample = await sine();
      ctx.put(token('a'), sample.silk);
      const wav = path.join(ctx.records, `${token('a')}.wav`);
      fs.writeFileSync(wav, Buffer.alloc(100, 0x41), { mode: 0o600 });
      const response = await ctx.bot.action('get_record', { file: token('a') });
      assert.equal(response.retcode, 0, JSON.stringify(response));
      const body = fs.readFileSync(wav);
      wavHeader(body);
      assert.deepEqual(body.subarray(44), sample.pcm);
    } finally {
      ctx.cleanup();
    }
  });

  await check('malformed SILK headers and frame lengths are refused', async () => {
    const header = Buffer.from('\x02#!SILK_V3', 'latin1');
    const frame = (length, payload = Buffer.alloc(length)) => {
      const prefix = Buffer.alloc(2);
      prefix.writeUInt16LE(length);
      return Buffer.concat([prefix, payload]);
    };
    const bodies = [
      ['no frames', header],
      ['missing marker', Buffer.concat([Buffer.from('#!SILK_V3', 'latin1'), frame(4)])],
      ['bad header', Buffer.concat([Buffer.from('OggS'), frame(10)])],
      ['zero length', Buffer.concat([header, frame(0)])],
      ['short payload', Buffer.concat([header, frame(5, Buffer.alloc(2))])],
      ['oversized frame', Buffer.concat([header, frame(1025)])],
      ['too many frames', Buffer.concat([header, ...Array.from({ length: 15001 }, () => frame(1))])],
      ['trailing bytes after terminator', Buffer.concat([header, frame(4), Buffer.from([0xff, 0xff]), Buffer.from([0])])],
    ];
    for (const [name, body] of bodies) {
      const ctx = setup();
      try {
        ctx.put(token('a'), body);
        const response = await ctx.bot.action('get_record', { file: token('a') });
        assert.equal(response.retcode, 1500, `${name}: ${JSON.stringify(response)}`);
        assert.match(response.wording, /invalid silk/, name);
        assert.ok(!fs.existsSync(path.join(ctx.records, `${token('a')}.wav`)), name);
      } finally {
        ctx.cleanup();
      }
    }
  });

  await check('bridge refusals keep their OneBot meaning', async () => {
    const cases = [
      [{ error: 'unknown-method' }, 1403],
      [{ error: 'rpc-timeout' }, 1500],
      [{ get: () => ({ ok: false, code: 'expired' }) }, 1404],
      [{ get: () => ({ ok: false, code: 'denied' }) }, 1403],
      [{ get: () => ({ ok: false, code: 'busy' }) }, 1406],
      [{ get: () => ({ ok: false, code: 'something-new' }) }, 1500],
    ];
    for (const [options, retcode] of cases) {
      const ctx = setup(options);
      try {
        ctx.put(token('a'), (await sine()).silk);
        const response = await ctx.bot.action('get_record', { file: token('a') });
        assert.equal(response.retcode, retcode, JSON.stringify(options));
      } finally {
        ctx.cleanup();
      }
    }
  });

  await check('a stuck decoder is terminated and the main thread stays free', async () => {
    const ctx = setup({
      config: {
        recordWorkerPath: path.join(FIXTURES, 'hang-worker.js'),
        recordDecodeTimeoutMs: 150,
      },
    });
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 10);
    try {
      ctx.put(token('a'), (await sine(0.1)).silk);
      const started = Date.now();
      const response = await ctx.bot.action('get_record', { file: token('a') });
      assert.equal(response.retcode, 1500, JSON.stringify(response));
      assert.match(response.wording, /timeout/);
      assert.ok(Date.now() - started < 5000);
      assert.ok(ticks > 0, 'the event loop kept running while the worker hung');
    } finally {
      clearInterval(ticker);
      ctx.cleanup();
    }
  });

  await check('a crashing decoder fails one request without killing the front-end', async () => {
    const ctx = setup({
      config: {
        recordWorkerPath: path.join(FIXTURES, 'crash-worker.js'),
        recordDecodeTimeoutMs: 2000,
      },
    });
    try {
      ctx.put(token('a'), (await sine(0.1)).silk);
      const response = await ctx.bot.action('get_record', { file: token('a') });
      assert.equal(response.retcode, 1500, JSON.stringify(response));
      assert.match(response.wording, /decode-failed/);
      // The OneBot object is still usable after the worker died.
      const bad = await ctx.bot.action('get_record', { file: 'orec_XYZ' });
      assert.equal(bad.retcode, 1404);
    } finally {
      ctx.cleanup();
    }
  });

  await check('the decoder pool caps concurrency, queue and time', async () => {
    const decoder = new SilkDecoder({
      workerPath: path.join(FIXTURES, 'slow-worker.js'),
      concurrency: 1,
      maxQueue: 1,
      timeoutMs: 2000,
    });
    try {
      const first = decoder.decode(Buffer.from([1]));
      const second = decoder.decode(Buffer.from([2]));
      const third = decoder.decode(Buffer.from([3])).then(
        () => ({ ok: true }), (error) => ({ code: error.code }),
      );
      const [a, b, c] = await Promise.all([first, second, third]);
      assert.equal(a.length, 960);
      assert.equal(b.length, 960);
      assert.equal(c.code, 'busy');
    } finally {
      decoder.close();
    }
  });

  await check('the WAV cache expires, stays under its cap and leaves SILK alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-record-cache-'));
    try {
      const cache = new RecordCache({ ttlMs: 1000, maxBytes: 150, cleanupIntervalMs: 0 });
      const now = Date.now();
      const make = (name, size, age) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, Buffer.alloc(size, 1), { mode: 0o600 });
        const when = new Date(now - age);
        fs.utimesSync(file, when, when);
        return file;
      };
      const expired = make(`${token('a')}.wav`, 50, 10_000);
      const older = make(`${token('b')}.wav`, 100, 500);
      const newer = make(`${token('c')}.wav`, 100, 100);
      const runtime = path.join(dir, `${token('d')}.silk`);
      fs.writeFileSync(runtime, 'runtime');
      const foreign = path.join(dir, 'notes.txt');
      fs.writeFileSync(foreign, 'keep');
      const linked = path.join(dir, `${token('e')}.wav`);
      fs.symlinkSync(runtime, linked);
      cache.cleanup(dir, true);
      assert.ok(!fs.existsSync(expired), 'expired entry');
      assert.ok(!fs.existsSync(older), 'oldest entry over the cap');
      assert.ok(fs.existsSync(newer), 'newest entry');
      assert.equal(fs.readFileSync(runtime, 'utf8'), 'runtime');
      assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep');
      assert.equal(fs.readlinkSync(linked), runtime);

      // A symlinked records directory is refused, for reading and for writing.
      const linkedDir = path.join(path.dirname(dir), `link-${path.basename(dir)}`);
      fs.symlinkSync(dir, linkedDir);
      try {
        const guarded = new RecordCache({ cleanupIntervalMs: 0 });
        const stale = path.join(dir, `${token('f')}.wav`);
        fs.writeFileSync(stale, Buffer.alloc(10));
        const old = new Date(now - 60_000);
        fs.utimesSync(stale, old, old);
        guarded.cleanup(linkedDir, true);
        assert.ok(fs.existsSync(stale), 'a linked directory is never traversed');
        assert.throws(() => guarded.store(linkedDir, token('f'), record.wavFromPcm(Buffer.alloc(960))),
          /records directory is not usable/);
      } finally {
        fs.rmSync(linkedDir, { force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
};
