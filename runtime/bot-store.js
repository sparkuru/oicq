'use strict';
// Message store: dedup, per-peer ordering, gap tracking (T3.2).
//
// The same message arrives from three places, and they overlap:
//
//   * `onRecvMsg` batches (push),
//   * `getAioFirstViewLatestMsgsAndAddActiveChat` read-back (pull, overlapping
//     window),
//   * the anti-recall cache (replay of history).
//
// So identity is `msgId`, and order is `(msgTime, msgSeq)` inside a peer. The
// store is the only thing that decides whether a record is new; callers never
// dedup by themselves.
//
// One trap the real traffic teaches: the client can hand the *same* message
// with different msgIds across sessions (three ids observed for one group
// message, same seq and msgTime). So there is a second identity: if a new id
// arrives for an existing (chatType, peer, sender, nonzero seq, msgTime), it becomes an alias of the
// stored message — resolvable by id, but never a second event.
//
// It also answers the questions the OneBot layer needs:
//
//   store.get(msgId)          → message | null
//   store.bySeq(peer, seq)    → message | null   (reply targets: this version
//                                                  only carries replayMsgSeq,
//                                                  replayMsgId is always "0")
//   store.recent(peer, n)     → messages, newest last
//
// Persistence is optional and best-effort: an in-memory LRU of `capacity`
// messages plus per-peer seq indexes, flushed as one JSON document through
// tmp+rename. A crash may lose the last flush; it must never produce a
// duplicate or a half-written file.

const path = require('node:path');
const { normalizeMessage } = require(path.join(__dirname, 'message.js'));

const DEFAULT_CAPACITY = 2000;
const STORE_VERSION = 1;

// Numeric strings can exceed Number range (msgSeq is fine, msgId is not), so
// compare digits by length then lexicographically.
function compareNumeric(a, b) {
  const left = String(a === null || a === undefined ? '' : a);
  const right = String(b === null || b === undefined ? '' : b);
  if (left.length !== right.length) return left.length - right.length;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function seqKey(value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length === 0 ? null : text;
}

function orderOf(message) {
  return {
    time: Number(message.time) || 0,
    seq: seqKey(message.seq),
  };
}

function positiveId(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value);
}

// Epoch seconds as an exact positive safe integer, from either the string the
// client sends or an already parsed number. Anything else is not evidence.
function positiveTime(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  if (!/^[1-9]\d*$/.test(text)) return null;
  const time = Number(text);
  return Number.isSafeInteger(time) ? time : null;
}

// A reply to one of our group sends is matched by (msgRandom, clientSeq).
// Those live on the kernel record, not the normalised message, so keep just
// the pair beside the message: it survives persistence without `raw` and is
// never part of the model the bridge receives. Only our own group sends can
// be quoted back to us, and only when the account identity is known; private
// chats, other senders and unknown self are left out of the snapshot.
function quoteKeyFrom(value) {
  if (!value || typeof value !== 'object') return null;
  if (!positiveId(value.msgRandom) || !positiveId(value.clientSeq)) return null;
  return { msgRandom: value.msgRandom, clientSeq: value.clientSeq };
}

function quoteKeyOf(message) {
  return message && message.raw ? quoteKeyFrom(message.raw) : null;
}

function storedQuote(entry, selfUid) {
  if (!selfUid || !entry || !entry.message) return null;
  if (entry.message.chatType !== 2 || entry.message.senderUid !== selfUid) return null;
  return quoteKeyFrom(entry.quote);
}

function compareOrder(a, b) {
  if (a.time !== b.time) return a.time - b.time;
  const left = a.seq;
  const right = b.seq;
  if (left === null && right === null) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return compareNumeric(left, right);
}

// Unwrap transport envelopes, stopping at each complete message. In QQ
// 3.2.18 a reply's records[] contains a snapshot of the quoted message,
// sometimes under a different ID. It is not a second delivery.
function frameRecords(payload) {
  const records = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.elements) && value.msgId !== undefined) {
      records.push(value);
      return;
    }
    for (const item of Object.values(value)) visit(item);
  }
  visit(payload);
  return records;
}

