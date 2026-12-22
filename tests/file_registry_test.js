'use strict';
// Harness for runtime/file-registry.js (P17-C): inbound-only registration,
// exact size/MD5 verification, opaque tokens and the bounded cache.
//
//   node tests/file_registry_test.js

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createFileRegistry,
  registerMessageFiles,
  MAX_BYTES,
  PARTIAL_COVER_BYTES,
  TOKEN_PATTERN,
} = require(path.join(__dirname, '..', 'runtime', 'file-registry.js'));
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

function md5(bytes) {
  return crypto.createHash('md5').update(bytes).digest('hex');
}

function fileBytes(tag = '') {
  return Buffer.concat([Buffer.from('P17-C ordinary file '), Buffer.from(tag)]);
}

// The shape a real inbound file element has: metadata complete, filePath empty.
function fileElement(bytes, overrides = {}) {
  return {
    fileName: 'report 报告.bin',
    fileSize: String(bytes.length),
    file10MMd5: md5(bytes),
    fileUuid: 'uuid-file',
    filePath: '',
    ...overrides,
  };
}

function workspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-file-registry-'));
  const root = path.join(base, 'qq-media');
  // Same layout main.js uses: <image cache>/files.
  const cache = path.join(base, 'shared', 'images', 'files');
  fs.mkdirSync(root, { recursive: true });
  return { base, root, cache };
}

function registry(space, options = {}) {
  return createFileRegistry({ roots: [space.root], cacheDir: space.cache, ...options });
}

function cleanup(space) {
  fs.rmSync(space.base, { recursive: true, force: true });
}

function inbound(reg, bytes, overrides = {}) {
  return reg.register({
    msgId: '7000000000000000401',
    index: 0,
    fileElement: fileElement(bytes),
    chatType: 1,
    peerUid: 'u_PEER',
    elementId: 'e-1',
    senderUid: 'u_PEER',
    selfUid: 'u_SELF',
    ...overrides,
  });
}

checkAsync('an inbound file is downloaded into the cache, verified and served', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('success');
    const calls = [];
    const reg = registry(space, {
      downloadTimeoutMs: 2000,
      downloadPollMs: 10,
      download: async (request) => {
        calls.push(request);
        fs.mkdirSync(path.dirname(request.filePath), { recursive: true });
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, bytes);
    assert.ok(TOKEN_PATTERN.test(token), token);
    assert.ok(!token.includes('report'), 'the token must not carry the file name');
    assert.strictEqual(reg.get(token).code, 'not-downloaded');
    const result = await reg.resolve(token);
    assert.deepStrictEqual(result, {
      ok: true,
      file: path.join(space.cache, token),
      name: 'report 报告.bin',
      size: bytes.length,
      md5: md5(bytes),
    });
    assert.ok(fs.readFileSync(result.file).equals(bytes));
    assert.strictEqual(fs.statSync(result.file).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(space.cache).mode & 0o777, 0o700);

    assert.strictEqual(calls.length, 1);
    const request = calls[0];
    assert.strictEqual(request.msgId, '7000000000000000401');
    assert.strictEqual(request.chatType, 1);
    assert.strictEqual(request.peerUid, 'u_PEER');
    assert.strictEqual(request.elementId, 'e-1');
    assert.ok(path.isAbsolute(request.filePath), request.filePath);
    assert.strictEqual(path.dirname(request.filePath), space.cache);
    assert.match(path.basename(request.filePath), /^\.ofile_[a-f0-9]{32}\.\d+\.\d+\.part$/);
    assert.ok(!JSON.stringify(request).includes('report'), 'the request must not carry the file name');

    const again = await reg.resolve(token);
    assert.strictEqual(again.file, result.file, 'a ready entry is a cache hit');
    assert.strictEqual(calls.length, 1);

    const summary = JSON.stringify(reg.summary());
    assert.ok(!summary.includes(space.root), 'summary leaked a source root');
    assert.ok(!summary.includes('report'), 'summary leaked a file name');

    // A cache file whose bytes changed is not served under the old token.
    fs.writeFileSync(result.file, Buffer.alloc(bytes.length, 0x41));
    const tampered = reg.get(token);
    assert.strictEqual(tampered.ok, false);
    assert.strictEqual(tampered.code, 'expired');
    assert.ok(!fs.existsSync(result.file), 'the invalid copy must be removed');
  } finally {
    cleanup(space);
  }
});

