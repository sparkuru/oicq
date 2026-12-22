'use strict';
// OneBot 11 semantics on top of the bridge RPC. Nothing here talks to QQ
// directly: every action is a bridge method, every event a bridge event.
//
// Deliberate limits, all of them the bridge's:
//   * sending is the UI path (D11), so a target is addressed by the chat name
//     the recent-contact list shows, not by uid. `resolvePeer` is what turns a
//     uin/uid into that name; an ambiguous or unknown target is an error, never
//     a guess.
//   * `at` and `image` cannot be composed into a UI keystroke, so multi-image sends
//     require the dedicated CKEditor path.
//   * message ids are the bridge's 19-digit strings. OneBot clients expect an
//     int, so the front-end hands out its own short ids and keeps the mapping.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const { resolveImage } = require('./image-source.js');
const attachment = require('./attachment.js');
const cq = require('./cq.js');
const record = require('./record.js');
const { RecordCache } = require('./record-cache.js');
const { SilkDecoder } = require('./silk-decoder.js');
const { Observation, intent, sameChat } = require('./confirmation.js');

const RETCODE = {
  ok: 0,
  badRequest: 1400,
  unsupported: 1403,
  notFound: 1404,
  ambiguous: 1405,
  rateLimited: 1406,
  internal: 1500,
};

// Bridge `code` → OneBot retcode. Everything the bridge can answer has a place
// here; a code that is not listed still never becomes 0.
const CODE_MAP = {
  'bad-params': RETCODE.badRequest,
  'empty-text': RETCODE.badRequest,
  'multiline-unsupported': RETCODE.unsupported,
  'empty-image': RETCODE.badRequest,
  'chat-not-found': RETCODE.notFound,
  'not-found': RETCODE.notFound,
  unknown: RETCODE.notFound,
  'method-not-allowed': RETCODE.unsupported,
  'chat-ambiguous': RETCODE.ambiguous,
  'rate-limited': RETCODE.rateLimited,
  busy: RETCODE.rateLimited,
  // Reply: the row has to be in the virtual list for the quote to be possible.
  // "Not there" is a target problem (1404); "the client refused to enter its
  // reply state" is a capability problem (1403).
  'msg-row-not-found': RETCODE.notFound,
  'msg-row-not-visible': RETCODE.unsupported,
  'reply-menu-missing': RETCODE.unsupported,
  'reply-state-missing': RETCODE.unsupported,
  'no-window': RETCODE.internal,
  'composer-empty': RETCODE.internal,
  'editor-zero-size': RETCODE.internal,
  'paste-not-landed': RETCODE.internal,
  'unavailable': RETCODE.internal,
  // Attachment refusals from the runtime. Invalid parameters are 1400; a
  // native path the runtime cannot drive is a capability answer (1403).
  // A result that may already have submitted is handled as unknown first.
  'attachment-invalid': RETCODE.badRequest,
  'file-unsupported': RETCODE.unsupported,
  'video-unsupported': RETCODE.unsupported,
};

function retcodeFor(result) {
  if (!result) return RETCODE.internal;
  if (result.ok) return RETCODE.ok;
  if (Object.prototype.hasOwnProperty.call(CODE_MAP, result.code)) return CODE_MAP[result.code];
  return RETCODE.internal;
}

// get_image failure codes: unknown/expired/missing are "this message has no
// readable original", a denied or mismatching file is a refusal, and a broken
// cache is an internal error. None of them ever becomes 0.
const IMAGE_RETCODE = {
  'invalid-token': RETCODE.notFound,
  unknown: RETCODE.notFound,
  expired: RETCODE.notFound,
  'not-downloaded': RETCODE.notFound,
  missing: RETCODE.notFound,
  denied: RETCODE.unsupported,
  'permission-denied': RETCODE.unsupported,
  'metadata-mismatch': RETCODE.unsupported,
  'too-large': RETCODE.unsupported,
  'unsupported-format': RETCODE.unsupported,
  invalid: RETCODE.unsupported,
  disabled: RETCODE.unsupported,
  'cache-error': RETCODE.internal,
  unreadable: RETCODE.internal,
};

function imageRetcode(code) {
  return Object.prototype.hasOwnProperty.call(IMAGE_RETCODE, code) ? IMAGE_RETCODE[code] : RETCODE.internal;
}

// Attachment refusal codes. A malformed request is the caller's fault; a
// policy refusal (outside the roots, special file, too large, wrong format) is
// a capability answer. Neither ever becomes 0.
const ATTACHMENT_RETCODE = {
  'invalid-segment': RETCODE.badRequest,
  'invalid-path': RETCODE.badRequest,
  'invalid-name': RETCODE.badRequest,
  'empty-file': RETCODE.badRequest,
  'not-local': RETCODE.unsupported,
  'outside-root': RETCODE.unsupported,
  'invalid-root': RETCODE.unsupported,
  symlink: RETCODE.unsupported,
  'special-file': RETCODE.unsupported,
  'too-large': RETCODE.unsupported,
  'not-mp4': RETCODE.unsupported,
  changed: RETCODE.unsupported,
  'not-found': RETCODE.notFound,
  unreadable: RETCODE.internal,
};

function attachmentRetcode(code) {
  return Object.prototype.hasOwnProperty.call(ATTACHMENT_RETCODE, code)
    ? ATTACHMENT_RETCODE[code] : RETCODE.internal;
}

// A sent file/video is identified by its explicit element type and its bytes.
// The display name is never evidence: QQ may rename or re-encode it.
function attachmentMatches(elements, staged) {
  const visible = (Array.isArray(elements) ? elements : []).filter((element) => element && !element.hidden);
  if (visible.length !== 1) return false;
  const element = visible[0];
  return element.type === staged.kind
    && String(element.md5 || '').toLowerCase() === staged.md5
    && Number(element.size) === staged.size;
}

function attachmentEvidence(target, staged) {
  return createHash('sha256')
    .update(JSON.stringify([target.chatType, target.peerUid, 'attachment', staged.kind, staged.md5, staged.size]))
    .digest('hex');
}

const IMAGE_TOKEN = /^oicq-image-[0-9a-f]{32}$/;

function registeredImageToken(value) {
  return typeof value === 'string' && IMAGE_TOKEN.test(value) ? value : null;
}

// A forwarded record is addressed by the runtime's opaque token, never by the
// QQ resId, the XML blob or a file name those may contain.
const FORWARD_TOKEN = /^ofwd_[a-f0-9]{32}$/;

function registeredForwardToken(value) {
  return typeof value === 'string' && FORWARD_TOKEN.test(value) ? value : null;
}

// Inbound JSON/Ark card (P19-A). The runtime validates bytesData before it
// reaches the element, but an old persisted message, a forward answer or a
// hand-written bridge frame is not trusted here: the exact string is accepted
// only when it is a valid non-array JSON object within the byte cap. It is
// never re-serialised, so big integers and key order survive.
const ARK_JSON_MAX_BYTES = 64 * 1024;
// The runtime bounds a whole message to the same value before it emits it.
// This side repeats the bound because a hand-written bridge frame or an old
// forward answer is not trusted: raw_message escapes every bracket/comma/&
// and can grow to several times the JSON size.
const ARK_JSON_TOTAL_BYTES = 256 * 1024;

function arkJsonData(element) {
  const value = element && element.jsonData;
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > ARK_JSON_MAX_BYTES) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return value;
}

// A card is data, never a link to follow: it is exposed as a json segment (or
// the fixed [ark] tag) and the send path still refuses json segments.
function arkSegment(element) {
  const data = arkJsonData(element);
  return data === null
    ? { type: 'text', data: { text: '[ark]' } }
    : { type: 'json', data: { data } };
}

// Keep whole cards in order until the message budget is spent. Everything
// after it becomes the fixed tag, so no single event can make raw_message
// unbounded even if the frame did not come from this runtime.
function capArkSegments(segments) {
  const list = Array.isArray(segments) ? segments : [];
  let used = 0;
  for (const segment of list) {
    if (!segment || segment.type !== 'json' || !segment.data
        || typeof segment.data.data !== 'string') continue;
    const bytes = Buffer.byteLength(segment.data.data, 'utf8');
    if (used + bytes > ARK_JSON_TOTAL_BYTES) {
      segment.type = 'text';
      segment.data = { text: '[ark]' };
      continue;
    }
    used += bytes;
  }
  return list;
}

// Inbound file attachments (P17-C). The runtime registers an opaque
// `attachmentId`; only that identifier is a download handle. The file name is
// display data and is never turned into a path here.
const FILE_TOKEN = /^ofile_[a-f0-9]{32}$/;
const FILE_MAX_BYTES = 10 * 1024 * 1024;
// file.get may have to fetch the original first (bounded in the host), so the
// default 10 s RPC budget is not enough.
const FILE_TIMEOUT_MS = 30000;
// A forward record may be assembled from several stored messages.
const FORWARD_TIMEOUT_MS = 20000;
// record.get has to read the registered SILK entry (and may wait for the
// runtime's own bookkeeping), so it gets the same budget as file.get.
const RECORD_TIMEOUT_MS = 30000;
const FILE_CHUNK = 64 * 1024;
const FILE_CHUNK_MAX = 1024 * 1024;
// Returned by an action that already wrote its frames through a transport
// stream context. The transport must not append a second response.
const STREAMED = Object.freeze({ __streamed: true });

// A file cache failure has the same shape as an image cache failure: an
// unknown/expired entry is 1404, a policy refusal is 1403 and a broken cache is
// 1500. None of them ever becomes 0.
const FILE_RETCODE = {
  'invalid-token': RETCODE.notFound,
  unknown: RETCODE.notFound,
  'not-found': RETCODE.notFound,
  expired: RETCODE.notFound,
  'not-downloaded': RETCODE.notFound,
  missing: RETCODE.notFound,
  denied: RETCODE.unsupported,
  'permission-denied': RETCODE.unsupported,
  'metadata-mismatch': RETCODE.unsupported,
  'too-large': RETCODE.unsupported,
  'unsupported-format': RETCODE.unsupported,
  unsupported: RETCODE.unsupported,
  invalid: RETCODE.unsupported,
  disabled: RETCODE.unsupported,
  'unknown-method': RETCODE.unsupported,
  'method-not-allowed': RETCODE.unsupported,
  busy: RETCODE.rateLimited,
  timeout: RETCODE.internal,
  'cache-error': RETCODE.internal,
  unreadable: RETCODE.internal,
};

function fileRetcode(code) {
  return Object.prototype.hasOwnProperty.call(FILE_RETCODE, code) ? FILE_RETCODE[code] : RETCODE.internal;
}

// forward.get reads one registered forward record. Same shape as the file cache
// answers: an unknown/expired token is 1404, a policy refusal is 1403 and a
// broken record is 1500. Nothing ever becomes 0.
const FORWARD_RETCODE = {
  'bad-params': RETCODE.badRequest,
  'invalid-token': RETCODE.notFound,
  unknown: RETCODE.notFound,
  'not-found': RETCODE.notFound,
  expired: RETCODE.notFound,
  missing: RETCODE.notFound,
  'not-downloaded': RETCODE.notFound,
  denied: RETCODE.unsupported,
  'permission-denied': RETCODE.unsupported,
  'metadata-mismatch': RETCODE.unsupported,
  'too-large': RETCODE.unsupported,
  'unsupported-format': RETCODE.unsupported,
  unsupported: RETCODE.unsupported,
  invalid: RETCODE.unsupported,
  disabled: RETCODE.unsupported,
  'unknown-method': RETCODE.unsupported,
  'method-not-allowed': RETCODE.unsupported,
  'rate-limited': RETCODE.rateLimited,
  busy: RETCODE.rateLimited,
  timeout: RETCODE.internal,
  'cache-error': RETCODE.internal,
  unreadable: RETCODE.internal,
};

