'use strict';
// Outbound native file/video attachments (P17).
//
// The OneBot front-end owns the policy: a caller may only point at a regular
// local file below one of the configured roots. The file is copied into a
// private snapshot before anything is sent, so the runtime later uploads
// exactly the bytes whose size and MD5 were checked here. The source path is
// never handed to the bridge.
//
// Everything in this module fails closed with an AttachmentError code; the
// OneBot layer maps the code to a retcode and a wording.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const KINDS = new Set(['file', 'video']);
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const CHUNK = 64 * 1024;

class AttachmentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new AttachmentError(code, message);
}

// Roots must be absolute, existing directories. An empty/absent list is the
// default and means "attachments disabled". A malformed list is an error, not
// a silent disable: a typo must not look like a deliberate policy.
function resolveRoots(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('invalid-root', 'attachmentRoots must be an array');
  const roots = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry || !path.isAbsolute(entry)) {
      fail('invalid-root', 'each attachment root must be a non-empty absolute path');
    }
    let real;
    let stat;
    try {
      real = fs.realpathSync(entry);
      stat = fs.statSync(real);
    } catch {
      fail('invalid-root', 'attachment root is not readable');
    }
    if (!stat.isDirectory()) fail('invalid-root', 'attachment root is not a directory');
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

function within(file, root) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Display/send name. It becomes the snapshot's basename, so a separator here
// would escape the staging directory; dot names, control characters and
// Windows device names are refused as well.
function safeName(value) {
  if (typeof value !== 'string') fail('invalid-name', 'name must be a string');
  const name = value;
  if (!name) fail('invalid-name', 'name is empty');
  if (Buffer.byteLength(name) > 255) fail('invalid-name', 'name is too long');
  if (name !== name.trim() || /[. ]$/.test(name)) fail('invalid-name', 'name has leading/trailing spaces or dots');
  if (name === '.' || name === '..' || name.startsWith('.')) fail('invalid-name', 'hidden or relative names are not accepted');
  if (/[\u0000-\u001f\u007f]/.test(name)) fail('invalid-name', 'name contains control characters');
  if (/[\\/]/.test(name)) fail('invalid-name', 'name contains a path separator');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) fail('invalid-name', 'reserved device name');
  return name;
}

// data.file → an absolute local path. Only local paths and file:// URLs are
// accepted; http(s) and every other scheme is refused instead of fetched.
function localPath(kind, data) {
  const raw = data && data.file;
  if (typeof raw !== 'string' || !raw.trim()) fail('invalid-path', 'file is required');
  const value = raw.trim();
  if (value.length > 4096) fail('invalid-path', 'path is too long');
  let file;
  if (/^file:/i.test(value)) {
    // WHATWG URL parsing collapses dot segments (including %2e%2e) and drops
    // query/fragment before we could see them. Inspect the raw text first,
    // then let the parser only confirm the local shape.
    const raw = value.slice(value.indexOf(':') + 1);
    if (/[?#]/.test(raw)) fail('invalid-path', 'file URL must not carry a query or fragment');
    for (const segment of raw.split(/[\\/]/)) {
      let decoded;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        fail('invalid-path', 'invalid file URL');
      }
      if (decoded === '..') fail('invalid-path', 'path traversal is not allowed');
      if (/[\\/]/.test(decoded)) fail('invalid-path', 'encoded path separator in file URL');
    }
    let url;
    try {
      url = new URL(value);
    } catch {
      fail('invalid-path', 'invalid file URL');
    }
    if (url.protocol !== 'file:' || url.username || url.password
        || (url.host && url.host !== 'localhost')) {
      fail('not-local', 'only local file URLs are accepted');
    }
    try {
      file = fileURLToPath(url);
    } catch {
      fail('invalid-path', 'invalid file URL');
    }
  } else {
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) fail('not-local', 'only local paths are accepted');
    if (!path.isAbsolute(value)) fail('invalid-path', 'path must be absolute');
    file = value;
  }
  if (file.includes('\0')) fail('invalid-path', 'path contains NUL');
  if (file.split(/[\\/]/).includes('..')) fail('invalid-path', 'path traversal is not allowed');
  if (kind === 'video' && path.extname(file).toLowerCase() !== '.mp4') {
    fail('not-mp4', 'video must be an .mp4 file');
  }
  return path.normalize(file);
}

