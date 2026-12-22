'use strict';
// Harness for runtime/image-registry.js (P15): source containment, original
// validation, opaque tokens and the bounded cache.
//
//   node tests/image_registry_test.js

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createImageRegistry,
  registerMessageImages,
  TOKEN_PATTERN,
} = require(path.join(__dirname, '..', 'runtime', 'image-registry.js'));
const { createBotStore } = require(path.join(__dirname, '..', 'runtime', 'bot-store.js'));

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

const asyncChecks = [];
function checkAsync(name, fn) {
  asyncChecks.push([name, fn]);
}

// 1×1 PNG; trailing bytes make distinct files without changing the header.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function image(tag = '') {
  return Buffer.concat([PNG, Buffer.from(tag)]);
}

function md5(bytes) {
  return crypto.createHash('md5').update(bytes).digest('hex');
}

function pic(sourcePath, bytes, overrides = {}) {
  return {
    sourcePath,
    fileSize: bytes.length,
    md5HexStr: md5(bytes),
    picWidth: 1,
    picHeight: 1,
    // Deliberately shared by every fixture: resolution must never use it.
    fileName: 'same-name.png',
    ...overrides,
  };
}

function workspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-image-registry-'));
  const root = path.join(base, 'qq-media');
  const cache = path.join(base, 'shared', 'images');
  fs.mkdirSync(root, { recursive: true });
  return { base, root, cache };
}

