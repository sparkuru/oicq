'use strict';
// Harness for runtime/record-registry.js (P19-B): inbound-only voice
// registration, exact size/MD5/SILK verification, opaque tokens, root
// containment and the bounded cache.
//
//   node tests/record_registry_test.js

const assert = require('assert');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createRecordRegistry,
  registerMessageRecords,
  isSilk,
  MAX_BYTES,
  TOKEN_PATTERN,
} = require(path.join(__dirname, '..', 'runtime', 'record-registry.js'));
const { normalizeMessage } = require(path.join(__dirname, '..', 'runtime', 'message.js'));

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

function md5(bytes) {
  return crypto.createHash('md5').update(bytes).digest('hex');
}

// Real SILK v3 payload: 0x02 then the magic. QQ names it .amr; the bytes win.
function silkBytes(tag = '') {
  return Buffer.concat([
    Buffer.from([0x02]),
    Buffer.from('#!SILK_V3', 'latin1'),
    Buffer.from(tag),
  ]);
}

function pttElement(source, bytes, overrides = {}) {
  return {
    filePath: source,
    fileSize: String(bytes.length),
    md5HexStr: md5(bytes),
    duration: 3,
    fileUuid: 'uuid-ptt',
    fileName: 'voice.amr',
    elementId: 'ptt-1',
    ...overrides,
  };
}

function workspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-record-registry-'));
  const root = path.join(base, 'qq', 'nt_data', 'Ptt');
  // Same layout main.js uses: <image cache>/records.
  const cache = path.join(base, 'shared', 'images', 'records');
  fs.mkdirSync(root, { recursive: true });
  return { base, root, cache };
}

function registry(space, options = {}) {
  return createRecordRegistry({
    roots: [space.root],
    cacheDir: space.cache,
    downloadTimeoutMs: 2000,
    downloadPollMs: 10,
    ...options,
  });
}

function cleanup(space) {
  fs.rmSync(space.base, { recursive: true, force: true });
}

function inbound(reg, source, bytes, overrides = {}) {
  return reg.register({
    msgId: '7000000000000000401',
    index: 0,
    pttElement: pttElement(source, bytes),
    chatType: 1,
    peerUid: 'u_PEER',
    elementId: 'e-1',
    senderUid: 'u_PEER',
    selfUid: 'u_SELF',
    ...overrides,
  });
}

check('SILK is decided by the bytes, never the .amr name', () => {
  assert.strictEqual(isSilk(silkBytes()), true);
  assert.strictEqual(isSilk(Buffer.from('#!SILK_V3', 'latin1')), false, 'missing 0x02 prefix');
  assert.strictEqual(isSilk(Buffer.from([0x02, ...Buffer.from('#!SILK_V4')])), false);
  assert.strictEqual(isSilk(Buffer.from('AMR-WB')), false);
});

check('only a known non-self inbound voice with a rooted path is registered', () => {
  const space = workspace();
  try {
    const bytes = silkBytes('register');
    const source = path.join(space.root, 'voice.amr');
    fs.writeFileSync(source, bytes);
    const reg = registry(space);
    assert.strictEqual(inbound(reg, source, bytes, { senderUid: 'u_SELF' }), null, 'self');
    assert.strictEqual(inbound(reg, source, bytes, { selfUid: null }), null, 'unknown self');
    assert.strictEqual(inbound(reg, source, bytes, { senderUid: null }), null, 'unknown sender');
    assert.strictEqual(inbound(reg, source, bytes, { chatType: 3 }), null, 'bad chat type');
    assert.strictEqual(inbound(reg, path.join(space.base, 'outside.amr'), bytes), null, 'outside root');
    assert.strictEqual(inbound(reg, 'relative/voice.amr', bytes), null, 'relative path');
    assert.strictEqual(inbound(reg, source, bytes, { pttElement: pttElement(source, bytes, { md5HexStr: 'x' }) }), null);
    assert.strictEqual(inbound(reg, source, bytes, { pttElement: pttElement(source, bytes, { fileSize: '0' }) }), null);
    assert.strictEqual(inbound(reg, source, bytes, {
      pttElement: pttElement(source, bytes, { fileSize: String(MAX_BYTES + 1) }),
    }), null, 'over the hard cap');
    assert.strictEqual(inbound(reg, source, bytes, { msgId: null }), null);
    const token = inbound(reg, source, bytes);
    assert.ok(TOKEN_PATTERN.test(token), token);
    assert.ok(!token.includes('voice'), 'the token must not carry a name');
  } finally {
    cleanup(space);
  }
});

