'use strict';
// Inbound voice (PTT) registry (P19-B).
//
// A received voice message reaches the store as a pttElement. Its `filePath`
// is an absolute path inside QQ's private Ptt media directory and must never
// be handed to an OneBot client: it identifies the account, the profile and
// the file layout. Instead every stored audio element gets an opaque token and
// the path stays in this registry:
//
//   pttElement.filePath  ──register──▶  orec_<32 hex>  ──record.get──▶  copy
//
// Rules, all enforced here rather than in the front-end:
//   * only a real inbound voice of a private or group chat is registered:
//     chatType 1/2, sender and self uid known and different. A message of this
//     account itself, or one whose direction cannot be decided, stays out;
//   * the element must describe one small voice file: a positive fileSize
//     (string or number), a 32-hex md5HexStr and an absolute filePath that is
//     lexically inside one configured root. A relative path, a path outside
//     every root or a missing digest is refused, never stored;
//   * a source must resolve (symlinks included) inside one configured root;
//     the opened descriptor is checked again through /proc/self/fd so a path
//     swapped after the first check cannot escape. Links, FIFOs and other
//     non-regular files are refused;
//   * the cached copy must be a regular file with the complete expected size,
//     the expected lower-case MD5 and a real SILK header (0x02 + #!SILK_V3).
//     The format is decided from the bytes, never from QQ's .amr file name;
//   * the copy lives under a 0700 directory as <token>.silk with mode 0600, is
//     bounded by entry count, total bytes and a TTL, and is removed on
//     eviction. The cache directory is identified by device and inode and is
//     never traversed when it is a link or has been replaced; every open
//     refuses links and never blocks on a FIFO;
//   * a not-yet-written voice is requested from the kernel only for an inbound
//     element this instance registered (sender uid known and different from
//     the account's own uid), only with a usable element id, only while its
//     source path is under an allowed root, and only on an explicit
//     record.get. The wait is bounded, the file is re-read and validated,
//     concurrent requests share one download, a timeout stays retryable, and
//     an entry evicted mid-flight is never written again;
//   * failures are short codes; no path, file name or QQ id is ever part of a
//     token, a result or a log line.
//
// The registry is in-memory on purpose, exactly like the image and file
// registries: the token is persisted with the message (bot-store), everything
// else is not; after a restart an old token answers `unknown` until QQ
// delivers the message again.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN_PREFIX = 'orec_';
const TOKEN_PATTERN = /^orec_[a-f0-9]{32}$/;
// One voice message is small. The cap is hard: a configured value may lower it
// for a deployment, never raise it.
const MAX_BYTES = 2 * 1024 * 1024;
// A real SILK v3 file starts with 0x02 followed by the magic. The bytes decide
// the format; the .amr name QQ uses is not evidence.
const SILK_PREFIX = 0x02;
const SILK_MAGIC = Buffer.from('#!SILK_V3', 'latin1');
const DEFAULTS = Object.freeze({
  maxBytes: MAX_BYTES,
  maxEntries: 128,
  maxTotalBytes: 64 * 1024 * 1024,
  ttlMs: 24 * 60 * 60 * 1000,
  downloadTimeoutMs: 15000,
  downloadPollMs: 100,
  // Each concurrent download may still be writing one source file; the cap
  // keeps a flood of tokens from starting them without bound.
  maxConcurrentDownloads: 4,
});
const ENTRY_FACTOR = 4;
const TOMBSTONE_FACTOR = 8;
// Names this registry itself creates. Anything else in the cache directory is
// somebody else's file and is never touched.
const FINAL_NAME = /^orec_[a-f0-9]{32}\.silk$/;
const TEMP_NAME = /^\.orec_[a-f0-9]{32}\.\d+\.\d+\.part$/;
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

function nonNegativeInteger(value) {
  const number = finiteNumber(value);
  return number !== null && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function md5Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value) ? value.toLowerCase() : null;
}