function write(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function registry(space, options = {}) {
  return createImageRegistry({ roots: [space.root], cacheDir: space.cache, ...options });
}

function cleanup(space) {
  fs.rmSync(space.base, { recursive: true, force: true });
}

check('a registered original is copied under the cache, 0600 in a 0700 directory', () => {
  const space = workspace();
  try {
    const bytes = image('one');
    const source = write(path.join(space.root, 'a.png'), bytes);
    const reg = registry(space);
    const token = reg.register({ msgId: 'm1', index: 0, pic: pic(source, bytes) });
    assert.ok(TOKEN_PATTERN.test(token), token);
    assert.ok(!token.includes('same-name'), 'the token must not carry the file name');
    const first = reg.get(token);
    assert.strictEqual(first.ok, true, JSON.stringify(first));
    assert.ok(first.file.startsWith(space.cache + path.sep), first.file);
    assert.ok(!first.file.startsWith(space.root), first.file);
    assert.ok(fs.readFileSync(first.file).equals(bytes));
    assert.strictEqual(fs.statSync(first.file).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(space.cache).mode & 0o777, 0o700);
    const second = reg.get(token);
    assert.strictEqual(second.file, first.file, 'the cache hit is the same file');
    const summary = JSON.stringify(reg.summary());
    assert.ok(!summary.includes(space.root), 'summary leaked a source root');
    assert.ok(!summary.includes('same-name'), 'summary leaked a file name');
  } finally {
    cleanup(space);
  }
});

check('the token is stable for one message element and re-registration keeps the copy', () => {
  const space = workspace();
  try {
    const bytes = image('stable');
    const source = write(path.join(space.root, 's.png'), bytes);
    const reg = registry(space);
    const first = reg.register({ msgId: 'm', index: 0, pic: pic(source, bytes) });
    const file = reg.get(first).file;
    const again = reg.register({ msgId: 'm', index: 0, existing: first, pic: pic(source, bytes) });
    assert.strictEqual(again, first);
    assert.strictEqual(reg.get(again).file, file);
  } finally {
    cleanup(space);
  }
});

check('same file name, different bytes: distinct tokens and distinct files', () => {
  const space = workspace();
  try {
    const a = image('A');
    const b = image('B');
    const sourceA = write(path.join(space.root, 'x', 'a.png'), a);
    const sourceB = write(path.join(space.root, 'y', 'a.png'), b);
    const reg = registry(space);
    const tokenA = reg.register({ msgId: 'ma', index: 0, pic: pic(sourceA, a) });
    const tokenB = reg.register({ msgId: 'mb', index: 0, pic: pic(sourceB, b) });
    assert.notStrictEqual(tokenA, tokenB);
    assert.ok(fs.readFileSync(reg.get(tokenA).file).equals(a));
    assert.ok(fs.readFileSync(reg.get(tokenB).file).equals(b));
  } finally {
    cleanup(space);
  }
});

check('multi-image order is per element, not per name', () => {
  const space = workspace();
  try {
    const first = image('first');
    const second = image('second');
    const one = write(path.join(space.root, 'one.png'), first);
    const two = write(path.join(space.root, 'two.png'), second);
    const reg = registry(space);
    const tokens = [
      reg.register({ msgId: 'multi', index: 0, pic: pic(one, first) }),
      reg.register({ msgId: 'multi', index: 1, pic: pic(two, second) }),
    ];
    assert.notStrictEqual(tokens[0], tokens[1]);
    assert.ok(fs.readFileSync(reg.get(tokens[0]).file).equals(first));
    assert.ok(fs.readFileSync(reg.get(tokens[1]).file).equals(second));
  } finally {
    cleanup(space);
  }
});

check('missing source and unknown identifiers have distinct, path-free answers', () => {
  const space = workspace();
  try {
    const reg = registry(space);
    const token = reg.register({ msgId: 'm', index: 0, pic: { fileName: 'a.png' } });
    assert.deepStrictEqual(reg.get(token), { ok: false, code: 'not-downloaded', detail: 'no-source-path' });
    assert.deepStrictEqual(reg.get(`oicq-image-${'0'.repeat(32)}`),
      { ok: false, code: 'unknown', detail: 'unregistered-token' });
    assert.strictEqual(reg.get('/etc/passwd').code, 'invalid-token');
    assert.strictEqual(reg.get('oicq-image-../../etc/passwd').code, 'invalid-token');
    const off = createImageRegistry({ roots: [], cacheDir: space.cache });
    assert.deepStrictEqual(off.get(`oicq-image-${'1'.repeat(32)}`),
      { ok: false, code: 'disabled', detail: 'no-source-root' });
  } finally {
    cleanup(space);
  }
});

check('outside roots, traversal and escaping symlinks are denied', () => {
  const space = workspace();
  try {
    const bytes = image('outside');
    const outside = write(path.join(space.base, 'outside.png'), bytes);
    const reg = registry(space);
    const direct = reg.register({ msgId: 'm1', index: 0, pic: pic(outside, bytes) });
    assert.strictEqual(reg.get(direct).code, 'denied');
    const traversal = reg.register({
      msgId: 'm2', index: 0, pic: pic(path.join(space.root, '..', 'outside.png'), bytes),
    });
    assert.strictEqual(reg.get(traversal).code, 'denied');
    const link = path.join(space.root, 'escape.png');
    fs.symlinkSync(outside, link);
    const escaped = reg.register({ msgId: 'm3', index: 0, pic: pic(link, bytes) });
    assert.strictEqual(reg.get(escaped).code, 'denied');
    // A link that stays inside the root is not an escape.
    const inside = write(path.join(space.root, 'real.png'), bytes);
    const insideLink = path.join(space.root, 'inside.png');
    fs.symlinkSync(inside, insideLink);
    const kept = reg.register({ msgId: 'm4', index: 0, pic: pic(insideLink, bytes) });
    assert.strictEqual(reg.get(kept).ok, true);
  } finally {
    cleanup(space);
  }
});

check('metadata mismatch is rejected instead of serving a thumbnail', () => {
  const space = workspace();
  try {
    const bytes = image('meta');
    const source = write(path.join(space.root, 'm.png'), bytes);
    const reg = registry(space);
    const cases = [
      [pic(source, bytes, { fileSize: bytes.length + 1 }), 'size'],
      [pic(source, bytes, { md5HexStr: 'f'.repeat(32) }), 'md5'],
      [pic(source, bytes, { picWidth: 2, picHeight: 2 }), 'dimensions'],
      [pic(source, bytes, { picWidth: 10, picHeight: 10, thumbWidth: 1, thumbHeight: 1, original: false }),
        'thumbnail-dimensions'],
    ];
    for (const [index, [value, detail]] of cases.entries()) {
      const token = reg.register({ msgId: `meta${index}`, index: 0, pic: value });
      assert.deepStrictEqual(reg.get(token), { ok: false, code: 'metadata-mismatch', detail });
    }
    assert.ok(!fs.existsSync(space.cache) || fs.readdirSync(space.cache).length === 0,
      'nothing may be cached for a rejected original');
  } finally {
    cleanup(space);
  }
});

check('oversized and non-image files are refused', () => {
  const space = workspace();
  try {
    const big = image('x'.repeat(2000));
    const bigSource = write(path.join(space.root, 'big.png'), big);
    const reg = registry(space, { maxBytes: 1024 });
    assert.strictEqual(reg.get(reg.register({ msgId: 'big', index: 0, pic: pic(bigSource, big) })).code,
      'too-large');
    const text = Buffer.from('this is not an image at all');
    const textSource = write(path.join(space.root, 'text.png'), text);
    assert.strictEqual(reg.get(reg.register({ msgId: 'text', index: 0, pic: pic(textSource, text) })).code,
      'unsupported-format');
  } finally {
    cleanup(space);
  }
});

check('an unreadable file is permission-denied, never a silent success', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    // root ignores the mode bits; the branch is still exercised by the code path
    // on a normal user account.
    return;
  }
  const space = workspace();
  try {
    const bytes = image('secret');
    const source = write(path.join(space.root, 'locked.png'), bytes);
    fs.chmodSync(source, 0o000);
    const reg = registry(space);
    const token = reg.register({ msgId: 'locked', index: 0, pic: pic(source, bytes) });
    assert.strictEqual(reg.get(token).code, 'permission-denied');
  } finally {
    cleanup(space);
  }
});

