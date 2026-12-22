'use strict';
// Inbound original-image registry (P15).
//
// A message image reaches the store as a picElement. Its `sourcePath` is a
// path inside QQ's own media cache, which must never be handed to an OneBot
// client: it identifies the account, the profile and the file layout. Instead
// every stored image element gets an opaque token and the path stays in this
// registry:
//
//   picElement.sourcePath  ──register──▶  token  ──get──▶  copy under <cacheDir>
//
// Rules, all enforced here rather than in the front-end:
//   * a source must resolve (symlinks included) inside one configured root;
//   * the opened descriptor is checked again through /proc/self/fd so a path
//     swapped after the first check cannot escape;
//   * the file must be a regular image whose size, MD5 and dimensions agree
//     with the picElement metadata when QQ provides them; a thumbnail that
//     does not match the original metadata is rejected, never served;
//   * the copy lives under a 0700 directory with a 0600 file, is bounded by
//     entry count, total bytes and a TTL, and is removed on eviction;
//   * a not-yet-downloaded original is requested from the kernel only for an
//     inbound element this instance registered (sender uid known and different
//     from the account's own uid), only with a usable element id, only while
//     its source path is under an allowed root, and only on an explicit
//     resolve()/get_image. The wait is bounded, the file is re-read and
//     validated, concurrent requests share one download, a timeout stays
//     retryable, and an entry evicted mid-flight is never written again;
//   * failures are returned as short codes; no path, file name or QQ id is
//     ever part of a token, a result or a log line.
//
// The registry is in-memory on purpose. The token is persisted with the
// message (bot-store), the source path is not; after a restart an old token
// answers `unknown` until QQ delivers the message again.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN_PREFIX = 'oicq-image-';
const TOKEN_PATTERN = /^oicq-image-[0-9a-f]{32}$/;
const DEFAULTS = Object.freeze({
  maxBytes: 16 * 1024 * 1024,
  maxEntries: 128,
  maxTotalBytes: 256 * 1024 * 1024,
  ttlMs: 24 * 60 * 60 * 1000,
  // How long an explicit get_image may wait for the kernel download to write
  // the original, and how often the file is re-read while waiting.
  downloadTimeoutMs: 15000,
  downloadPollMs: 100,
});
// Metadata entries are cheap compared with a copied file, but still bounded:
// a flood of broken images must not grow the process without limit.
const ENTRY_FACTOR = 4;
const TOMBSTONE_FACTOR = 8;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function positiveNumber(value) {
  const number = finiteNumber(value);
  return number !== null && number > 0 ? number : null;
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

function expectedFromPic(pic) {
  const value = pic && typeof pic === 'object' ? pic : {};
  return {
    size: positiveNumber(value.fileSize),
    md5: md5Hex(value.md5HexStr),
    // Deliberately only picWidth/picHeight: thumbWidth/thumbHeight describe a
    // different file and using them to validate the original would hide the
    // exact mix-up this registry has to reject.
    width: positiveNumber(value.picWidth),
    height: positiveNumber(value.picHeight),
    thumbWidth: positiveNumber(value.thumbWidth),
    thumbHeight: positiveNumber(value.thumbHeight),
    thumbPath: typeof value.thumbPath === 'string' && value.thumbPath ? value.thumbPath : null,
    original: typeof value.original === 'boolean' ? value.original : null,
  };
}

function mergeExpected(base, next) {
  const out = { ...base };
  for (const [key, value] of Object.entries(next)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

function dimensionsMatch(width, height, expectedWidth, expectedHeight) {
  if (!width || !height || !expectedWidth || !expectedHeight) return true;
  return (width === expectedWidth && height === expectedHeight)
    || (width === expectedHeight && height === expectedWidth);
}

// Format comes from the bytes, never from QQ's file name. The extension of a
// cached copy is therefore decided here as well.
function sniffImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ext: 'png', mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const length = bytes.readUInt16BE(offset + 2);
      if (length < 2) break;
      const sof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (sof && offset + 9 <= bytes.length) {
        return {
          ext: 'jpg',
          mime: 'image/jpeg',
          height: bytes.readUInt16BE(offset + 5),
          width: bytes.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + length;
    }
    return { ext: 'jpg', mime: 'image/jpeg', width: null, height: null };
  }
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('latin1')) && bytes.length >= 10) {
    return {
      ext: 'gif',
      mime: 'image/gif',
      width: bytes.readUInt16LE(6),
      height: bytes.readUInt16LE(8),
    };
  }
  if (bytes.length >= 30 && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
      && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    const chunk = bytes.subarray(12, 16).toString('latin1');
    if (chunk === 'VP8X') {
      return {
        ext: 'webp',
        mime: 'image/webp',
        width: 1 + bytes.readUIntLE(24, 3),
        height: 1 + bytes.readUIntLE(27, 3),
      };
    }
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      return {
        ext: 'webp',
        mime: 'image/webp',
        width: bytes.readUInt16LE(26) & 0x3fff,
        height: bytes.readUInt16LE(28) & 0x3fff,
      };
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21);
      return {
        ext: 'webp',
        mime: 'image/webp',
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >> 14) & 0x3fff),
      };
    }
    return { ext: 'webp', mime: 'image/webp', width: null, height: null };
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) {
    return {
      ext: 'bmp',
      mime: 'image/bmp',
      width: Math.abs(bytes.readInt32LE(18)),
      height: Math.abs(bytes.readInt32LE(22)),
    };
  }
  return null;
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

