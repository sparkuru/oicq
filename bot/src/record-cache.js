'use strict';
// Decoded voice cache.
//
// A decoded WAV lives next to the runtime's SILK entry as
// <records>/<token>.wav. Only names of that exact shape belong to this module:
// cleanup never touches .silk files or anything else the runtime owns, and the
// runtime's own expiry only has to remove its side.
//
// Writes are atomic (0600 temp file in the same directory, fsync, rename) and
// reads never follow a link. A directory, a symlink or a multiply-linked file
// under the cache name is refused, not overwritten. The cache is bounded both
// by age and by total size.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { MAX_PCM_BYTES, parseWavHeader } = require('./record.js');

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1000;
const TEMP_TTL_MS = 60 * 60 * 1000;
const WAV_NAME = /^orec_[a-f0-9]{32}\.wav$/;
const TEMP_NAME = /^\.orec_[a-f0-9]{32}\.wav\.\d+\.[a-f0-9]{16}\.tmp$/;
const MAX_WAV_BYTES = MAX_PCM_BYTES + 44;

function cacheError(code, message) {
  return Object.assign(new Error(message || code), { name: 'RecordCacheError', code });
}

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function readAt(fd, buffer, position) {
  let total = 0;
  while (total < buffer.length) {
    const read = fs.readSync(fd, buffer, total, buffer.length - total, position + total);
    if (!read) throw cacheError('cache-error', 'short read');
    total += read;
  }
}

function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
}

// The records directory itself is never a link: the runtime identifies its own
// cache by device and inode and refuses links, so a link here is somebody
// else's. A missing directory is simply not usable.
function usableDir(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

class RecordCache {
  constructor(options = {}) {
    this.ttlMs = positive(options.ttlMs, DEFAULT_TTL_MS);
    this.maxBytes = positive(options.maxBytes, DEFAULT_MAX_BYTES);
    this.cleanupIntervalMs = options.cleanupIntervalMs === 0 ? 0
      : positive(options.cleanupIntervalMs, DEFAULT_CLEANUP_INTERVAL_MS);
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.lastCleanup = 0;
  }

  target(dir, token) {
    return path.join(dir, `${token}.wav`);
  }

  // A cache hit is a private regular file whose bytes are exactly the WAV this
  // module writes. Anything else is a miss (and is never followed).
  lookup(dir, token) {
    if (!usableDir(dir)) return null;
    this.cleanup(dir);
    const file = this.target(dir, token);
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
        | (fs.constants.O_NONBLOCK || 0));
    } catch {
      return null;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 44 || stat.size > MAX_WAV_BYTES) return null;
      if (Date.now() - stat.mtimeMs > this.ttlMs) return null;
      const header = Buffer.alloc(44);
      readAt(fd, header, 0);
      if (!parseWavHeader(header, stat.size)) return null;
      return { file, size: stat.size };
    } catch {
      return null;
    } finally {
      fs.closeSync(fd);
    }
  }

  touch(file) {
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch { /* A cache hit stays valid without a refreshed timestamp. */ }
  }

  // The caller already validated the WAV bytes. Refuse an existing directory,
  // symlink or multiply-linked entry instead of replacing or following it.
  store(dir, token, wav) {
    if (!Buffer.isBuffer(wav) || wav.length < 44 || wav.length > MAX_WAV_BYTES) {
      throw cacheError('cache-error', 'invalid wav');
    }
    if (!usableDir(dir)) throw cacheError('cache-refused', 'records directory is not usable');
    this.cleanup(dir);
    const target = this.target(dir, token);
    try {
      const existing = fs.lstatSync(target);
      if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
        throw cacheError('cache-refused', 'cache entry is not a private regular file');
      }
    } catch (error) {
      if (error.code === 'cache-refused') throw error;
      if (error.code !== 'ENOENT') throw cacheError('cache-error', 'cache entry check failed');
    }
    const temporary = path.join(dir,
      `.${token}.wav.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`);
    let fd = null;
    try {
      fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT
        | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      writeAll(fd, wav);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temporary, target);
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* already gone */ }
      }
      try { fs.unlinkSync(temporary); } catch { /* already gone */ }
      throw error.code && String(error.code).startsWith('E')
        ? cacheError('cache-error', 'cache write failed') : error;
    }
    // Persist the rename itself, best effort: a crash may lose the new name but
    // never exposes a partial file.
    let dirFd = null;
    try {
      dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
      fs.fsyncSync(dirFd);
    } catch { /* not every filesystem allows fsync on a directory */ } finally {
      if (dirFd !== null) {
        try { fs.closeSync(dirFd); } catch { /* ignore */ }
      }
    }
    return target;
  }

  // Remove expired entries and shrink to the byte cap, oldest first. Only our
  // exact .wav and temp names are considered; a link, directory or foreign file
  // is left untouched.
  cleanup(dir, force = false) {
    const now = Date.now();
    if (!force && now - this.lastCleanup < this.cleanupIntervalMs) return;
    if (!usableDir(dir)) return;
    this.lastCleanup = now;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    const live = [];
    for (const name of names) {
      const cached = WAV_NAME.test(name);
      const temporary = TEMP_NAME.test(name);
      if (!cached && !temporary) continue;
      const file = path.join(dir, name);
      let stat;
      try {
        stat = fs.lstatSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
      if (temporary) {
        if (now - stat.mtimeMs > TEMP_TTL_MS) {
          try { fs.unlinkSync(file); } catch { /* raced */ }
        }
        continue;
      }
      if (now - stat.mtimeMs > this.ttlMs) {
        try { fs.unlinkSync(file); } catch { /* raced with the runtime */ }
        continue;
      }
      live.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    live.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = live.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of live) {
      if (total <= this.maxBytes) break;
      try {
        fs.unlinkSync(entry.file);
        total -= entry.size;
      } catch { /* raced */ }
    }
  }
}

module.exports = { DEFAULT_MAX_BYTES, DEFAULT_TTL_MS, RecordCache };
