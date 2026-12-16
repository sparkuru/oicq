'use strict';
// QQNT message normalisation (T3.1).
//
// A record reaches the runtime from three places, and their shapes differ
// slightly: `getAioFirstViewLatestMsgsAndAddActiveChat().msgList[i]`, an
// `onRecvMsg` event payload, and the anti-recall cache. Everything here is
// defensive: a missing field becomes null, an unknown element keeps its raw
// JSON, and nothing throws on shape drift.
//
// The normalised record is deliberately flat and transport-agnostic:
//
//   { msgId, chatType, peerUid, senderUid, time, seq, sendType, elems, text, plain, raw }
//
// `elems` is the mapping layer's view (OneBot segments later), `raw` is the
// untouched element array so an unmapped type can still be replayed.
//
// The element table below is not guessed: it was counted over 5896 top-level
// elements of real capture (elementType → populated child):
//
//   1  text            2123   textElement
//   2  image            954   picElement
//   8  grayTip          801   grayTipElement      (system line, never a message segment)
//   7  reply            138   replyElement
//   16 multiForward      95   multiForwardMsgElement
//   10 ark               80   arkElement
//   6  face              52   faceElement
//   3  file              29   fileElement
//   11 marketFace        13   marketFaceElement
//   5  video              5   videoElement
//   17 inlineKeyboard     3   inlineKeyboardElement
//   14 markdown           3   markdownElement
//   4  audio              1   pttElement          (laboratory capture; fileName/md5HexStr/duration)
//
// `@` is NOT an element type: it is a textElement with atType != 0 (real
// traffic: atType 2, atUid = QQ号, atNtUid = u_…, content = "@昵称", 86 samples).
// Everything non-zero is treated as a mention; atType 1 (全体成员) is unverified.

const CHAT_TYPE = Object.freeze({ PRIVATE: 1, GROUP: 2 });
// sendType 1 = this account sent it, 2 = received. Anything else is unknown and
// is passed through as the raw number.
const SEND_TYPE = Object.freeze({ SELF: 1, OTHER: 2 });

const ELEMENT_KIND = Object.freeze({
  1: 'text',
  2: 'image',
  3: 'file',
  4: 'audio', // pttElement: one sample in the lab capture (fileName/md5HexStr/duration).
  5: 'video',
  6: 'face',
  7: 'reply',
  8: 'grayTip', // system line; hidden from OneBot segments (see hiddenSegments()).
  10: 'ark',
  11: 'marketFace',
  14: 'markdown',
  16: 'multiForward',
  17: 'inlineKeyboard',
});

// Element types that must never become a OneBot message segment. A gray tip is
// a client-side system line (recall notice, group notice, join/leave, …); the
// message model keeps it for logging, the transport drops it.
const HIDDEN_KINDS = Object.freeze(['grayTip']);

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// The @ is a textElement flag, not an element type. Real traffic puts the
// mention in its own element (`content: "@昵称"`, atType 2, atUid = QQ号,
// atNtUid = u_…); the following element carries the rest of the sentence.
// Any non-zero atType is treated as a mention (atType 1 = 全体成员 is
// unverified). The element becomes an `at` segment and keeps its text, so an
// "@昵称 你好" merged into one element still travels with the mention.
function elementFromText(text) {
  const content = typeof text.content === 'string' ? text.content : '';
  const atType = firstNumber(text.atType) || 0;
  if (atType === 0) return { type: 'text', text: content };
  return {
    type: 'at',
    uid: nonEmptyString(text.atNtUid),
    uin: nonEmptyString(text.atUid) === '0' ? null : nonEmptyString(text.atUid),
    name: content.startsWith('@') ? content.slice(1) : content,
    text: content,
    atType,
    raw: text,
  };
}

function mediaFields(media) {
  if (!media || typeof media !== 'object') return {};
  return {
    fileId: nonEmptyString(media.fileUuid) || nonEmptyString(media.fileId),
    fileName: nonEmptyString(media.fileName),
    size: firstNumber(media.fileSize),
    width: firstNumber(media.picWidth, media.thumbWidth),
    height: firstNumber(media.picHeight, media.thumbHeight),
    md5: nonEmptyString(media.md5HexStr) || nonEmptyString(media.videoMd5),
    duration: firstNumber(media.fileTime),
  };
}

