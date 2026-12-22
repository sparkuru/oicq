'use strict';
// Inbound ordinary-file registry (P17-C).
//
// A received file element is metadata only: filePath is empty, and the bytes
// live on the server until the kernel downloads them. The element's fields
// must never leave the process as they are (they identify the account and the
// message), so a stored file element gets an opaque token instead:
//
//   fileElement ──register──▶ token ──file.get──▶ kernel download ──▶ verified copy
//
// Rules, all enforced here rather than in the front-end:
//   * only a real inbound file of a private or group chat is registered:
//     chatType 1/2, sender and self uid known and different. A message of this
//     account itself, or one whose direction cannot be decided, stays out;
//   * the raw element must describe a complete small file: fileName, a
//     positive fileSize, fileUuid, an empty filePath and a usable digest. A
//     non-empty filePath is a source path and is refused;
//   * fileMd5 is the whole-file digest and is preferred. A non-empty value that
//     is not 32 hex is refused. file10MMd5 only covers the first 10,000,000
//     bytes: it is used alone only up to that size, and even then the whole
//     file is compared against it. When both are valid and the file is fully
//     covered by both, they must agree;
//   * with a full digest the size cap is 10 MiB; with only the partial digest
//     it is 10,000,000 bytes. The exact size and MD5 are verified before a byte
//     is served: a partial file, an oversized file and a wrong digest are all
//     rejected;
//   * the kernel is asked to download into a random absolute path under
//     <cacheDir>/files that this registry generates. The user file name and any
//     source path are never part of a request, a token, a result or a log line;
//   * the copy lives under a 0700 directory with a 0600 file, is bounded by
//     entry count, total bytes and a TTL, and is removed on eviction. The cache
//     directory is identified by device and inode and is never traversed when
//     it is a link or has been replaced; every open refuses links, FIFOs and
//     multiply linked files;
//   * the download wait is bounded, concurrent downloads are capped,
//     concurrent requests for one token share one download, a timeout removes
//     the partial file and stays retryable, and an entry evicted mid-flight is
//     never written again.
//
// The registry is in-memory on purpose, exactly like the image registry: the
// token is persisted with the message (bot-store), everything else is not;
// after a restart an old token answers `unknown` until QQ delivers it again.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN_PREFIX = 'ofile_';
const TOKEN_PATTERN = /^ofile_[a-f0-9]{32}$/;
// file10MMd5 covers the first 10 MB (decimal), so a file verified by it alone
// cannot be larger than this.
const PARTIAL_COVER_BYTES = 10000000;
// With the whole-file digest the existing hard cap applies.
const MAX_BYTES = 10 * 1024 * 1024;
const DEFAULTS = Object.freeze({
  maxBytes: MAX_BYTES,
  maxEntries: 128,
  maxTotalBytes: 256 * 1024 * 1024,
  ttlMs: 24 * 60 * 60 * 1000,
  downloadTimeoutMs: 15000,
  downloadPollMs: 100,
  // Each concurrent download owns one temporary file; the cap is what keeps a
  // flood of tokens from growing them without bound.
  maxConcurrentDownloads: 4,
});
const ENTRY_FACTOR = 4;
const TOMBSTONE_FACTOR = 8;
// Names this registry itself creates. Anything else in the cache directory is
// somebody else's file and is never touched.
const FINAL_NAME = /^ofile_[a-f0-9]{32}$/;
const TEMP_NAME = /^\.ofile_[a-f0-9]{32}\.\d+\.\d+\.part$/;
// Every open in the cache refuses links and never blocks on a FIFO.
const CACHE_OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  | (fs.constants.O_CLOEXEC || 0);

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function positiveInteger(value) {
  const number = finiteNumber(value);
  return number !== null && Number.isSafeInteger(number) && number > 0 ? number : null;
}