function createImageRegistry(options = {}) {
  const enabled = options.enabled !== false;
  const roots = (Array.isArray(options.roots) ? options.roots : [])
    .filter((root) => typeof root === 'string' && path.isAbsolute(root) && !root.includes('\0'))
    .map((root) => path.resolve(root));
  const cacheDir = path.resolve(String(options.cacheDir || path.join(process.cwd(), 'oicq-images')));
  const maxBytes = Math.max(1024, Number(options.maxBytes) || DEFAULTS.maxBytes);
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
  // Optional kernel bridge for the not-yet-downloaded case. It receives only
  // the request object built from a registered inbound entry; the registry
  // never hands out a QQ path and never retries on its own after a timeout.
  const download = typeof options.download === 'function' ? options.download : null;
  const downloadTimeoutMs = options.downloadTimeoutMs === undefined || options.downloadTimeoutMs === null
    ? DEFAULTS.downloadTimeoutMs
    : Math.max(0, Number(options.downloadTimeoutMs) || 0);
  const downloadPollMs = Math.max(10, Number(options.downloadPollMs) || DEFAULTS.downloadPollMs);

  const entries = new Map(); // token → entry (ready and failed states)
  const tombstones = new Map(); // token → {code, detail, at}
  const inflight = new Map(); // token → promise, so one image is downloaded once
  let totalBytes = 0;
  let temporarySeq = 0;
  const stats = {
    registered: 0, copied: 0, hits: 0, misses: 0, evicted: 0, rejected: 0, cleaned: 0,
    downloads: 0, downloaded: 0, timeouts: 0, merged: 0,
  };

  // Tokens do not survive a restart (the registry is in memory), so a cache
  // file left by a previous process can never be served again. Removing it at
  // start is what keeps the directory bounded across restarts instead of only
  // within one process. Only names this registry itself creates are touched;
  // cacheDir is per instance (the default is under the instance data root).
  function cleanCache() {
    let names;
    try {
      names = fs.readdirSync(cacheDir, { withFileTypes: true });
    } catch {
      return;
    }
    const finalName = /^oicq-image-[0-9a-f]{32}\.(png|jpg|gif|webp|bmp)$/;
    const temporaryName = /^\.oicq-image-[0-9a-f]{32}\.\d+\.\d+\.tmp$/;
    for (const item of names) {
      if (!item.isFile() || !(finalName.test(item.name) || temporaryName.test(item.name))) continue;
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
    if (path.dirname(resolved) !== cacheDir || !isToken(path.basename(resolved).split('.')[0])) return false;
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
    entry.size = 0;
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

  // Read one source through a descriptor and decide whether it is the original
  // image QQ described. Nothing in the returned error carries the path.
  function readSource(entry) {
    const source = entry.sourcePath;
    if (typeof source !== 'string' || !source || source.includes('\0') || !path.isAbsolute(source)) {
      return { ok: false, code: 'denied', detail: 'invalid-source-path' };
    }
    let real;
    try {
      real = fs.realpathSync(source);
    } catch (error) {
      const classified = classifyError(error);
      return { ok: false, code: classified.code, detail: classified.detail };
    }
    if (!rootFor(real)) return { ok: false, code: 'denied', detail: 'outside-source-root' };
    const expected = entry.expected;
    if (expected.thumbPath) {
      try {
        if (fs.realpathSync(expected.thumbPath) === real) {
          return { ok: false, code: 'metadata-mismatch', detail: 'thumbnail-path' };
        }
      } catch {
        /* thumb path is optional evidence */
      }
    }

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
      if (expected.size !== null && expected.size !== bytes.length) {
        return { ok: false, code: 'metadata-mismatch', detail: 'size' };
      }
      if (expected.md5 && expected.md5 !== crypto.createHash('md5').update(bytes).digest('hex')) {
        return { ok: false, code: 'metadata-mismatch', detail: 'md5' };
      }
      const sniff = sniffImage(bytes);
      if (!sniff) return { ok: false, code: 'unsupported-format', detail: 'header' };
      if (sniff.width && sniff.height
          && !dimensionsMatch(sniff.width, sniff.height, expected.width, expected.height)) {
        const thumb = Boolean(expected.thumbWidth && expected.thumbHeight)
          && dimensionsMatch(sniff.width, sniff.height, expected.thumbWidth, expected.thumbHeight);
        return {
          ok: false,
          code: 'metadata-mismatch',
          detail: thumb ? 'thumbnail-dimensions' : 'dimensions',
        };
      }
      if ((!sniff.width || !sniff.height) && expected.width && expected.height) {
        return { ok: false, code: 'metadata-mismatch', detail: 'dimensions-unreadable' };
      }
      return { ok: true, bytes, sniff, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already gone */
      }
    }
  }

  function ensureCacheDir() {
    // mkdir alone is enough: stat/access on the data root are answered with
    // ENOENT by the observation-surface layer, while directory creation and
    // open are not. Recursive mkdir is a no-op for an existing directory and
    // throws for an existing non-directory.
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  }

  function storeCopy(entry, bytes, sniff) {
    ensureCacheDir();
    const finalFile = path.join(cacheDir, `${entry.token}.${sniff.ext}`);
    const temporary = path.join(cacheDir, `.${entry.token}.${process.pid}.${temporarySeq++}.tmp`);
    let fd = null;
    try {
      fd = fs.openSync(temporary,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
        | fs.constants.O_NOFOLLOW | (fs.constants.O_CLOEXEC || 0), 0o600);
      fs.writeFileSync(fd, bytes);
      try {
        fs.fsyncSync(fd);
      } catch {
        /* some filesystems refuse fsync on a regular file; the rename is still atomic */
      }
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temporary, finalFile);
      return finalFile;
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already gone */
        }
      }
      try {
        fs.unlinkSync(temporary);
      } catch {
        /* nothing to clean */
      }
      log('warn', 'image cache write failed:', (error && error.code) || 'io');
      return null;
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

  function storeRead(entry, read) {
    const file = storeCopy(entry, read.bytes, read.sniff);
    if (!file) return fail(entry, 'cache-error', 'write');
    entry.status = 'ready';
    entry.code = null;
    entry.detail = null;
    entry.file = file;
    entry.size = read.bytes.length;
    entry.sha256 = read.sha256;
    entry.mime = read.sniff.mime;
    entry.width = read.sniff.width;
    entry.height = read.sniff.height;
    entry.createdAt = now();
    entry.lastAccess = now();
    totalBytes += entry.size;
    stats.copied += 1;
    stats.misses += 1;
    enforceLimits();
    return {
      ok: true,
      file: entry.file,
      size: entry.size,
      sha256: entry.sha256,
      mime: entry.mime,
      width: entry.width,
      height: entry.height,
    };
  }

  function materialize(entry) {
    if (!entry.sourcePath) {
      entry.status = 'not-downloaded';
      entry.code = 'not-downloaded';
      entry.detail = 'no-source-path';
      stats.misses += 1;
      return { ok: false, code: 'not-downloaded', detail: 'no-source-path' };
    }
    const read = readSource(entry);
    if (!read.ok) return fail(entry, read.code, read.detail);
    return storeRead(entry, read);
  }

  function register({
    msgId, index, existing, pic, chatType, peerUid, elementId, senderUid, selfUid,
  } = {}) {
    if (!enabled || roots.length === 0) return null;
    const id = msgId === undefined || msgId === null ? '' : String(msgId);
    if (!id) return null;
    const position = Number.isInteger(index) && index >= 0 ? index : 0;
    const value = pic && typeof pic === 'object' ? pic : {};
    const source = typeof value.sourcePath === 'string' && value.sourcePath ? value.sourcePath : null;
    const expected = expectedFromPic(value);
    const type = Number(chatType);
    const peer = typeof peerUid === 'string' && peerUid && !peerUid.includes('\0') ? peerUid : null;
    const element = safeElementId(elementId);
    // Direction is decided by identity, never by sendType: real inbound images
    // from other accounts carry 0 there. Both uids must be known and differ.
    const sender = cleanUid(senderUid);
    const self = cleanUid(selfUid);
    const direction = sender && self ? (sender === self ? 'self' : 'inbound') : 'unknown';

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
        sourcePath: source,
        expected,
        // Kernel request fields, kept with the entry so a download never has
        // to re-read the message store or trust a caller-supplied id.
        chatType: type === 1 || type === 2 ? type : null,
        peerUid: peer,
        elementId: element,
        inbound: direction === 'inbound',
        status: 'pending',
        code: null,
        detail: null,
        file: null,
        size: 0,
        sha256: null,
        mime: null,
        width: null,
        height: null,
        createdAt: now(),
        lastAccess: now(),
      };
      entries.set(token, entry);
      tombstones.delete(token);
    } else {
      const before = entry.expected;
      if (source && source !== entry.sourcePath) {
        dropFile(entry);
        entry.sourcePath = source;
        entry.status = 'pending';
        entry.code = null;
        entry.detail = null;
      } else if (!entry.sourcePath && source) {
        entry.sourcePath = source;
        if (entry.status === 'not-downloaded') entry.status = 'pending';
      }
      const merged = mergeExpected(before, expected);
      const changed = ['size', 'md5', 'width', 'height', 'thumbWidth', 'thumbHeight', 'thumbPath']
        .some((key) => before[key] !== merged[key]);
      entry.expected = merged;
      if (changed && entry.status === 'ready') {
        // The cached bytes were accepted under the old description; do not
        // keep serving them once QQ says something different.
        dropFile(entry);
        entry.status = 'pending';
        entry.code = null;
        entry.detail = null;
      }
      if (entry.status === 'failed') {
        entry.status = entry.sourcePath ? 'pending' : 'not-downloaded';
        entry.code = null;
        entry.detail = null;
      }
      if (entry.chatType === null && (type === 1 || type === 2)) entry.chatType = type;
      if (!entry.peerUid && peer) entry.peerUid = peer;
      if (!entry.elementId && element) entry.elementId = element;
      // Unknown identity never overwrites a known direction.
      if (direction === 'inbound') entry.inbound = true;
      else if (direction === 'self') entry.inbound = false;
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
    if (entry.status === 'not-downloaded') {
      stats.misses += 1;
      return { ok: false, code: 'not-downloaded', detail: entry.detail || 'no-source-path' };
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
      // open+fstat instead of stat: the data root is one of the paths the
      // observation-surface layer answers with ENOENT for, while open is not.
      let fd = null;
      let info = null;
      try {
        fd = fs.openSync(entry.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        info = fs.fstatSync(fd);
      } catch {
        info = null;
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            /* already gone */
          }
        }
      }
      if (!info || !info.isFile() || info.size !== entry.size) {
        evict(entry, 'expired', 'cache-file-missing');
        stats.misses += 1;
        return { ok: false, code: 'expired', detail: 'cache-file-missing' };
      }
      entry.lastAccess = now();
      stats.hits += 1;
      return {
        ok: true,
        file: entry.file,
        size: entry.size,
        sha256: entry.sha256,
        mime: entry.mime,
        width: entry.width,
        height: entry.height,
      };
    }
    return materialize(entry);
  }

  // Async variant of get(). The synchronous get() and its answers are
  // unchanged: this only adds the explicit not-yet-downloaded case, where an
  // inbound original registered by this instance has a source path under an
  // allowed root but the file is not there yet. The host is asked to download
  // it, the file is re-read for a bounded time, and a timeout leaves the entry
  // retryable instead of permanently failed. Concurrent requests for the same
  // token share one download.
  const RETRYABLE = new Set(['missing']);

  function retryableRead(read) {
    return read.code === 'missing'
      || (read.code === 'invalid' && read.detail === 'empty-file')
      || read.code === 'metadata-mismatch';
  }

  // The request is built only from what registration stored: no caller-supplied
  // id, no QQ path and no external URL can enter it.
  function downloadRequest(entry) {
    if (!download || entry.inbound !== true) return null;
    if (!entry.msgId || !entry.peerUid || (entry.chatType !== 1 && entry.chatType !== 2)) return null;
    // An empty element id is not a usable request: refuse instead of asking
    // the kernel to download "nothing".
    if (!entry.elementId) return null;
    if (!downloadRoot(entry.sourcePath)) return null;
    // Shape verified against the local client for this QQ build: the original
    // is downloadType 1 with the source/trigger fields below; downloadType 2
    // did not write a file. filePath stays empty so the client keeps its own
    // target (the registered source path).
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

  function wait(ms) {
    return new Promise((resolvePromise) => {
      setTimeout(resolvePromise, ms);
    });
  }

  // The kernel call is bounded by the same deadline as the polling: a call
  // that never answers must not turn a get_image into an unbounded wait. Its
  // eventual answer is still handled (so no unhandled rejection) and a file it
  // writes later is picked up by the next request.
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

  async function fetchOriginal(entry, request, timeoutMs) {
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
      log('debug', 'image download call failed:', (outcome.error && outcome.error.code) || 'error');
    }
    let last = null;
    for (;;) {
      // The entry may have been evicted while the kernel was working. Its
      // token is already tombstoned, so writing a copy now would resurrect a
      // file nobody can look up: stop instead.
      if (entries.get(entry.token) !== entry) return { ok: false, code: 'expired', detail: 'evicted' };
      const read = readSource(entry);
      if (read.ok) {
        const result = storeRead(entry, read);
        if (result.ok) stats.downloaded += 1;
        return result;
      }
      last = read;
      if (!retryableRead(read)) return fail(entry, read.code, read.detail);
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
    return { ok: false, code: 'timeout', detail: callFailed ? 'download-call' : 'not-written' };
  }

  function resolve(file, options = {}) {
    const first = get(file);
    if (first.ok || !RETRYABLE.has(first.code)) return Promise.resolve(first);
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
    const timeoutMs = options.timeoutMs === undefined
      ? downloadTimeoutMs
      : Math.max(0, Number(options.timeoutMs) || 0);
    const task = fetchOriginal(entry, request, timeoutMs).finally(() => inflight.delete(token));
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
      limits: { maxBytes, maxEntries, maxTotalBytes, ttlMs, downloadTimeoutMs, downloadPollMs },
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

// Attach tokens to a stored message's image elements. `elements` is the raw
// element array from the frame that delivered the record: the source path is
// read from there and never copied into the normalised message.
function registerMessageImages(registry, message, elements, selfUid) {
  if (!registry || !message || !Array.isArray(message.elems) || !Array.isArray(elements)) return 0;
  let linked = 0;
  const count = Math.min(message.elems.length, elements.length);
  for (let index = 0; index < count; index += 1) {
    const element = message.elems[index];
    if (!element || element.type !== 'image') continue;
    const raw = elements[index];
    const pic = raw && typeof raw === 'object' ? raw.picElement : null;
    if (!pic || typeof pic !== 'object') continue;
    const token = registry.register({
      msgId: message.msgId,
      index,
      existing: element.imageId,
      pic,
      chatType: message.chatType,
      peerUid: message.peerUid,
      // The outer element carries it on some captures, the pic element on
      // others; either is the same kernel id.
      elementId: safeElementId(raw && raw.elementId) || safeElementId(pic.elementId),
      // sendType is not a direction signal (inbound images from others are 0
      // in real traffic), so only the sender/self comparison decides.
      senderUid: message.senderUid,
      selfUid,
    });
    if (token) {
      element.imageId = token;
      linked += 1;
    }
  }
  return linked;
}

module.exports = {
  DEFAULTS,
  TOKEN_PATTERN,
  TOKEN_PREFIX,
  createImageRegistry,
  registerMessageImages,
  sniffImage,
};