check('entry, byte and time limits all expire old images and remove their files', () => {
  const space = workspace();
  try {
    const a = image('a'.repeat(600));
    const b = image('b'.repeat(600));
    const sourceA = write(path.join(space.root, 'a.png'), a);
    const sourceB = write(path.join(space.root, 'b.png'), b);
    const byCount = registry(space, { maxEntries: 1 });
    const tokenA = byCount.register({ msgId: 'a', index: 0, pic: pic(sourceA, a) });
    const fileA = byCount.get(tokenA).file;
    const tokenB = byCount.register({ msgId: 'b', index: 0, pic: pic(sourceB, b) });
    byCount.get(tokenB);
    assert.strictEqual(byCount.get(tokenA).code, 'expired');
    assert.ok(!fs.existsSync(fileA), 'evicted file must be removed');

    const byBytes = registry(space, { maxBytes: 1024, maxTotalBytes: 1024 });
    const tokenC = byBytes.register({ msgId: 'a', index: 0, pic: pic(sourceA, a) });
    const fileC = byBytes.get(tokenC).file;
    const tokenD = byBytes.register({ msgId: 'b', index: 0, pic: pic(sourceB, b) });
    byBytes.get(tokenD);
    assert.strictEqual(byBytes.get(tokenC).code, 'expired');
    assert.ok(!fs.existsSync(fileC));

    let clock = 1000;
    const byTime = registry(space, { ttlMs: 100, now: () => clock });
    const tokenE = byTime.register({ msgId: 'a', index: 0, pic: pic(sourceA, a) });
    const fileE = byTime.get(tokenE).file;
    clock += 101;
    assert.deepStrictEqual(byTime.get(tokenE), { ok: false, code: 'expired', detail: 'ttl' });
    assert.ok(!fs.existsSync(fileE));
  } finally {
    cleanup(space);
  }
});