function arkFields(ark) {
  if (!ark || typeof ark !== 'object') return {};
  let data = null;
  try {
    data = typeof ark.bytesData === 'string' ? JSON.parse(ark.bytesData) : null;
  } catch {
    data = null;
  }
  if (!data) return { app: null, prompt: null, title: null, desc: null };
  const detail = data.meta && typeof data.meta === 'object' ? Object.values(data.meta)[0] : null;
  return {
    app: nonEmptyString(data.app),
    prompt: nonEmptyString(data.prompt),
    title: nonEmptyString(detail && detail.title),
    desc: nonEmptyString(detail && detail.desc),
  };
}

function forwardFields(forward) {
  const xml = typeof forward.xmlContent === 'string' ? forward.xmlContent : '';
  const attr = (name) => {
    const match = xml.match(new RegExp(`${name}="([^"]*)"`));
    return match ? match[1] : null;
  };
  return {
    title: attr('brief'),
    fileName: attr('m_fileName'),
    resId: attr('m_resid'),
    count: firstNumber(attr('tSum')),
  };
}

function keyboardFields(keyboard) {
  const rows = Array.isArray(keyboard.rows) ? keyboard.rows : [];
  const labels = [];
  for (const row of rows) {
    for (const button of (row && row.buttons) || []) {
      const label = nonEmptyString(button && button.label);
      if (label) labels.push(label);
    }
  }
  return { labels, rows: rows.length };
}

function normalizeElement(element) {
  if (!element || typeof element !== 'object') {
    return { type: 'unknown', elementType: null, text: '', raw: element };
  }
  const elementType = firstNumber(element.elementType);
  const kind = ELEMENT_KIND[elementType] || 'unknown';
  const base = {
    type: kind,
    elementType,
    text: '',
    hidden: HIDDEN_KINDS.includes(kind),
    raw: element,
  };

  switch (kind) {
    case 'text': {
      const text = element.textElement || {};
      const segment = elementFromText(text);
      // A mention replaces the element's kind; the text stays on the segment.
      return { ...base, ...segment, elementType, hidden: segment.type === 'at' ? false : base.hidden };
    }
    case 'image':
      return { ...base, ...mediaFields(element.picElement) };
    case 'file':
      return { ...base, ...mediaFields(element.fileElement) };
    case 'audio':
      return { ...base, ...mediaFields(element.pttElement) };
    case 'video':
      return { ...base, ...mediaFields(element.videoElement) };
    case 'face': {
      const face = element.faceElement || {};
      return { ...base, faceId: firstNumber(face.faceIndex), text: firstString(face.faceText) || '' };
    }
    case 'marketFace': {
      const face = element.marketFaceElement || {};
      return { ...base, faceId: nonEmptyString(face.emojiId), text: firstString(face.faceName) || '' };
    }
    case 'reply': {
      const reply = element.replyElement || {};
      const elems = Array.isArray(reply.sourceMsgTextElems) ? reply.sourceMsgTextElems : [];
      const sourceText = elems
        .map((item) => (item && typeof item.textElemContent === 'string' ? item.textElemContent : ''))
        .join('');
      return {
        ...base,
        sourceMsgId: nonEmptyString(reply.replayMsgId) === '0' ? null : nonEmptyString(reply.replayMsgId),
        sourceSeq: nonEmptyString(reply.replayMsgSeq) === '0' ? null : nonEmptyString(reply.replayMsgSeq),
        sourceSenderUid: nonEmptyString(reply.senderUidStr) || nonEmptyString(reply.senderUid),
        sourceText,
        text: sourceText,
      };
    }
    case 'grayTip': {
      const tip = element.grayTipElement || {};
      const result = { ...base, subType: firstNumber(tip.subElementType), text: '' };
      const revoke = tip.revokeElement;
      if (revoke && typeof revoke === 'object') {
        result.revoke = {
          operatorUid: nonEmptyString(revoke.operatorUid),
          origMsgSenderUid: nonEmptyString(revoke.origMsgSenderUid),
        };
      }
      return result;
    }
    case 'ark':
      return { ...base, ...arkFields(element.arkElement) };
    case 'multiForward':
      return { ...base, ...forwardFields(element.multiForwardMsgElement) };
    case 'markdown': {
      const markdown = element.markdownElement || {};
      const content = typeof markdown.content === 'string' ? markdown.content : '';
      return { ...base, text: content, markdown: content };
    }
    case 'inlineKeyboard':
      return { ...base, ...keyboardFields(element.inlineKeyboardElement || {}) };
    default:
      return base;
  }
}