checkAsync('a group file with full fileMd5 and empty file10MMd5 is verified by fileMd5', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('group');
    const calls = [];
    const reg = registry(space, {
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async (request) => {
        calls.push(request);
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: '7000000000000000499',
      index: 0,
      // The real group shape: fileSize is a string, fileMd5 is the whole-file
      // digest, file10MMd5 is empty and fileUuid is present.
      fileElement: {
        fileName: '群文件 报告.bin',
        fileSize: String(bytes.length),
        fileMd5: md5(bytes),
        file10MMd5: '',
        fileUuid: 'uuid-group',
        filePath: '',
      },
      chatType: 2,
      peerUid: '200001',
      elementId: 'e-group',
      senderUid: 'u_PEER',
      selfUid: 'u_SELF',
    });
    assert.ok(TOKEN_PATTERN.test(token), token);
    const result = await reg.resolve(token);
    assert.deepStrictEqual(result, {
      ok: true,
      file: path.join(space.cache, token),
      name: '群文件 报告.bin',
      size: bytes.length,
      md5: md5(bytes),
    });
    assert.strictEqual(calls.length, 1);
    assert.ok(!JSON.stringify(calls[0]).includes('群文件'), 'the request must not carry the file name');
  } finally {
    cleanup(space);
  }
});

check('digest coverage boundaries follow 10,000,000 and 10 MiB', () => {
  const space = workspace();
  try {
    const reg = registry(space);
    const FULL = 'a'.repeat(32);
    const PARTIAL = 'b'.repeat(32);
    const attempt = (size, overrides, id) => reg.register({
      msgId: id,
      index: 0,
      fileElement: {
        fileName: 'big.bin',
        fileSize: String(size),
        fileUuid: 'uuid',
        filePath: '',
        ...overrides,
      },
      chatType: 1,
      peerUid: 'u_PEER',
      elementId: 'e',
      senderUid: 'u_PEER',
      selfUid: 'u_SELF',
    });

    // Partial digest alone: full coverage ends at 10,000,000.
    assert.ok(TOKEN_PATTERN.test(attempt(PARTIAL_COVER_BYTES, { fileMd5: '', file10MMd5: PARTIAL }, 'p-max')));
    assert.strictEqual(attempt(PARTIAL_COVER_BYTES + 1, { fileMd5: '', file10MMd5: PARTIAL }, 'p-over'), null);
    // Full digest keeps the existing 10 MiB cap.
    assert.ok(TOKEN_PATTERN.test(attempt(MAX_BYTES, { fileMd5: FULL, file10MMd5: '' }, 'f-max')));
    assert.strictEqual(attempt(MAX_BYTES + 1, { fileMd5: FULL }, 'f-over'), null);
    // Both valid and fully covering: equal is fine, contradictory is refused.
    assert.ok(TOKEN_PATTERN.test(attempt(PARTIAL_COVER_BYTES, { fileMd5: FULL, file10MMd5: FULL.toUpperCase() }, 'both-eq')));
    assert.strictEqual(attempt(PARTIAL_COVER_BYTES, { fileMd5: FULL, file10MMd5: PARTIAL }, 'both-ne'), null);
    // Beyond partial coverage the two cannot be compared; the full digest wins.
    assert.ok(TOKEN_PATTERN.test(attempt(PARTIAL_COVER_BYTES + 1, { fileMd5: FULL, file10MMd5: PARTIAL }, 'both-far')));
    // A non-empty but malformed full digest is refused even beside a valid partial.
    assert.strictEqual(attempt(100, { fileMd5: 'not-a-digest', file10MMd5: PARTIAL }, 'bad-full'), null);
    assert.strictEqual(attempt(100, { fileMd5: FULL.slice(0, 31), file10MMd5: '' }, 'short-full'), null);
    // A malformed partial is refused when it is the only digest.
    assert.strictEqual(attempt(100, { fileMd5: '', file10MMd5: 'zz' }, 'bad-partial'), null);
  } finally {
    cleanup(space);
  }
});