checkAsync('a rooted voice is copied, verified and served as SILK', async () => {
  const space = workspace();
  try {
    const bytes = silkBytes('success');
    const source = path.join(space.root, '2026', 'voice.amr');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, bytes);
    const reg = registry(space);
    const token = inbound(reg, source, bytes);
    const answer = await reg.resolve(token);
    assert.deepStrictEqual(answer, {
      ok: true,
      file: path.join(space.cache, `${token}.silk`),
      size: bytes.length,
      md5: md5(bytes),
      format: 'silk',
    });
    assert.ok(fs.readFileSync(answer.file).equals(bytes));
    assert.strictEqual(fs.statSync(answer.file).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(space.cache).mode & 0o777, 0o700);
    for (const secret of [source, 'voice.amr', 'uuid-ptt', 'ptt-1']) {
      assert.ok(!JSON.stringify(answer).includes(secret), `answer leaked ${secret}`);
    }
    // A second get is a cache hit and keeps the same answer.
    assert.deepStrictEqual(reg.get(token), answer);
  } finally {
    cleanup(space);
  }
});

checkAsync('a missing voice is downloaded through the registered request only', async () => {
  const space = workspace();
  try {
    const bytes = silkBytes('download');
    const source = path.join(space.root, 'missing.amr');
    const calls = [];
    const reg = registry(space, {
      download: async (request) => {
        calls.push(request);
        fs.mkdirSync(path.dirname(request.filePath || path.dirname(source)), { recursive: true });
        fs.writeFileSync(source, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, source, bytes);
    assert.deepStrictEqual(reg.get(token), { ok: false, code: 'missing' });
    const answer = await reg.resolve(token);
    assert.strictEqual(answer.ok, true);
    assert.strictEqual(answer.format, 'silk');
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0], {
      msgId: '7000000000000000401',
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
    });
    assert.ok(!JSON.stringify(calls[0]).includes(source), 'the request must not carry a QQ path');
  } finally {
    cleanup(space);
  }
});

checkAsync('no download for self, an unknown token, or a path outside the root', async () => {
  const space = workspace();
  try {
    let calls = 0;
    const reg = registry(space, {
      download: async () => {
        calls += 1;
        return { promiseStatue: 'full' };
      },
    });
    const bytes = silkBytes('nodownload');
    const source = path.join(space.root, 'absent.amr');
    assert.strictEqual(inbound(reg, source, bytes, { senderUid: 'u_SELF' }), null);
    assert.deepStrictEqual(await reg.resolve(`orec_${'a'.repeat(32)}`), { ok: false, code: 'unknown' });
    assert.deepStrictEqual(await reg.resolve('/etc/passwd'), { ok: false, code: 'invalid-token' });
    // Registered with a usable path but no element id: nothing to request.
    const token = inbound(reg, source, bytes, { elementId: null });
    assert.deepStrictEqual(await reg.resolve(token), { ok: false, code: 'missing' });
    assert.strictEqual(calls, 0);
  } finally {
    cleanup(space);
  }
});

checkAsync('size, digest and header mismatches are rejected, never served', async () => {
  const space = workspace();
  try {
    const bytes = silkBytes('mismatch');
    const reg = registry(space);
    const notSilk = Buffer.from('not a silk file');
    const cases = [
      ['md5', Buffer.concat([bytes, Buffer.from('x')]), pttElement('SRC', Buffer.concat([bytes, Buffer.from('x')]), { md5HexStr: md5(bytes) })],
      ['size', bytes, pttElement('SRC', bytes, { fileSize: String(bytes.length + 1) })],
      ['header', notSilk, pttElement('SRC', notSilk)],
    ];
    let seq = 0;
    for (const [label, written, metadata] of cases) {
      const source = path.join(space.root, `${label}.amr`);
      fs.writeFileSync(source, written);
      const token = inbound(reg, source, bytes, {
        msgId: `70000000000000005${seq++}`,
        pttElement: { ...metadata, filePath: source },
      });
      assert.ok(token, label);
      const answer = await reg.resolve(token);
      assert.strictEqual(answer.ok, false, label);
      assert.ok(['metadata-mismatch', 'unsupported-format'].includes(answer.code), `${label}: ${answer.code}`);
      assert.ok(!fs.existsSync(path.join(space.cache, `${token}.silk`)), `${label} left a cache file`);
    }
  } finally {
    cleanup(space);
  }
});

checkAsync('symlinks, directory escapes and FIFOs are refused', async () => {
  const space = workspace();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-record-outside-'));
  try {
    const bytes = silkBytes('links');
    const target = path.join(outside, 'outside.amr');
    fs.writeFileSync(target, bytes);
    const reg = registry(space);

    const link = path.join(space.root, 'link.amr');
    fs.symlinkSync(target, link);
    const linkToken = inbound(reg, link, bytes);
    assert.ok(linkToken);
    assert.deepStrictEqual(await reg.resolve(linkToken), { ok: false, code: 'denied' });

    // A symlinked directory inside the root must not widen it either.
    const dir = path.join(space.root, 'escape');
    fs.symlinkSync(outside, dir);
    const through = path.join(dir, 'outside.amr');
    const throughToken = inbound(reg, through, bytes);
    assert.ok(throughToken);
    assert.deepStrictEqual(await reg.resolve(throughToken), { ok: false, code: 'denied' });

    // A traversal segment is resolved lexically and refused at registration.
    assert.strictEqual(inbound(reg, path.join(space.root, '..', '..', 'outside.amr'), bytes), null);

    // FIFO: opening must not block; it is not a regular file.
    const fifo = path.join(space.root, 'fifo.amr');
    try {
      execFileSync('mkfifo', [fifo]);
      const fifoToken = inbound(reg, fifo, bytes);
      assert.ok(fifoToken);
      assert.deepStrictEqual(await reg.resolve(fifoToken), { ok: false, code: 'invalid' });
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
      // No mkfifo on this host: the check is skipped, not failed.
    }
  } finally {
    cleanup(space);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

checkAsync('a tampered cache file is evicted instead of served', async () => {
  const space = workspace();
  try {
    const bytes = silkBytes('tamper');
    const source = path.join(space.root, 'tamper.amr');
    fs.writeFileSync(source, bytes);
    const reg = registry(space);
    const token = inbound(reg, source, bytes);
    const answer = await reg.resolve(token);
    assert.strictEqual(answer.ok, true);
    fs.writeFileSync(answer.file, silkBytes('other'));
    assert.deepStrictEqual(reg.get(token), { ok: false, code: 'expired' });
    assert.ok(!fs.existsSync(answer.file), 'the bad copy is removed');
  } finally {
    cleanup(space);
  }
});

check('restart cleanup removes only this registry\'s names', () => {
  const space = workspace();
  try {
    fs.mkdirSync(space.cache, { recursive: true });
    const stale = path.join(space.cache, `orec_${'a'.repeat(32)}.silk`);
    const temp = path.join(space.cache, `.orec_${'b'.repeat(32)}.1.2.part`);
    const foreign = path.join(space.cache, 'keep.txt');
    for (const file of [stale, temp, foreign]) fs.writeFileSync(file, 'x');
    registry(space);
    assert.ok(!fs.existsSync(stale));
    assert.ok(!fs.existsSync(temp));
    assert.ok(fs.existsSync(foreign), 'a foreign file is never touched');
  } finally {
    cleanup(space);
  }
});

checkAsync('TTL and entry limits evict old copies', async () => {
  const space = workspace();
  try {
    let clock = 1000;
    const bytes = silkBytes('ttl');
    const reg = registry(space, { ttlMs: 100, maxEntries: 1, now: () => clock });
    const first = path.join(space.root, 'one.amr');
    const second = path.join(space.root, 'two.amr');
    fs.writeFileSync(first, bytes);
    fs.writeFileSync(second, bytes);
    const one = inbound(reg, first, bytes, { msgId: '7000000000000000601' });
    assert.strictEqual((await reg.resolve(one)).ok, true);
    clock += 200;
    assert.deepStrictEqual(reg.get(one), { ok: false, code: 'expired' });

    const two = inbound(reg, second, bytes, { msgId: '7000000000000000602' });
    assert.strictEqual((await reg.resolve(two)).ok, true);
    const three = inbound(reg, second, bytes, { msgId: '7000000000000000603' });
    assert.strictEqual((await reg.resolve(three)).ok, true);
    assert.deepStrictEqual(reg.get(two), { ok: false, code: 'expired' });
  } finally {
    cleanup(space);
  }
});

check('an existing token is reused only for its own message position', () => {
  const space = workspace();
  try {
    const bytes = silkBytes('existing');
    const source = path.join(space.root, 'existing.amr');
    fs.writeFileSync(source, bytes);
    const reg = registry(space);
    const token = inbound(reg, source, bytes);
    assert.strictEqual(inbound(reg, source, bytes, { existing: token }), token);
    const other = inbound(reg, source, bytes, {
      existing: token, msgId: '7000000000000000999',
    });
    assert.notStrictEqual(other, token);
  } finally {
    cleanup(space);
  }
});

check('registerMessageRecords links only audio elements of a real inbound message', () => {
  const space = workspace();
  try {
    const bytes = silkBytes('message');
    const source = path.join(space.root, 'message.amr');
    fs.writeFileSync(source, bytes);
    const reg = registry(space);
    const record = {
      msgId: '7000000000000000701',
      chatType: 1,
      peerUid: 'u_PEER',
      senderUid: 'u_PEER',
      elements: [
        { elementType: 1, textElement: { content: 'hi', atType: 0 } },
        { elementType: 4, elementId: 'outer-4', pttElement: pttElement(source, bytes) },
      ],
    };
    const message = normalizeMessage(record);
    assert.strictEqual(registerMessageRecords(reg, message, record.elements, 'u_SELF'), 1);
    assert.ok(TOKEN_PATTERN.test(message.elems[1].recordId));
    assert.strictEqual(message.elems[0].recordId, undefined);

    const selfMessage = normalizeMessage({ ...record, senderUid: 'u_SELF' });
    assert.strictEqual(registerMessageRecords(reg, selfMessage, record.elements, 'u_SELF'), 0);
    assert.strictEqual(selfMessage.elems[1].recordId, undefined);
  } finally {
    cleanup(space);
  }
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      await fn();
      checks.push(`ok   ${name}`);
    } catch (error) {
      checks.push(`FAIL ${name}: ${error.message}`);
      process.exitCode = 1;
    }
  }
  console.log(checks.join('\n'));
})();
