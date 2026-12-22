'use strict';
// Inbound voice records (P19-B).
//
// The runtime registers an inbound voice message under an opaque token and
// exposes `{ type: 'audio', recordId, duration, size }`. Only the token is a
// handle: it is the one value that may appear in a OneBot segment or be passed
// to get_record. The QQ file name, path and internal id are never forwarded.
//
// get_record hands out the registered SILK file (out_format=silk) or a PCM16
// mono 24 kHz WAV decoded from it. Everything here validates untrusted bytes
// before the worker or the cache sees them: the SILK header, every frame
// length, the frame count (hence the duration) and the size cap.

const path = require('node:path');

const RECORD_TOKEN = /^orec_[a-f0-9]{32}$/;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const SILK_FRAME_MS = 20;
const MAX_RECORD_SECONDS = 300;
const MAX_SILK_FRAME_BYTES = 1024;
const SAMPLE_RATE = 24000;
// One 20 ms SILK frame becomes 480 samples = 960 bytes of PCM16 at 24 kHz.
const PCM_BYTES_PER_FRAME = (SAMPLE_RATE * SILK_FRAME_MS / 1000) * 2;
const MAX_PCM_BYTES = MAX_RECORD_SECONDS * SAMPLE_RATE * 2;
const MAX_FRAMES = MAX_RECORD_SECONDS * 1000 / SILK_FRAME_MS;
const MAX_METADATA_SECONDS = 86400;
const SILK_HEADER = '#!SILK_V3';

function recordToken(value) {
  return typeof value === 'string' && RECORD_TOKEN.test(value) ? value : null;
}

function metadataNumber(value, max) {
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) && number >= 0 && number <= max ? number : null;
}

// One projection for events, get_msg and forwarded nodes. A record without a
// registered token is the fixed [audio] tag: an unregistered id, file name or
// path is never echoed as if it were a handle.
function recordSegment(element) {
  const token = recordToken(element && element.recordId);
  if (!token) return { type: 'text', data: { text: '[audio]' } };
  const duration = metadataNumber(element.duration, MAX_METADATA_SECONDS);
  const size = metadataNumber(element.size, Number.MAX_SAFE_INTEGER);
  return {
    type: 'record',
    data: {
      file: token,
      url: '',
      ...(duration === null ? {} : { duration: Math.round(duration) }),
      ...(size === null ? {} : { file_size: Math.floor(size), size: Math.floor(size) }),
    },
  };
}

// The bridge answer may only name the runtime's own cache entry for this
// token: an absolute, normalised /…/records/<token>.silk path. A token that is
// valid but points somewhere else is refused before it is opened.
function recordPath(file, token) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return false;
  if (!path.isAbsolute(file) || path.normalize(file) !== file) return false;
  if (path.basename(file) !== `${token}.silk`) return false;
  return path.basename(path.dirname(file)) === 'records';
}

// Tencent SILK: 0x02, "#!SILK_V3", then repeated little-endian uint16 frame
// lengths and payloads (0xffff terminates). A frame is 20 ms, so the frame
// count is the duration. Anything inconsistent is rejected instead of being
// handed to the decoder. The marker is required: the runtime never registers a
// file without it.
function parseSilk(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] !== 0x02 || buffer.toString('latin1', 1, 10) !== SILK_HEADER) return null;
  let offset = 10;
  let frames = 0;
  let payload = 0;
  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) return null;
    const length = buffer.readUInt16LE(offset);
    offset += 2;
    if (length === 0xffff) {
      if (offset !== buffer.length) return null;
      break;
    }
    if (length === 0 || length > MAX_SILK_FRAME_BYTES || offset + length > buffer.length) return null;
    offset += length;
    frames += 1;
    payload += length;
    if (frames > MAX_FRAMES) return null;
  }
  if (frames === 0) return null;
  return { frames, payloadBytes: payload, durationMs: frames * SILK_FRAME_MS };
}

function expectedPcmBytes(frames) {
  return frames * PCM_BYTES_PER_FRAME;
}

// Canonical 44-byte PCM WAV header, mono 16-bit 24 kHz.
function wavFromPcm(pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.length === 0 || pcm.length % 2 !== 0
      || pcm.length > MAX_PCM_BYTES) return null;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// The cached WAV has to be exactly the format this module claims, or it is
// discarded and regenerated. Nothing is trusted because it carries our name.
function parseWavHeader(header, totalSize) {
  if (!Buffer.isBuffer(header) || header.length < 44) return false;
  if (totalSize < 44 || totalSize > MAX_PCM_BYTES + 44) return false;
  return header.toString('latin1', 0, 4) === 'RIFF'
    && header.readUInt32LE(4) === totalSize - 8
    && header.toString('latin1', 8, 12) === 'WAVE'
    && header.toString('latin1', 12, 16) === 'fmt '
    && header.readUInt32LE(16) === 16
    && header.readUInt16LE(20) === 1
    && header.readUInt16LE(22) === 1
    && header.readUInt32LE(24) === SAMPLE_RATE
    && header.readUInt32LE(28) === SAMPLE_RATE * 2
    && header.readUInt16LE(32) === 2
    && header.readUInt16LE(34) === 16
    && header.toString('latin1', 36, 40) === 'data'
    && header.readUInt32LE(40) === totalSize - 44
    && (totalSize - 44) % 2 === 0;
}

module.exports = {
  MAX_FRAMES,
  MAX_PCM_BYTES,
  MAX_RECORD_BYTES,
  MAX_RECORD_SECONDS,
  PCM_BYTES_PER_FRAME,
  RECORD_TOKEN,
  SAMPLE_RATE,
  SILK_FRAME_MS,
  expectedPcmBytes,
  parseSilk,
  parseWavHeader,
  recordPath,
  recordSegment,
  recordToken,
  wavFromPcm,
};
