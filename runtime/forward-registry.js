'use strict';
// Inbound merged-forward registry (P18).
//
// A real QQ private-chat merged forward is one elementType 16
// (`multiForwardMsgElement`) with `xmlContent`, `resId`, `fileName` and an
// empty `records` array. The history itself is not in that element: it is
// fetched from the kernel by message id. Handing the raw card or the kernel
// ids to a bot client would let it address arbitrary history, so the runtime
// keeps the source here and exposes one random opaque token instead:
//
//   inbound card ──register──▶ ofwd_<32 hex> ──forward.get──▶ bounded history
//
// Rules:
//   * only a real card from a known sender that is not this account, in a
//     valid private/group conversation, gets a token;
//   * the token is generated here. A token already present on an element is
//     never trusted or reused;
//   * a token maps to exactly one registered source
//     (peer, rootMsgId, currentMsgId). The bridge has no parameter for any of
//     those, so it cannot ask for a different conversation or root;
//   * the kernel call is the renderer shape
//     [{peer, rootMsgId, parentMsgId: currentMsgId}], with guildId ''. A nested
//     card keeps the original peer and root and changes only currentMsgId to
//     the containing node's msgId;
//   * only a successful `body.msgList` is parsed. Responses are bounded by
//     depth, node count, element count, bytes, shape cycles and total
//     concurrency; sources and results have a TTL and LRU bounds;
//   * nodes are never fed to the message store. The runtime also sees the
//     kernel RPC reply on its normal down-link, so each call id is registered
//     as suppressed (including a real renderer's getMultiMsg); its callback is
//     not ingested or emitted as a message;
//   * image/file elements are handed to the existing registries with the
//     source metadata they already validate. Their tokens are the only media
//     identifiers copied into the answer; paths, uuids and element ids stay in
//     the registries;
//   * diagnostics contain status/result code/counts/booleans only, never an
//     id, a path, message text or a response body.

const crypto = require('node:crypto');
const { normalizeElement, limitArkJson } = require('./message.js');

const TOKEN_PREFIX = 'ofwd_';
const TOKEN_PATTERN = /^ofwd_[a-f0-9]{32}$/;
const CALL_PREFIX = 'ofwd-call-';
// The bot transport reads one NDJSON line with a 4 MiB cap. A forward answer
// must fit that line together with the RPC envelope, so the payload budget is
// below the cap rather than exactly at it.
const BRIDGE_LINE_BYTES = 4 * 1024 * 1024;

const DEFAULTS = Object.freeze({
  maxSources: 256,
  maxResults: 64,
  maxCacheBytes: 8 * 1024 * 1024,
  ttlMs: 10 * 60 * 1000,
  suppressionMs: 60 * 1000,
  maxSuppressed: 256,
  maxDepth: 4,
  maxMessages: 200,
  maxElements: 200,
  maxNodeBytes: 256 * 1024,
  maxResponseBytes: 4 * 1024 * 1024,
  // Room for the RPC envelope plus a following frame that lands in the same
  // socket read before the bot client splits the line.
  bridgeEnvelopeBytes: 256 * 1024,
  maxShapeDepth: 16,
  maxConcurrent: 4,
  maxTextChars: 64 * 1024,
  maxNicknameChars: 128,
});

function option(options, name, fallback) {
  const direct = options ? options[name] : undefined;
  if (direct !== undefined) return direct;
  const nested = options && options.limits ? options.limits[name] : undefined;
  return nested === undefined ? fallback : nested;
}

function boundedInteger(options, name, fallback, min, max) {
  const value = Number(option(options, name, fallback));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function positiveInteger(value) {
  const number = finiteNumber(value);
  return number !== null && Number.isSafeInteger(number) && number > 0 ? number : null;
}

function cleanUid(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.includes('\0') || text.length > 512) return null;
  return text;
}

function decimalId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return String(value);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d{1,32}$/.test(text)) return null;
  return text.replace(/^0+(?=\d)/, '');
}

function positiveDecimal(value) {
  const id = decimalId(value);
  return id && id !== '0' ? id : null;
}

function safeElementId(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text && !text.includes('\0') && text.length <= 256 ? text : null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function displayText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? text.slice(0, max) : text;
}