// A digest field is absent (missing/empty), invalid (present but not 32 hex)
// or valid. The states are kept apart on purpose: absent is normal, invalid is
// evidence of a broken element.
function digestField(value) {
  if (value === undefined || value === null || value === '') return { state: 'absent', hex: null };
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/i.test(value)) return { state: 'invalid', hex: null };
  return { state: 'valid', hex: value.toLowerCase() };
}

function cleanUid(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && !text.includes('\0') ? text : null;
}

// The name is metadata for the answer only: it is never joined to a path.
// It is kept as received (bounded), not trimmed into something else.
function cleanName(value) {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  if (!value.trim()) return null;
  return value.length > 255 ? value.slice(0, 255) : value;
}

// The kernel request carries elementId as a string. A safe integer is the only
// numeric form accepted; empty or lossy values are refused, never sent as ''.
function safeElementId(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text && !text.includes('\0') ? text : null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isToken(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

function expectedFromFileElement(file) {
  const value = file && typeof file === 'object' ? file : {};
  const full = digestField(value.fileMd5);
  const partial = digestField(value.file10MMd5);
  const size = positiveInteger(value.fileSize);
  const expected = {
    name: cleanName(value.fileName),
    size,
    md5: null,
    digest: full.state === 'valid' ? 'full' : partial.state === 'valid' ? 'partial' : null,
    uuid: cleanUid(value.fileUuid),
    // Any non-empty value means QQ handed us a source path. This registry has
    // no use for it and refuses the element instead of storing it; the value
    // itself is never kept.
    sourcePath: value.filePath === undefined || value.filePath === null || value.filePath === ''
      ? null : 'present',
    valid: false,
  };
  // A whole-file digest that is present but malformed is refused, even when a
  // partial digest is there: the element contradicts itself.
  if (full.state === 'invalid') return expected;
  if (size === null || size > MAX_BYTES) return expected;
  if (full.state === 'valid') {
    expected.md5 = full.hex;
  } else if (partial.state === 'valid') {
    // Partial coverage only: conservative cap, and the whole file is still
    // hashed and compared when it is served.
    if (size > PARTIAL_COVER_BYTES) return expected;
    expected.md5 = partial.hex;
  } else {
    // No usable digest. A non-empty but malformed partial is refused here.
    return expected;
  }
  // Both fields valid and both cover the whole file: they must agree.
  if (full.state === 'valid' && partial.state === 'valid' && size <= PARTIAL_COVER_BYTES
      && full.hex !== partial.hex) {
    return expected;
  }
  expected.valid = true;
  return expected;
}

function classifyError(error) {
  const code = error && error.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { code: 'missing', detail: 'file-gone' };
  if (code === 'EACCES' || code === 'EPERM') return { code: 'permission-denied', detail: code };
  if (code === 'ELOOP') return { code: 'denied', detail: 'symlink' };
  if (code === 'EISDIR') return { code: 'invalid', detail: 'not-a-file' };
  if (code === 'EMFILE' || code === 'ENFILE') return { code: 'unreadable', detail: code };
  return { code: 'unreadable', detail: code || 'io' };
}

function createFileRegistry(options = {}) {
  const enabled = options.enabled !== false;
  const roots = (Array.isArray(options.roots) ? options.roots : [])
    .filter((root) => typeof root === 'string' && path.isAbsolute(root) && !root.includes('\0'))
    .map((root) => path.resolve(root));
  const cacheDir = path.resolve(String(options.cacheDir || path.join(process.cwd(), 'oicq-files')));
  // A configured value may lower the cap for a deployment, never raise it.
  const maxBytes = Math.min(MAX_BYTES, Math.max(1, Number(options.maxBytes) || MAX_BYTES));
  const maxEntries = Math.max(1, Number(options.maxEntries) || DEFAULTS.maxEntries);
  const configuredTotal = Number(options.maxTotalBytes);
  const maxTotalBytes = Math.max(maxBytes,
    Number.isFinite(configuredTotal) && configuredTotal > 0 ? configuredTotal : DEFAULTS.maxTotalBytes);
  const ttlMs = options.ttlMs === undefined || options.ttlMs === null
    ? DEFAULTS.ttlMs
    : Math.max(0, Number(options.ttlMs) || 0);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const download = typeof options.download === 'function' ? options.download : null;
  const downloadTimeoutMs = options.downloadTimeoutMs === undefined || options.downloadTimeoutMs === null
    ? DEFAULTS.downloadTimeoutMs
    : Math.max(0, Number(options.downloadTimeoutMs) || 0);
  const downloadPollMs = Math.max(10, Number(options.downloadPollMs) || DEFAULTS.downloadPollMs);
  const maxConcurrentDownloads = Math.min(32,
    Math.max(1, Number(options.maxConcurrentDownloads) || DEFAULTS.maxConcurrentDownloads));

  const entries = new Map(); // token → entry
  const tombstones = new Map(); // token → {code, detail, at}
  const inflight = new Map(); // token → promise, so one file is downloaded once
  const activeTemps = new Set(); // temporary names a running download may still write
  let totalBytes = 0;
  let temporarySeq = 0;
  let activeDownloads = 0;
  const stats = {
    registered: 0, copied: 0, hits: 0, misses: 0, evicted: 0, rejected: 0, cleaned: 0,
    downloads: 0, downloaded: 0, timeouts: 0, merged: 0, busy: 0,
  };

  // ---------------------------------------------------------------- cache dir
  // The files directory is identified by device and inode. A pre-planted link
  // is never traversed (not even for cleanup), and a directory swapped after
  // the first use is not the one this registry wrote to.
  let cacheDirId = null;

  function cacheDirState() {
    let stat;
    try {
      stat = fs.lstatSync(cacheDir);
    } catch (error) {
      return error && error.code === 'ENOENT' ? 'missing' : 'unreadable';
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 'unsafe';
    if (cacheDirId && (stat.dev !== cacheDirId.dev || stat.ino !== cacheDirId.ino)) return 'replaced';
    return null;
  }

  function adoptCacheDir() {
    const stat = fs.lstatSync(cacheDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw Object.assign(new Error('unsafe cache directory'), { code: 'EUNSAFE' });
    }
    if (cacheDirId && (stat.dev !== cacheDirId.dev || stat.ino !== cacheDirId.ino)) {
      throw Object.assign(new Error('cache directory replaced'), { code: 'EREPLACED' });
    }
    cacheDirId = { dev: stat.dev, ino: stat.ino };
  }

  function ensureCacheDir() {
    let state = cacheDirState();
    if (state === 'missing') {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      state = cacheDirState();
    }
    if (state) throw Object.assign(new Error(`cache directory ${state}`), { code: 'EUNSAFE' });
    adoptCacheDir();
  }

  // Tokens do not survive a restart, so a cache file left by a previous
  // process can never be served again. Only names this registry creates are
  // removed; the directory belongs to this instance.
  function cleanCache() {
    if (cacheDirState() !== null) return; // never readdir a link or a replaced directory
    try {
      adoptCacheDir();
    } catch {
      return;
    }
    let names;
    try {
      names = fs.readdirSync(cacheDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of names) {
      if (!item.isFile() && !item.isSymbolicLink()) continue;
      if (!(FINAL_NAME.test(item.name) || TEMP_NAME.test(item.name))) continue;
      try {
        fs.unlinkSync(path.join(cacheDir, item.name));
        stats.cleaned += 1;
      } catch {
        /* another owner or already gone */
      }
    }
  }
  cleanCache();

  // A late kernel write may recreate a temporary file after its timeout. The
  // next attempt removes every temporary that no running download owns.
  function sweepTemporaries() {
    if (cacheDirState() !== null) return;
    let names;
    try {
      names = fs.readdirSync(cacheDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!TEMP_NAME.test(name) || activeTemps.has(name)) continue;
      try {
        fs.unlinkSync(path.join(cacheDir, name));
        stats.cleaned += 1;
      } catch {
        /* already gone */
      }
    }
  }

  function tombstone(token, code, detail) {
    tombstones.set(token, { code: code || 'expired', detail: detail || null, at: now() });
    while (tombstones.size > maxEntries * TOMBSTONE_FACTOR) {
      tombstones.delete(tombstones.keys().next().value);
    }
  }

  function safeUnlink(file) {
    if (typeof file !== 'string') return false;
    const resolved = path.resolve(file);
    if (path.dirname(resolved) !== cacheDir) return false;
    const name = path.basename(resolved);
    if (!FINAL_NAME.test(name) && !TEMP_NAME.test(name)) return false;
    if (cacheDirState() !== null) return false;
    try {
      fs.unlinkSync(resolved);
      return true;
    } catch {
      return false;
    }
  }

  function dropFile(entry) {
    if (!entry || !entry.file) return;
    safeUnlink(entry.file);
    totalBytes = Math.max(0, totalBytes - (entry.size || 0));
    entry.file = null;
  }

  function evict(entry, code, detail) {
    if (!entry) return;
    dropFile(entry);
    entries.delete(entry.token);
    tombstone(entry.token, code, detail);
    stats.evicted += 1;
  }

  function readyEntries() {
    const list = [];
    for (const entry of entries.values()) if (entry.status === 'ready') list.push(entry);
    return list;
  }

  function enforceLimits() {
    for (const entry of readyEntries()) {
      if (ttlMs > 0 && now() - entry.createdAt > ttlMs) evict(entry, 'expired', 'ttl');
    }
    let ready = readyEntries();
    while (ready.length > maxEntries) {
      const victim = ready.sort((a, b) => a.lastAccess - b.lastAccess)[0];
      evict(victim, 'expired', 'entry-limit');
      ready = readyEntries();
    }
    while (totalBytes > maxTotalBytes) {
      const list = readyEntries();
      if (!list.length) break;
      const victim = list.sort((a, b) => a.lastAccess - b.lastAccess)[0];
      evict(victim, 'expired', 'byte-limit');
    }
    while (entries.size > maxEntries * ENTRY_FACTOR) {
      let victim = null;
      for (const entry of entries.values()) {
        if (entry.status !== 'ready') {
          victim = entry;
          break;
        }
      }
      if (!victim) victim = entries.values().next().value;
      evict(victim, (victim && victim.code) || 'expired', 'metadata-limit');
    }
  }

  function nextToken() {
    for (;;) {
      const token = TOKEN_PREFIX + crypto.randomBytes(16).toString('hex');
      if (!entries.has(token) && !tombstones.has(token)) return token;
    }
  }

  function temporaryPath(token) {
    // Random token + pid + sequence: the kernel target never contains a user
    // file name, an extension or a source path.
    return path.join(cacheDir, `.${token}.${process.pid}.${temporarySeq++}.part`);
  }

  function wait(ms) {
    return new Promise((resolvePromise) => {
      setTimeout(resolvePromise, ms);
    });
  }

  function downloadWithin(request, ms) {
    return new Promise((resolvePromise) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        resolvePromise({ timedOut: true });
      }, ms);
      download(request).then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolvePromise({ value });
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolvePromise({ error });
        },
      );
    });
  }

  // Read the kernel-written file and decide whether it is exactly the file QQ
  // described. Partial reads stay retryable; anything else is final.
  function readDownloaded(entry, temporary) {
    let info;
    try {
      info = fs.lstatSync(temporary);
    } catch (error) {
      const classified = classifyError(error);
      return { ok: false, code: classified.code, detail: classified.detail };
    }
    if (info.isSymbolicLink()) return { ok: false, code: 'denied', detail: 'symlink' };
    if (!info.isFile()) return { ok: false, code: 'invalid', detail: 'not-a-file' };
    if (info.size > entry.size) return { ok: false, code: 'metadata-mismatch', detail: 'size' };
    if (info.size < entry.size) return { ok: false, code: 'missing', detail: 'incomplete' };

    const flags = CACHE_OPEN_FLAGS;
    let fd = null;
    try {
      fd = fs.openSync(temporary, flags);
    } catch (error) {
      const classified = classifyError(error);
      return { ok: false, code: classified.code, detail: classified.detail };
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { ok: false, code: 'invalid', detail: 'not-a-file' };
      // A second name for the same inode would let an outside writer change
      // the bytes after verification.
      if (stat.nlink !== 1) return { ok: false, code: 'denied', detail: 'hardlink' };
      if (stat.size !== entry.size) {
        return { ok: false, code: stat.size > entry.size ? 'metadata-mismatch' : 'missing', detail: 'size' };
      }
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!read) return { ok: false, code: 'invalid', detail: 'short-read' };
        offset += read;
      }
      const digest = crypto.createHash('md5').update(bytes).digest('hex');
      if (digest !== entry.md5) return { ok: false, code: 'metadata-mismatch', detail: 'md5' };
      return { ok: true, size: bytes.length, md5: digest };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already gone */
      }
    }
  }

  function fail(entry, code, detail) {
    entry.status = 'failed';
    entry.code = code;
    entry.detail = detail || null;
    stats.misses += 1;
    stats.rejected += 1;
    return { ok: false, code, detail: entry.detail };
  }

  function store(entry, temporary) {
    try {
      ensureCacheDir();
    } catch (error) {
      log('warn', 'file cache directory failed:', (error && error.code) || 'io');
      return fail(entry, 'cache-error', 'directory');
    }
    const finalFile = path.join(cacheDir, entry.token);
    try {
      fs.renameSync(temporary, finalFile);
    } catch (error) {
      safeUnlink(temporary);
      log('warn', 'file cache rename failed:', (error && error.code) || 'io');
      return fail(entry, 'cache-error', 'rename');
    }
    // The rename is atomic, but the destination is re-opened without following
    // links so a planted symlink can never turn into a served path.
    let fd = null;
    try {
      fd = fs.openSync(finalFile, CACHE_OPEN_FLAGS);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== entry.size || stat.nlink !== 1) {
        throw Object.assign(new Error('bad cache file'), { code: 'EBADF' });
      }
      // The kernel creates the file with its own mode; the cache copy is ours
      // and stays private.
      fs.fchmodSync(fd, 0o600);
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already gone */
        }
      }
      safeUnlink(finalFile);
      log('warn', 'file cache verify failed:', (error && error.code) || 'io');
      return fail(entry, 'cache-error', 'verify');
    }
    try {
      fs.closeSync(fd);
    } catch {
      /* already gone */
    }
    entry.status = 'ready';
    entry.code = null;
    entry.detail = null;
    entry.file = finalFile;
    entry.createdAt = now();
    entry.lastAccess = now();
    totalBytes += entry.size;
    stats.copied += 1;
    stats.misses += 1;
    enforceLimits();
    return {
      ok: true,
      file: entry.file,
      name: entry.name,
      size: entry.size,
      md5: entry.md5,
    };
  }

  // A ready entry is served only while the cached bytes still match what was
  // registered: same size and same MD5, opened without following a link.
  function verifyCached(entry) {
    if (cacheDirState() !== null) {
      evict(entry, 'expired', 'cache-dir-invalid');
      return false;
    }
    let fd = null;
    let info = null;
    try {
      fd = fs.openSync(entry.file, CACHE_OPEN_FLAGS);
      info = fs.fstatSync(fd);
    } catch {
      info = null;
    }
    if (!info || !info.isFile() || info.nlink !== 1 || info.size !== entry.size) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already gone */
        }
      }
      evict(entry, 'expired', 'cache-file-missing');
      return false;
    }
    let digest = null;
    try {
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!read) break;
        offset += read;
      }
      if (offset === bytes.length) digest = crypto.createHash('md5').update(bytes).digest('hex');
    } catch {
      digest = null;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already gone */
      }
    }
    if (digest !== entry.md5) {
      evict(entry, 'expired', 'cache-file-corrupt');
      return false;
    }
    return true;
  }

  function register({
    msgId, index, existing, fileElement, chatType, peerUid, elementId, senderUid, selfUid,
  } = {}) {
    if (!enabled || roots.length === 0) return null;
    // A cache directory that is a link, unreadable or replaced is not used:
    // no token is handed out for a place that must never be traversed.
    const cacheState = cacheDirState();
    if (cacheState !== null && cacheState !== 'missing') return null;
    const id = msgId === undefined || msgId === null ? '' : String(msgId);
    if (!id) return null;
    const position = Number.isInteger(index) && index >= 0 ? index : 0;
    const expected = expectedFromFileElement(fileElement);
    // filePath must be empty: a source path is never accepted or stored.
    if (expected.sourcePath) return null;
    if (!expected.valid || !expected.name || !expected.uuid) return null;
    if (expected.size > maxBytes) return null;
    const type = Number(chatType);
    if (type !== 1 && type !== 2) return null;
    const peer = cleanUid(peerUid);
    if (!peer) return null;
    const element = safeElementId(elementId);
    // Direction is identity, never sendType: both uids must be known and differ.
    const sender = cleanUid(senderUid);
    const self = cleanUid(selfUid);
    if (!sender || !self || sender === self) return null;

    let token = isToken(existing) ? existing : null;
    const occupied = token ? entries.get(token) : null;
    if (occupied && (occupied.msgId !== id || occupied.index !== position)) token = null;
    if (!token) token = nextToken();

    let entry = entries.get(token);
    if (!entry) {
      entry = {
        token,
        msgId: id,
        index: position,
        name: expected.name,
        size: expected.size,
        md5: expected.md5,
        uuid: expected.uuid,
        chatType: type,
        peerUid: peer,
        elementId: element,
        inbound: true,
        status: 'pending',
        code: null,
        detail: null,
        file: null,
        createdAt: now(),
        lastAccess: now(),
      };
      entries.set(token, entry);
      tombstones.delete(token);
    } else {
      const changed = entry.name !== expected.name || entry.size !== expected.size
        || entry.md5 !== expected.md5 || entry.uuid !== expected.uuid;
      if (changed) {
        dropFile(entry);
        entry.name = expected.name;
        entry.size = expected.size;
        entry.md5 = expected.md5;
        entry.uuid = expected.uuid;
        entry.status = 'pending';
        entry.code = null;
        entry.detail = null;
      }
      if (entry.chatType === null && (type === 1 || type === 2)) entry.chatType = type;
      if (!entry.peerUid && peer) entry.peerUid = peer;
      if (!entry.elementId && element) entry.elementId = element;
      if (entry.status === 'failed') {
        entry.status = 'pending';
        entry.code = null;
        entry.detail = null;
      }
      entry.lastAccess = now();
    }
    stats.registered += 1;
    enforceLimits();
    return token;
  }

  function get(file) {
    const token = typeof file === 'string' ? file.trim() : '';
    if (!isToken(token)) {
      stats.misses += 1;
      return { ok: false, code: 'invalid-token', detail: 'expected-registration-token' };
    }
    if (!enabled || roots.length === 0) {
      stats.misses += 1;
      return { ok: false, code: 'disabled', detail: roots.length ? 'registry-disabled' : 'no-source-root' };
    }
    const entry = entries.get(token);
    if (!entry) {
      stats.misses += 1;
      const known = tombstones.get(token);
      if (known) return { ok: false, code: known.code || 'expired', detail: known.detail || 'evicted' };
      return { ok: false, code: 'unknown', detail: 'unregistered-token' };
    }
    if (entry.status === 'failed') {
      stats.misses += 1;
      return { ok: false, code: entry.code || 'unreadable', detail: entry.detail || null };
    }
    if (entry.status === 'ready') {
      if (ttlMs > 0 && now() - entry.createdAt > ttlMs) {
        evict(entry, 'expired', 'ttl');
        stats.misses += 1;
        return { ok: false, code: 'expired', detail: 'ttl' };
      }
      if (!verifyCached(entry)) {
        stats.misses += 1;
        return { ok: false, code: 'expired', detail: 'cache-file-invalid' };
      }
      entry.lastAccess = now();
      stats.hits += 1;
      return {
        ok: true,
        file: entry.file,
        name: entry.name,
        size: entry.size,
        md5: entry.md5,
      };
    }
    stats.misses += 1;
    return { ok: false, code: 'not-downloaded', detail: entry.detail || 'download-required' };
  }

  // The request is built only from registered metadata. filePath is the random
  // absolute cache target this registry owns: never the user's file name and
  // never a source path (there is none).
  function downloadRequest(entry, temporary) {
    if (!download || entry.inbound !== true) return null;
    if (!entry.msgId || !entry.peerUid || (entry.chatType !== 1 && entry.chatType !== 2)) return null;
    if (!entry.elementId) return null;
    if (path.dirname(temporary) !== cacheDir || !TEMP_NAME.test(path.basename(temporary))) return null;
    return {
      msgId: String(entry.msgId),
      chatType: entry.chatType,
      peerUid: String(entry.peerUid),
      elementId: entry.elementId,
      fileModelId: '0',
      thumbSize: 0,
      downloadType: 1,
      downSourceType: 0,
      downloadSourceType: 0,
      triggerType: 1,
      filePath: temporary,
    };
  }

  function retryable(read) {
    return read.code === 'missing'
      || read.code === 'metadata-mismatch'
      || (read.code === 'invalid' && read.detail === 'short-read');
  }

  async function fetchFile(entry, request, temporary, timeoutMs) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let callFailed = false;
    stats.downloads += 1;
    const outcome = await downloadWithin(request, Math.max(0, deadline - Date.now()));
    if (outcome.timedOut) {
      callFailed = true;
    } else if (outcome.error) {
      // A rejected call is not the final word: the kernel may still have
      // written the file, so the polling below decides from evidence.
      callFailed = true;
      log('debug', 'file download call failed:', (outcome.error && outcome.error.code) || 'error');
    }
    let last = null;
    try {
      for (;;) {
        // An entry evicted while the kernel worked is tombstoned; writing a
        // copy now would resurrect a file nobody can look up.
        if (entries.get(entry.token) !== entry) {
          safeUnlink(temporary);
          return { ok: false, code: 'expired', detail: 'evicted' };
        }
        // A cache directory swapped while the kernel worked is not read
        // through, even for the temporary file.
        if (cacheDirState() !== null) {
          return fail(entry, 'cache-error', 'directory');
        }
        const read = readDownloaded(entry, temporary);
        if (read.ok) {
          const result = store(entry, temporary);
          if (result.ok) stats.downloaded += 1;
          return result;
        }
        last = read;
        if (!retryable(read)) {
          safeUnlink(temporary);
          return fail(entry, read.code, read.detail);
        }
        const left = deadline - Date.now();
        if (left <= 0) break;
        await wait(Math.min(downloadPollMs, left));
      }
      // Fail closed: the partial file is removed and nothing is served.
      safeUnlink(temporary);
      if (last && last.code === 'metadata-mismatch') return fail(entry, last.code, last.detail);
      entry.status = 'pending';
      entry.code = null;
      entry.detail = null;
      stats.misses += 1;
      stats.timeouts += 1;
      return { ok: false, code: 'timeout', detail: callFailed ? 'download-call' : 'not-written' };
    } finally {
      activeTemps.delete(path.basename(temporary));
      sweepTemporaries();
    }
  }

  function resolve(file, options = {}) {
    const first = get(file);
    if (first.ok || first.code !== 'not-downloaded') return Promise.resolve(first);
    const token = typeof file === 'string' ? file.trim() : '';
    const entry = entries.get(token);
    if (!entry) return Promise.resolve(first);
    const running = inflight.get(token);
    if (running) {
      stats.merged += 1;
      return running;
    }
    // One temporary file per running download. At the cap the request is
    // refused instead of growing the directory without bound.
    if (activeDownloads >= maxConcurrentDownloads) {
      stats.busy += 1;
      return Promise.resolve({ ok: false, code: 'busy', detail: 'download-limit' });
    }
    try {
      // The kernel writes into this directory, so it must exist before the
      // request is sent (the image path can rely on QQ's own media directory).
      ensureCacheDir();
    } catch (error) {
      log('warn', 'file cache directory failed:', (error && error.code) || 'io');
      return Promise.resolve({ ok: false, code: 'cache-error', detail: 'mkdir' });
    }
    const temporary = temporaryPath(token);
    const request = downloadRequest(entry, temporary);
    if (!request) return Promise.resolve(first);
    const timeoutMs = options.timeoutMs === undefined
      ? downloadTimeoutMs
      : Math.max(0, Number(options.timeoutMs) || 0);
    activeTemps.add(path.basename(temporary));
    activeDownloads += 1;
    const task = fetchFile(entry, request, temporary, timeoutMs)
      .finally(() => {
        activeDownloads -= 1;
        inflight.delete(token);
      });
    inflight.set(token, task);
    return task;
  }

  function summary() {
    const states = {};
    for (const entry of entries.values()) states[entry.status] = (states[entry.status] || 0) + 1;
    return {
      enabled,
      sourceRoots: roots.length,
      cacheConfigured: true,
      entries: entries.size,
      ready: readyEntries().length,
      bytes: totalBytes,
      tombstones: tombstones.size,
      download: Boolean(download),
      activeDownloads,
      limits: {
        maxBytes, maxEntries, maxTotalBytes, ttlMs, downloadTimeoutMs, downloadPollMs, maxConcurrentDownloads,
      },
      states,
      stats: { ...stats },
    };
  }

  return {
    register,
    get,
    resolve,
    getAsync: resolve,
    summary,
    tokenPattern: TOKEN_PATTERN,
  };
}