check('the message store persists the token but never the QQ source path', () => {
  const space = workspace();
  try {
    const bytes = image('store');
    const source = write(path.join(space.root, 'store.png'), bytes);
    const reg = registry(space);
    const store = createBotStore();
    const record = {
      msgId: '7000000000000000200',
      msgSeq: '10',
      chatType: 1,
      peerUid: 'u_PEER',
      senderUid: 'u_SENDER',
      senderUin: '10002',
      msgTime: '1796282000',
      elements: [{ elementType: 2, picElement: pic(source, bytes) }],
    };
    store.ingest([record], 'recv');
    const message = store.get(record.msgId);
    assert.strictEqual(registerMessageImages(reg, message, record.elements), 1);
    const token = message.elems[0].imageId;
    assert.ok(TOKEN_PATTERN.test(token));
    const document = JSON.stringify(store.snapshot());
    assert.ok(!document.includes(space.root), 'the store leaked the QQ root');
    assert.ok(!document.includes('sourcePath'), 'the store leaked the source field');
    assert.ok(document.includes(token), 'the token must survive persistence');
    const clone = createBotStore();
    clone.restore(JSON.parse(document));
    assert.strictEqual(clone.get(record.msgId).elems[0].imageId, token);
    // A fresh registry after a restart has no source; the persisted token must
    // fail instead of resolving to anything.
    const restarted = registry(space);
    assert.strictEqual(restarted.get(token).ok, false);
  } finally {
    cleanup(space);
  }
});

check('registerMessageImages links image elements by index and leaves text alone', () => {
  const space = workspace();
  try {
    const a = image('a');
    const b = image('b');
    const sourceA = write(path.join(space.root, 'a.png'), a);
    const sourceB = write(path.join(space.root, 'b.png'), b);
    const reg = registry(space);
    const message = { msgId: 'm', elems: [{ type: 'text', text: 'x' }, { type: 'image' }, { type: 'image' }] };
    const elements = [
      { elementType: 1 },
      { elementType: 2, picElement: pic(sourceA, a) },
      { elementType: 2, picElement: pic(sourceB, b) },
    ];
    assert.strictEqual(registerMessageImages(reg, message, elements), 2);
    assert.strictEqual(message.elems[0].imageId, undefined);
    assert.notStrictEqual(message.elems[1].imageId, message.elems[2].imageId);
    assert.ok(fs.readFileSync(reg.get(message.elems[1].imageId).file).equals(a));
    assert.ok(fs.readFileSync(reg.get(message.elems[2].imageId).file).equals(b));
  } finally {
    cleanup(space);
  }
});

check('a fresh registry clears cache files left by a previous process', () => {
  const space = workspace();
  try {
    const bytes = image('old');
    const source = write(path.join(space.root, 'old.png'), bytes);
    const first = registry(space);
    const token = first.register({ msgId: 'old', index: 0, pic: pic(source, bytes) });
    const file = first.get(token).file;
    const unrelated = path.join(space.cache, 'operator-note.txt');
    fs.writeFileSync(unrelated, 'keep');
    const second = registry(space);
    assert.ok(!fs.existsSync(file), 'an unservable cache file must not accumulate');
    assert.ok(fs.existsSync(unrelated), 'only registry-owned names are touched');
    assert.strictEqual(second.get(token).ok, false);
  } finally {
    cleanup(space);
  }
});