function capText(value, max) {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

// Display-only name for a forwarded file. Anything that looks like a path, a
// drive, a URL or a traversal segment is dropped instead of being shortened
// into something that hides where it came from. The value is never joined to
// a path; this is only what the bot may show.
function displayFileName(value) {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!text || text.length > 255) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null;
  if (/^[a-z]:/i.test(text) || text.startsWith('/') || text.startsWith('\\')) return null;
  if (text.includes('/') || text.includes('\\')) return null;
  if (text.split(/[\\/]/).includes('..')) return null;
  return text;
}

function cardXml(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  const xml = typeof card.xmlContent === 'string' ? card.xmlContent.trim() : '';
  if (!xml || xml.length > 256 * 1024 || xml.includes('\0')) return null;
  return xml;
}

function xmlAttr(xml, name) {
  const match = String(xml).match(new RegExp(`${name}="([^"]*)"`));
  return match ? match[1].trim() : '';
}

// A card is usable evidence. Top level stays strict: it needs a non-empty
// resId and fileName (direct, or the same values in the XML of older captures).
// A nested card is different on the real client: m_resid is empty while
// m_fileName matches the direct fileName. It is accepted only with valid XML,
// a matching m_fileName and a trusted containing node id (checked by the
// caller); resId may stay empty. The card itself is never stored or returned.
function cardEvidence(card, nested) {
  const xml = cardXml(card);
  if (!xml) return false;
  const directResId = typeof card.resId === 'string' ? card.resId.trim() : '';
  const directFileName = typeof card.fileName === 'string' ? card.fileName.trim() : '';
  const xmlResId = xmlAttr(xml, 'm_resid');
  const xmlFileName = xmlAttr(xml, 'm_fileName');
  // Enough XML shape to reject a plain string or an unrelated fragment. The
  // value is kernel data, not a document we render, so this is a guard, not a
  // full parser.
  const body = xml.replace(/^\uFEFF/, '').replace(/^<\?xml[\s\S]*?\?>\s*/i, '').trim();
  if (!/^<msg(?:\s|>|\/)/i.test(body) || !/>\s*(?:[\s\S]*<\/msg>\s*)?$/i.test(body)) return false;
  if (!nested) {
    const resId = directResId || xmlResId;
    const fileName = directFileName || xmlFileName;
    return Boolean(resId && fileName
      && resId.length <= 1024 && fileName.length <= 1024
      && !resId.includes('\0') && !fileName.includes('\0'));
  }
  if (!directFileName || !xmlFileName || directFileName !== xmlFileName) return false;
  return directFileName.length <= 1024;
}

function peerOf(chatType, peerUid) {
  const type = Number(chatType);
  if (type !== 1 && type !== 2) return null;
  const peer = cleanUid(peerUid);
  return peer ? { chatType: type, peerUid: peer } : null;
}

function explicitPeer(node) {
  if (!node || typeof node !== 'object') return null;
  const nested = node.peer && typeof node.peer === 'object' ? node.peer : {};
  const type = finiteNumber(node.chatType) ?? finiteNumber(nested.chatType);
  const uid = cleanUid(node.peerUid) || cleanUid(nested.peerUid) || cleanUid(nested.uid);
  if (type !== 1 && type !== 2) return null;
  return uid ? { chatType: type, peerUid: uid } : null;
}

// A bounded structural walk. It counts bytes without JSON.stringify (which
// would allocate the whole body and throw on a cycle) and refuses a repeated
// object on the current path, so a cyclic response is rejected, not followed.
function fitsBudget(value, budget, depth, ancestors, maxDepth) {
  if (budget.left <= 0 || depth > maxDepth) return false;
  if (value === null) {
    budget.left -= 4;
    return budget.left >= 0;
  }
  const type = typeof value;
  if (type === 'string') {
    budget.left -= Buffer.byteLength(value, 'utf8') + 2;
    return budget.left >= 0;
  }
  if (type === 'number') {
    budget.left -= 24;
    return budget.left >= 0;
  }
  if (type === 'boolean') {
    budget.left -= 5;
    return budget.left >= 0;
  }
  if (type === 'undefined') return true;
  if (type === 'bigint' || type === 'symbol' || type === 'function') return false;
  if (type !== 'object') return true;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 10000) return false;
      budget.left -= 2 + value.length;
      if (budget.left < 0) return false;
      for (const item of value) {
        if (!fitsBudget(item, budget, depth + 1, ancestors, maxDepth)) return false;
      }
      return true;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return false;
    }
    if (keys.length > 10000) return false;
    budget.left -= 2 + keys.length;
    for (const key of keys) {
      budget.left -= Buffer.byteLength(key, 'utf8') + 3;
      if (budget.left < 0) return false;
      let child;
      try {
        child = value[key];
      } catch {
        return false;
      }
      if (!fitsBudget(child, budget, depth + 1, ancestors, maxDepth)) return false;
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

function fits(value, maxBytes, maxDepth) {
  return fitsBudget(value, { left: maxBytes }, 0, new WeakSet(), maxDepth);
}

function freezeDeep(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) freezeDeep(value[key], seen);
  return Object.freeze(value);
}

