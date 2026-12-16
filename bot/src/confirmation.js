'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');

function sameChat(message, target) {
  return Number(message.chatType) === Number(target.chatType)
    && String(message.peerUid) === String(target.peerUid);
}

// Keep order, repetition and whitespace. Only adjacent text runs may coalesce.
function shape(elements) {
  const out = [];
  for (const e of elements) {
    if (e.hidden) continue;
    if (e.type === 'text') {
      if (out.at(-1)?.[0] === 'text') out.at(-1)[1] += e.text;
      else out.push(['text', e.text]);
    } else if (e.type === 'at') out.push(['at', String(e.uin)]);
    else if (e.type === 'reply') out.push(['reply', String(e.sourceMsgId)]);
    else if (e.type === 'image') out.push(['image', String(e.md5 || '').toLowerCase()]);
    else out.push(['unsupported']);
  }
  return JSON.stringify(out);
}

// The 3.2.18 member picker inserts one ASCII separator after a true
// mention. Preserve every other character, including user-entered spaces.
function matches(elements, signature) {
  if (shape(elements) === signature) return true;
  const visible = elements.filter(e => !e.hidden);
  return shape(visible.map((e, i) => {
    const prev = visible[i - 1];
    if (prev?.type === 'at' && prev.atType === 2 && e.type === 'text' && e.text?.startsWith(' ')) {
      return { ...e, text: e.text.slice(1) };
    }
    return e;
  })) === signature;
}

function pixelShape(elements, pixels) {
  if (!Array.isArray(pixels) || !pixels.length || !pixels.every(p => /^[a-f0-9]{64}$/.test(p))) return null;
  let index = 0;
  const result = shape(elements.map(e => e.hidden || e.type !== 'image' ? e
    : { ...e, md5: 'opaque-v1:' + pixels[index++] }));
  return index === pixels.length ? result : null;
}

async function intent(target, steps, replyTo, bridge) {
  const pixels = [];
  const elements = replyTo ? [{ type: 'reply', sourceMsgId: replyTo }] : [];
  for (const step of steps) {
    if (step.type !== 'image') elements.push(step);
    else {
      // QQ may re-encode a paste. Missing or different hashes prove nothing.
      const data = await fs.readFile(step.path);
      try {
        const sha256 = crypto.createHash('sha256').update(data).digest('hex');
        const proof = await bridge.request('image.proof', { path: step.path, sha256 });
        pixels.push(proof?.ok ? proof.pixels : null);
      } catch { pixels.push(null); } // Older bridges only support exact file digests.
      elements.push({ type: 'image', md5: crypto.createHash('md5').update(data).digest('hex') });
    }
  }
  const signature = shape(elements);
  const pixelSignature = pixelShape(elements, pixels);
  const keyFor = value => crypto.createHash('sha256')
    .update(JSON.stringify([target.chatType, target.peerUid, value])).digest('hex');
  return { signature, key: keyFor(pixelSignature || signature), fileKey: keyFor(signature), pixelSignature };
}

class Observation {
  constructor(target, self) {
    this.target = target;
    this.self = self;
    this.events = new Map();
    this.invalid = false;
  }

  record(event) {
    const m = event.message;
    if (!sameChat(m, this.target) || !this.self.uid || m.senderUid !== this.self.uid) return;
    if (!Number.isSafeInteger(event.origin)) this.invalid = true;
    if (this.events.size >= 64) this.invalid = true;
    else if (!this.events.has(m.msgId)) this.events.set(m.msgId, event);
  }

  async confirm(bridge, boundary, signature, ids, pixelSignature) {
    if (!Number.isSafeInteger(boundary?.seq) || !Number.isSafeInteger(boundary.at)) return null;
    const candidates = [...this.events.values()].filter(e => e.origin > boundary.seq);
    if (this.invalid || candidates.length !== 1) return null;
    const event = candidates[0];
    const m = event.message;
    // QQ's second-resolution timestamp preceded the host commit second by
    // one on a live send. Only tolerate that skew with a post-commit stamp
    // from the same runtime clock and an independently newer host sequence.
    const stamped = Number.isSafeInteger(event.at);
    if (stamped && event.at < boundary.at) return null;
    const earliest = Math.floor(boundary.at / 1000) - (stamped ? 1 : 0);
    if (event.source !== 'onAddSendMsg' || typeof m.msgId !== 'string' || !/^[1-9]\d*$/.test(m.msgId)
        || ids.byLong.has(m.msgId) || !Number.isInteger(m.time)
        || m.time < earliest || m.time > Math.floor(Date.now() / 1000)) return null;
    const verifyImages = !matches(m.elems || [], signature);
    if (verifyImages && (!pixelSignature || !(m.elems || []).some(e => e.type === 'image'))) return null;
    const result = await bridge.request('msg.get', { msgId: m.msgId, ...(verifyImages ? { verifyImages } : {}) });
    const stored = result?.message;
    if (this.invalid || !result?.ok || !stored || stored.msgId !== m.msgId || Number(stored.msgType) === 5
        || stored.senderUid !== this.self.uid || !sameChat(stored, this.target)
        || (stored.senderUin && String(stored.senderUin) !== String(this.self.user_id))
        || stored.time !== m.time || shape(stored.elems || []) !== shape(m.elems || [])
        || (verifyImages && pixelShape(stored.elems || [], result.pixels) !== pixelSignature)
        || [...this.events.values()].filter(e => e.origin > boundary.seq).length !== 1) return null;
    return stored;
  }
}

module.exports = { Observation, intent, sameChat };