// Open without following a final symlink and without blocking on special
// files. The descriptor's own target is what gets checked against the roots,
// so an intermediate symlink swap cannot move the read outside them.
function openSource(file, roots, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
      | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error.code === 'ELOOP') fail('symlink', 'symbolic links are not accepted');
    if (error.code === 'ENOENT') fail('not-found', 'file does not exist');
    fail('unreadable', 'file cannot be opened');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) fail('special-file', 'only regular files are accepted');
    if (stat.size <= 0) fail('empty-file', 'empty files cannot be sent');
    if (stat.size > maxBytes) fail('too-large', `file is larger than ${maxBytes} bytes`);
    let real;
    try {
      real = fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      real = fs.realpathSync(file);
    }
    if (real.endsWith(' (deleted)')) real = real.slice(0, -' (deleted)'.length);
    if (!roots.some((root) => within(real, root))) {
      fail('outside-root', 'file is outside attachmentRoots');
    }
    return { fd, stat, real };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function writeAll(fd, buffer, length) {
  let offset = 0;
  while (offset < length) {
    offset += fs.writeSync(fd, buffer, offset, length - offset);
  }
}

// Copy the opened file into a fresh 0700 directory under tmpBase, hashing the
// bytes on the way. The snapshot keeps the requested name, so
// basename(path) === name by construction.
function stage({ kind, data, roots, maxBytes = DEFAULT_MAX_BYTES, tmpBase }) {
  if (!KINDS.has(kind)) fail('invalid-segment', 'only file and video are supported');
  const source = localPath(kind, data);
  const requested = data && data.name !== undefined && data.name !== null ? data.name : path.basename(source);
  const name = safeName(requested);
  if (kind === 'video' && path.extname(name).toLowerCase() !== '.mp4') {
    fail('not-mp4', 'video name must end in .mp4');
  }
  const { fd, stat } = openSource(source, roots, maxBytes);
  let dir = null;
  let out = null;
  try {
    dir = fs.mkdtempSync(path.join(tmpBase, 'oicq-attachment-'));
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, name);
    out = fs.openSync(file, 'wx', 0o600);
    const hash = crypto.createHash('md5');
    const buffer = Buffer.alloc(CHUNK);
    let total = 0;
    while (total < stat.size) {
      const want = Math.min(CHUNK, stat.size - total);
      const read = fs.readSync(fd, buffer, 0, want, null);
      if (!read) fail('changed', 'file shrank while reading');
      if (kind === 'video' && total === 0
          && (read < 12 || buffer.subarray(4, 8).toString('latin1') !== 'ftyp')) {
        fail('not-mp4', 'video is not an MP4 container');
      }
      hash.update(buffer.subarray(0, read));
      writeAll(out, buffer, read);
      total += read;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
        || after.ino !== stat.ino || after.dev !== stat.dev) {
      fail('changed', 'file changed while reading');
    }
    fs.closeSync(out);
    out = null;
    return { dir, file, name, size: total, md5: hash.digest('hex'), kind };
  } catch (error) {
    if (out !== null) {
      try { fs.closeSync(out); } catch { /* already gone */ }
    }
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

function remove(snapshot, log = () => {}) {
  if (!snapshot || !snapshot.dir) return;
  try {
    fs.rmSync(snapshot.dir, { recursive: true, force: true });
  } catch {
    log('warn', 'temporary attachment cleanup failed');
  }
}

module.exports = {
  AttachmentError,
  DEFAULT_MAX_BYTES,
  KINDS,
  localPath,
  remove,
  resolveRoots,
  safeName,
  stage,
};