function numericCodes(body) {
  if (!body || typeof body !== 'object') return [];
  const codes = [];
  for (const key of ['result', 'errCode', 'errorCode', 'code']) {
    const value = body[key];
    if (typeof value === 'number' && Number.isFinite(value)) codes.push(value);
  }
  return codes;
}

function createForwardRegistry(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const fetchMultiMsg = typeof options.fetchMultiMsg === 'function' ? options.fetchMultiMsg : null;
  const imageRegistry = options.imageRegistry || null;
  const fileRegistry = options.fileRegistry || null;
  const recordRegistry = options.recordRegistry || null;
  const resolveSender = typeof options.resolveSender === 'function' ? options.resolveSender : null;
  const selfUidOf = typeof options.selfUid === 'function'
    ? options.selfUid
    : () => options.selfUid;

  const maxSources = boundedInteger(options, 'maxSources', DEFAULTS.maxSources, 1, 100000);
  const maxResults = boundedInteger(options, 'maxResults', DEFAULTS.maxResults, 1, 100000);
  const maxCacheBytes = boundedInteger(options, 'maxCacheBytes', DEFAULTS.maxCacheBytes, 1024, 1 << 30);
  const ttlMs = Math.max(0, Number(option(options, 'ttlMs', DEFAULTS.ttlMs)) || 0);
  const suppressionMs = boundedInteger(options, 'suppressionMs', DEFAULTS.suppressionMs, 1000, 3600000);
  const maxSuppressed = boundedInteger(options, 'maxSuppressed', DEFAULTS.maxSuppressed, 1, 100000);
  const maxDepth = boundedInteger(options, 'maxDepth', DEFAULTS.maxDepth, 0, 32);
  const maxMessages = boundedInteger(options, 'maxMessages', DEFAULTS.maxMessages, 1, 5000);
  const maxElements = boundedInteger(options, 'maxElements', DEFAULTS.maxElements, 1, 5000);
  const maxNodeBytes = boundedInteger(options, 'maxNodeBytes', DEFAULTS.maxNodeBytes, 256, 1 << 28);
  const maxResponseBytes = boundedInteger(options, 'maxResponseBytes', DEFAULTS.maxResponseBytes, 1024, 1 << 30);
  const bridgeEnvelopeBytes = boundedInteger(
    options, 'bridgeEnvelopeBytes', DEFAULTS.bridgeEnvelopeBytes, 1024, 1 << 20,
  );
  // Never let one forward answer fill the bot transport's whole line: the
  // outer RPC object, array punctuation and a slow reader all need room.
  const maxOutputBytes = Math.max(1024, Math.min(maxResponseBytes, BRIDGE_LINE_BYTES) - bridgeEnvelopeBytes);
  const maxShapeDepth = boundedInteger(options, 'maxShapeDepth', DEFAULTS.maxShapeDepth, 2, 64);
  const maxConcurrent = boundedInteger(options, 'maxConcurrent', DEFAULTS.maxConcurrent, 1, 64);
  const maxTextChars = boundedInteger(options, 'maxTextChars', DEFAULTS.maxTextChars, 16, 1 << 20);
  const maxNicknameChars = boundedInteger(options, 'maxNicknameChars', DEFAULTS.maxNicknameChars, 1, 1024);

  const sources = new Map(); // token → source entry
  const byKey = new Map(); // source identity → token
  const results = new Map(); // token → cached successful answer
  const tombstones = new Map(); // token → {code, at}
  const inflight = new Map(); // token → shared promise
  const suppressed = new Map(); // callbackId → expiry
  let resultBytes = 0;
  let active = 0;
  const stats = {
    registered: 0, reused: 0, rejected: 0, expanded: 0, cached: 0,
    evicted: 0, failed: 0, busy: 0, merged: 0,
  };

  function expired(entry) {
    return ttlMs > 0 && now() - entry.createdAt >= ttlMs;
  }

  function dropResult(token) {
    const cached = results.get(token);
    if (!cached) return;
    results.delete(token);
    resultBytes = Math.max(0, resultBytes - cached.bytes);
  }

  function tombstone(token, code) {
    tombstones.set(token, { code: code || 'expired', at: now() });
    while (tombstones.size > maxSources * 2) {
      tombstones.delete(tombstones.keys().next().value);
    }
  }

  function dropSource(token, code) {
    const entry = sources.get(token);
    if (!entry) return;
    sources.delete(token);
    if (byKey.get(entry.key) === token) byKey.delete(entry.key);
    dropResult(token);
    tombstone(token, code || 'expired');
    stats.evicted += 1;
  }

  function prune() {
    for (const [token, entry] of sources) {
      if (expired(entry)) dropSource(token, 'expired');
    }
    for (const [token, cached] of results) {
      if (!sources.has(token) || expired(cached)) dropResult(token);
    }
    for (const [callbackId, until] of suppressed) {
      if (until <= now()) suppressed.delete(callbackId);
    }
  }

  function nextToken() {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const token = TOKEN_PREFIX + crypto.randomBytes(16).toString('hex');
      if (!sources.has(token) && !tombstones.has(token)) return token;
    }
    return null;
  }

  function enforceSourceLimit(keep) {
    while (sources.size > maxSources) {
      let victim = null;
      for (const entry of sources.values()) {
        if (entry.token === keep || inflight.has(entry.token)) continue;
        if (!victim || entry.lastAccess < victim.lastAccess) victim = entry;
      }
      if (!victim) return false;
      dropSource(victim.token, 'evicted');
    }
    return true;
  }

  function cacheResult(token, value) {
    if (!sources.has(token)) return;
    let bytes = 0;
    try {
      bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
      return;
    }
    if (bytes > maxCacheBytes) return;
    dropResult(token);
    results.set(token, { value, bytes, createdAt: now(), lastAccess: now() });
    resultBytes += bytes;
    while (results.size > maxResults || resultBytes > maxCacheBytes) {
      let victim = null;
      for (const [key, cached] of results) {
        if (!victim || cached.lastAccess < victim.cached.lastAccess) victim = { key, cached };
      }
      if (!victim) break;
      dropResult(victim.key);
    }
  }

  // Register one card. The caller supplies the source identity; a nested card
  // passes the parent's peer/root/chain and only a new currentMsgId.
  function registerCard(input = {}) {
    prune();
    const nested = input.nested === true;
    const peer = peerOf(input.chatType, input.peerUid);
    if (!peer) {
      stats.rejected += 1;
      return null;
    }
    const msgId = positiveDecimal(input.msgId);
    const rootMsgId = positiveDecimal(input.rootMsgId) || msgId;
    const currentMsgId = positiveDecimal(input.currentMsgId) || msgId;
    if (!msgId || !rootMsgId || !currentMsgId) {
      stats.rejected += 1;
      return null;
    }
    const index = Number.isInteger(input.index) && input.index >= 0 ? input.index : 0;
    const depth = Number.isInteger(input.depth) && input.depth >= 0 ? input.depth : 0;
    const chain = (Array.isArray(input.chain) ? input.chain : [])
      .map(positiveDecimal)
      .filter(Boolean);
    // A nested card is only legal while a registered parent answer is being
    // parsed; the chain is that parent's lineage.
    if (nested && chain.length === 0) {
      stats.rejected += 1;
      return null;
    }
    if (!cardEvidence(input.card, nested)) {
      stats.rejected += 1;
      return null;
    }
    if (depth > maxDepth) {
      stats.rejected += 1;
      return null;
    }
    if (chain.length > maxDepth + 1 || chain.includes(currentMsgId)) {
      stats.rejected += 1;
      return null;
    }
    const sender = cleanUid(input.senderUid);
    if (input.requireInbound !== false) {
      const self = cleanUid(input.selfUid);
      if (!sender || !self || sender === self) {
        stats.rejected += 1;
        return null;
      }
    }

    const key = [peer.chatType, peer.peerUid, rootMsgId, currentMsgId, index].join('\u0000');
    let token = byKey.get(key) || null;
    let entry = token ? sources.get(token) : null;
    if (entry && !expired(entry)) {
      entry.lastAccess = now();
      stats.reused += 1;
      return token;
    }
    if (entry) dropSource(token, 'expired');
    token = nextToken();
    if (!token) {
      stats.rejected += 1;
      return null;
    }
    entry = {
      token,
      key,
      peer: Object.freeze({ chatType: peer.chatType, peerUid: peer.peerUid, guildId: '' }),
      rootMsgId,
      currentMsgId,
      depth,
      // The real outer sender, inherited by nested sources. It decides media
      // direction; an author embedded in a node is never trusted for that.
      senderUid: sender,
      // Kept with the source so a later expansion still answers direction
      // from the outer delivery, even if the live account object changes.
      selfUid: cleanUid(input.selfUid),
      chain: Object.freeze([...chain, currentMsgId]),
      createdAt: now(),
      lastAccess: now(),
    };
    sources.set(token, entry);
    byKey.set(key, token);
    tombstones.delete(token);
    if (!enforceSourceLimit(token)) {
      dropSource(token, 'evicted');
      return null;
    }
    stats.registered += 1;
    return token;
  }

  // Renderer callback ids are not guaranteed to be strings; the kernel may
  // use a number. Normalise the two scalar forms, and nothing else.
  function callbackKey(value) {
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
  }

  function holdSuppression(callbackId) {
    const key = callbackKey(callbackId);
    if (!key) return;
    suppressed.set(key, now() + suppressionMs);
    while (suppressed.size > maxSuppressed) {
      suppressed.delete(suppressed.keys().next().value);
    }
  }

  function isSuppressed(callbackId) {
    const key = callbackKey(callbackId);
    if (!key || !suppressed.has(key)) return false;
    if (suppressed.get(key) <= now()) {
      suppressed.delete(key);
      return false;
    }
    return true;
  }

  // A real renderer also calls getMultiMsg when the user opens a merged
  // forward. Its reply is history too, so the receive frame's callback id
  // joins the same bounded suppression map. The method check is exact: every
  // other kernel RPC keeps its normal path.
  function suppressRendererCall(method, callbackId) {
    if (method !== 'nodeIKernelMsgService/getMultiMsg') return false;
    if (!callbackKey(callbackId)) return false;
    holdSuppression(callbackId);
    return true;
  }

  function debugStatus(source, response, msgList) {
    const status = response && typeof response.promiseStatue === 'string'
      ? response.promiseStatue
      : '-';
    const codes = numericCodes(response && response.body);
    const code = codes.find((value) => value !== 0) ?? codes[0] ?? null;
    const list = Array.isArray(msgList) ? msgList : [];
    const scan = list.slice(0, maxMessages);
    let imageChatType = null;
    let peerSeen = false;
    let peerSameRoot = true;
    let msgIdSeen = false;
    let msgIdValid = true;
    let elementIdSeen = false;
    let elementIdValid = true;
    let sourcePathEmpty = true;

    for (const node of scan) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
      msgIdSeen = true;
      if (!positiveDecimal(node.msgId ?? node.messageId)) msgIdValid = false;
      const peer = explicitPeer(node);
      if (peer) {
        peerSeen = true;
        if (peer.chatType !== source.peer.chatType || peer.peerUid !== source.peer.peerUid) {
          peerSameRoot = false;
        }
      }
      const elements = Array.isArray(node.elements) ? node.elements : [];
      let hasImage = false;
      // Diagnostics must stay bounded even when the response is not.
      for (let index = 0; index < elements.length && index < maxElements; index += 1) {
        const raw = elements[index];
        if (!raw || typeof raw !== 'object') continue;
        if (Number(raw.elementType) === 2 || (raw.picElement && typeof raw.picElement === 'object')) {
          hasImage = true;
        }
        const ids = [
          raw.elementId,
          raw.picElement && raw.picElement.elementId,
          raw.fileElement && raw.fileElement.elementId,
        ];
        for (const id of ids) {
          if (id === undefined || id === null || id === '') continue;
          elementIdSeen = true;
          if (!safeElementId(id)) elementIdValid = false;
        }
        const imagePath = raw.picElement && raw.picElement.sourcePath;
        const filePath = raw.fileElement && raw.fileElement.filePath;
        for (const value of [imagePath, filePath]) {
          if (value === undefined || value === null) continue;
          if (typeof value === 'string' && value.length > 0) sourcePathEmpty = false;
        }
      }
      if (hasImage && imageChatType === null) {
        imageChatType = finiteNumber(node.chatType);
        if (imageChatType === null) {
          const peer = explicitPeer(node);
          imageChatType = peer ? peer.chatType : null;
        }
      }
    }

    log(
      'debug',
      'forward get',
      `promiseStatue=${status}`,
      `resultCode=${code === null ? '-' : code}`,
      `msgList=${Array.isArray(msgList) ? msgList.length : '-'}`,
      `imageChatType=${imageChatType === null ? '-' : imageChatType}`,
      // Booleans only. "No path/id was present" is reported as empty/invalid
      // rather than as a sentinel that a log consumer has to know.
      `sourcePathEmpty=${sourcePathEmpty}`,
      `peerSameRoot=${peerSeen ? peerSameRoot : true}`,
      `msgIdValid=${msgIdSeen ? msgIdValid : false}`,
      `elementIdValid=${elementIdSeen ? elementIdValid : false}`,
    );
  }

  // The kernel download request is built from these fields: msgId is the
  // source root, peer is the outermost conversation and elementId belongs to
  // this node element. `index` is only the registry's identity; it is a
  // node-scoped ordinal so two nodes with the same element position cannot
  // collide under one root.
  function registerImage(raw, context) {
    if (!imageRegistry || typeof imageRegistry.register !== 'function') return null;
    const pic = raw && typeof raw === 'object' ? raw.picElement : null;
    if (!pic || typeof pic !== 'object') return null;
    try {
      return imageRegistry.register({
        msgId: context.source.rootMsgId,
        index: context.mediaIndex,
        pic,
        chatType: context.source.peer.chatType,
        peerUid: context.source.peer.peerUid,
        elementId: safeElementId(raw.elementId) || safeElementId(pic.elementId),
        senderUid: context.source.senderUid,
        selfUid: context.source.selfUid || context.selfUid,
      });
    } catch {
      return null;
    }
  }

  function registerFile(raw, context) {
    if (!fileRegistry || typeof fileRegistry.register !== 'function') return null;
    const file = raw && typeof raw === 'object' ? raw.fileElement : null;
    if (!file || typeof file !== 'object') return null;
    // A token without a positive size and some digest cannot be verified
    // later. The registry enforces the detailed rules; this keeps a stub or a
    // future registry from handing one out for an empty file element.
    if (!positiveInteger(file.fileSize)) return null;
    if (!file.fileMd5 && !file.file10MMd5) return null;
    try {
      return fileRegistry.register({
        msgId: context.source.rootMsgId,
        index: context.mediaIndex,
        fileElement: file,
        chatType: context.source.peer.chatType,
        peerUid: context.source.peer.peerUid,
        elementId: safeElementId(raw.elementId) || safeElementId(file.elementId),
        senderUid: context.source.senderUid,
        selfUid: context.source.selfUid || context.selfUid,
      });
    } catch {
      return null;
    }
  }

  function registerRecord(raw, context) {
    if (!recordRegistry || typeof recordRegistry.register !== 'function') return null;
    const ptt = raw && typeof raw === 'object' ? raw.pttElement : null;
    if (!ptt || typeof ptt !== 'object') return null;
    try {
      return recordRegistry.register({
        msgId: context.source.rootMsgId,
        index: context.mediaIndex,
        pttElement: ptt,
        chatType: context.source.peer.chatType,
        peerUid: context.source.peer.peerUid,
        elementId: safeElementId(raw.elementId) || safeElementId(ptt.elementId),
        senderUid: context.source.senderUid,
        selfUid: context.source.selfUid || context.selfUid,
      });
    } catch {
      return null;
    }
  }

  function safeElement(raw, context) {
    const element = normalizeElement(raw);
    switch (element.type) {
      case 'text':
        return { type: 'text', text: capText(element.text, maxTextChars) };
      case 'at': {
        const uin = decimalId(element.uin);
        const name = displayText(element.name, maxNicknameChars) || '';
        return { type: 'at', uin, name, text: capText(element.text, maxTextChars) };
      }
      case 'face': {
        const faceId = positiveInteger(element.faceId);
        return { type: 'face', faceId, text: capText(element.text, maxTextChars) };
      }
      case 'image': {
        const token = registerImage(raw, context);
        return token ? { type: 'image', imageId: token } : { type: 'image' };
      }
      case 'file': {
        const token = registerFile(raw, context);
        const out = { type: 'file' };
        const fileName = displayFileName(element.fileName);
        const size = positiveInteger(element.size);
        if (fileName) out.fileName = fileName;
        if (size !== null) out.size = size;
        if (token) out.attachmentId = token;
        return out;
      }
      case 'audio': {
        const token = registerRecord(raw, context);
        const out = { type: 'audio' };
        const duration = positiveInteger(element.duration);
        if (duration !== null) out.duration = duration;
        if (token) out.recordId = token;
        return out;
      }
      case 'multiForward': {
        if (!context.nodeId) return { type: 'multiForward' };
        const token = registerCard({
          card: raw.multiForwardMsgElement,
          chatType: context.source.peer.chatType,
          peerUid: context.source.peer.peerUid,
          senderUid: context.source.senderUid,
          selfUid: context.source.selfUid || context.selfUid,
          msgId: context.nodeId,
          rootMsgId: context.source.rootMsgId,
          currentMsgId: context.nodeId,
          index: context.index,
          depth: context.source.depth + 1,
          chain: context.source.chain,
          nested: true,
          requireInbound: false,
        });
        return token ? { type: 'multiForward', forwardId: token } : { type: 'multiForward' };
      }
      case 'markdown':
        return { type: 'markdown', text: capText(element.markdown || element.text, maxTextChars) };
      case 'ark':
        // Only the already validated original string leaves the runtime. The
        // summary fields and every other kernel field stay behind.
        return element.jsonData ? { type: 'ark', jsonData: element.jsonData } : { type: 'ark' };
      case 'reply':
        return { type: 'reply', text: capText(element.sourceText, maxTextChars) };
      case 'grayTip':
      case 'unknown':
        return null;
      default:
        return { type: element.type };
    }
  }

  function parseResponse(source, response) {
    const body = response && response.body;
    const msgList = body && Array.isArray(body.msgList) ? body.msgList : null;
    try {
      debugStatus(source, response, msgList);
    } catch {
      // Diagnostics never decide whether a real answer can be used.
    }
    const status = response && response.promiseStatue;
    const codes = numericCodes(body);
    if (status !== 'full' || (codes.length && codes.some((code) => code !== 0)) || !msgList) {
      return { ok: false, code: 'kernel-failed' };
    }
    if (msgList.length > maxMessages) return { ok: false, code: 'too-many' };
    if (!fits(msgList, maxResponseBytes, maxShapeDepth)) return { ok: false, code: 'too-large' };

    const messages = [];
    let outputBytes = 0;
    for (let nodeIndex = 0; nodeIndex < msgList.length; nodeIndex += 1) {
      const node = msgList[nodeIndex];
      if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
      if (!fits(node, maxNodeBytes, maxShapeDepth)) return { ok: false, code: 'too-large' };
      const elements = Array.isArray(node.elements) ? node.elements : [];
      if (elements.length > maxElements) return { ok: false, code: 'too-many' };

      const nodeId = positiveDecimal(node.msgId ?? node.messageId);
      const senderUid = cleanUid(node.senderUid) || cleanUid(node.senderUidStr);
      const resolved = senderUid && resolveSender ? resolveSender(senderUid) : null;
      const rawUin = decimalId(node.senderUin);
      const senderUin = (rawUin && rawUin !== '0' ? rawUin : null)
        || decimalId(resolved && resolved.uin)
        || '0';
      const nickname = displayText(node.sendNickName, maxNicknameChars)
        || displayText(node.senderNickName, maxNicknameChars)
        || displayText(node.senderNick, maxNicknameChars)
        || displayText(node.nickName, maxNicknameChars)
        || displayText(node.nickname, maxNicknameChars)
        || displayText(resolved && (resolved.nickname || resolved.nickName), maxNicknameChars)
        || '';
      const time = Math.max(0, Math.floor(finiteNumber(node.msgTime ?? node.time) ?? 0));
      const elems = [];
      for (let index = 0; index < elements.length; index += 1) {
        const safe = safeElement(elements[index], {
          source,
          nodeId,
          index,
          // Registry identity is unique per node and element; the kernel
          // request built from it uses the source root, not this ordinal.
          mediaIndex: nodeIndex * maxElements + index,
          selfUid: cleanUid(selfUidOf()),
        });
        if (safe) elems.push(safe);
        if (elems.length >= maxElements) break;
      }
      // Same per-message card budget as the event path; a forward node is one
      // message and the whole answer has its own byte cap.
      limitArkJson(elems);
      const message = { senderUin, nickname, time, elems };
      outputBytes += Buffer.byteLength(JSON.stringify(message), 'utf8');
      if (outputBytes > maxOutputBytes) return { ok: false, code: 'too-large' };
      messages.push(message);
    }
    return freezeDeep({ ok: true, messages });
  }

  async function expand(source, requestOptions) {
    if (!fetchMultiMsg) return { ok: false, code: 'unavailable' };
    const callbackId = `${CALL_PREFIX}${crypto.randomUUID()}`;
    holdSuppression(callbackId);
    let response;
    try {
      response = await fetchMultiMsg(
        {
          peer: {
            chatType: source.peer.chatType,
            peerUid: source.peer.peerUid,
            guildId: '',
          },
          rootMsgId: source.rootMsgId,
          currentMsgId: source.currentMsgId,
        },
        {
          callbackId,
          timeoutMs: requestOptions && requestOptions.timeoutMs,
        },
      );
    } catch (error) {
      stats.failed += 1;
      try {
        debugStatus(source, null, null);
      } catch {
        /* diagnostics only */
      }
      return {
        ok: false,
        code: error && error.code === 'ETIMEDOUT' ? 'timeout' : 'call-failed',
      };
    }
    stats.expanded += 1;
    return parseResponse(source, response);
  }

  function get(id, requestOptions = {}) {
    prune();
    const token = typeof id === 'string' ? id.trim() : '';
    if (!TOKEN_PATTERN.test(token)) return Promise.resolve({ ok: false, code: 'invalid-token' });
    const source = sources.get(token);
    if (!source) {
      const known = tombstones.get(token);
      return Promise.resolve({ ok: false, code: known ? known.code : 'unknown' });
    }
    source.lastAccess = now();
    const cached = results.get(token);
    if (cached) {
      cached.lastAccess = now();
      stats.cached += 1;
      return Promise.resolve(cached.value);
    }
    const running = inflight.get(token);
    if (running) {
      stats.merged += 1;
      return running;
    }
    if (active >= maxConcurrent) {
      stats.busy += 1;
      return Promise.resolve({ ok: false, code: 'busy' });
    }
    active += 1;
    const task = expand(source, requestOptions)
      .then((result) => {
        // A cache failure must never turn a parsed answer into an error.
        if (result && result.ok) {
          try {
            cacheResult(token, result);
          } catch {
            /* answer stays usable */
          }
        }
        return result;
      })
      .catch(() => {
        stats.failed += 1;
        return { ok: false, code: 'failed' };
      })
      .finally(() => {
        active -= 1;
        inflight.delete(token);
      });
    inflight.set(token, task);
    return task;
  }

  function summary() {
    prune();
    return {
      sources: sources.size,
      results: results.size,
      bytes: resultBytes,
      inflight: inflight.size,
      suppressed: suppressed.size,
      limits: {
        maxSources,
        maxResults,
        maxCacheBytes,
        ttlMs,
        maxDepth,
        maxMessages,
        maxElements,
        maxNodeBytes,
        maxResponseBytes,
        bridgeEnvelopeBytes,
        outputBytes: maxOutputBytes,
        maxConcurrent,
      },
      stats: { ...stats },
    };
  }

  return {
    registerCard,
    get,
    isExpired: (id) => {
      prune();
      const token = typeof id === 'string' ? id.trim() : '';
      return sources.has(token) ? expired(sources.get(token)) : true;
    },
    isSuppressed,
    suppressRendererCall,
    summary,
    tokenPattern: TOKEN_PATTERN,
  };
}