function createBotStore(options = {}) {
  const capacity = Math.max(16, Number(options.capacity) || DEFAULT_CAPACITY);
  const persistPath = options.persistPath ? String(options.persistPath) : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let selfUid = options.selfUid ? String(options.selfUid) : null;

  // msgId → entry { message, order, source, at }
  const messages = new Map();
  // canonical key (chatType, peer, sender, seq, time) → msgId, catches the same message under a new id
  const canonical = new Map();
  // alias msgId → canonical msgId
  const aliases = new Map();
  // peer → Map(seq → [{ msgId, time }]) so bySeq can disambiguate by time.
  const seqIndex = new Map();
  // peer → { lastSeq, gaps: [{ from, to }] }
  const peers = new Map();
  const stats = {
    ingested: 0, added: 0, updated: 0, duplicates: 0, aliases: 0, evicted: 0, conflicts: 0, gaps: 0,
  };

  let dirty = false;
  let flushTimer = null;
  const flushMs = Math.max(200, Number(options.flushMs) || 2000);

  function peerState(peer) {
    let state = peers.get(peer);
    if (!state) {
      state = { lastSeq: null, gaps: [] };
      peers.set(peer, state);
    }
    return state;
  }

  function linkSeq(peer, seq, msgId, time) {
    if (!seq) return;
    let index = seqIndex.get(peer);
    if (!index) {
      index = new Map();
      seqIndex.set(peer, index);
    }
    const list = index.get(seq) || [];
    if (!list.some((item) => item.msgId === msgId)) list.push({ msgId, time });
    list.sort((a, b) => a.time - b.time);
    index.set(seq, list);
  }

  function unlinkSeq(peer, seq, msgId) {
    const index = seqIndex.get(peer);
    if (!index || !seq) return;
    const list = (index.get(seq) || []).filter((item) => item.msgId !== msgId);
    if (list.length) index.set(seq, list);
    else index.delete(seq);
  }

  function canonicalKey(message, order) {
    if (!order.seq || order.seq === '0' || !order.time || !message.senderUid || !message.peerUid) return null;
    return JSON.stringify([message.chatType, message.peerUid, message.senderUid, order.seq, order.time]);
  }

  function touchOrder() {
    // Map keeps insertion order; eviction removes the oldest inserted entry.
    // That is an LRU by arrival, which is what a replay needs: the window of
    // recent traffic stays, ancient history falls out first.
    while (messages.size > capacity) {
      const oldest = messages.keys().next();
      if (oldest.done) break;
      const entry = messages.get(oldest.value);
      messages.delete(oldest.value);
      if (entry) {
        unlinkSeq(entry.message.peerUid, entry.order.seq, oldest.value);
        const key = canonicalKey(entry.message, entry.order);
        if (key && canonical.get(key) === oldest.value) canonical.delete(key);
      }
      for (const [alias, target] of aliases) {
        if (target === oldest.value) aliases.delete(alias);
      }
      stats.evicted += 1;
      dirty = true;
    }
  }

  function noteGap(peer, from, to) {
    if (compareNumeric(from, to) > 0) return;
    const state = peerState(peer);
    state.gaps.push({ from: String(from), to: String(to) });
    state.gaps.sort((a, b) => compareNumeric(a.from, b.from));
    // Merge overlapping/adjacent ranges so a long outage stays one row.
    const merged = [];
    for (const gap of state.gaps) {
      const last = merged[merged.length - 1];
      if (last && compareNumeric(gap.from, String(Number(last.to) + 1)) <= 0) {
        if (compareNumeric(gap.to, last.to) > 0) last.to = gap.to;
      } else {
        merged.push({ ...gap });
      }
    }
    state.gaps = merged;
    stats.gaps += 1;
    dirty = true;
  }

  function fillGap(peer, seq) {
    const state = peerState(peer);
    if (state.gaps.length === 0) return;
    const next = [];
    for (const gap of state.gaps) {
      if (compareNumeric(seq, gap.from) >= 0 && compareNumeric(seq, gap.to) <= 0) {
        // Split around the filled seq; the caller pushes new ranges.
        if (compareNumeric(gap.from, seq) < 0) next.push({ from: gap.from, to: String(Number(seq) - 1) });
        if (compareNumeric(seq, gap.to) < 0) next.push({ from: String(Number(seq) + 1), to: gap.to });
      } else {
        next.push(gap);
      }
    }
    state.gaps = next;
    dirty = true;
  }

  // QQ 3.2.18 quotes our group sends via a nested server snapshot. Its
  // msgId differs and the provisional local seq can lag by one. Never
  // import the snapshot or use nearest-seq matching for an actionable ID.
  function groupQuoteTarget(message, reply) {
    if (message.chatType !== 2 || !message.peerUid || !selfUid || reply?.senderUidStr !== selfUid
        || reply.replayMsgId !== '0' || !Array.isArray(message.raw?.records)) return null;
    if (!positiveId(reply.sourceMsgIdInRecords) || !positiveId(reply.replayMsgSeq)
        || !positiveId(reply.replyMsgTime)) return null;
    const snapshots = message.raw.records.filter(row => row?.msgId === reply.sourceMsgIdInRecords);
    if (snapshots.length !== 1) return null;
    const source = snapshots[0];
    if (source.chatType !== 2 || source.peerUid !== message.peerUid || source.senderUid !== selfUid
        || source.msgSeq !== reply.replayMsgSeq || source.msgTime !== reply.replyMsgTime
        || !positiveId(source.msgRandom) || !positiveId(source.clientSeq)) return null;
    let match = null;
    for (const entry of messages.values()) {
      const candidate = entry.message;
      const quote = entry.quote;
      if (candidate.chatType !== 2 || candidate.peerUid !== message.peerUid
          || candidate.senderUid !== selfUid || !quote
          || quote.msgRandom !== source.msgRandom || quote.clientSeq !== source.clientSeq
          || !candidate.time || Math.abs(candidate.time - Number(source.msgTime)) > 2) continue;
      if (match || candidate.msgType === 5 || candidate.msgId === message.msgId) return null;
      match = candidate.msgId;
    }
    return match;
  }

  // A private reply from the Linux client can arrive with replayMsgId "0"
  // while replayMsgSeq/senderUidStr still name the quoted message. Backfill
  // only from one exact local record: same private conversation, same sender,
  // same nonzero seq and the same msgTime. Missing, recalled or contradictory
  // evidence stays unresolved instead of being guessed.
  function privateQuoteTarget(message, segment, reply) {
    if (message.chatType !== 1 || !message.peerUid || !segment || !reply) return null;
    if (reply.replayMsgId !== '0') return null;
    if (segment.sourceMsgId) return null; // an existing direct ID is never replaced
    const sourceSeq = segment.sourceSeq;
    const sourceSender = segment.sourceSenderUid;
    if (!positiveId(sourceSeq) || !sourceSender) return null;
    const replyTime = positiveTime(reply.replyMsgTime);
    if (replyTime === null) return null;
    const index = seqIndex.get(message.peerUid);
    const list = index ? index.get(sourceSeq) : null;
    // A reused seq (two records, even with one matching time) is ambiguous.
    if (!list || list.length !== 1) return null;
    if (Number(list[0].time) !== replyTime) return null;
    const candidate = get(list[0].msgId);
    if (!candidate || candidate.msgId === message.msgId) return null;
    if (candidate.chatType !== 1 || candidate.peerUid !== message.peerUid) return null;
    if (candidate.senderUid !== sourceSender) return null;
    if (Number(candidate.msgType) === 5) return null;
    if (!candidate.time || Number(candidate.time) !== replyTime) return null;
    if (seqKey(candidate.seq) !== sourceSeq) return null;
    return candidate.msgId;
  }

  function toMessage(record) {
    const message = record && record.elems ? record : normalizeMessage(record);
    // Reject reply IDs already rounded by JSON parsing before the normalizer
    // converts them to decimal strings. Keep the rest of the message usable.
    for (const element of message.elems || []) {
      if (element.type !== 'reply') continue;
      const id = element.raw?.replyElement?.replayMsgId ?? element.sourceMsgId;
      if (typeof id === 'number' && !Number.isSafeInteger(id)) element.sourceMsgId = null;
      else if (id === '0') {
        const groupTarget = groupQuoteTarget(message, element.raw?.replyElement);
        if (groupTarget) element.sourceMsgId = groupTarget;
        else if (message.chatType === 1) {
          if (element.sourceMsgId == null) {
            element.sourceMsgId = privateQuoteTarget(message, element, element.raw?.replyElement);
          }
        } else {
          element.sourceMsgId = groupTarget;
        }
      }
    }
    return message;
  }

  // Ingest one batch. `source` is a label ('recv' | 'aio' | 'recall-cache' | …)
  // and is only recorded for diagnostics.
  function ingest(records, source) {
    const list = Array.isArray(records) ? records : (records ? [records] : []);
    const result = {
      source: source || null, added: [], updated: [], duplicates: 0, aliases: 0, gaps: [], self: [],
    };
    for (const record of list) {
      const rawId = record && (record.msgId ?? record.messageId);
      if (typeof rawId === 'number' && !Number.isSafeInteger(rawId)) continue;
      const message = toMessage(record);
      const msgId = message && message.msgId ? String(message.msgId) : null;
      if (!msgId || msgId === '0') continue;
      stats.ingested += 1;
      const peer = message.peerUid || '';
      const order = orderOf(message);

      if (messages.has(msgId) || aliases.has(msgId)) {
        // A recall arrives as the same msgId with `msgType: 5` and a gray-tip
        // element. It is not a new message, but the stored copy has to change
        // or `get_msg` keeps reporting text that no longer exists.
        const existing = messages.get(msgId) || messages.get(aliases.get(msgId));
        if (existing && Number(message.msgType) === 5 && Number(existing.message.msgType) !== 5) {
          existing.message = { ...existing.message, msgType: 5, elems: message.elems, raw: message.raw };
          result.updated.push(msgId);
          stats.updated += 1;
          dirty = true;
          continue;
        }
        stats.duplicates += 1;
        result.duplicates += 1;
        continue;
      }
      // Same message, new id: the client does this across sessions.
      const key = canonicalKey(message, order);
      if (key && canonical.has(key)) {
        aliases.set(msgId, canonical.get(key));
        dirty = true;
        stats.aliases += 1;
        result.aliases += 1;
        continue;
      }

      // A reused seq with a different msgTime is a different message: keep both
      // and count it so a client-side seq bug is visible instead of silent.
      const sameSeq = order.seq && seqIndex.get(peer) ? seqIndex.get(peer).get(order.seq) : null;
      if (sameSeq && sameSeq.some((item) => item.time !== order.time)) stats.conflicts += 1;

      messages.set(msgId, { message, order, source: result.source, at: now(), quote: quoteKeyOf(message) });
      if (key) canonical.set(key, msgId);
      linkSeq(peer, order.seq, msgId, order.time);
      if (selfUid && message.senderUid === selfUid) result.self.push(msgId);

      // Per-peer order: advance lastSeq, or record what is missing between.
      if (order.seq) {
        const state = peerState(peer);
        if (state.lastSeq === null) {
          state.lastSeq = order.seq;
        } else if (compareNumeric(order.seq, state.lastSeq) > 0) {
          const expected = String(Number(state.lastSeq) + 1);
          if (compareNumeric(order.seq, expected) > 0) {
            noteGap(peer, expected, String(Number(order.seq) - 1));
          }
          state.lastSeq = order.seq;
        } else {
          fillGap(peer, order.seq);
        }
      }

      result.added.push(msgId);
      stats.added += 1;
      dirty = true;
    }
    for (const state of peers.values()) {
      for (const gap of state.gaps) result.gaps.push({ peer: null, ...gap });
    }
    touchOrder();
    scheduleFlush();
    return result;
  }

  function get(msgId) {
    const key = String(msgId);
    const entry = messages.get(key);
    if (entry) return entry.message;
    const target = aliases.get(key);
    if (target) {
      const aliased = messages.get(target);
      return aliased ? aliased.message : null;
    }
    return null;
  }

  // Reply elements carry replayMsgSeq and replayMsgTime. Seq alone is usually
  // enough; when the client reused a seq, the closest time wins.
  function bySeq(peer, seq, time) {
    const index = seqIndex.get(String(peer));
    const list = index ? index.get(seqKey(seq)) : null;
    if (!list || list.length === 0) return null;
    // Without a time hint the newest copy wins (list is time-sorted); reply
    // elements always carry replayMsgTime, so the hinted path is the normal one.
    if (list.length === 1 || time === undefined || time === null) return get(list[list.length - 1].msgId);
    const wanted = Number(time) || 0;
    let best = list[0];
    for (const item of list) {
      if (Math.abs(item.time - wanted) < Math.abs(best.time - wanted)) best = item;
    }
    return get(best.msgId);
  }

  function recent(peer, count) {
    const key = String(peer);
    const limit = Math.max(1, Number(count) || 1);
    const out = [];
    for (const entry of messages.values()) {
      if (entry.message.peerUid === key) out.push(entry);
    }
    out.sort((a, b) => compareOrder(a.order, b.order));
    return out.slice(-limit).map((entry) => entry.message);
  }

  function gaps(peer) {
    if (peer === undefined) {
      const all = [];
      for (const [key, state] of peers.entries()) {
        for (const gap of state.gaps) all.push({ peer: key, ...gap });
      }
      return all;
    }
    const state = peers.get(String(peer));
    return state ? state.gaps.map((gap) => ({ peer: String(peer), ...gap })) : [];
  }

  function summary() {
    return {
      version: STORE_VERSION,
      messages: messages.size,
      aliases: aliases.size,
      peers: peers.size,
      capacity,
      selfUid,
      gaps: gaps().length,
      stats: { ...stats },
    };
  }

  // ------------------------------------------------------------ persistence
  // `message.raw` is the whole kernel record: a real msgList item is several KB
  // of nested nulls, so 2000 of them are tens of megabytes and every flush pays
  // a full stringify + rename for data nothing reads back. The persisted copy
  // keeps the normalised model only; `raw` is recoverable from the kernel by
  // msgId when a caller actually needs the original.
  function leanForDisk(message) {
    if (!message || typeof message !== 'object') return message;
    const { raw, ...rest } = message;
    const elems = (rest.elems || []).map((element) => {
      if (!element || typeof element !== 'object') return element;
      const { raw: elementRaw, ...keep } = element;
      return keep;
    });
    return { ...rest, elems, raw: null };
  }

  function snapshot() {
    const list = [];
    for (const entry of messages.values()) {
      const item = { source: entry.source, at: entry.at, message: leanForDisk(entry.message) };
      const quote = storedQuote(entry, selfUid);
      if (quote) item.quote = quote;
      list.push(item);
    }
    const peerList = [];
    for (const [key, state] of peers.entries()) {
      peerList.push({ peer: key, lastSeq: state.lastSeq, gaps: state.gaps });
    }
    return {
      version: STORE_VERSION,
      savedAt: now(),
      selfUid,
      messages: list,
      peers: peerList,
      aliases: [...aliases.entries()],
    };
  }

  function restore(document) {
    if (!document || document.version !== STORE_VERSION) return { restored: 0 };
    let restored = 0;
    if (typeof document.selfUid === 'string') selfUid = document.selfUid;
    for (const key of Array.isArray(document.messages) ? document.messages : []) {
      const message = key && key.message;
      const msgId = message && message.msgId;
      if (!msgId || messages.has(String(msgId))) continue;
      const order = orderOf(message);
      const quote = storedQuote({ message, quote: key.quote }, selfUid);
      messages.set(String(msgId), { message, order, source: key.source || 'restore', at: key.at || 0, quote });
      linkSeq(message.peerUid || '', order.seq, String(msgId), order.time);
      const canonicalOf = canonicalKey(message, order);
      if (canonicalOf) canonical.set(canonicalOf, String(msgId));
      restored += 1;
    }
    for (const pair of Array.isArray(document.aliases) ? document.aliases : []) {
      if (Array.isArray(pair) && pair.length === 2) aliases.set(String(pair[0]), String(pair[1]));
    }
    for (const state of Array.isArray(document.peers) ? document.peers : []) {
      if (!state || typeof state.peer !== 'string') continue;
      peers.set(state.peer, {
        lastSeq: state.lastSeq === undefined ? null : state.lastSeq,
        gaps: Array.isArray(state.gaps) ? state.gaps.slice() : [],
      });
    }
    touchOrder();
    return { restored };
  }

  function scheduleFlush() {
    if (!persistPath || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch((error) => log('warn', 'bot-store flush failed:', error && error.message));
    }, flushMs);
    if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  async function flush() {
    if (!persistPath || !dirty) return false;
    const fs = require('node:fs/promises');
    const body = `${JSON.stringify(snapshot())}\n`;
    const temporary = `${persistPath}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(persistPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, body, { mode: 0o600 });
    await fs.rename(temporary, persistPath);
    dirty = false;
    return true;
  }

  async function load() {
    if (!persistPath) return { restored: 0 };
    const fs = require('node:fs/promises');
    try {
      const raw = await fs.readFile(persistPath, 'utf8');
      return restore(JSON.parse(raw));
    } catch (error) {
      if (error && error.code !== 'ENOENT') log('warn', 'bot-store load failed:', error.message);
      return { restored: 0 };
    }
  }

  function setSelfUid(uid) {
    selfUid = uid ? String(uid) : null;
    dirty = true;
  }

  return {
    frameRecords,
    ingest,
    get,
    bySeq,
    recent,
    gaps,
    summary,
    snapshot,
    restore,
    flush,
    load,
    setSelfUid,
    get selfUid() {
      return selfUid;
    },
    get size() {
      return messages.size;
    },
  };
}

module.exports = { createBotStore, compareNumeric, STORE_VERSION, DEFAULT_CAPACITY };