function forwardRetcode(code) {
  return Object.prototype.hasOwnProperty.call(FORWARD_RETCODE, code) ? FORWARD_RETCODE[code] : RETCODE.internal;
}

// get_record answers: an unknown/expired record is 1404, a policy refusal
// (wrong format, oversized, denied) is 1403, backpressure is 1406 and a broken
// cache or undecodable media is 1500. Nothing ever becomes 0.
const RECORD_RETCODE = {
  'bad-params': RETCODE.badRequest,
  'invalid-token': RETCODE.notFound,
  unknown: RETCODE.notFound,
  'not-found': RETCODE.notFound,
  expired: RETCODE.notFound,
  'not-downloaded': RETCODE.notFound,
  missing: RETCODE.notFound,
  denied: RETCODE.unsupported,
  'permission-denied': RETCODE.unsupported,
  'metadata-mismatch': RETCODE.unsupported,
  'too-large': RETCODE.unsupported,
  'unsupported-format': RETCODE.unsupported,
  unsupported: RETCODE.unsupported,
  invalid: RETCODE.unsupported,
  disabled: RETCODE.unsupported,
  'not-file': RETCODE.unsupported,
  'rate-limited': RETCODE.rateLimited,
  busy: RETCODE.rateLimited,
  timeout: RETCODE.internal,
  'cache-error': RETCODE.internal,
  'cache-refused': RETCODE.internal,
  unreadable: RETCODE.internal,
  changed: RETCODE.internal,
  'decode-failed': RETCODE.internal,
  'invalid-pcm': RETCODE.internal,
};

function recordRetcode(code) {
  return Object.prototype.hasOwnProperty.call(RECORD_RETCODE, code) ? RECORD_RETCODE[code] : RETCODE.internal;
}

// A bridge code is a short token, never a path or a free-form message. Wording
// echoes only the token shape, so a malformed code cannot leak a location.
function bridgeCode(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/i.test(value) ? value : 'unknown';
}

function fileSize(value) {
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

// Forward senders arrive as a decimal uin string. Anything else (a uid, a
// path, an unsafe integer) becomes null instead of being echoed.
function forwardUin(value) {
  const digits = typeof value === 'string' ? value
    : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  if (!/^(0|[1-9]\d{0,15})$/.test(digits)) return null;
  const number = Number(digits);
  return Number.isSafeInteger(number) ? number : null;
}

function forwardTime(value) {
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

// Display-only name. Separators, control characters, dot names and anything
// that could be mistaken for a download token are dropped; without a valid
// attachment id nothing here ever looks downloadable.
function displayFileName(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim();
  if (!name || Buffer.byteLength(name) > 255) return '';
  if (/[\u0000-\u001f\u007f]/.test(name)) return '';
  if (/[\\/]/.test(name) || name === '.' || name === '..' || name.split('.').includes('..')) return '';
  if (/^[A-Za-z]:/.test(name) || FILE_TOKEN.test(name)) return '';
  return name;
}

function chunkSize(value) {
  if (value === undefined || value === null || value === '') return FILE_CHUNK;
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return Math.min(number, FILE_CHUNK_MAX);
}

function fileError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Open without following a final symlink and without blocking on a special
// file. The descriptor's own stat is what the caller validates.
function openRegular(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
      | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error.code === 'ELOOP') throw fileError('not-file', 'cache entry is a link');
    if (error.code === 'ENOENT') throw fileError('missing', 'cache entry is missing');
    throw fileError('unreadable', 'cache entry is unreadable');
  }
  try {
    const stat = fs.fstatSync(fd);
    // A second name for the same inode would let an outside writer change the
    // bytes after verification, so multiply linked files are refused too.
    if (!stat.isFile() || stat.nlink !== 1) throw fileError('not-file', 'cache entry is not a private regular file');
    return { fd, stat };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// MD5 over exactly `size` bytes, read positionally so the descriptor stays
// usable for a later streaming pass.
function digestFd(fd, size) {
  const hash = createHash('md5');
  const buffer = Buffer.allocUnsafe(Math.min(FILE_CHUNK, Math.max(1, size)));
  let total = 0;
  while (total < size) {
    const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - total), total);
    if (!read) throw fileError('changed', 'cache entry shrank');
    hash.update(buffer.subarray(0, read));
    total += read;
  }
  return hash.digest('hex');
}

// Read exactly one bounded entry through an already validated descriptor.
function readFd(fd, size) {
  const buffer = Buffer.allocUnsafe(size);
  let total = 0;
  while (total < size) {
    const read = fs.readSync(fd, buffer, total, size - total, total);
    if (!read) throw fileError('changed', 'cache entry shrank');
    total += read;
  }
  return buffer;
}

// Older runtimes (or a default `bot.image.roots: []`) do not register an
// original, but their fileId/fileName is still useful to a client for display
// and de-duplication. It is not a get_image handle: paths, URLs, drive letters,
// traversal, control characters and anything that looks like a registration
// token are dropped instead of being passed off as one.
function legacyImageFile(element) {
  const candidate = element.fileId || element.fileName;
  if (typeof candidate !== 'string') return '';
  const value = candidate.trim();
  if (!value || value.length > 255 || /[\u0000-\u001f\u007f]/.test(value)) return '';
  if (value === '.' || value === '..' || value.split('.').includes('..')) return '';
  if (IMAGE_TOKEN.test(value) || value.startsWith('oicq-image-')) return '';
  if (/^[A-Za-z]:[\\/]/.test(value) || /^[\\/]/.test(value) || /[\\/]/.test(value)) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return '';
  return value;
}

// The safe projections shared by top-level events/get_msg and the nested
// elements of a forwarded record. Media only carries a registered opaque token
// or the sanitized legacy display id; no QQ-internal id or path survives here.
function atSegment(element) {
  return { type: 'at', data: { qq: element.uin ? String(element.uin) : String(element.uid || '') } };
}

function faceSegment(element) {
  return { type: 'face', data: { id: String(element.id ?? element.faceId ?? '') } };
}

function imageSegment(element) {
  return {
    type: 'image',
    data: { file: registeredImageToken(element.imageId) || legacyImageFile(element), url: '' },
  };
}

function fileSegment(element) {
  // Only the runtime's opaque attachment id is a handle. Everything else is
  // display metadata: a missing/invalid id stays absent instead of being
  // replaced by a file name that looks downloadable.
  const fileId = typeof element.attachmentId === 'string'
    && FILE_TOKEN.test(element.attachmentId) ? element.attachmentId : '';
  const size = fileSize(element.size);
  return {
    type: 'file',
    data: {
      file: displayFileName(element.fileName),
      ...(fileId ? { file_id: fileId } : {}),
      ...(size === null ? {} : { file_size: size, size }),
    },
  };
}

// A forward is only representable as its registered token. The resId, XML,
// title and file name are never turned into a segment or a fallback value.
function forwardSegment(element) {
  const id = registeredForwardToken(element.forwardId);
  return id ? { type: 'forward', data: { id } } : null;
}

// Inside a forwarded record the legacy fallbacks are not allowed: an
// unregistered QQ image id or file name (even a plain alphanumeric one) is
// internal, so the segment keeps an empty file instead.
function forwardImageSegment(element) {
  return {
    type: 'image',
    data: { file: registeredImageToken(element.imageId) || '', url: '' },
  };
}

// A nested mention may name a QQ number or @all. The NT uid is never passed
// through as if it were a QQ number; anything else becomes a fixed tag.
function forwardAtSegment(element) {
  const uin = element.uin === undefined || element.uin === null ? '' : String(element.uin);
  if (uin === 'all' || /^[1-9]\d{0,11}$/.test(uin)) {
    return { type: 'at', data: { qq: uin } };
  }
  return { type: 'text', data: { text: '[at]' } };
}

// Message ids: keep the last N so a delete_msg right after a send always maps
// back, without an unbounded table in a long-running process.
const ID_TABLE_SIZE = 20000;
const UNRESOLVED_REASONS = new Set([
  'in-flight', 'dispatch-unknown', 'unexpected-send-event', 'missing-evidence',
  'no-unique-match', 'dispatch-or-readback-unknown',
]);