function peerOf(record) {
  const peer = record.peer || record.chatInfo || null;
  return {
    chatType: firstNumber(record.chatType, peer && peer.chatType),
    peerUid: firstString(record.peerUid, peer && peer.peerUid, peer && peer.uid),
  };
}

// Normalise one raw message record. `fallback` lets a caller supply context an
// event dropped (for example the peer of an `onRecvMsg` batch).
function normalizeMessage(record, fallback) {
  const raw = record && typeof record === 'object' ? record : {};
  const base = fallback && typeof fallback === 'object' ? fallback : {};
  const peer = peerOf(raw);
  const elements = Array.isArray(raw.elements) ? raw.elements : [];
  const elems = elements.map(normalizeElement);
  const visible = elems.filter((item) => !item.hidden);
  const text = visible
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('');
  return {
    msgId: firstString(raw.msgId, raw.messageId),
    chatType: peer.chatType === null ? firstNumber(base.chatType) : peer.chatType,
    peerUid: peer.peerUid === null ? firstString(base.peerUid) : peer.peerUid,
    senderUid: firstString(raw.senderUid, raw.senderUin, base.senderUid),
    senderUin: firstString(raw.senderUin),
    // msgType 5 is what the kernel rewrites a message into after a recall; the
    // OneBot layer uses it to emit notice.group_recall.
    msgType: firstNumber(raw.msgType),
    time: firstNumber(raw.msgTime, raw.time),
    seq: firstString(raw.msgSeq, raw.msgSeqStr),
    sendType: firstNumber(raw.sendType),
    elems,
    text,
    plain: plainText(elems),
    raw,
  };
}

// A readable rendering for logs and OneBot string format: text as-is, mentions
// as @name, everything else as a bracketed tag. Hidden elements are skipped.
function plainText(elems) {
  const parts = [];
  for (const segment of Array.isArray(elems) ? elems : []) {
    if (!segment || segment.hidden) continue;
    if (segment.type === 'text') parts.push(segment.text || '');
    else if (segment.type === 'at') parts.push(`@${segment.name || segment.uin || segment.uid || ''}`);
    else if (segment.type === 'face') parts.push(segment.text || '[表情]');
    else parts.push(`[${segment.type}]`);
  }
  return parts.join('');
}

// Transport view: drop system lines and unknown/empty entries.
function visibleElems(message) {
  const elems = message && Array.isArray(message.elems) ? message.elems : [];
  return elems.filter((item) => item && !item.hidden && item.type !== 'unknown');
}

// Pull the message array out of whatever envelope arrived. Returns [] instead of
// throwing so a caller can log and continue.
function recordsFrom(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['msgList', 'messages', 'messageList', 'list']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  // A single record.
  if (payload.msgId !== undefined || payload.elements !== undefined) return [payload];
  return [];
}

function normalizeMessages(payload, fallback) {
  return recordsFrom(payload).map((record) => normalizeMessage(record, fallback));
}

module.exports = {
  CHAT_TYPE,
  SEND_TYPE,
  ELEMENT_KIND,
  HIDDEN_KINDS,
  normalizeElement,
  normalizeMessage,
  normalizeMessages,
  plainText,
  recordsFrom,
  visibleElems,
};