checkAsync('beyond partial coverage the full digest is what is verified', async () => {
  const space = workspace();
  try {
    const bytes = Buffer.alloc(PARTIAL_COVER_BYTES + 1, 0x37);
    const reg = registry(space, {
      downloadTimeoutMs: 2000,
      downloadPollMs: 10,
      download: async (request) => {
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = reg.register({
      msgId: 'm-both-far',
      index: 0,
      fileElement: {
        fileName: 'far.bin',
        fileSize: String(bytes.length),
        fileMd5: md5(bytes),
        // Cannot cover the whole file; it is not compared beyond its range.
        file10MMd5: 'b'.repeat(32),
        fileUuid: 'uuid',
        filePath: '',
      },
      chatType: 2,
      peerUid: '200001',
      elementId: 'e',
      senderUid: 'u_PEER',
      selfUid: 'u_SELF',
    });
    const result = await reg.resolve(token);
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.md5, md5(bytes));
  } finally {
    cleanup(space);
  }
});

check('only a complete, inbound, private/group file element is registered', () => {
  const space = workspace();
  try {
    const bytes = fileBytes('register');
    const reg = registry(space);
    const base = {
      msgId: 'm',
      index: 0,
      fileElement: fileElement(bytes),
      chatType: 1,
      peerUid: 'u_PEER',
      elementId: 'e',
      senderUid: 'u_PEER',
      selfUid: 'u_SELF',
    };
    const refused = [
      ['own message', { senderUid: 'u_SELF' }],
      ['unknown self', { selfUid: null }],
      ['unknown sender', { senderUid: null }],
      ['no chat type', { chatType: 0 }],
      ['unsupported chat type', { chatType: 3 }],
      ['no peer', { peerUid: null }],
      ['source path present', { fileElement: fileElement(bytes, { filePath: '/etc/passwd' }) }],
      ['missing name', { fileElement: fileElement(bytes, { fileName: '' }) }],
      ['missing size', { fileElement: fileElement(bytes, { fileSize: '' }) }],
      ['missing 10M digest', { fileElement: fileElement(bytes, { file10MMd5: '' }) }],
      ['missing uuid', { fileElement: fileElement(bytes, { fileUuid: '' }) }],
      ['non-hex digest', { fileElement: fileElement(bytes, { file10MMd5: 'z'.repeat(32) }) }],
      ['over 10 MiB', { fileElement: fileElement(bytes, { fileSize: String(MAX_BYTES + 1) }) }],
      ['zero size', { fileElement: fileElement(bytes, { fileSize: '0' }) }],
    ];
    for (const [label, override] of refused) {
      assert.strictEqual(reg.register({ ...base, ...override }), null, label);
    }
    assert.strictEqual(MAX_BYTES, 10 * 1024 * 1024);
    const token = reg.register(base);
    assert.ok(TOKEN_PATTERN.test(token));
    // Upper-case hex is the same digest.
    const upper = reg.register({
      ...base,
      msgId: 'm-upper',
      fileElement: fileElement(bytes, { file10MMd5: md5(bytes).toUpperCase() }),
    });
    assert.ok(TOKEN_PATTERN.test(upper));
    // The same element keeps its token.
    assert.strictEqual(reg.register({ ...base, existing: token }), token);
    // Disabled or without roots nothing is registered.
    assert.strictEqual(registry(space, { enabled: false }).register(base), null);
    assert.strictEqual(createFileRegistry({ roots: [], cacheDir: space.cache }).register(base), null);
  } finally {
    cleanup(space);
  }
});

check('malformed and unknown tokens answer without a path', () => {
  const space = workspace();
  try {
    const reg = registry(space);
    assert.deepStrictEqual(reg.get(undefined),
      { ok: false, code: 'invalid-token', detail: 'expected-registration-token' });
    assert.strictEqual(reg.get('/etc/passwd').code, 'invalid-token');
    assert.strictEqual(reg.get('ofile_../../etc/passwd').code, 'invalid-token');
    assert.strictEqual(reg.get(`ofile_${'A'.repeat(32)}`).code, 'invalid-token');
    assert.deepStrictEqual(reg.get(`ofile_${'0'.repeat(32)}`),
      { ok: false, code: 'unknown', detail: 'unregistered-token' });
    const off = createFileRegistry({ roots: [space.root], cacheDir: space.cache, enabled: false });
    assert.strictEqual(off.get(`ofile_${'1'.repeat(32)}`).code, 'disabled');
  } finally {
    cleanup(space);
  }
});

checkAsync('no download is requested for an ineligible entry', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('refuse');
    const calls = [];
    const reg = registry(space, {
      downloadTimeoutMs: 100,
      downloadPollMs: 10,
      download: async (request) => {
        calls.push(request);
        return { promiseStatue: 'full' };
      },
    });
    // An own message never even gets a token.
    assert.strictEqual(inbound(reg, bytes, { senderUid: 'u_SELF' }), null);
    // Registered inbound, but without an element id: no request is built.
    const token = inbound(reg, bytes, { elementId: '' });
    assert.deepStrictEqual(await reg.resolve(token),
      { ok: false, code: 'not-downloaded', detail: 'download-required' });
    // Unknown and malformed identifiers never reach the downloader.
    assert.strictEqual((await reg.resolve(`ofile_${'0'.repeat(32)}`)).code, 'unknown');
    assert.strictEqual((await reg.resolve('/etc/passwd')).code, 'invalid-token');
    assert.deepStrictEqual(calls, []);
  } finally {
    cleanup(space);
  }
});