// Link inbound merged-forward cards to the registry. The card is raw kernel
// data; only the opaque token is written back to the normalised element. An
// existing forwardId is deliberately not read: it cannot be injected by a
// client or reused from a previous process.
function registerMessageForwards(registry, message, elements, selfUid) {
  if (!registry || !message || !Array.isArray(message.elems) || !Array.isArray(elements)) return 0;
  let linked = 0;
  const count = Math.min(message.elems.length, elements.length);
  for (let index = 0; index < count; index += 1) {
    const raw = elements[index];
    const normalized = message.elems[index];
    if (!normalized || typeof normalized !== 'object') continue;
    if (!raw || typeof raw !== 'object' || Number(raw.elementType) !== 16) continue;
    // The element's current token is not evidence. Clear it first so an
    // invalid card or a rejected source cannot leave an injected one behind.
    delete normalized.forwardId;
    const card = raw.multiForwardMsgElement;
    if (!card || typeof card !== 'object') continue;
    const token = registry.registerCard({
      card,
      chatType: message.chatType,
      peerUid: message.peerUid,
      senderUid: message.senderUid,
      selfUid,
      msgId: message.msgId,
      index,
    });
    if (token) {
      message.elems[index].forwardId = token;
      linked += 1;
    }
  }
  return linked;
}

module.exports = {
  DEFAULTS,
  TOKEN_PREFIX,
  TOKEN_PATTERN,
  createForwardRegistry,
  registerMessageForwards,
};