// Attach tokens to a stored message's file elements. `elements` is the raw
// element array from the frame that delivered the record; the source path is
// read from there (only to refuse a non-empty one) and never copied into the
// normalised message. fileName and size stay on the element as QQ sent them.
function registerMessageFiles(registry, message, elements, selfUid) {
  if (!registry || !message || !Array.isArray(message.elems) || !Array.isArray(elements)) return 0;
  let linked = 0;
  const count = Math.min(message.elems.length, elements.length);
  for (let index = 0; index < count; index += 1) {
    const element = message.elems[index];
    if (!element || element.type !== 'file') continue;
    const raw = elements[index];
    const fileElement = raw && typeof raw === 'object' ? raw.fileElement : null;
    if (!fileElement || typeof fileElement !== 'object') continue;
    const token = registry.register({
      msgId: message.msgId,
      index,
      existing: element.attachmentId,
      fileElement,
      chatType: message.chatType,
      peerUid: message.peerUid,
      elementId: safeElementId(raw && raw.elementId) || safeElementId(fileElement.elementId),
      senderUid: message.senderUid,
      selfUid,
    });
    if (token) {
      element.attachmentId = token;
      linked += 1;
    }
  }
  return linked;
}

module.exports = {
  DEFAULTS,
  MAX_BYTES,
  PARTIAL_COVER_BYTES,
  TOKEN_PATTERN,
  TOKEN_PREFIX,
  createFileRegistry,
  registerMessageFiles,
};
