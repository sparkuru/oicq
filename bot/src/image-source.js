'use strict';

const { constants, promises: fs } = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const LIMIT = 8 * 1024 * 1024;

function encode(bytes) {
  const header = bytes.subarray(0, 12).toString('latin1');
  if (!header.startsWith('\x89PNG\r\n\x1a\n') && !header.startsWith('\xff\xd8\xff')
      && !/^GIF8[79]a/.test(header) && !/^RIFF[\s\S]{4}WEBP/.test(header)
      && !header.startsWith('BM')) throw new Error('unsupported image format');
  return 'base64://' + bytes.toString('base64');
}

async function readMapped(file) {
  // Pin each parent directory while opening the next component. On Linux
  // this prevents a concurrent symlink swap between validation and use.
  const parts = file.split('/').filter(Boolean);
  let handle = await fs.open('/', constants.O_DIRECTORY);
  try {
    for (const [i, part] of parts.entries()) {
      const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK
        | (i === parts.length - 1 ? 0 : constants.O_DIRECTORY);
      const parent = handle;
      handle = await fs.open(`/proc/self/fd/${parent.fd}/${part}`, flags);
      await parent.close();
    }
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > LIMIT) throw new Error('invalid image file');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('incomplete image');
      offset += bytesRead;
    }
    return encode(bytes);
  } finally {
    await handle.close();
  }
}

function allowedOrigin(value, origin) {
  if (typeof value !== 'string') return false;
  const url = new URL(value);
  return url.origin === origin && url.href === origin + '/';
}

async function download(value, origins) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password
      || !Array.isArray(origins) || !origins.some(entry => allowedOrigin(entry, url.origin))) {
    throw new Error('image origin denied');
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok || !/^image\//i.test(response.headers.get('content-type') || '')
      || Number(response.headers.get('content-length')) > LIMIT) {
    await response.body?.cancel();
    throw new Error('invalid image response');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > LIMIT) throw new Error('image too large');
    chunks.push(chunk);
  }
  return encode(Buffer.concat(chunks, size));
}

async function resolveImage(value, config = {}) {
  if (value.startsWith('base64://')) return value;
  if (/^https?:/i.test(value.trimStart())) return download(value, config.imageOrigins);
  const uri = /^file:/i.test(value);
  if (!uri && !path.isAbsolute(value)) return value;
  // URL parsing collapses both literal and escaped dot segments.
  const raw = uri ? decodeURIComponent(value) : value;
  if (raw.split(/[\\/]/).includes('..') || raw.includes('\0')) throw new Error('invalid image path');
  const file = uri ? fileURLToPath(value) : value;
  const normalized = path.normalize(file);
  const mappings = Object.entries(config.imagePathMap || {}).map(([source, target]) => {
    if (!path.isAbsolute(source) || !path.isAbsolute(target)) throw new Error('invalid image mapping');
    return [path.resolve(source), target];
  }).sort(([a], [b]) => b.length - a.length);
  for (const [source, target] of mappings) {
    const relative = path.relative(source, normalized);
    if (relative === '..' || relative.startsWith('../')) continue;
    if (!relative) throw new Error('expected image file');
    try {
      return await readMapped(path.resolve(target, relative));
    } catch {
      throw new Error('mapped image unavailable');
    }
  }
  return file;
}

module.exports = { resolveImage };