function checksum(state) {
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

function validatedSet(rows, pattern) {
  if (!Array.isArray(rows) || rows.length > ID_TABLE_SIZE
      || rows.some(row => typeof row !== 'string' || !pattern.test(row))
      || new Set(rows).size !== rows.length) throw Error('invalid id state entries');
  return new Set(rows);
}

class IdTable {
  // `statePath` makes the mapping survive a restart: OneBot clients keep
  // message ids around (a reply quote, a delayed delete) and a new process that
  // started numbering at 1000 again would answer with the wrong message. The
  // file is a bounded long→short map, 0600, replaced atomically before publishing.
  constructor(options = {}) {
    this.byShort = new Map();
    this.byLong = new Map();
    this.next = 1000;
    this.statePath = options.statePath ? String(options.statePath) : null;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.uncertain = new Set();
    this.details = new Map();
    this.seen = new Set();
    if (this.statePath) this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const { digest, ...doc } = JSON.parse(raw);
      if (![1, 2, 3].includes(doc.version) || !Number.isSafeInteger(doc.next)
          || doc.next < 1000 || doc.next > 2147483648 || !Array.isArray(doc.ids)
          || doc.ids.length > ID_TABLE_SIZE) throw Error('invalid id state');
      if ((doc.version === 3 || digest !== undefined) && digest !== checksum(doc)) {
        throw Error('id state checksum mismatch');
      }
      this.next = doc.next;
      if (doc.version !== 1) {
        this.uncertain = validatedSet(doc.uncertain, /^[a-f0-9]{64}$/);
        this.seen = validatedSet(doc.seen, /^(message|recall):[1-9]\d*$/);
      } else if (doc.seen !== undefined || doc.uncertain !== undefined) throw Error('invalid legacy state');
      if (doc.uncertainDetails !== undefined) {
        if (doc.version !== 3 || !Array.isArray(doc.uncertainDetails)
            || doc.uncertainDetails.length !== this.uncertain.size) throw Error('invalid uncertain details');
        doc.uncertainDetails.forEach((row, i) => {
          if (row === null) return; // Legacy digest without metadata.
          if (!Array.isArray(row) || row.length !== 2 || !Number.isSafeInteger(row[0])
              || row[0] <= 0 || !UNRESOLVED_REASONS.has(row[1])) throw Error('invalid uncertain detail');
          this.details.set(doc.uncertain[i], row);
        });
      }
      for (const pair of doc.ids) {
        if (!Array.isArray(pair) || pair.length !== 2) throw Error('invalid id row');
        const [long, short] = pair;
        if (typeof long !== 'string' || !/^[1-9]\d*$/.test(long)
            || !Number.isInteger(short) || short < 1000 || short >= this.next
            || this.byLong.has(long) || this.byShort.has(short)) throw Error('invalid id mapping');
        this.byLong.set(long, short);
        this.byShort.set(short, long);
      }
      this.loadedVersion = doc.version;
      this.log('info', `message id table restored (${this.byLong.size} ids, next ${this.next})`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  uncertainStats() {
    const reasons = {};
    let oldest = null, latest = null;
    for (const key of this.uncertain) {
      const [at, reason] = this.details.get(key) || [null, 'legacy'];
      reasons[reason] = (reasons[reason] || 0) + 1;
      if (at !== null) {
        oldest = Math.min(oldest ?? at, at);
        latest = Math.max(latest ?? at, at);
      }
    }
    return { count: this.uncertain.size, capacity: ID_TABLE_SIZE, oldest_at: oldest, latest_at: latest, reasons };
  }

  // Persist before exposing a new short ID. A crash may leave unused IDs,
  // but may never reassign an ID that a client has already received.
  save() {
    if (!this.statePath) return false;
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const state = {
      version: 3, next: this.next, ids: [...this.byLong],
      seen: [...this.seen], uncertain: [...this.uncertain],
      uncertainDetails: Array.from(this.uncertain, key => this.details.get(key) || null),
    };
    fs.writeFileSync(temporary, JSON.stringify({ ...state, digest: checksum(state) }), { mode: 0o600 });
    fs.renameSync(temporary, this.statePath);
    return true;
  }

  accept(kind, id) {
    if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) return false;
    const key = `${kind}:${id}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > ID_TABLE_SIZE) this.seen.delete(this.seen.values().next().value);
    this.save();
    return true;
  }

  shortFor(longId) {
    if (typeof longId !== 'string' || !/^[1-9]\d*$/.test(longId)) throw Error('invalid native message id');
    const key = longId;
    const known = this.byLong.get(key);
    if (known !== undefined) return known;
    if (this.next > 2147483647) throw Error('message id space exhausted');
    const short = this.next++;
    this.byLong.set(key, short);
    this.byShort.set(short, key);
    if (this.byLong.size > ID_TABLE_SIZE) {
      const oldest = this.byShort.keys().next().value;
      const long = this.byShort.get(oldest);
      this.byShort.delete(oldest);
      this.byLong.delete(long);
    }
    try { this.save(); } catch (error) {
      this.byShort.delete(short);
      this.byLong.delete(key);
      throw error;
    }
    return short;
  }

  longFor(shortId) {
    if (typeof shortId === 'number' && !Number.isSafeInteger(shortId)) return null;
    const raw = String(shortId);
    if (!/^[1-9]\d*$/.test(raw)) return null;
    if (raw.length > 10) return typeof shortId === 'string' ? raw : null;
    return this.byShort.get(Number(raw)) || null;
  }
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

// The UI send path opens a chat, waits for layout and types; 5–15 s is normal
// when the client was idle. The bridge client's default RPC timeout (10 s) is
// shorter than that, so sends ask for their own budget.
const SEND_TIMEOUT_MS = 30000;
// get_image may wait for an on-demand original download in the host (bounded
// there, 15 s by default). The default 10 s RPC budget would expire first.
const IMAGE_TIMEOUT_MS = 20000;
// A snapshot is deleted as soon as the RPC answered. If the answer was lost or
// uncertain the runtime may still be uploading, so the file is kept for a
// bounded delay instead of being removed under a live send.
const ATTACHMENT_RETENTION_MS = 5 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class OneBot extends EventEmitter {
  constructor(options = {}) {
    super();
    this.bridge = options.bridge;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.ids = new IdTable({ statePath: options.statePath, log: this.log });
    this.self = { user_id: null, nickname: null, uid: null };
    this.startedAt = Date.now();
    this.stats = { messages: 0, actions: 0, failed: 0, recalls: 0 };
    this.groupNames = new Map();
    this.pendingSend = new Map();
    this.observers = new Set();
    this.imageConfig = options.imageConfig;
    // Native file/video sending is off unless attachmentRoots names at least
    // one directory. `attachmentConfig` is the whole onebot config object.
    const attachmentConfig = options.attachmentConfig || options;
    this.attachmentRoots = attachmentConfig.attachmentRoots;
    this.attachmentMaxBytes = attachmentConfig.attachmentMaxBytes;
    this.attachmentTmpDir = attachmentConfig.attachmentTmpDir;
    this.attachmentRetentionMs = attachmentConfig.attachmentRetentionMs;
    // Inbound voice: the cache sits beside the runtime's records and the
    // decoder is a bounded worker pool. All knobs are optional.
    const recordConfig = options.recordConfig || attachmentConfig || options;
    this.recordCache = new RecordCache({
      ttlMs: recordConfig.recordCacheTtlMs,
      maxBytes: recordConfig.recordCacheMaxBytes,
      cleanupIntervalMs: recordConfig.recordCacheCleanupIntervalMs,
      log: this.log,
    });
    this.recordDecoder = new SilkDecoder({
      concurrency: recordConfig.recordDecodeConcurrency,
      timeoutMs: recordConfig.recordDecodeTimeoutMs,
      maxQueue: recordConfig.recordDecodeQueue,
      workerPath: recordConfig.recordWorkerPath,
    });
    this.recordPending = new Map();
    this.exclusiveWriter = options.exclusiveWriter === true;
    this.observeMs = options.observeMs ?? 4000;
    const invalidate = () => { for (const observer of this.observers) observer.invalid = true; };
    this.bridge?.on?.('gap', invalidate);
    this.bridge?.on?.('disconnect', invalidate);
    // Mirrors the bridge's login state; `unknown` until the first event.
    this.loginState = 'unknown';
    // Kick hold as reported by the bridge (`reason`/`since`/`until`), null when
    // there is none.
    this.loginHold = null;
    // Last time any bridge event arrived — the difference between "process
    // alive" and "process alive but the bridge is dead".
    this.lastEventAt = null;
    // Split on purpose: frames arrive from heartbeat/state chatter even on an
    // idle account, messages do not. One number cannot answer both "is the
    // bridge delivering" and "when did the account last see traffic".
    this.lastBridgeFrameAt = null;
    this.lastMessageAt = null;
  }

  async refreshSelf() {
    try {
      const response = await this.bridge.request('peer.self');
      if (response && response.self) {
        this.self = {
          user_id: toInt(response.self.uin),
          nickname: response.self.nickName || '',
          uid: response.self.uid,
        };
      }
    } catch (error) {
      this.log('warn', 'refreshSelf:', error.message);
    }
    return this.self;
  }

  // ---------------------------------------------------------------- events
  // Health for a supervisor process: liveness alone is not enough, the bridge
  // connection and the last event timestamp are what actually break.
  health() {
    return {
      // Liveness only: `systemd` owns process health, the login contract is
      // `login_state` + `hold` (a kicked bot is alive and deliberately idle).
      ok: Boolean(this.bridge && this.bridge.connected),
      bridge: {
        connected: Boolean(this.bridge && this.bridge.connected),
        cursor: this.bridge ? this.bridge.cursor : null,
        // Any event off the socket (state, recall, message, gap).
        last_event_at: this.lastEventAt,
        age_ms: this.lastEventAt ? Date.now() - this.lastEventAt : null,
        last_bridge_frame_at: this.lastBridgeFrameAt,
      },
      last_message_at: this.lastMessageAt,
      // `login` kept for older supervisors; `login_state` is the contract.
      login: this.loginState,
      login_state: this.loginState,
      // Present only while a kick hold is on, so a supervisor can tell
      // "yielding to another device" from "broken".
      hold: this.loginHold,
      self_id: this.self.user_id,
      counters: { ...this.stats },
      uncertain: this.ids.uncertainStats(),
      uptime_s: Math.floor((Date.now() - this.startedAt) / 1000),
    };
  }

  // Login → OneBot lifecycle. Only a real session is `connect`; anything else
  // is `disable` with a wording, because a client that thinks it is still
  // connected will keep queueing actions into a bot that is sitting on the
  // login page holding for another device.
  metaLifecycleFor(state) {
    const value = String(state || '');
    const base = {
      time: Math.floor(Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
    };
    if (value === 'online') return { ...base, sub_type: 'connect' };
    if (value === 'kicked') return { ...base, sub_type: 'disable', wording: 'kicked' };
    if (value === 'failed') return { ...base, sub_type: 'disable', wording: 'network' };
    if (value === 'offline') return { ...base, sub_type: 'disable', wording: 'offline' };
    // logging-in / unknown: no lifecycle event, it would only flap between
    // disable and connect within a second.
    return null;
  }

  // Single place where a login state is adopted, so a state learned through a
  // heartbeat poll produces the same lifecycle event as a pushed one.
  applyLoginState(next) {
    const value = String(next || '');
    if (!value || value === 'unknown' || value === this.loginState) return [];
    this.loginState = value;
    const event = this.metaLifecycleFor(value);
    return event ? [event] : [];
  }

  toOneBotEvents(event) {
    if (!event) return [];
    this.lastEventAt = Date.now();
    this.lastBridgeFrameAt = this.lastEventAt;
    const elems = Array.isArray(event.message?.elems) ? event.message.elems : [];
    const tips = elems.filter(element => element?.type === 'grayTip');
    const systemLine = event.kind === 'message' && tips.length > 0 && tips.length === elems.length;
    if (event.message && (event.kind === 'recall' || systemLine)) {
      // A gray system line alone is not proof of a recall. Legacy bridges
      // can also emit a dedicated recall without any element information.
      if (tips.length && (tips.length !== 1 || !tips[0].revoke)) return [];
      const notice = this.toRecallEvent(event.message, tips[0]?.revoke);
      if (!notice || !this.ids.accept('recall', event.message.msgId)) return [];
      this.stats.recalls += 1;
      return [notice];
    }
    if (event.kind === 'message' && event.message) {
      const m = event.message;
      if (typeof m.msgId !== 'string' || !m.msgId || m.msgId === '0' || Number(m.msgType) === 5) return [];
      for (const observer of this.observers) observer.record(event);
      if (!this.self.user_id || !Number.isSafeInteger(Number(m.senderUin)) || Number(m.senderUin) <= 0
          || (this.self.uid && m.senderUid === this.self.uid)
          || String(m.senderUin) === String(this.self.user_id)) return [];
      if (!this.ids.accept('message', m.msgId)) return [];
      this.stats.messages += 1;
      this.lastMessageAt = this.lastEventAt;
      return [this.toMessageEvent(event.message)];
    }
    if (event.kind === 'state' && event.state) {
      // The bridge reports offline / logging-in / online / kicked / failed;
      // lifecycle is the OneBot-shaped projection of the same fact.
      if (event.hold !== undefined) this.loginHold = event.hold;
      else if (event.state !== 'kicked') this.loginHold = null;
      return this.applyLoginState(event.state);
    }
    return [];
  }

  // Kisara checks both participants before accepting a private quote.
  async privateTarget(message) {
    const self = this.self.user_id;
    if (Number(message.chatType) !== 1 || !Number.isSafeInteger(self) || self <= 0
        || !message.peerUid || !message.senderUid) return;
    if (message.senderUid !== this.self.uid) {
      if (message.senderUid === message.peerUid && Number(message.senderUin) !== self) return self;
      return;
    }
    if (Number(message.senderUin) !== self) return;
    try {
      const peer = await this.bridge.request('peer.resolve', { uid: message.peerUid }, 1500);
      if (!peer?.ok || peer.chatType !== 1 || peer.peerUid !== message.peerUid
          || !/^[1-9]\d*$/.test(peer.uin)) return;
      const target = Number(peer.uin);
      if (Number.isSafeInteger(target) && target !== self) return target;
    } catch { /* Keep the cached message usable when the directory is unavailable. */ }
  }

  senderOf(message) {
    const uin = message.senderUin ? toInt(message.senderUin) : null;
    return {
      user_id: uin,
      uid: message.senderUid || null,
      nickname: null,
      card: null,
    };
  }

  toMessageEvent(message) {
    const chatType = Number(message.chatType);
    const isGroup = chatType === 2;
    const segments = [];
    for (const element of Array.isArray(message.elems) ? message.elems : []) {
      if (element.hidden) continue;
      if (element.type === 'text') {
        segments.push({ type: 'text', data: { text: element.text || '' } });
      } else if (element.type === 'at') {
        segments.push(atSegment(element));
      } else if (element.type === 'image') {
        // Prefer the token registered inside the QQ process. Without one
        // (default roots, old runtime) keep only a safe non-path legacy id:
        // get_image still accepts nothing but a registration token.
        segments.push(imageSegment(element));
      } else if (element.type === 'file') {
        segments.push(fileSegment(element));
      } else if (element.type === 'audio') {
        // Only the runtime token is a handle; an unregistered voice message is
        // the fixed [audio] tag without its id, name or path.
        segments.push(record.recordSegment(element));
      } else if (element.type === 'reply') {
        // Same id space clients see: the quoted message's short id, so a client
        // can echo it back as [CQ:reply,id=…] and get the same quote.
        const source = String(element.sourceMsgId || '');
        if (!/^[1-9]\d*$/.test(source) || (typeof element.sourceMsgId === 'number'
            && !Number.isSafeInteger(element.sourceMsgId))) continue;
        segments.push({
          type: 'reply',
          data: { id: String(this.ids.shortFor(source)) },
        });
      } else if (element.type === 'face') {
        segments.push(faceSegment(element));
      } else if (element.type === 'ark') {
        segments.push(arkSegment(element));
      } else if (element.type === 'multiForward') {
        segments.push(forwardSegment(element)
          || { type: 'text', data: { text: '[multiForward]' } });
      } else {
        // Keep the shape visible instead of dropping the element.
        segments.push({ type: 'text', data: { text: `[${element.type}]` } });
      }
    }
    capArkSegments(segments);
    const sender = this.senderOf(message);
    const event = {
      time: Math.floor(Number(message.time) || Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'message',
      message_type: isGroup ? 'group' : 'private',
      sub_type: isGroup ? 'normal' : 'friend',
      message_id: this.ids.shortFor(message.msgId),
      message_seq: Number(message.seq) || 0,
      user_id: sender.user_id,
      message: segments,
      raw_message: cq.toCQString(segments),
      font: 0,
      sender: {
        user_id: sender.user_id,
        nickname: sender.nickname || '',
        card: sender.card || '',
        sex: 'unknown',
        age: 0,
        ...(isGroup && message.senderRole?.expires > Date.now()
          && message.senderRole.groupId === String(message.peerUid)
          && message.senderRole.uid === message.senderUid && !!message.senderUid
          && message.senderRole.uin === String(sender.user_id)
          && ['owner', 'admin', 'member'].includes(message.senderRole.role)
          ? { role: message.senderRole.role } : {}),
      },
      raw: {
        uid: sender.uid,
        chatType,
        msgId: String(message.msgId || ''),
      },
    };
    if (isGroup) event.group_id = toInt(message.peerUid);
    return event;
  }

  // Nested elements of a forwarded record. Same safe projections as a
  // top-level event, but deliberately no id-table writes: a nested reply must
  // not allocate a short id or become a quote, and a recall tip must not
  // become a notice.
  forwardSegments(elems) {
    const segments = [];
    for (const element of Array.isArray(elems) ? elems : []) {
      if (!element || typeof element !== 'object' || element.hidden) continue;
      if (element.type === 'text') {
        segments.push({ type: 'text', data: { text: typeof element.text === 'string' ? element.text : '' } });
      } else if (element.type === 'at') {
        segments.push(forwardAtSegment(element));
      } else if (element.type === 'image') {
        segments.push(forwardImageSegment(element));
      } else if (element.type === 'file') {
        segments.push(fileSegment(element));
      } else if (element.type === 'audio') {
        // Forwarded nodes get the same projection: token or [audio], never an
        // internal id or a file name.
        segments.push(record.recordSegment(element));
      } else if (element.type === 'face') {
        segments.push(faceSegment(element));
      } else if (element.type === 'ark') {
        segments.push(arkSegment(element));
      } else if (element.type === 'multiForward') {
        // Nested forwards stay a token; they are never expanded here.
        segments.push(forwardSegment(element)
          || { type: 'text', data: { text: '[multiForward]' } });
      } else {
        // reply / grayTip / video / audio / … carry ids we have no safe
        // mapping for in this context. Keep only a fixed, sanitized tag.
        const type = typeof element.type === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(element.type)
          ? element.type : 'unknown';
        segments.push({ type: 'text', data: { text: `[${type}]` } });
      }
    }
    return capArkSegments(segments);
  }

  forwardMessages(rows) {
    const messages = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      messages.push({
        sender: {
          user_id: forwardUin(row.senderUin),
          nickname: typeof row.nickname === 'string' ? row.nickname : '',
        },
        time: forwardTime(row.time),
        message: this.forwardSegments(row.elems),
      });
    }
    return messages;
  }

  toRecallEvent(message, revoke) {
    const chatType = Number(message.chatType);
    const isGroup = chatType === 2;
    const positive = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
    if (typeof message.msgId !== 'string' || !/^[1-9]\d*$/.test(message.msgId)
        || !positive(this.self.user_id) || (!isGroup && chatType !== 1)
        || (isGroup && !positive(message.peerUid))) return null;
    // The old bridge's top-level operator duplicates senderUid, even for
    // moderator recalls. Only the revoke element identifies the operator.
    const resolve = (uid, knownUin) => {
      if (uid && positive(knownUin)) return Number(knownUin);
      if (uid && uid === this.self.uid) return this.self.user_id;
      if (uid && uid === message.senderUid && positive(message.senderUin)) return Number(message.senderUin);
      return null;
    };
    const uid = revoke?.origMsgSenderUid || message.senderUid;
    const userId = resolve(uid, revoke?.origMsgSenderUin);
    const operator = resolve(revoke?.operatorUid, revoke?.operatorUin);
    if (!userId || (isGroup && !operator)) return null;
    const event = {
      time: Math.floor(Number(message.time) || Date.now() / 1000),
      self_id: this.self.user_id,
      post_type: 'notice',
      notice_type: isGroup ? 'group_recall' : 'friend_recall',
      message_id: this.ids.shortFor(message.msgId),
      user_id: userId,
      raw: { uid, msgId: message.msgId },
    };
    if (isGroup) {
      event.group_id = Number(message.peerUid);
      event.raw.operatorUid = revoke.operatorUid;
      event.operator_id = operator;
    }
    return event;
  }

  metaLifecycle(subType = 'connect') {
    return {
      time: Math.floor(Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
      sub_type: subType,
    };
  }

  online() {
    return this.bridge.connected !== false && this.loginState === 'online';
  }

  metaHeartbeat(interval = 15000) {
    return {
      time: Math.floor(Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'meta_event',
      meta_event_type: 'heartbeat',
      status: { online: this.online(), good: this.online() },
      interval,
    };
  }

  // --------------------------------------------------------------- actions
  // `context` is transport-owned and only streaming actions use it: it frames
  // each answer with the request echo and applies socket backpressure. HTTP
  // passes nothing, which is how a stream action is refused there.
  async action(name, params = {}, context) {
    this.stats.actions += 1;
    const handler = Object.hasOwn(this.actions, name) && this.actions[name];
    if (!handler) {
      return this.fail(RETCODE.unsupported, `unsupported action: ${name}`, params.echo);
    }
    try {
      const data = await handler.call(this, params || {}, context);
      if (data === STREAMED) return STREAMED;
      if (data && data.__failed) {
        this.stats.failed += 1;
        return this.fail(data.retcode, data.wording, params.echo);
      }
      // Actions that succeed but carry a caveat (an unverified unit, a
      // pass-through value) put it in `wording` next to `status: ok`, the same
      // way a truncated list does. OneBot clients read `wording` on failure;
      // keeping it here costs nothing and makes the caveat visible.
      if (data && Object.prototype.hasOwnProperty.call(data, '__wording')) {
        const response = {
          status: 'ok',
          retcode: 0,
          data: Object.prototype.hasOwnProperty.call(data, '__data') ? data.__data : null,
          echo: params.echo,
        };
        response.wording = data.__wording;
        return response;
      }
      if (data && Object.prototype.hasOwnProperty.call(data, '__truncated')) {
        // A list action that could not return everything: keep the array where
        // OneBot clients expect it and put the truth next to it.
        const response = {
          status: 'ok',
          retcode: 0,
          data: data.members,
          echo: params.echo,
        };
        if (data.__truncated) {
          response.truncated = true;
          response.wording = `truncated: ${data.members.length}/${data.expected || '?'}`;
        }
        return response;
      }
      return { status: 'ok', retcode: 0, data: data === undefined ? null : data, echo: params.echo };
    } catch (error) {
      this.stats.failed += 1;
      this.log('warn', `action ${name} failed:`, error && error.message);
      return this.fail(RETCODE.internal, (error && error.message) || 'internal error', params.echo);
    }
  }

  fail(retcode, wording, echo) {
    return {
      status: 'failed',
      retcode,
      data: null,
      message: wording,
      wording,
      echo,
    };
  }

  // Resolve a OneBot id (uin / group_id) into the chat name the UI knows.
  async resolveChat({ userId, groupId }) {
    const query = groupId !== undefined && groupId !== null
      ? { groupId: String(groupId) }
      : { uin: String(userId) };
    const response = await this.bridge.request('peer.resolve', query);
    if (!response || !response.ok) {
      const code = response && response.code === 'chat-ambiguous' ? RETCODE.ambiguous : RETCODE.notFound;
      const wording = response && response.code === 'chat-ambiguous'
        ? `ambiguous target: ${(response.candidates || []).length} candidates`
        : `target not found: ${groupId !== undefined && groupId !== null ? groupId : userId}`;
      return { __failed: true, retcode: code, wording };
    }
    const group = query.groupId !== undefined;
    if (!response.peerUid || Number(response.chatType) !== (group ? 2 : 1)
        || (group && String(response.peerUid) !== query.groupId)
        || (!group && response.uin && String(response.uin) !== query.uin)) {
      return { __failed: true, retcode: RETCODE.notFound, wording: 'resolved target mismatch' };
    }
    return {
      chat: response.displayName,
      peerUid: response.peerUid,
      chatType: response.chatType,
    };
  }

  // OneBot segments → the ordered steps the composer can actually perform.
  //
  // The rule is "do it or refuse it": a segment that cannot be carried is an
  // error the caller sees, never a rewrite. `at` becomes a real mention (the
  // UI types @, filters by QQ number and selects), `image` becomes a paste,
  // `text` is typed at its position. Anything else (`face`, `record`,
  // …) is reported as unsupported instead of being turned into text.
  plan(segments) {
    const steps = [];
    const unsupported = [];
    let imageCount = 0;
    // A quote is composer *state*, not content: it is carried next to the
    // steps, and it is resolved to the real 19-digit msgId the row is keyed by.
    let replyTo = null;
    for (const segment of segments) {
      const type = segment.type;
      const data = segment.data || {};
      if (type === 'reply') {
        // OneBot puts the quoted message's id here; accept both our short id
        // and the real one, because clients keep whatever they were handed.
        const raw = String(data.id === undefined || data.id === null ? '' : data.id).trim();
        if (!/^\d+$/.test(raw) || replyTo || !this.ids.longFor(data.id)) {
          // Two quotes in one message is not a thing the composer can express.
          unsupported.push('reply');
          continue;
        }
        replyTo = this.ids.longFor(raw);
        continue;
      }
      if (type === 'text') {
        const text = String(data.text === undefined ? '' : data.text);
        if (text) steps.push({ type: 'text', text });
        continue;
      }
      if (type === 'at') {
        const qq = String(data.qq || '').trim();
        if (!/^\d{4,12}$/.test(qq)) {
          unsupported.push('at');
          continue;
        }
        steps.push({ type: 'at', uin: qq, name: data.name ? String(data.name) : null });
        continue;
      }
      if (type === 'image') {
        imageCount += 1;
        const file = String(data.file || data.url || '');
        if (!file) {
          unsupported.push('image');
          continue;
        }
        if (imageCount > 7) {
          unsupported.push('image');
          continue;
        }
        steps.push({ type: 'image', path: file });
        continue;
      }
      // face / record / json / … are not implemented on the UI path. file and
      // video never reach here: submit() routes them to send.attachment.
      unsupported.push(type);
    }
    return { steps, unsupported, replyTo };
  }

  async sendChat({ userId, groupId, segments }) {
    const target = await this.resolveChat({ userId, groupId });
    if (target.__failed) return target;
    const key = JSON.stringify([target.chatType, target.peerUid]);
    const queue = this.pendingSend.get(key) || { tail: Promise.resolve(), size: 0 };
    if (queue.size >= 16) {
      return { __failed: true, retcode: RETCODE.rateLimited, wording: 'send queue full' };
    }
    queue.size += 1;
    this.pendingSend.set(key, queue);
    const deadline = Date.now() + SEND_TIMEOUT_MS;
    queue.tail = queue.tail.catch(() => {}).then(() => {
      if (Date.now() >= deadline) return { __failed: true, retcode: RETCODE.rateLimited, wording: 'queue expired' };
      return this.submit(target, segments);
    });
    try { return await queue.tail; } finally {
      queue.size -= 1;
      if (!queue.size) this.pendingSend.delete(key);
    }
  }

  async submit(target, segments) {
    // Native file/video is its own RPC and never shares a composer pass with
    // text, mentions, images or a quote.
    const attachments = segments.filter((segment) => segment
      && (segment.type === 'file' || segment.type === 'video'));
    if (attachments.length) return this.submitAttachment(target, segments, attachments);
    const { steps, unsupported, replyTo } = this.plan(segments);
    if (unsupported.length) {
      const kind = unsupported[0];
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: `${kind}-unsupported: the UI send path cannot carry a ${kind} segment`,
      };
    }
    if (steps.length === 0) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'empty message' };
    }
    const images = steps.filter(step => step.type === 'image');
    const album = images.length > 1;
    if (album) {
      const body = steps[0].type === 'text' ? steps[0].text : '';
      if (steps.length !== images.length + Number(!!body) || replyTo || body.trim() !== body
          || /[\r\u2028\u2029]/.test(body) || !(await this.bridge.request('state').catch(error => {
            if (error.code !== 'unknown-method') throw error;
            return null;
          }))?.album) {
        return { __failed: true, retcode: RETCODE.unsupported, wording: 'image-unsupported: unsafe album' };
      }
    } else if (steps.some(step => step.type === 'text' && /[\r\n\u2028\u2029]/.test(step.text))) {
      const body = steps[0].text;
      const withImage = steps.length === 2 && steps[1].type === 'image';
      const capability = withImage ? 'multilineImage' : 'multiline';
      if ((!withImage && steps.length !== 1) || replyTo || /[\r\u2028\u2029]/.test(body)
        || body.trim() !== body || !(await this.bridge.request('state'))?.[capability]) {
        return { __failed: true, retcode: RETCODE.unsupported, wording: 'multiline-unsupported: unsafe UI commit' };
      }
    }
    const ats = steps.filter((step) => step.type === 'at');
    if (ats.length > 0 && Number(target.chatType) !== 2) {
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: 'at-unsupported: mentions are only possible in a group chat',
      };
    }
    if (replyTo) {
      const quote = await this.bridge.request('msg.get', { msgId: replyTo });
      if (!quote?.ok || !quote.message || !sameChat(quote.message, target)
          || quote.message.msgId !== replyTo || Number(quote.message.msgType) === 5) {
        return { __failed: true, retcode: RETCODE.notFound, wording: 'reply target unavailable in this chat' };
      }
    }
    const temporary = { album, files: [] };
    try {
      for (const image of images) {
        let source;
        try { source = await resolveImage(image.path, this.imageConfig); } catch {
          return { __failed: true, retcode: RETCODE.badRequest, wording: 'image source unavailable' };
        }
        const item = {};
        temporary.files.push(item);
        image.path = this.materializeImage(source, item);
        if (!image.path) return { __failed: true, retcode: RETCODE.badRequest, wording: 'image not found' };
      }
      return await this.dispatchSteps(target, steps, replyTo, ats, temporary);
    } finally {
      for (const item of temporary.files) {
        if (!item.dir) continue;
        const cleanup = () => {
          try {
            fs.rmSync(item.file, { force: true });
            fs.rmdirSync(item.dir);
          } catch { this.log('warn', 'temporary image cleanup failed'); }
        };
        // A lost RPC reply does not cancel the UI queue.
        if (temporary.inFlight) setTimeout(cleanup, SEND_TIMEOUT_MS).unref();
        else cleanup();
      }
    }
  }

  attachmentTmpBase() {
    const botDir = process.env.OICQ_BOT_DIR;
    const root = this.attachmentTmpDir || process.env.TMPDIR
      || (botDir && path.resolve(botDir, '../run')) || os.tmpdir();
    return path.resolve(root);
  }

  async submitAttachment(target, segments, attachments) {
    if (segments.length !== 1 || attachments.length !== 1) {
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: 'attachment-unsupported: a file or video must be the only segment',
      };
    }
    const segment = attachments[0];
    const kind = segment.type;
    let roots;
    try {
      roots = attachment.resolveRoots(this.attachmentRoots);
    } catch (error) {
      if (!(error instanceof attachment.AttachmentError)) {
        this.log('warn', 'attachment root validation failed:', error && error.message);
        return { __failed: true, retcode: RETCODE.unsupported,
          wording: 'attachment-invalid-root: attachment configuration is invalid' };
      }
      return { __failed: true, retcode: attachmentRetcode(error.code),
        wording: `attachment-${error.code}: ${error.message}` };
    }
    if (!roots.length) {
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: 'attachment-disabled: onebot.attachmentRoots is empty',
      };
    }
    // Capability first: an old bridge must be refused before a byte is staged.
    let state;
    try {
      state = await this.bridge.request('state');
    } catch (error) {
      const code = error && error.code;
      return {
        __failed: true,
        retcode: code === 'unknown-method' ? RETCODE.unsupported : RETCODE.internal,
        wording: code === 'unknown-method'
          ? 'attachment-unsupported: bridge has no attachment capability'
          : `attachment-state: bridge ${code || 'failed'}`,
      };
    }
    if (!state || state.attachment !== true) {
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: 'attachment-unsupported: bridge does not report attachment support',
      };
    }
    const maxBytes = Number(this.attachmentMaxBytes);
    const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0
      ? maxBytes : attachment.DEFAULT_MAX_BYTES;
    let staged;
    try {
      const base = this.attachmentTmpBase();
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      staged = attachment.stage({
        kind,
        data: segment.data || {},
        roots,
        maxBytes: limit,
        tmpBase: base,
      });
    } catch (error) {
      // Paths and raw filesystem errors stay in the local log. The caller only
      // sees a fixed code, so a staging failure cannot disclose a directory.
      if (!(error instanceof attachment.AttachmentError)) {
        this.log('warn', 'attachment staging failed:', error && error.message);
        return { __failed: true, retcode: RETCODE.internal,
          wording: 'attachment-internal: attachment staging failed' };
      }
      return {
        __failed: true,
        retcode: attachmentRetcode(error.code),
        wording: `attachment-${error.code}: ${error.message}`,
      };
    }
    // Retain by default: once the RPC may have been written, the runtime may
    // still be uploading even if the composer already looks empty. Only a
    // definite pre-commit answer clears the snapshot immediately.
    const lifecycle = { retain: true };
    try {
      return await this.dispatchAttachment(target, staged, lifecycle);
    } finally {
      const cleanup = () => attachment.remove(staged, this.log);
      if (!lifecycle.retain) cleanup();
      else {
        const retention = Number(this.attachmentRetentionMs);
        const delay = Number.isSafeInteger(retention) && retention >= 0
          ? retention : ATTACHMENT_RETENTION_MS;
        const timer = setTimeout(cleanup, delay);
        if (timer.unref) timer.unref();
      }
    }
  }

  async dispatchAttachment(target, staged, lifecycle) {
    if (this.bridge.connected === false) {
      lifecycle.retain = false;
      return { __failed: true, retcode: RETCODE.internal, wording: 'bridge disconnected before dispatch' };
    }
    const observer = new Observation(target, this.self);
    // Same rule as the composer path: only an exclusive writer registers an
    // uncertainty digest; a shared writer has no single-candidate evidence.
    const exclusive = this.exclusiveWriter === true;
    const key = exclusive ? attachmentEvidence(target, staged) : null;
    const fresh = exclusive && !this.ids.uncertain.has(key) ? [key] : [];
    const pending = exclusive && fresh.length === 0;
    if (fresh.length && this.ids.uncertain.size + fresh.length > ID_TABLE_SIZE) {
      lifecycle.retain = false;
      return { __failed: true, retcode: RETCODE.rateLimited, wording: 'unresolved send limit reached' };
    }
    for (const item of fresh) {
      this.ids.uncertain.add(item);
      this.ids.details.set(item, [Date.now(), 'in-flight']);
    }
    if (fresh.length) this.ids.save();
    const clear = () => {
      if (!fresh.length) return;
      const details = fresh.map((item) => [item, this.ids.details.get(item)]);
      for (const item of fresh) {
        this.ids.uncertain.delete(item);
        this.ids.details.delete(item);
      }
      try {
        this.ids.save();
      } catch (error) {
        for (const [item, detail] of details) {
          this.ids.uncertain.add(item);
          this.ids.details.set(item, detail);
        }
        throw error;
      }
    };
    const unknown = (reason) => {
      if (fresh.length) {
        for (const item of fresh) {
          const detail = this.ids.details.get(item);
          if (detail) detail[1] = reason;
        }
        try { this.ids.save(); } catch {
          this.log('warn', 'cannot persist unresolved send reason');
        }
      }
      return {
        __wording: 'send unconfirmed; do not retry automatically',
        __data: {
          message_id: 0,
          real_id: null,
          confirmation: 'unconfirmed',
          reason,
          chat: target.chat,
          attachment: { kind: staged.kind, name: staged.name, size: staged.size, md5: staged.md5 },
        },
      };
    };
    this.observers.add(observer);
    try {
      const result = await this.bridge.request('send.attachment', {
        chat: target.chat,
        kind: target.chatType,
        steps: [{
          type: staged.kind,
          path: staged.file,
          name: staged.name,
          size: staged.size,
          md5: staged.md5,
        }],
      }, SEND_TIMEOUT_MS);
      if (!result || result.uncertain || (!result.ok && result.boundary)) return unknown('dispatch-unknown');
      // An ok answer only means the composer accepted the message; a shared
      // writer, a confirmed readback and even "no unique match" all happen
      // after a possible submit. Keep the snapshot for those. A negative
      // answer without a boundary and without any observed self event is the
      // one shape that proves nothing was committed.
      lifecycle.retain = !(result.ok === false && !observer.events.size && !observer.invalid);
      if (result.ok === false) {
        if (observer.events.size || observer.invalid) return unknown('unexpected-send-event');
        clear();
        return { __failed: true, retcode: retcodeFor(result), wording: result.code || 'failed' };
      }
      if (!this.exclusiveWriter) return unknown('shared-writer');
      if (!result.boundary || result.ok !== true) return unknown('missing-evidence');
      if (pending) return unknown('previous-unconfirmed');
      await sleep(this.observeMs);
      const sent = await this.confirmAttachment(observer, target, result.boundary, staged, this.ids);
      if (!sent) return unknown('no-unique-match');
      const id = this.ids.shortFor(sent.msgId);
      clear();
      return {
        message_id: id,
        real_id: sent.msgId,
        confirmation: 'confirmed',
        chat: target.chat,
        attachment: { kind: staged.kind, name: staged.name, size: staged.size, md5: staged.md5 },
      };
    } catch {
      return unknown('dispatch-or-readback-unknown');
    } finally {
      this.observers.delete(observer);
    }
  }

  async confirmAttachment(observer, target, boundary, staged, ids) {
    if (!Number.isSafeInteger(boundary?.seq) || !Number.isSafeInteger(boundary.at)) return null;
    const candidates = [...observer.events.values()].filter((event) => event.origin > boundary.seq);
    if (observer.invalid || candidates.length !== 1) return null;
    const event = candidates[0];
    const message = event.message;
    const stamped = Number.isSafeInteger(event.at);
    if (stamped && event.at < boundary.at) return null;
    const earliest = Math.floor(boundary.at / 1000) - (stamped ? 1 : 0);
    if (event.source !== 'onAddSendMsg' || typeof message.msgId !== 'string'
        || !/^[1-9]\d*$/.test(message.msgId) || ids.byLong.has(message.msgId)
        || !Number.isInteger(message.time) || message.time < earliest
        || message.time > Math.floor(Date.now() / 1000)) return null;
    if (!attachmentMatches(message.elems || [], staged)) return null;
    const result = await this.bridge.request('msg.get', { msgId: message.msgId });
    const stored = result?.message;
    if (observer.invalid || !result?.ok || !stored || stored.msgId !== message.msgId
        || Number(stored.msgType) === 5 || stored.senderUid !== this.self.uid
        || !sameChat(stored, target)
        || (stored.senderUin && String(stored.senderUin) !== String(this.self.user_id))
        || stored.time !== message.time
        || !attachmentMatches(stored.elems || [], staged)
        || [...observer.events.values()].filter((item) => item.origin > boundary.seq).length !== 1) return null;
    return stored;
  }

  async warmGroupRoles(groupId) {
    try {
      await this.bridge.request('group.members', { groupId: String(groupId) }, 30000);
    } catch { /* Missing roles stay unknown. */ }
  }

  async dispatchSteps(target, steps, replyTo, ats, temporary) {
    if (this.bridge.connected === false) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'bridge disconnected before dispatch' };
    }
    const observer = new Observation(target, this.self);
    let match;
    if (this.exclusiveWriter) {
      try { match = await intent(target, steps, replyTo, this.bridge); } catch { /* image may only exist in QQ */ }
    }
    // Keep the byte key for compatibility with bridges without pixel proof.
    // Equivalent PNG encodings also share a pixel key across restarts.
    const keys = match ? [...new Set([match.fileKey, match.key])] : [];
    const fresh = keys.filter(key => !this.ids.uncertain.has(key));
    const pending = fresh.length !== keys.length;
    if (this.ids.uncertain.size + fresh.length > ID_TABLE_SIZE) {
      return { __failed: true, retcode: RETCODE.rateLimited, wording: 'unresolved send limit reached' };
    }
    for (const key of fresh) {
      this.ids.uncertain.add(key);
      this.ids.details.set(key, [Date.now(), 'in-flight']);
    }
    if (fresh.length) this.ids.save();
    const clear = () => {
      if (!fresh.length) return;
      const details = fresh.map(key => [key, this.ids.details.get(key)]);
      for (const key of fresh) {
        this.ids.uncertain.delete(key);
        this.ids.details.delete(key);
      }
      try { this.ids.save(); } catch (error) {
        for (const [key, detail] of details) {
          this.ids.uncertain.add(key);
          this.ids.details.set(key, detail);
        }
        throw error;
      }
    };
    const unknown = (reason) => {
      if (fresh.length) {
        for (const key of fresh) {
          const detail = this.ids.details.get(key);
          if (detail) detail[1] = reason;
        }
        try { this.ids.save(); } catch {
          this.log('warn', 'cannot persist unresolved send reason');
        }
      }
      return {
        __wording: 'send unconfirmed; do not retry automatically',
        __data: { message_id: 0, real_id: null, confirmation: 'unconfirmed', reason,
          chat: target.chat, ats: ats.length, at_verified: null, reply: null },
      };
    };
    this.observers.add(observer);
    try {
      temporary.inFlight = true;
      const method = temporary.album ? 'send.album' : steps[0].text?.includes('\n') ? 'send.multiline' : 'send.rich';
      const result = await this.bridge.request(method, {
        chat: target.chat, kind: target.chatType, steps, ...(replyTo ? { replyTo } : {}),
      }, SEND_TIMEOUT_MS);
      if (!result || result.uncertain || (!result.ok && result.boundary)) return unknown('dispatch-unknown');
      temporary.inFlight = false;
      if (result.ok === false) {
        if (observer.events.size || observer.invalid) return unknown('unexpected-send-event');
        clear();
        const code = result.code || 'failed';
        if (code === 'empty-image' && ['file missing', 'nativeImage empty'].includes(result.detail)) {
          return { __failed: true, retcode: RETCODE.badRequest, wording: code + ': ' + result.detail };
        }
        const kind = code.startsWith('at-') ? 'at' : code.startsWith('reply-') ? 'reply' : null;
        return { __failed: true, retcode: kind ? RETCODE.unsupported : retcodeFor(result),
          wording: kind ? `${kind}-unsupported: ${code}` : code };
      }
      // Kisara reads sender.role on replies without querying the directory.
      // Warm only the group we just sent to. A lookup cannot affect sending.
      if (result.ok === true && Number(target.chatType) === 2) {
        void this.warmGroupRoles(target.peerUid);
      }
      if (!this.exclusiveWriter) return unknown('shared-writer');
      if (!match || !result.boundary || result.ok !== true) return unknown('missing-evidence');
      if (pending) return unknown('previous-unconfirmed');
      await sleep(this.observeMs);
      const sent = await observer.confirm(this.bridge, result.boundary, match.signature, this.ids, match.pixelSignature);
      if (!sent) return unknown('no-unique-match');
      const id = this.ids.shortFor(sent.msgId);
      clear();
      return {
        message_id: id, real_id: sent.msgId, confirmation: 'confirmed', chat: target.chat,
        ats: ats.length, at_verified: ats.length ? true : null,
        reply: replyTo ? { real_id: replyTo, verified: true } : null,
      };
    } catch {
      return unknown('dispatch-or-readback-unknown');
    } finally {
      this.observers.delete(observer);
    }
  }

  // base64:// → temp file (the UI path needs a path); file:// and bare paths
  // are passed through so the caller controls the file.
  materializeImage(value, temporary) {
    const raw = String(value || '');
    if (!raw) return null;
    if (raw.startsWith('base64://')) {
      if (Buffer.byteLength(raw.slice('base64://'.length), 'base64') > 8 * 1024 * 1024) return null;
      // Installed clients share the lab run directory. A visible Unix socket
      // does not imply QQ can open arbitrary files beside it.
      const botDir = process.env.OICQ_BOT_DIR;
      const root = process.env.TMPDIR || (botDir && path.resolve(botDir, '../run')) || os.tmpdir();
      try {
        temporary.dir = fs.mkdtempSync(path.resolve(root, '.oicq-image-'));
        temporary.file = path.join(temporary.dir, 'paste.img');
        fs.writeFileSync(temporary.file, Buffer.from(raw.slice('base64://'.length), 'base64'),
          { mode: 0o600, flag: 'wx' });
        return temporary.file;
      } catch {
        this.log('warn', 'temporary image write failed');
        return null;
      }
    }
    if (raw.startsWith('file://')) return raw.slice('file://'.length);
    return raw;
  }

  // file_id and file both name the same opaque token. A caller that fills both
  // must agree; anything that is not the token shape is refused before the
  // bridge sees it, so no path or QQ-internal id can be smuggled through.
  fileToken(params) {
    const values = [];
    for (const key of ['file_id', 'file']) {
      const value = params ? params[key] : undefined;
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string') {
        return { __failed: true, retcode: RETCODE.badRequest, wording: 'file_id and file must be strings' };
      }
      values.push(value);
    }
    if (!values.length) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'file_id or file is required' };
    }
    if (values.length === 2 && values[0] !== values[1]) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'file_id and file disagree' };
    }
    if (!FILE_TOKEN.test(values[0])) {
      return { __failed: true, retcode: RETCODE.notFound, wording: 'unknown file identifier' };
    }
    return { token: values[0] };
  }

  // id and message_id both name the same forward token. A caller that fills
  // both must agree; anything that is not the exact token shape is refused
  // before the bridge sees it, so a resId, XML blob or path cannot be smuggled
  // through as a forward handle.
  forwardToken(params) {
    const values = [];
    for (const key of ['id', 'message_id']) {
      const value = params ? params[key] : undefined;
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string') {
        return { __failed: true, retcode: RETCODE.badRequest, wording: 'id and message_id must be strings' };
      }
      values.push(value);
    }
    if (!values.length) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'id or message_id is required' };
    }
    if (values.length === 2 && values[0] !== values[1]) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'id and message_id disagree' };
    }
    if (!FORWARD_TOKEN.test(values[0])) {
      return { __failed: true, retcode: RETCODE.notFound, wording: 'unknown forward id' };
    }
    return { token: values[0] };
  }

  // Resolve a token through the bridge and verify the cache entry locally:
  // regular file, no final link, within the size cap, and the exact bytes the
  // bridge described. The open descriptor is returned so a stream reads the
  // same inode it checked. Paths never appear in an error.
  async fetchFile(token, label) {
    let response;
    try {
      response = await this.bridge.request('file.get', { file: token }, FILE_TIMEOUT_MS);
    } catch (error) {
      const code = error && error.code;
      return {
        __failed: true,
        retcode: code === 'unknown-method' ? RETCODE.unsupported : RETCODE.internal,
        wording: `${label}: bridge ${bridgeCode(code)}`,
      };
    }
    if (!response || response.ok !== true) {
      const code = response && response.code;
      return { __failed: true, retcode: fileRetcode(code), wording: `${label}: ${bridgeCode(code)}` };
    }
    const { file, name, size, md5 } = response;
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')
        || path.normalize(file) !== file
        || !Number.isSafeInteger(size) || size < 0 || size > FILE_MAX_BYTES
        || typeof md5 !== 'string' || !/^[a-f0-9]{32}$/.test(md5)
        || typeof name !== 'string' || !name) {
      return { __failed: true, retcode: RETCODE.internal, wording: `${label}: invalid bridge answer` };
    }
    let opened;
    try {
      opened = openRegular(file);
    } catch (error) {
      if (error.code === 'not-file') {
        return { __failed: true, retcode: RETCODE.unsupported, wording: `${label}: cache entry is not a regular file` };
      }
      if (error.code === 'missing') {
        return { __failed: true, retcode: RETCODE.internal, wording: `${label}: cache entry is missing` };
      }
      return { __failed: true, retcode: RETCODE.internal, wording: `${label}: cache entry is unreadable` };
    }
    let keep = false;
    try {
      if (opened.stat.size > FILE_MAX_BYTES) {
        return { __failed: true, retcode: RETCODE.unsupported, wording: `${label}: file exceeds the size limit` };
      }
      if (opened.stat.size !== size) {
        return { __failed: true, retcode: RETCODE.internal, wording: `${label}: cache size mismatch` };
      }
      if (digestFd(opened.fd, size) !== md5) {
        return { __failed: true, retcode: RETCODE.internal, wording: `${label}: cache digest mismatch` };
      }
      keep = true;
      return { fd: opened.fd, file, name, size, md5 };
    } catch {
      return { __failed: true, retcode: RETCODE.internal, wording: `${label}: cache entry is unreadable` };
    } finally {
      if (!keep) fs.closeSync(opened.fd);
    }
  }

  // Decode one already validated SILK buffer and publish the WAV atomically.
  // The worker owns the untrusted bytes; this side only checks the result's
  // length against the frame count before it is written.
  async decodeRecord(dir, token, silk, parsed) {
    const pcm = await this.recordDecoder.decode(silk);
    if (pcm.length !== record.expectedPcmBytes(parsed.frames)) {
      throw Object.assign(new Error('decoded length does not match the SILK frames'),
        { code: 'invalid-pcm' });
    }
    const wav = record.wavFromPcm(pcm);
    if (!wav) throw Object.assign(new Error('invalid pcm'), { code: 'invalid-pcm' });
    return this.recordCache.store(dir, token, wav);
  }
}

function sendSegments({ message, auto_escape: escape }) {
  if (typeof message === 'string' && [true, 'true', 1, '1'].includes(escape)) {
    return [{ type: 'text', data: { text: message } }];
  }
  return cq.toSegments(message);
}

async function lookupGroupData(bot, params, member) {
  if (!params.group_id || (member && !params.user_id)) {
    return { __failed: true, retcode: RETCODE.badRequest, wording: 'missing group or member id' };
  }
  if ([true, 'true', '1', 1].includes(params.no_cache)) {
    return { __failed: true, retcode: RETCODE.unsupported, wording: 'forced refresh unavailable' };
  }
  const list = member
    ? await bot.actions.get_group_member_list.call(bot, params)
    : await bot.actions.get_group_list.call(bot);
  if (list.__failed) return list;
  const item = member
    ? list.members.find((row) => row.user_id === Number(params.user_id))
    : list.find((row) => row.group_id === Number(params.group_id));
  if (!item) return { __failed: true, retcode: RETCODE.notFound, wording: 'not in available list' };
  return { __data: item, __wording: 'partial identity data from available list' };
}

OneBot.prototype.actions = {
  async send_msg(params) {
    const type = params.message_type;
    if (type === 'group' || (type === undefined && params.group_id !== undefined)) {
      return this.sendChat({ groupId: params.group_id, segments: sendSegments(params) });
    }
    return this.sendChat({ userId: params.user_id, segments: sendSegments(params) });
  },

  async send_private_msg(params) {
    return this.sendChat({ userId: params.user_id, segments: sendSegments(params) });
  },

  async send_group_msg(params) {
    return this.sendChat({ groupId: params.group_id, segments: sendSegments(params) });
  },

  async can_send_image() {
    return { yes: true };
  },

  async can_send_record() {
    return { yes: false };
  },

  // Inbound original image. `file` is the opaque token from an image segment
  // (event or get_msg); anything else is refused here and by the registry.
  async get_image(params) {
    const file = typeof params.file === 'string' ? params.file.trim() : '';
    if (!file) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'get_image: file is required' };
    }
    if (!/^oicq-image-[0-9a-f]{32}$/.test(file)) {
      return { __failed: true, retcode: RETCODE.notFound, wording: 'get_image: unknown image identifier' };
    }
    let response;
    try {
      response = await this.bridge.request('image.get', { file }, IMAGE_TIMEOUT_MS);
    } catch (error) {
      const code = error && error.code;
      return {
        __failed: true,
        retcode: code === 'unknown-method' ? RETCODE.unsupported : RETCODE.internal,
        wording: `get_image: bridge ${code || 'failed'}`,
      };
    }
    if (!response || response.ok === false) {
      const code = (response && response.code) || 'unknown';
      const detail = response && response.detail ? ` (${response.detail})` : '';
      return { __failed: true, retcode: imageRetcode(code), wording: `get_image: ${code}${detail}` };
    }
    if (typeof response.file !== 'string' || !path.isAbsolute(response.file)) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'get_image: invalid bridge answer' };
    }
    // The cache is written by the QQ process. If this process cannot read it,
    // the application cannot either: say it now instead of handing out a path
    // that fails later.
    try {
      const info = fs.statSync(response.file);
      if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
      fs.accessSync(response.file, fs.constants.R_OK);
    } catch (error) {
      return {
        __failed: true,
        retcode: RETCODE.internal,
        wording: `get_image: cache file is not readable here (${error.code || 'missing'}); check the shared mount and UID`,
      };
    }
    return { file: response.file };
  },

  // Shared cache path for a file segment. The path is the one the runtime
  // registered, never a caller-supplied one; it is returned only after the
  // entry passed the local checks above.
  async get_file(params) {
    const token = this.fileToken(params || {});
    if (token.__failed) return token;
    const cached = await this.fetchFile(token.token, 'get_file');
    if (cached.__failed) return cached;
    fs.closeSync(cached.fd);
    return { file: cached.file };
  },

  // Inbound voice. The only handle is the runtime token. `out_format=silk`
  // returns the registered file; the default and explicit `wav` decode it to
  // PCM16 mono 24 kHz. Any other format is refused instead of being mislabeled.
  async get_record(params) {
    const raw = params ? params.file : undefined;
    if (raw === undefined || raw === null || raw === '') {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'get_record: file is required' };
    }
    if (typeof raw !== 'string') {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'get_record: file must be a string' };
    }
    const token = raw.trim();
    if (!record.RECORD_TOKEN.test(token)) {
      return { __failed: true, retcode: RETCODE.notFound, wording: 'get_record: unknown record identifier' };
    }
    let format = 'wav';
    const requested = params ? params.out_format : undefined;
    if (requested !== undefined && requested !== null && requested !== '') {
      if (typeof requested !== 'string') {
        return { __failed: true, retcode: RETCODE.badRequest, wording: 'get_record: out_format must be a string' };
      }
      format = requested.trim().toLowerCase();
    }
    if (format !== 'wav' && format !== 'silk') {
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: `get_record: ${bridgeCode(format)} format is not supported`,
      };
    }
    let response;
    try {
      response = await this.bridge.request('record.get', { file: token }, RECORD_TIMEOUT_MS);
    } catch (error) {
      const code = bridgeCode(error && error.code);
      return {
        __failed: true,
        retcode: code === 'unknown-method' ? RETCODE.unsupported : RETCODE.internal,
        wording: `get_record: bridge ${code}`,
      };
    }
    if (!response || response.ok !== true) {
      const code = bridgeCode(response && response.code);
      return { __failed: true, retcode: recordRetcode(code), wording: `get_record: ${code}` };
    }
    const { file, size, md5 } = response;
    // The answer has to describe this token's entry in a records directory and
    // an actual SILK file. Anything else is a broken runtime answer.
    if (response.format !== 'silk' || !record.recordPath(file, token)
        || !Number.isSafeInteger(size) || size <= 0
        || typeof md5 !== 'string' || !/^[a-f0-9]{32}$/.test(md5)) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'get_record: invalid bridge answer' };
    }
    if (size > record.MAX_RECORD_BYTES) {
      return { __failed: true, retcode: RETCODE.unsupported, wording: 'get_record: too-large' };
    }
    let opened;
    try {
      opened = openRegular(file);
    } catch (error) {
      if (error.code === 'not-file') {
        return { __failed: true, retcode: RETCODE.unsupported, wording: 'get_record: cache entry is not a private regular file' };
      }
      if (error.code === 'missing') {
        return { __failed: true, retcode: RETCODE.internal, wording: 'get_record: cache entry is missing' };
      }
      return { __failed: true, retcode: RETCODE.internal, wording: 'get_record: cache entry is unreadable' };
    }
    let silk;
    try {
      if (opened.stat.size !== size) {
        return { __failed: true, retcode: RETCODE.internal, wording: 'get_record: cache size mismatch' };
      }
      if (opened.stat.size > record.MAX_RECORD_BYTES) {
        return { __failed: true, retcode: RETCODE.unsupported, wording: 'get_record: too-large' };
      }
      silk = readFd(opened.fd, size);
    } catch {
      return { __failed: true, retcode: RETCODE.internal, wording: 'get_record: cache entry is unreadable' };
    } finally {
      fs.closeSync(opened.fd);
    }
    if (createHash('md5').update(silk).digest('hex') !== md5) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'get_record: cache digest mismatch' };
    }
    const parsed = record.parseSilk(silk);
    if (!parsed) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'get_record: invalid silk' };
    }
    if (format === 'silk') return { file };
    const dir = path.dirname(file);
    let hit = null;
    try {
      hit = this.recordCache.lookup(dir, token);
    } catch { hit = null; }
    if (hit) {
      this.recordCache.touch(hit.file);
      return { file: hit.file };
    }
    let job = this.recordPending.get(token);
    if (!job) {
      const pending = this.decodeRecord(dir, token, silk, parsed);
      job = pending.then(
        (value) => {
          if (this.recordPending.get(token) === job) this.recordPending.delete(token);
          return value;
        },
        (error) => {
          if (this.recordPending.get(token) === job) this.recordPending.delete(token);
          throw error;
        },
      );
      this.recordPending.set(token, job);
    }
    try {
      return { file: await job };
    } catch (error) {
      const code = bridgeCode(error && error.code);
      this.log('warn', 'get_record decode failed:', code);
      return { __failed: true, retcode: recordRetcode(code), wording: `get_record: ${code}` };
    }
  },

  // NapCat extension: the same file, one frame per chunk. Frames are written
  // through the transport context (echo, status, backpressure); HTTP has no
  // such context and answers 1403 instead of pretending to stream.
  async download_file_stream(params, context) {
    if (!context || typeof context.stream !== 'function') {
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: 'stream-unsupported: download_file_stream requires a WebSocket transport',
      };
    }
    const aborted = typeof context.aborted === 'function' ? context.aborted : () => false;
    const token = this.fileToken(params || {});
    if (token.__failed) return token;
    const chunk = chunkSize((params || {}).chunk_size);
    if (chunk === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'download_file_stream: invalid chunk_size' };
    }
    const cached = await this.fetchFile(token.token, 'download_file_stream');
    if (cached.__failed) return cached;
    const { fd, size, md5 } = cached;
    const buffer = Buffer.allocUnsafe(Math.min(chunk, Math.max(1, size)));
    const hash = createHash('md5');
    let index = 0;
    let total = 0;
    let started = false;
    try {
      if ((await context.stream({ type: 'stream', data_type: 'file_info', file_size: size })) === false) return STREAMED;
      started = true;
      while (total < size) {
        if (aborted()) return STREAMED;
        const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - total), total);
        if (!read) break;
        hash.update(buffer.subarray(0, read));
        total += read;
        const frame = {
          type: 'stream',
          data_type: 'file_chunk',
          index,
          size: read,
          data: buffer.subarray(0, read).toString('base64'),
        };
        if ((await context.stream(frame)) === false) return STREAMED;
        index += 1;
      }
      if (!aborted() && total === size && hash.digest('hex') === md5) {
        await context.stream({
          type: 'response',
          data_type: 'file_complete',
          total_chunks: index,
          total_bytes: total,
        });
      }
    } catch (error) {
      this.log('warn', 'download_file_stream failed:', error && error.message);
      if (!started) {
        return { __failed: true, retcode: RETCODE.internal, wording: 'download_file_stream: cache entry is unreadable' };
      }
    } finally {
      fs.closeSync(fd);
    }
    return STREAMED;
  },

  async get_group_info(params) {
    return lookupGroupData(this, params, false);
  },

  async get_group_member_info(params) {
    return lookupGroupData(this, params, true);
  },

  async get_group_list() {
    const response = await this.bridge.request('group.list');
    if (!response || response.ok === false || !Array.isArray(response.groups)) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'list unavailable' };
    }
    const groups = response.groups;
    for (const group of groups) this.groupNames.set(String(group.groupId), group.name);
    return groups.map((group) => ({
      group_id: toInt(group.groupId),
      group_name: group.name || '',
      ...(Number.isSafeInteger(group.memberCount) && group.memberCount >= 0
        ? { member_count: group.memberCount } : {}),
      ...(Number.isSafeInteger(group.maxMember) && group.maxMember > 0
        ? { max_member_count: group.maxMember } : {}),
    }));
  },

  async get_friend_list() {
    // Same contract as get_login_info: one refresh on a cold start, then an
    // explicit failure. The friend list must never guess which entry is self.
    if (this.self.user_id === null) await this.refreshSelf();
    if (!this.self.user_id) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'identity unavailable' };
    }
    const response = await this.bridge.request('friend.list');
    if (!response || response.ok === false || !Array.isArray(response.friends)) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'list unavailable' };
    }
    const selfUid = this.self.uid ? String(this.self.uid) : null;
    const selfUin = String(this.self.user_id);
    const seen = new Set();
    const friends = [];
    for (const friend of response.friends) {
      if (!friend || typeof friend !== 'object') continue;
      // An old bridge may include the account itself, under its own uid or
      // under an alias that only shares the uin.
      if (selfUid && friend.uid && String(friend.uid) === selfUid) continue;
      const raw = friend.uin;
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      const digits = String(raw).trim();
      if (!/^[1-9]\d*$/.test(digits)) continue;
      const userId = Number(digits);
      if (!Number.isSafeInteger(userId) || String(userId) === selfUin) continue;
      if (seen.has(userId)) continue;
      seen.add(userId);
      friends.push({
        user_id: userId,
        nickname: friend.nickname || '',
        remark: friend.remark || friend.nickname || '',
      });
    }
    return friends;
  },

  async get_group_member_list(params) {
    const groupId = params.group_id;
    if (groupId === undefined || groupId === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'group_id is required' };
    }
    const response = await this.bridge.request('group.members', { groupId: String(groupId) }, 30000);
    if (!response || response.ok === false) {
      return { __failed: true, retcode: retcodeFor(response), wording: (response && response.code) || 'failed' };
    }
    if (!Array.isArray(response.members)
        || (response.groupId != null && String(response.groupId) !== String(groupId))) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'invalid member list' };
    }
    const members = response.members.filter(member => member && /^[1-9]\d*$/.test(member.uin)
      && Number.isSafeInteger(Number(member.uin)));
    // Older bridges expose the owner only in group.list. Join by group
    // code and UID, never by nickname, card, position or unresolved IDs.
    let ownerUid = null;
    let expected = response.expected;
    if (!members.some(member => member.role === 'owner') && members.some(member => member.uid)) {
      try {
        const list = await this.bridge.request('group.list');
        const group = list?.ok && Array.isArray(list.groups)
          && list.groups.find(row => String(row.groupId) === String(groupId));
        if (group) {
          if (typeof group.ownerUid === 'string' && group.ownerUid.trim() && group.ownerUid !== '0') {
            ownerUid = group.ownerUid;
          }
          expected ??= group.memberCount;
        }
      } catch { /* Optional enrichment must not discard a usable list. */ }
    }
    const truncated = Boolean(response.truncated || !response.complete
      || members.length < response.members.length || members.length < expected);
    if (truncated) {
      // A partial list is still useful, but the caller has to know: OneBot's
      // `data` is an array, so the flag rides next to it.
      this.log('warn', `get_group_member_list truncated: ${members.length}/${expected || '?'}`);
    }
    const mapped = members.map((member) => ({
      group_id: toInt(groupId),
      user_id: toInt(member.uin),
      nickname: member.nick || '',
      card: member.cardName || '',
      ...(['owner', 'admin', 'member'].includes(member.role) ? { role: member.role }
        : ownerUid && member.uid === ownerUid ? { role: 'owner' } : {}),
    }));
    return { __truncated: truncated, members: mapped, expected: expected || null };
  },

  // Expand one registered forward record. The token is the only handle; the
  // nested content is projected with the same media sanitizing as an event,
  // without touching the message id table.
  async get_forward_msg(params) {
    const token = this.forwardToken(params || {});
    if (token.__failed) return token;
    let response;
    try {
      response = await this.bridge.request('forward.get', { id: token.token }, FORWARD_TIMEOUT_MS);
    } catch (error) {
      const code = bridgeCode(error && error.code);
      return {
        __failed: true,
        retcode: code === 'unknown-method' ? RETCODE.unsupported : RETCODE.internal,
        wording: `get_forward_msg: bridge ${code}`,
      };
    }
    if (!response || response.ok !== true) {
      const code = bridgeCode(response && response.code);
      return { __failed: true, retcode: forwardRetcode(code), wording: `get_forward_msg: ${code}` };
    }
    if (!Array.isArray(response.messages)) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'get_forward_msg: invalid bridge answer' };
    }
    return { messages: this.forwardMessages(response.messages) };
  },

  async get_msg(params) {
    const msgId = params.message_id;
    if (msgId === undefined || msgId === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'message_id is required' };
    }
    const realId = this.ids.longFor(msgId);
    if (!realId) return { __failed: true, retcode: RETCODE.notFound, wording: 'unknown message id' };
    const response = await this.bridge.request('msg.get', { msgId: realId });
    if (!response || response.ok === false || !response.message || response.message.msgId !== realId) {
      return { __failed: true, retcode: RETCODE.notFound, wording: `message not found: ${msgId}` };
    }
    const message = response.message;
    const event = this.toMessageEvent(message);
    const target = await this.privateTarget(message);
    return {
      ...(target !== undefined ? { target_id: target } : {}),
      message_id: event.message_id,
      real_id: event.message_id,
      raw_message_id: String(message.msgId),
      time: event.time,
      message_type: event.message_type,
      sender: event.sender,
      message: event.message,
      raw_message: event.raw_message,
      ...(event.group_id !== undefined ? { group_id: event.group_id } : {}),
    };
  },

  async delete_msg(params) {
    const msgId = params.message_id;
    if (msgId === undefined || msgId === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'message_id is required' };
    }
    const realId = this.ids.longFor(msgId);
    if (!realId) return { __failed: true, retcode: RETCODE.notFound, wording: 'unknown message id' };
    const response = await this.bridge.request('msg.get', { msgId: realId });
    if (!response || response.ok === false || !response.message || response.message.msgId !== realId) {
      return { __failed: true, retcode: RETCODE.notFound, wording: `message not found: ${msgId}` };
    }
    const message = response.message;
    const peer = {
      chatType: Number(message.chatType) || 1,
      peerUid: String(message.peerUid),
      guildId: '',
    };
    const recall = await this.bridge.request('message.recall', { peer, msgIds: [String(message.msgId)] });
    if (!recall || recall.ok === false) {
      return {
        __failed: true,
        retcode: retcodeFor(recall),
        wording: (recall && recall.promiseStatue === 'fail') ? 'recall rejected by kernel' : 'recall failed',
      };
    }
    return null;
  },

  async set_group_ban(params) {
    const { group_id: groupId, user_id: userId } = params;
    if (groupId === undefined || userId === undefined) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'group_id and user_id are required' };
    }
    const target = await this.bridge.request('peer.resolve', { uin: String(userId) });
    if (!target || !target.ok) {
      return { __failed: true, retcode: RETCODE.notFound, wording: `user not found: ${userId}` };
    }
    const duration = params.duration === undefined ? 1800 : Number(params.duration);
    if (!Number.isSafeInteger(duration) || duration < 0 || params.duration === '' || params.duration === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'invalid duration' };
    }
    const response = await this.bridge.request('group.ban', {
      groupCode: String(groupId),
      memberUid: target.peerUid,
      seconds: duration,
    });
    if (!response || response.ok === false) {
      return {
        __failed: true,
        retcode: retcodeFor(response),
        wording: `${(response && response.result && response.result.errMsg) || 'ban failed'} (shutupTime=${duration}s)`,
      };
    }
    // The kernel answers `result: 0` for a caller without the permission too, so
    // a success here means "accepted by the client", not "in force on the
    // server". Pass the value through untouched and say so.
    return { __wording: `shutupTime=${duration}s applied as seconds (unverified: the kernel result does not reflect permission)` };
  },

  async get_login_info() {
    if (this.self.user_id === null) await this.refreshSelf();
    if (!this.self.user_id) return { __failed: true, retcode: RETCODE.internal, wording: 'identity unavailable' };
    return {
      user_id: this.self.user_id,
      nickname: this.self.nickname || '',
    };
  },

  async get_status() {
    if (this.self.user_id === null) await this.refreshSelf();
    const online = this.online();
    return {
      online,
      good: online,
      stat: {
        message_received: this.stats.messages,
        action_failed: this.stats.failed,
        uptime: Math.floor((Date.now() - this.startedAt) / 1000),
      },
    };
  },

  async get_version_info() {
    return {
      app_name: 'oicq-so',
      app_version: require('../package.json').version,
      protocol_version: 'v11',
    };
  },
};

module.exports = { OneBot, IdTable, retcodeFor, RETCODE, CODE_MAP };