function cleanUid(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && !text.includes('\0') ? text : null;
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

// A real SILK v3 payload: 0x02 then the magic. Read from the bytes only.
function isSilk(bytes) {
  return Buffer.isBuffer(bytes)
    && bytes.length >= SILK_MAGIC.length + 1
    && bytes[0] === SILK_PREFIX
    && bytes.subarray(1, SILK_MAGIC.length + 1).equals(SILK_MAGIC);
}

function expectedFromPtt(ptt) {
  const value = ptt && typeof ptt === 'object' ? ptt : {};
  const size = positiveInteger(value.fileSize);
  const digest = md5Hex(value.md5HexStr);
  const source = typeof value.filePath === 'string'
    && value.filePath !== '' && !value.filePath.includes('\0') && path.isAbsolute(value.filePath)
    ? value.filePath
    : null;
  return {
    size: size !== null && size <= MAX_BYTES ? size : null,
    md5: digest,
    sourcePath: source,
    // Kept as metadata only; it is never joined to a path.
    uuid: cleanUid(value.fileUuid),
    duration: nonNegativeInteger(value.duration),
    valid: Boolean(size !== null && size <= MAX_BYTES && digest && source),
  };
}

function classifyError(error) {
  const code = error && error.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { code: 'missing', detail: 'source-gone' };
  if (code === 'EACCES' || code === 'EPERM') return { code: 'permission-denied', detail: code };
  if (code === 'ELOOP') return { code: 'denied', detail: 'symlink' };
  if (code === 'EISDIR') return { code: 'invalid', detail: 'not-a-file' };
  if (code === 'EMFILE' || code === 'ENFILE') return { code: 'unreadable', detail: code };
  return { code: 'unreadable', detail: code || 'io' };
}

function createRecordRegistry(options = {}) {
  const enabled = options.enabled !== false;
  const roots = (Array.isArray(options.roots) ? options.roots : [])
    .filter((root) => typeof root === 'string' && path.isAbsolute(root) && !root.includes('\0'))
    .map((root) => path.resolve(root));
  const cacheDir = path.resolve(String(options.cacheDir || path.join(process.cwd(), 'oicq-records')));
  const maxBytes = Math.min(MAX_BYTES, Math.max(1, Number(options.maxBytes) || MAX_BYTES));
  const maxEntries = Math.max(1, Number(options.maxEntries) || DEFAULTS.maxEntries);
  const configuredTotal = Number(options.maxTotalBytes);
  const maxTotalBytes = Math.max(maxBytes,
    Number.isFinite(configuredTotal) && configuredTotal > 0 ? configuredTotal : DEFAULTS.maxTotalBytes);
  // 0 is a meaningful value (no time-based expiry), so it cannot share the
  // `|| default` shorthand the numeric limits use.
  const ttlMs = options.ttlMs === undefined || options.ttlMs === null
    ? DEFAULTS.ttlMs
    : Math.max(0, Number(options.ttlMs) || 0);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  // Optional kernel bridge for the not-yet-written case. It receives only the
  // request object built from a registered inbound entry; the registry never
  // hands out a QQ path and never retries on its own after a timeout.
  const download = typeof options.download === 'function' ? options.download : null;
  const downloadTimeoutMs = options.downloadTimeoutMs === undefined || options.downloadTimeoutMs === null
    ? DEFAULTS.downloadTimeoutMs
    : Math.max(0, Number(options.downloadTimeoutMs) || 0);
  const downloadPollMs = Math.max(10, Number(options.downloadPollMs) || DEFAULTS.downloadPollMs);
  const maxConcurrentDownloads = Math.min(32,
    Math.max(1, Number(options.maxConcurrentDownloads) || DEFAULTS.maxConcurrentDownloads));

  const entries = new Map(); // token → entry
  const tombstones = new Map(); // token → {code, detail, at}
  const inflight = new Map(); // token → promise, so one voice is downloaded once
  let totalBytes = 0;
  let temporarySeq = 0;
  let activeDownloads = 0;
  const stats = {
    registered: 0, copied: 0, hits: 0, misses: 0, evicted: 0, rejected: 0, cleaned: 0,
    downloads: 0, downloaded: 0, timeouts: 0, merged: 0, busy: 0,
  };

  // ---------------------------------------------------------------- cache dir
  // The records directory is identified by device and inode. A pre-planted link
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

  // Tokens do not survive a restart, so a cache file left by a previous process
  // can never be served again. Only names this registry creates are removed.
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

  function rootFor(realFile) {
    for (const root of roots) {
      let realRoot;
      try {
        realRoot = fs.realpathSync(root);
      } catch {
        continue;
      }
      if (within(realRoot, realFile)) return realRoot;
    }
    return null;
  }

  function fdRealPath(fd) {
    try {
      return fs.realpathSync(`/proc/self/fd/${fd}`);
    } catch {
      return null;
    }
  }

  // Registration accepts only a path that is already lexically inside a
  // configured root. The real resolution is checked again before any read.
  function sourceAllowed(source) {
    if (typeof source !== 'string' || !source || source.includes('\0') || !path.isAbsolute(source)) {
      return false;
    }
    const resolved = path.resolve(source);
    return roots.some((root) => within(path.resolve(root), resolved));
  }

  // Containment for a source that may not exist yet (the not-downloaded case).
  // The declared path must sit under a configured root lexically, and the
  // nearest existing ancestor must still resolve inside the real root, so a
  // symlinked directory cannot aim the download trigger outside the allow-list.
  // A path that already exists is checked by readSource instead.
  function downloadRoot(source) {
    if (typeof source !== 'string' || !source || source.includes('\0') || !path.isAbsolute(source)) return null;
    const resolved = path.resolve(source);
    for (const root of roots) {
      if (!within(path.resolve(root), resolved)) continue;
      let realRoot;
      try {
        realRoot = fs.realpathSync(root);
      } catch {
        continue;
      }
      let ancestor = path.dirname(resolved);
      for (;;) {
        try {
          const realAncestor = fs.realpathSync(ancestor);
          if (realAncestor === realRoot || within(realRoot, realAncestor)) return realRoot;
          break;
        } catch (error) {
          if (!error || error.code !== 'ENOENT') break;
          const up = path.dirname(ancestor);
          if (up === ancestor) break;
          ancestor = up;
        }
      }
    }
    return null;
  }

  // Read one source through a descriptor and decide whether it is the voice
  // element QQ described. Nothing in the returned error carries the path.
  function readSource(entry) {
    const source = entry.sourcePath;
    if (typeof source !== 'string' || !source || source.includes('\0') || !path.isAbsolute(source)) {
      return { ok: false, code: 'denied', detail: 'invalid-source-path' };
    }
    // The final component must not itself be a link, even one that resolves
    // back inside the root: a voice file is plain data, not an indirection.
    try {
      if (fs.lstatSync(source).isSymbolicLink()) {
        return { ok: false, code: 'denied', detail: 'symlink' };
      }
    } catch (error) {
      const classified = classifyError(error);
      return { ok: false, code: classified.code, detail: classified.detail };
    }
    let real;
    try {
      real = fs.realpathSync(source);
    } catch (error) {
      const classified = classifyError(error);
      return { ok: false, code: classified.code, detail: classified.detail };
    }
    if (!rootFor(real)) return { ok: false, code: 'denied', detail: 'outside-source-root' };

    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
      | (fs.constants.O_CLOEXEC || 0);
    let fd = null;
    try {
      fd = fs.openSync(real, flags);
    } catch (error) {
      const classified = classifyError(error);
      return { ok: false, code: classified.code, detail: classified.detail };
    }
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile()) return { ok: false, code: 'invalid', detail: 'not-a-file' };
      if (!info.size) return { ok: false, code: 'invalid', detail: 'empty-file' };
      if (info.size > maxBytes) return { ok: false, code: 'too-large', detail: 'size-limit' };
      // Linux: the descriptor, not the checked string, is what gets served.
      if (process.platform === 'linux') {
        const viaFd = fdRealPath(fd);
        if (!viaFd || !rootFor(viaFd)) return { ok: false, code: 'denied', detail: 'descriptor-outside-root' };
      }
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!read) return { ok: false, code: 'invalid', detail: 'short-read' };
        offset += read;
      }
      if (entry.size !== null && entry.size !== bytes.length) {
        return { ok: false, code: 'metadata-mismatch', detail: 'size' };
      }
      const digest = crypto.createHash('md5').update(bytes).digest('hex');
      if (entry.md5 && entry.md5 !== digest) {
        return { ok: false, code: 'metadata-mismatch', detail: 'md5' };
      }
      if (!isSilk(bytes)) return { ok: false, code: 'unsupported-format', detail: 'header' };
      return { ok: true, bytes, md5: digest };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already gone */
      }
    }
  }

  function temporaryPath(token) {
    // Random token + pid + sequence: the name never contains a user file name,
    // an extension or a source path.
    return path.join(cacheDir, `.${token}.${process.pid}.${temporarySeq++}.part`);
  }

  function writeTemporary(entry, bytes) {
    let temporary = null;
    let fd = null;
    try {
      ensureCacheDir();
      temporary = temporaryPath(entry.token);
      fd = fs.openSync(temporary,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
        | fs.constants.O_NOFOLLOW | (fs.constants.O_CLOEXEC || 0), 0o600);
      let offset = 0;
      while (offset < bytes.length) {
        offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
      }
      try {
        fs.fsyncSync(fd);
      } catch {
        /* some filesystems refuse fsync on a regular file; the rename is still atomic */
      }
      fs.closeSync(fd);
      fd = null;
      return temporary;
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already gone */
        }
      }
      if (temporary) {
        try {
          fs.unlinkSync(temporary);
        } catch {
          /* nothing to clean */
        }
      }
      log('warn', 'record cache write failed:', (error && error.code) || 'io');
      return null;
    }
  }

  // Move a fully written temporary file into place and verify the destination
  // again through a descriptor: size, MD5, SILK header, one link, regular file.
  function finalize(entry, temporary) {
    try {
      ensureCacheDir();
    } catch (error) {
      safeUnlink(temporary);
      log('warn', 'record cache directory failed:', (error && error.code) || 'io');
      return fail(entry, 'cache-error', 'directory');
    }
    const finalFile = path.join(cacheDir, `${entry.token}.silk`);
    try {
      fs.renameSync(temporary, finalFile);
    } catch (error) {
      safeUnlink(temporary);
      log('warn', 'record cache rename failed:', (error && error.code) || 'io');
      return fail(entry, 'cache-error', 'rename');
    }
    let fd = null;
    try {
      fd = fs.openSync(finalFile, CACHE_OPEN_FLAGS);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size) {
        throw Object.assign(new Error('bad cache file'), { code: 'EBADF' });
      }
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!read) throw Object.assign(new Error('short read'), { code: 'EBADF' });
        offset += read;
      }
      const digest = crypto.createHash('md5').update(bytes).digest('hex');
      if (digest !== entry.md5 || !isSilk(bytes)) {
        throw Object.assign(new Error('bad cache contents'), { code: 'EBADF' });
      }
      // The copied file is ours and stays private.
      fs.fchmodSync(fd, 0o600);
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already gone */
        }
        fd = null;
      }
      safeUnlink(finalFile);
      log('warn', 'record cache verify failed:', (error && error.code) || 'io');
      return fail(entry, 'cache-error', 'verify');
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already gone */
        }
      }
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
    return { ok: true, file: entry.file, size: entry.size, md5: entry.md5, format: 'silk' };
  }

  function fail(entry, code, detail) {
    entry.status = 'failed';
    entry.code = code;
    entry.detail = detail || null;
    stats.misses += 1;
    stats.rejected += 1;
    return { ok: false, code };
  }

  function storeBytes(entry, bytes, digest) {
    // The registry trusts only its own verified read, never a caller value.
    if (entry.md5 && digest !== entry.md5) return fail(entry, 'metadata-mismatch', 'md5');
    const temporary = writeTemporary(entry, bytes);
    if (!temporary) return fail(entry, 'cache-error', 'write');
    return finalize(entry, temporary);
  }

  function materialize(entry) {
    const read = readSource(entry);
    if (!read.ok) return fail(entry, read.code, read.detail);
    return storeBytes(entry, read.bytes, read.md5);
  }

  function register({
    msgId, index, existing, pttElement, chatType, peerUid, elementId, senderUid, selfUid,
  } = {}) {
    if (!enabled || roots.length === 0) return null;
    // A cache directory that is a link, unreadable or replaced is not used:
    // no token is handed out for a place that must never be traversed.
    const cacheState = cacheDirState();
    if (cacheState !== null && cacheState !== 'missing') return null;
    const id = msgId === undefined || msgId === null ? '' : String(msgId);
    if (!id) return null;
    const position = Number.isInteger(index) && index >= 0 ? index : 0;
    const expected = expectedFromPtt(pttElement);
    if (!expected.valid || expected.size > maxBytes) {
      stats.rejected += 1;
      return null;
    }
    if (!sourceAllowed(expected.sourcePath)) {
      stats.rejected += 1;
      return null;
    }
    const type = Number(chatType);
    if (type !== 1 && type !== 2) {
      stats.rejected += 1;
      return null;
    }
    const peer = cleanUid(peerUid);
    if (!peer) {
      stats.rejected += 1;
      return null;
    }
    const element = safeElementId(elementId);
    // Direction is identity, never sendType: both uids must be known and differ.
    const sender = cleanUid(senderUid);
    const self = cleanUid(selfUid);
    if (!sender || !self || sender === self) {
      stats.rejected += 1;
      return null;
    }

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
        sourcePath: expected.sourcePath,
        size: expected.size,
        md5: expected.md5,
        uuid: expected.uuid,
        duration: expected.duration,
        // Kernel request fields, kept with the entry so a download never has
        // to re-read the message store or trust a caller-supplied id.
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
      const changed = entry.size !== expected.size || entry.md5 !== expected.md5
        || entry.sourcePath !== expected.sourcePath || entry.uuid !== expected.uuid;
      if (changed) {
        dropFile(entry);
        entry.size = expected.size;
        entry.md5 = expected.md5;
        entry.sourcePath = expected.sourcePath;
        entry.uuid = expected.uuid;
        entry.status = 'pending';
        entry.code = null;
        entry.detail = null;
      }
      entry.duration = expected.duration;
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

  // A ready entry is served only while the cached bytes still match what was
  // registered: same size, same MD5, still a SILK payload, opened without
  // following a link.
  function verifyCached(entry) {
    if (cacheDirState() !== null) {
      evict(entry, 'expired', 'cache-dir-invalid');
      return false;
    }
    let fd = null;
    let problem = null;
    try {
      fd = fs.openSync(entry.file, CACHE_OPEN_FLAGS);
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size !== entry.size) {
        problem = 'cache-file-invalid';
      } else {
        const bytes = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < bytes.length) {
          const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!read) break;
          offset += read;
        }
        const digest = offset === bytes.length
          ? crypto.createHash('md5').update(bytes).digest('hex')
          : null;
        if (digest !== entry.md5 || !isSilk(bytes)) problem = 'cache-file-corrupt';
      }
    } catch {
      problem = 'cache-file-missing';
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already gone */
        }
      }
    }
    if (problem) {
      evict(entry, 'expired', problem);
      return false;
    }
    return true;
  }

  function get(file) {
    const token = typeof file === 'string' ? file.trim() : '';
    if (!isToken(token)) {
      stats.misses += 1;
      return { ok: false, code: 'invalid-token' };
    }
    if (!enabled || roots.length === 0) {
      stats.misses += 1;
      return { ok: false, code: 'disabled' };
    }
    const entry = entries.get(token);
    if (!entry) {
      stats.misses += 1;
      const known = tombstones.get(token);
      return { ok: false, code: known ? (known.code || 'expired') : 'unknown' };
    }
    if (entry.status === 'failed') {
      stats.misses += 1;
      return { ok: false, code: entry.code || 'unreadable' };
    }
    if (entry.status === 'ready') {
      if (ttlMs > 0 && now() - entry.createdAt > ttlMs) {
        evict(entry, 'expired', 'ttl');
        stats.misses += 1;
        return { ok: false, code: 'expired' };
      }
      if (!verifyCached(entry)) {
        stats.misses += 1;
        return { ok: false, code: 'expired' };
      }
      entry.lastAccess = now();
      stats.hits += 1;
      return { ok: true, file: entry.file, size: entry.size, md5: entry.md5, format: 'silk' };
    }
    return materialize(entry);
  }

  function wait(ms) {
    return new Promise((resolvePromise) => {
      setTimeout(resolvePromise, ms);
    });
  }

  // The request is built only from what registration stored: no caller-supplied
  // id, no QQ path and no external URL can enter it. filePath stays empty so
  // the client keeps its own target (the registered source path).
  function downloadRequest(entry) {
    if (!download || entry.inbound !== true) return null;
    if (!entry.msgId || !entry.peerUid || (entry.chatType !== 1 && entry.chatType !== 2)) return null;
    if (!entry.elementId) return null;
    if (!downloadRoot(entry.sourcePath)) return null;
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
      filePath: '',
    };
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

  function retryable(read) {
    return read.code === 'missing'
      || read.code === 'metadata-mismatch'
      || (read.code === 'invalid' && (read.detail === 'short-read' || read.detail === 'empty-file'));
  }

  async function fetchVoice(entry, request, timeoutMs) {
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
      log('debug', 'record download call failed:', (outcome.error && outcome.error.code) || 'error');
    }
    let last = null;
    for (;;) {
      // The entry may have been evicted while the kernel was working. Its
      // token is already tombstoned, so writing a copy now would resurrect a
      // file nobody can look up: stop instead.
      if (entries.get(entry.token) !== entry) return { ok: false, code: 'expired' };
      const read = readSource(entry);
      if (read.ok) {
        const result = storeBytes(entry, read.bytes, read.md5);
        if (result.ok) stats.downloaded += 1;
        return result;
      }
      last = read;
      if (!retryable(read)) return fail(entry, read.code, read.detail);
      const left = deadline - Date.now();
      if (left <= 0) break;
      await wait(Math.min(downloadPollMs, left));
    }
    if (last && last.code === 'metadata-mismatch') return fail(entry, last.code, last.detail);
    entry.status = 'pending';
    entry.code = null;
    entry.detail = null;
    stats.misses += 1;
    stats.timeouts += 1;
    return { ok: false, code: 'timeout' };
  }

  function resolve(file, options = {}) {
    const first = get(file);
    if (first.ok || !['missing', 'metadata-mismatch'].includes(first.code)) return Promise.resolve(first);
    const token = typeof file === 'string' ? file.trim() : '';
    const entry = entries.get(token);
    if (!entry) return Promise.resolve(first);
    const request = downloadRequest(entry);
    if (!request) return Promise.resolve(first);
    const running = inflight.get(token);
    if (running) {
      stats.merged += 1;
      return running;
    }
    if (activeDownloads >= maxConcurrentDownloads) {
      stats.busy += 1;
      return Promise.resolve({ ok: false, code: 'busy' });
    }
    const timeoutMs = options.timeoutMs === undefined
      ? downloadTimeoutMs
      : Math.max(0, Number(options.timeoutMs) || 0);
    activeDownloads += 1;
    const task = fetchVoice(entry, request, timeoutMs)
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

// Attach tokens to a stored message's audio elements. `elements` is the raw
// element array from the frame that delivered the record: the source path is
// read from there and never copied into the normalised message.
function registerMessageRecords(registry, message, elements, selfUid) {
  if (!registry || !message || !Array.isArray(message.elems) || !Array.isArray(elements)) return 0;
  let linked = 0;
  const count = Math.min(message.elems.length, elements.length);
  for (let index = 0; index < count; index += 1) {
    const element = message.elems[index];
    if (!element || element.type !== 'audio') continue;
    const raw = elements[index];
    const ptt = raw && typeof raw === 'object' ? raw.pttElement : null;
    if (!ptt || typeof ptt !== 'object') continue;
    const token = registry.register({
      msgId: message.msgId,
      index,
      existing: element.recordId,
      pttElement: ptt,
      chatType: message.chatType,
      peerUid: message.peerUid,
      // The outer element carries it on some captures, the ptt element on
      // others; either is the same kernel id.
      elementId: safeElementId(raw && raw.elementId) || safeElementId(ptt.elementId),
      senderUid: message.senderUid,
      selfUid,
    });
    if (token) {
      element.recordId = token;
      linked += 1;
    }
  }
  return linked;
}

module.exports = {
  DEFAULTS,
  MAX_BYTES,
  TOKEN_PATTERN,
  TOKEN_PREFIX,
  createRecordRegistry,
  isSilk,
  registerMessageRecords,
};
