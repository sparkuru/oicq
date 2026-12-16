'use strict';
// CQ code codec: OneBot 11 accepts a message as a CQ string or as a segment
// array, and callers mix the two. This module is the only place that knows the
// escaping rules.
//
//   "hi[CQ:at,qq=123] there"  →  [{type:'text',…},{type:'at',data:{qq:'123'}},…]
//   [{type:'image',data:{file:'a.png'}}]  →  "[CQ:image,file=a.png]"
//
// Only the segments this bridge can actually deliver are produced: text, at,
// image, face. Anything else is preserved as a `text` placeholder rather than
// silently dropped, so a caller can see what the QQ side refused to carry.

const ESCAPE = [
  [/&/g, '&amp;'],
  [/\[/g, '&#91;'],
  [/\]/g, '&#93;'],
  [/,/g, '&#44;'],
];

const UNESCAPE = [
  [/&#44;/g, ','],
  [/&#91;/g, '['],
  [/&#93;/g, ']'],
  [/&amp;/g, '&'],
];

function escapeText(value) {
  let out = String(value === undefined || value === null ? '' : value);
  for (const [pattern, replacement] of ESCAPE) out = out.replace(pattern, replacement);
  return out;
}

function unescapeText(value) {
  let out = String(value === undefined || value === null ? '' : value);
  for (const [pattern, replacement] of UNESCAPE) out = out.replace(pattern, replacement);
  return out;
}

function parseParams(body) {
  const data = {};
  if (!body) return data;
  for (const part of body.split(',')) {
    if (!part) continue;
    const index = part.indexOf('=');
    if (index === -1) {
      data[part.trim()] = '';
      continue;
    }
    data[part.slice(0, index).trim()] = unescapeText(part.slice(index + 1));
  }
  return data;
}

function segmentsFromString(text) {
  const source = String(text === undefined || text === null ? '' : text);
  const segments = [];
  const pattern = /\[CQ:([A-Za-z0-9_.-]+)((?:,[^\]]*)?)\]/g;
  let cursor = 0;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > cursor) {
      const chunk = source.slice(cursor, match.index);
      if (chunk) segments.push({ type: 'text', data: { text: unescapeText(chunk) } });
    }
    const type = match[1];
    const data = parseParams(match[2].replace(/^,/, ''));
    segments.push(normalizeSegment({ type, data }));
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) {
    const tail = source.slice(cursor);
    if (tail) segments.push({ type: 'text', data: { text: unescapeText(tail) } });
  }
  return segments;
}

// OneBot's `message` field is "string or array"; arrays may carry `{type, data}`
// or the legacy `{type, …flat}`. Both shapes come back as `{type, data}`.
function normalizeSegment(segment) {
  if (!segment || typeof segment !== 'object') {
    return { type: 'text', data: { text: String(segment === undefined ? '' : segment) } };
  }
  const type = String(segment.type || 'text');
  let data = segment.data && typeof segment.data === 'object' ? segment.data : null;
  if (!data) {
    data = {};
    for (const [key, value] of Object.entries(segment)) {
      if (key !== 'type') data[key] = value;
    }
  }
  if (type === 'text') data.text = String(data.text === undefined ? '' : data.text);
  return { type, data };
}

function toSegments(message) {
  if (Array.isArray(message)) return message.map(normalizeSegment);
  if (message && typeof message === 'object') return [normalizeSegment(message)];
  return segmentsFromString(message);
}

function segmentToCQ(segment) {
  const { type, data } = segment;
  if (type === 'text') return escapeText(data.text);
  const params = Object.entries(data)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${escapeText(value)}`)
    .join(',');
  return `[CQ:${type}${params ? `,${params}` : ''}]`;
}

function toCQString(segments) {
  return (Array.isArray(segments) ? segments : []).map(segmentToCQ).join('');
}

// The plain text a caller would see, for logging and for `raw_message`.
function plainText(segments) {
  return (Array.isArray(segments) ? segments : [])
    .map((segment) => {
      if (segment.type === 'text') return segment.data.text || '';
      if (segment.type === 'at') return `@${segment.data.qq || segment.data.name || ''}`;
      return `[${segment.type}]`;
    })
    .join('');
}

module.exports = {
  toSegments,
  toCQString,
  plainText,
  escapeText,
  unescapeText,
  normalizeSegment,
};