checkAsync('a wrong size or digest is rejected and never cached', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('mismatch');
    const cases = [
      ['md5', Buffer.alloc(bytes.length, 0x42), 'md5'],
      ['size', Buffer.concat([bytes, Buffer.from('extra')]), 'size'],
    ];
    for (const [label, written, detail] of cases) {
      const reg = registry(space, {
        downloadTimeoutMs: 100,
        downloadPollMs: 10,
        download: async (request) => {
          fs.writeFileSync(request.filePath, written);
          return { promiseStatue: 'full' };
        },
      });
      const token = inbound(reg, bytes, { msgId: `m-${label}` });
      assert.deepStrictEqual(await reg.resolve(token),
        { ok: false, code: 'metadata-mismatch', detail }, label);
      assert.ok(!fs.existsSync(path.join(space.cache, token)), `${label}: nothing may be cached`);
      assert.ok(!fs.readdirSync(space.cache).some((name) => name.endsWith('.part')),
        `${label}: the temporary file must be removed`);
    }
  } finally {
    cleanup(space);
  }
});

checkAsync('a symlink at the kernel target is refused, never followed', async () => {
  const space = workspace();
  try {
    const outside = path.join(space.base, 'outside.bin');
    fs.writeFileSync(outside, fileBytes('outside'));
    const bytes = fileBytes('wanted');
    const reg = registry(space, {
      downloadTimeoutMs: 200,
      downloadPollMs: 10,
      download: async (request) => {
        fs.mkdirSync(path.dirname(request.filePath), { recursive: true });
        fs.symlinkSync(outside, request.filePath);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, bytes);
    const result = await reg.resolve(token);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'denied');
    assert.strictEqual(result.detail, 'symlink');
    assert.ok(fs.existsSync(outside), 'the link target must be untouched');
    assert.ok(!fs.existsSync(path.join(space.cache, token)));
    assert.ok(!fs.readdirSync(space.cache).some((name) => name.endsWith('.part')));
  } finally {
    cleanup(space);
  }
});

checkAsync('a cache file replaced by a symlink is evicted, not served', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('replace');
    const outside = path.join(space.base, 'outside.bin');
    fs.writeFileSync(outside, bytes);
    const reg = registry(space, {
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async (request) => {
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, bytes);
    const result = await reg.resolve(token);
    assert.strictEqual(result.ok, true);
    fs.unlinkSync(result.file);
    fs.symlinkSync(outside, result.file);
    const after = reg.get(token);
    assert.strictEqual(after.ok, false);
    assert.strictEqual(after.code, 'expired');
    assert.ok(!fs.existsSync(result.file), 'the planted link must be removed');
    assert.ok(fs.existsSync(outside), 'the link target must be untouched');
  } finally {
    cleanup(space);
  }
});

checkAsync('concurrent gets share one download', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('merged');
    let calls = 0;
    let release = null;
    const reg = registry(space, {
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async (request) => {
        calls += 1;
        await new Promise((resolve) => {
          release = resolve;
        });
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, bytes, { chatType: 2, peerUid: '200001' });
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

checkAsync('a timeout removes the partial file and stays retryable', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('retry');
    let calls = 0;
    const reg = registry(space, {
      downloadTimeoutMs: 60,
      downloadPollMs: 10,
      download: async (request) => {
        calls += 1;
        fs.writeFileSync(request.filePath, calls === 1 ? bytes.subarray(0, 3) : bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, bytes);
    assert.deepStrictEqual(await reg.resolve(token),
      { ok: false, code: 'timeout', detail: 'not-written' });
    assert.ok(!fs.readdirSync(space.cache).some((name) => name.includes(token)),
      'the partial file must be removed');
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
    const bytes = fileBytes('hang');
    const reg = registry(space, {
      downloadTimeoutMs: 40,
      downloadPollMs: 10,
      download: () => new Promise(() => {}),
    });
    const token = inbound(reg, bytes);
    const started = Date.now();
    assert.deepStrictEqual(await reg.resolve(token),
      { ok: false, code: 'timeout', detail: 'download-call' });
    assert.ok(Date.now() - started < 1000, 'the wait must be bounded');
  } finally {
    cleanup(space);
  }
});

check('a pre-planted cache symlink is never traversed', () => {
  const space = workspace();
  try {
    const outside = path.join(space.base, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const sentinel = path.join(outside, `ofile_${'a'.repeat(32)}`);
    fs.writeFileSync(sentinel, 'keep');
    fs.mkdirSync(path.dirname(space.cache), { recursive: true });
    fs.symlinkSync(outside, space.cache);
    const reg = registry(space);
    assert.strictEqual(inbound(reg, fileBytes('link')), null, 'no token for an unsafe cache');
    assert.ok(fs.existsSync(sentinel), 'cleanup must not traverse the link');
    assert.deepStrictEqual(fs.readdirSync(outside), [path.basename(sentinel)]);
  } finally {
    cleanup(space);
  }
});

checkAsync('a cache directory replaced after use is not read from or written through', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('swap');
    const reg = registry(space, {
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async (request) => {
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, bytes);
    const result = await reg.resolve(token);
    assert.strictEqual(result.ok, true, JSON.stringify(result));

    const realCache = space.cache;
    const moved = path.join(space.base, 'moved');
    const outside = path.join(space.base, 'outside2');
    fs.mkdirSync(outside, { recursive: true });
    fs.renameSync(realCache, moved);
    // A valid-looking copy under the same token name, reachable through the
    // planted link. It must never be served.
    fs.writeFileSync(path.join(outside, token), bytes);
    fs.symlinkSync(outside, realCache);

    const after = reg.get(token);
    assert.strictEqual(after.ok, false);
    assert.strictEqual(after.code, 'expired');
    // A new registration is refused and nothing new lands in the target.
    assert.strictEqual(inbound(reg, bytes, { msgId: 'm-replaced' }), null);
    assert.deepStrictEqual(fs.readdirSync(outside), [token]);
  } finally {
    cleanup(space);
  }
});

checkAsync('a multiply linked cache file is evicted, not served', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('hardlink');
    const reg = registry(space, {
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async (request) => {
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const token = inbound(reg, bytes);
    const result = await reg.resolve(token);
    assert.strictEqual(result.ok, true);
    const second = path.join(space.base, 'second-name');
    fs.linkSync(result.file, second);
    const after = reg.get(token);
    assert.strictEqual(after.ok, false);
    assert.strictEqual(after.code, 'expired');
    assert.ok(fs.existsSync(second), 'the outside name is untouched');
    assert.ok(!fs.existsSync(result.file), 'the cache name is removed');
  } finally {
    cleanup(space);
  }
});

check('a FIFO at the cache path is refused without blocking', () => {
  const script = `
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createFileRegistry } = require(${JSON.stringify(path.join(__dirname, '..', 'runtime', 'file-registry.js'))});
(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-file-fifo-'));
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const cache = path.join(base, 'cache');
  const bytes = Buffer.from('fifo');
  const reg = createFileRegistry({
    roots: [root], cacheDir: cache, downloadTimeoutMs: 1000, downloadPollMs: 10,
    download: async (request) => { fs.writeFileSync(request.filePath, bytes); return { promiseStatue: 'full' }; },
  });
  const token = reg.register({
    msgId: 'm', index: 0, chatType: 1, peerUid: 'p', elementId: 'e', senderUid: 's', selfUid: 'me',
    fileElement: {
      fileName: 'x.bin', fileSize: String(bytes.length), fileUuid: 'u', filePath: '',
      fileMd5: crypto.createHash('md5').update(bytes).digest('hex'), file10MMd5: '',
    },
  });
  const result = await reg.resolve(token);
  if (!result.ok) throw new Error('download failed: ' + JSON.stringify(result));
  fs.unlinkSync(result.file);
  execFileSync('mkfifo', [result.file]);
  process.stdout.write(JSON.stringify(reg.get(token)));
  fs.rmSync(base, { recursive: true, force: true });
})().catch((error) => { console.error(error); process.exit(2); });
`;
  const result = require('child_process').spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(result.status, 0, result.stderr || 'the FIFO open must not block');
  assert.ok(result.stdout.includes('"code":"expired"'), result.stdout);
});

checkAsync('concurrent downloads are capped and temporary files stay bounded', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('cap');
    let release = null;
    let calls = 0;
    const reg = registry(space, {
      maxConcurrentDownloads: 1,
      downloadTimeoutMs: 1000,
      downloadPollMs: 10,
      download: async (request) => {
        calls += 1;
        fs.writeFileSync(request.filePath, bytes.subarray(0, 1));
        await new Promise((resolve) => {
          release = resolve;
        });
        fs.writeFileSync(request.filePath, bytes);
        return { promiseStatue: 'full' };
      },
    });
    const first = inbound(reg, bytes, { msgId: 'a' });
    const second = inbound(reg, bytes, { msgId: 'b' });
    const taskA = reg.resolve(first);
    const taskB = reg.resolve(second);
    assert.deepStrictEqual(await taskB, { ok: false, code: 'busy', detail: 'download-limit' });
    assert.strictEqual(calls, 1);
    assert.strictEqual(fs.readdirSync(space.cache).filter((name) => name.endsWith('.part')).length, 1);
    release();
    assert.strictEqual((await taskA).ok, true);
  } finally {
    cleanup(space);
  }
});

checkAsync('entry, byte and time limits expire files and remove them', async () => {
  const space = workspace();
  try {
    const bytes = fileBytes('limits');
    const download = async (request) => {
      fs.writeFileSync(request.filePath, bytes);
      return { promiseStatue: 'full' };
    };
    const byCount = registry(space, { maxEntries: 1, downloadTimeoutMs: 1000, downloadPollMs: 10, download });
    const tokenA = inbound(byCount, bytes, { msgId: 'a' });
    const fileA = (await byCount.resolve(tokenA)).file;
    const tokenB = inbound(byCount, bytes, { msgId: 'b' });
    await byCount.resolve(tokenB);
    assert.strictEqual(byCount.get(tokenA).code, 'expired');
    assert.ok(!fs.existsSync(fileA), 'evicted file must be removed');

    let clock = 1000;
    const byTime = registry(space, {
      ttlMs: 100, now: () => clock, downloadTimeoutMs: 1000, downloadPollMs: 10, download,
    });
    const tokenC = inbound(byTime, bytes, { msgId: 'c' });
    const fileC = (await byTime.resolve(tokenC)).file;
    clock += 101;
    assert.deepStrictEqual(byTime.get(tokenC), { ok: false, code: 'expired', detail: 'ttl' });
    assert.ok(!fs.existsSync(fileC));
  } finally {
    cleanup(space);
  }
});

check('the message store keeps the token, name and size but no source path', () => {
  const space = workspace();
  try {
    const bytes = fileBytes('store');
    const reg = registry(space);
    const store = createBotStore();
    const record = {
      msgId: '7000000000000000501',
      msgSeq: '10',
      chatType: 1,
      peerUid: 'u_PEER',
      senderUid: 'u_SENDER',
      senderUin: '10002',
      msgTime: '1796282000',
      elements: [{ elementType: 3, elementId: 'e-1', fileElement: fileElement(bytes) }],
    };
    store.ingest([record], 'recv');
    const message = store.get(record.msgId);
    assert.strictEqual(registerMessageFiles(reg, message, record.elements, 'u_SELF'), 1);
    const element = message.elems[0];
    assert.ok(TOKEN_PATTERN.test(element.attachmentId));
    assert.strictEqual(element.fileName, 'report 报告.bin');
    assert.strictEqual(element.size, bytes.length);

    const document = JSON.stringify(store.snapshot());
    assert.ok(document.includes(element.attachmentId), 'the token must survive persistence');
    assert.ok(document.includes('report 报告.bin'), 'the display name stays on the segment');
    assert.ok(!document.includes('filePath'), 'no source path field may be persisted');
    const clone = createBotStore();
    clone.restore(JSON.parse(document));
    assert.strictEqual(clone.get(record.msgId).elems[0].attachmentId, element.attachmentId);
    // A fresh registry after a restart has no entry: the token must fail.
    assert.strictEqual(registry(space).get(element.attachmentId).code, 'unknown');
  } finally {
    cleanup(space);
  }
});

check('registerMessageFiles links file elements by index and leaves text alone', () => {
  const space = workspace();
  try {
    const a = fileBytes('a');
    const b = fileBytes('b');
    const reg = registry(space);
    const message = {
      msgId: 'm',
      chatType: 2,
      peerUid: '200001',
      senderUid: 'u_PEER',
      elems: [{ type: 'text', text: 'x' }, { type: 'file' }, { type: 'image' }, { type: 'file' }],
    };
    const elements = [
      { elementType: 1 },
      { elementType: 3, fileElement: fileElement(a) },
      { elementType: 2, picElement: {} },
      { elementType: 3, fileElement: fileElement(b) },
    ];
    assert.strictEqual(registerMessageFiles(reg, message, elements, 'u_SELF'), 2);
    assert.strictEqual(message.elems[0].attachmentId, undefined);
    assert.strictEqual(message.elems[2].attachmentId, undefined);
    assert.notStrictEqual(message.elems[1].attachmentId, message.elems[3].attachmentId);
  } finally {
    cleanup(space);
  }
});

check('a fresh registry clears cache files left by a previous process', () => {
  const space = workspace();
  try {
    const bytes = fileBytes('old');
    fs.mkdirSync(space.cache, { recursive: true });
    const stale = path.join(space.cache, `ofile_${'a'.repeat(32)}`);
    fs.writeFileSync(stale, bytes);
    const unrelated = path.join(space.cache, 'operator-note.txt');
    fs.writeFileSync(unrelated, 'keep');
    registry(space);
    assert.ok(!fs.existsSync(stale), 'an unservable cache file must not accumulate');
    assert.ok(fs.existsSync(unrelated), 'only registry-owned names are touched');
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
  console.log(`file registry: ${checks.filter((line) => line.startsWith('ok')).length}/${checks.length} ok`);
})();