checkAsync('a missing inbound original is downloaded once, validated and then cached', async () => {
  const space = workspace();
  try {
    const bytes = image('downloaded');
    const source = path.join(space.root, 'nested', 'new.png');
    const calls = [];
    const reg = registry(space, {
      downloadTimeoutMs: 3000,
      downloadPollMs: 10,
      download: async (request) => {
        calls.push(request);
        fs.mkdirSync(path.dirname(source), { recursive: true });
        // First write is short on purpose: the wait must re-read, not trust
        // the kernel answer or the first sighting of the file.
        fs.writeFileSync(source, bytes.subarray(0, 10));
        setTimeout(() => fs.writeFileSync(source, bytes), 20);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: 'm-download', index: 0, pic: pic(source, bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-1', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    // The synchronous interface keeps its old answer.
    assert.deepStrictEqual(reg.get(token), { ok: false, code: 'missing', detail: 'source-gone' });
    const result = await reg.resolve(token);
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.ok(fs.readFileSync(result.file).equals(bytes));
    assert.deepStrictEqual(calls, [{
      msgId: 'm-download',
      chatType: 1,
      peerUid: 'u_PEER',
      elementId: 'e-1',
      fileModelId: '0',
      thumbSize: 0,
      downloadType: 1,
      downSourceType: 0,
      downloadSourceType: 0,
      triggerType: 1,
      filePath: '',
    }]);
    assert.strictEqual((await reg.resolve(token)).file, result.file, 'a ready entry is a cache hit');
    assert.strictEqual(calls.length, 1);
  } finally {
    cleanup(space);
  }
});

checkAsync('a safe numeric elementId is sent as its decimal string', async () => {
  const space = workspace();
  try {
    const bytes = image('numeric');
    const source = path.join(space.root, 'numeric.png');
    const calls = [];
    const reg = registry(space, {
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async (request) => {
        calls.push(request);
        fs.writeFileSync(source, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: 'm-numeric', index: 0, pic: pic(source, bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 1234567890123,
      senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    assert.strictEqual((await reg.resolve(token)).ok, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].elementId, '1234567890123');
    // Unsafe numbers cannot be represented exactly and are refused.
    const unsafe = reg.register({
      msgId: 'm-unsafe', index: 0, pic: pic(path.join(space.root, 'unsafe.png'), bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: Number.MAX_SAFE_INTEGER + 2,
      senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    assert.strictEqual((await reg.resolve(unsafe)).code, 'missing');
    assert.strictEqual(calls.length, 1);
  } finally {
    cleanup(space);
  }
});

checkAsync('an evicted entry is not written to the cache when its download finishes', async () => {
  const space = workspace();
  try {
    const bytes = image('evicted');
    const source = path.join(space.root, 'evicted.png');
    let release = null;
    const reg = registry(space, {
      maxEntries: 1,
      downloadTimeoutMs: 2000,
      downloadPollMs: 10,
      download: async () => {
        await new Promise((resolve) => {
          release = resolve;
        });
        fs.writeFileSync(source, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: 'm-evict', index: 0, pic: pic(source, bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-evict',
      senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    const task = reg.resolve(token);
    // Pending siblings push the metadata limit; the oldest pending entry is
    // the one currently downloading, so it is evicted mid-flight.
    for (let i = 1; i <= 4; i += 1) {
      reg.register({
        msgId: `m-fill-${i}`,
        index: 0,
        pic: { sourcePath: path.join(space.root, `fill-${i}.png`) },
        chatType: 1,
        peerUid: 'u_PEER',
        elementId: `e-fill-${i}`,
        senderUid: 'u_PEER',
        selfUid: 'u_SELF',
      });
    }
    release();
    assert.deepStrictEqual(await task, { ok: false, code: 'expired', detail: 'evicted' });
    assert.ok(!fs.existsSync(space.cache)
      || !fs.readdirSync(space.cache).some((name) => name.startsWith(token)),
    'no copy may be written for an evicted entry');
  } finally {
    cleanup(space);
  }
});

checkAsync('download is refused for unknown tokens, non-inbound entries and outside paths', async () => {
  const space = workspace();
  try {
    const bytes = image('refused');
    const calls = [];
    const reg = registry(space, {
      downloadTimeoutMs: 200,
      downloadPollMs: 10,
      download: async (request) => {
        calls.push(request);
        return { promiseStatue: 'full' };
      },
    });
    // Unknown / forged identifier.
    const forged = await reg.resolve(`oicq-image-${'0'.repeat(32)}`);
    assert.deepStrictEqual(forged, { ok: false, code: 'unknown', detail: 'unregistered-token' });
    // Registered, but not an inbound message.
    const outbound = reg.register({
      msgId: 'm-out', index: 0, pic: pic(path.join(space.root, 'out.png'), bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-out', senderUid: 'u_SELF', selfUid: 'u_SELF',
    });
    assert.strictEqual((await reg.resolve(outbound)).code, 'missing');
    // Registered inbound, but the source is outside every configured root.
    const outside = reg.register({
      msgId: 'm-outside', index: 0, pic: pic(path.join(space.base, 'outside.png'), bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-outside', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    assert.strictEqual((await reg.resolve(outside)).code, 'missing');
    // A missing file under an in-root symlink that points outside is refused
    // as well: the existing ancestor is resolved before any request is built.
    const escape = path.join(space.root, 'escape');
    fs.symlinkSync(space.base, escape);
    const viaLink = reg.register({
      msgId: 'm-link', index: 0, pic: pic(path.join(escape, 'new.png'), bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-link', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    assert.strictEqual((await reg.resolve(viaLink)).code, 'missing');
    // Registered inbound without a source path: nothing to verify, no call.
    const noSource = reg.register({
      msgId: 'm-nosource', index: 0, pic: { fileName: 'a.png' },
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-none', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    assert.deepStrictEqual(await reg.resolve(noSource),
      { ok: false, code: 'not-downloaded', detail: 'no-source-path' });
    // Inbound but without a usable element id: an empty id is never sent.
    const noElement = reg.register({
      msgId: 'm-noelement', index: 0, pic: pic(path.join(space.root, 'noelement.png'), bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: '', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    assert.strictEqual((await reg.resolve(noElement)).code, 'missing');
    assert.deepStrictEqual(calls, [], 'no request may be built from these entries');
  } finally {
    cleanup(space);
  }
});

checkAsync('direction comes from sender vs self, never sendType', async () => {
  const space = workspace();
  try {
    const bytes = image('direction');
    const source = path.join(space.root, 'direction.png');
    let calls = 0;
    const reg = registry(space, {
      downloadTimeoutMs: 100,
      downloadPollMs: 10,
      download: async () => {
        calls += 1;
        fs.writeFileSync(source, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const link = (msgId, sendType, seq, senderUid, selfUid = 'u_SELF', file = source) => {
      const store = createBotStore();
      const record = {
        msgId,
        msgSeq: seq,
        chatType: 1,
        sendType,
        peerUid: 'u_PEER',
        senderUid,
        msgTime: seq,
        elements: [{ elementType: 2, elementId: `e-${seq}`, picElement: pic(file, bytes) }],
      };
      store.ingest([record], 'recv');
      const message = store.get(msgId);
      registerMessageImages(reg, message, record.elements, selfUid);
      return message.elems[0].imageId;
    };
    // Real traffic: this account's own message can carry sendType 2 ...
    const sent = link('7000000000000000301', 2, '301', 'u_SELF');
    assert.strictEqual((await reg.resolve(sent)).code, 'missing');
    assert.strictEqual(calls, 0, 'an outgoing image is not downloaded');
    // ... while a peer's inbound image carries 0. Identity decides.
    const received = link('7000000000000000302', 0, '302', 'u_PEER');
    assert.strictEqual((await reg.resolve(received)).ok, true);
    assert.strictEqual(calls, 1);
    // Unknown self identity is not inbound even with a peer sender.
    const unknown = link('7000000000000000303', 0, '303', 'u_PEER', null,
      path.join(space.root, 'unknown-self.png'));
    assert.strictEqual((await reg.resolve(unknown)).code, 'missing');
    assert.strictEqual(calls, 1, 'unknown self never downloads');
  } finally {
    cleanup(space);
  }
});

checkAsync('concurrent requests for the same image share one download', async () => {
  const space = workspace();
  try {
    const bytes = image('merged');
    const source = path.join(space.root, 'merged.png');
    let calls = 0;
    let release = null;
    const reg = registry(space, {
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async () => {
        calls += 1;
        await new Promise((resolve) => {
          release = resolve;
        });
        fs.writeFileSync(source, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: 'm-merge', index: 0, pic: pic(source, bytes),
      chatType: 2, peerUid: '200001', elementId: 'e-merge', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    const first = reg.resolve(token);
    const second = reg.resolve(token);
    assert.strictEqual(first, second, 'the second caller joins the running task');
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.strictEqual(a.ok, true, JSON.stringify(a));
    assert.strictEqual(b.file, a.file);
    assert.strictEqual(calls, 1);
  } finally {
    cleanup(space);
  }
});

checkAsync('a timeout is retryable and the next request can succeed', async () => {
  const space = workspace();
  try {
    const bytes = image('retry');
    const source = path.join(space.root, 'retry.png');
    let calls = 0;
    const reg = registry(space, {
      downloadTimeoutMs: 60,
      downloadPollMs: 10,
      download: async () => {
        calls += 1;
        if (calls > 1) fs.writeFileSync(source, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: 'm-retry', index: 0, pic: pic(source, bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-retry', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    const first = await reg.resolve(token);
    assert.deepStrictEqual(first, { ok: false, code: 'timeout', detail: 'not-written' });
    const second = await reg.resolve(token);
    assert.strictEqual(second.ok, true, JSON.stringify(second));
    assert.ok(fs.readFileSync(second.file).equals(bytes));
    assert.strictEqual(calls, 2);
  } finally {
    cleanup(space);
  }
});

checkAsync('a download call that never answers still returns within the budget', async () => {
  const space = workspace();
  try {
    const bytes = image('hang');
    const source = path.join(space.root, 'hang.png');
    const reg = registry(space, {
      downloadTimeoutMs: 40,
      downloadPollMs: 10,
      download: () => new Promise(() => {}),
    });
    const token = reg.register({
      msgId: 'm-hang', index: 0, pic: pic(source, bytes),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-hang', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    const started = Date.now();
    const result = await reg.resolve(token);
    assert.deepStrictEqual(result, { ok: false, code: 'timeout', detail: 'download-call' });
    assert.ok(Date.now() - started < 1000, 'the wait must be bounded');
  } finally {
    cleanup(space);
  }
});

checkAsync('a downloaded thumbnail is rejected, never cached or served', async () => {
  const space = workspace();
  try {
    const original = image('original');
    const thumbnail = image('thumb');
    const source = path.join(space.root, 'thumb.png');
    const reg = registry(space, {
      downloadTimeoutMs: 60,
      downloadPollMs: 10,
      download: async () => {
        fs.writeFileSync(source, thumbnail);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: 'm-thumb', index: 0, pic: pic(source, original),
      chatType: 1, peerUid: 'u_PEER', elementId: 'e-thumb', senderUid: 'u_PEER', selfUid: 'u_SELF',
    });
    const result = await reg.resolve(token);
    assert.deepStrictEqual(result, { ok: false, code: 'metadata-mismatch', detail: 'size' });
    assert.ok(!fs.existsSync(space.cache) || fs.readdirSync(space.cache).length === 0,
      'nothing may be cached for a rejected original');
  } finally {
    cleanup(space);
  }
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await fn();
      checks.push(`ok   ${name}`);
    } catch (error) {
      checks.push(`FAIL ${name}: ${error.message}`);
      process.exitCode = 1;
    }
  }
  for (const line of checks) console.log(line);
  console.log(`image registry: ${checks.filter((line) => line.startsWith('ok')).length}/${checks.length} ok`);
})();
