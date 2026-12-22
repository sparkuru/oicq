'use strict';
// Harness for runtime/bot-store.js — dedup, ordering, gaps, persistence (T3.2).
//
//   node tests/bot_store_test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createBotStore, compareNumeric } = require(path.join(__dirname, '..', 'runtime', 'bot-store.js'));
const { ARK_SUMMARY_CHARS } = require(path.join(__dirname, '..', 'runtime', 'message.js'));
const samples = require(path.join(__dirname, 'message_fixtures.js'));

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

function record(index, peer, seqOverride) {
  const seq = String(seqOverride === undefined ? 1000 + index : seqOverride);
  return {
    msgId: `7000000000001${String(index).padStart(6, '0')}`,
    msgSeq: seq,
    chatType: 2,
    sendType: index % 2 === 0 ? 1 : 2,
    peerUid: peer,
    senderUid: index % 2 === 0 ? 'u_SELF' : 'u_OTHER',
    senderUin: index % 2 === 0 ? '10001' : '10002',
    msgTime: String(1796282000 + index),
    elements: [{ elementType: 1, textElement: { content: `m${index}`, atType: 0 } }],
  };
}

// A self group send plus the server snapshot/reply pair that quotes it.
function groupQuote(sent, snapshotOverrides = {}) {
  const snapshot = { ...sent, msgId: '8000000000000000001', ...snapshotOverrides };
  const reply = {
    senderUidStr: sent.senderUid,
    replayMsgId: '0',
    sourceMsgIdInRecords: snapshot.msgId,
    replayMsgSeq: snapshot.msgSeq,
    replyMsgTime: snapshot.msgTime,
  };
  const incoming = {
    ...record(5, snapshot.peerUid || sent.peerUid),
    records: [snapshot],
    elements: [{ elementType: 7, replyElement: reply }],
  };
  return { snapshot, incoming };
}

function roundTrip(store) {
  const doc = JSON.parse(JSON.stringify(store.snapshot()));
  const clone = createBotStore();
  const result = clone.restore(doc);
  return { doc, clone, result };
}

// A private image from the peer, and the Linux-client reply that quotes it
// with an empty replayMsgId but a matching seq, sender and time.
function privateImage(index, peer, overrides = {}) {
  return {
    ...record(index, peer),
    chatType: 1,
    senderUid: peer,
    senderUin: '20002',
    elements: [{ elementType: 2, picElement: { fileUuid: 'pic-uuid', fileName: 'a.png', fileSize: '123' } }],
    ...overrides,
  };
}

function privateQuote(original, replyOverrides = {}, index = 9) {
  const reply = {
    replayMsgId: '0',
    replayMsgSeq: original.msgSeq,
    senderUidStr: original.senderUid,
    replyMsgTime: original.msgTime,
    ...replyOverrides,
  };
  const incoming = {
    ...record(index, original.peerUid),
    chatType: 1,
    senderUid: original.senderUid,
    elements: [{ elementType: 7, replyElement: reply }],
  };
  return { reply, incoming };
}

function resolvePrivate(options = {}) {
  const store = createBotStore(options.store || {});
  const original = options.original || privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  if (options.cache !== false) store.ingest([original], 'recv');
  const { incoming } = privateQuote(original, options.reply || {}, options.index || 9);
  if (options.incoming) Object.assign(incoming, options.incoming);
  store.ingest([incoming], 'recv');
  const stored = store.get(incoming.msgId);
  return stored ? stored.elems[0].sourceMsgId : null;
}

check('numeric compare is digit-safe beyond Number range', () => {
  assert.strictEqual(compareNumeric('9', '10'), -1);
  assert.strictEqual(compareNumeric('10', '9'), 1);
  assert.strictEqual(compareNumeric('9007199254740993', '9007199254740992'), 1);
  assert.strictEqual(compareNumeric('61331', '61331'), 0);
});

check('500 records fed twice: 500 added, 500 duplicates, no double events', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const batch = Array.from({ length: 500 }, (_, i) => record(i, '200001'));
  const first = store.ingest(batch, 'recv');
  assert.strictEqual(first.added.length, 500);
  assert.strictEqual(first.duplicates, 0);
  const second = store.ingest(batch, 'aio');
  assert.strictEqual(second.added.length, 0, 'second pass must emit nothing');
  assert.strictEqual(second.duplicates, 500);
  assert.strictEqual(store.size, 500);
  assert.strictEqual(store.summary().stats.added, 500);
});

check('self messages are flagged by senderUid, not sendType', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const batch = [record(0, '200001'), record(1, '200001'), record(2, '200001')];
  // record(1) has sendType 2 but senderUid u_OTHER; record(2) sendType 1 self.
  const result = store.ingest(batch, 'recv');
  assert.deepStrictEqual(result.self, [batch[0].msgId, batch[2].msgId]);
  assert.ok(!result.self.includes(batch[1].msgId));
});

check('reordered arrival produces a gap, the late message closes it', () => {
  const store = createBotStore();
  store.ingest([record(0, '200001', 10)], 'recv');
  store.ingest([record(1, '200001', 13)], 'recv');
  assert.deepStrictEqual(store.gaps('200001'), [{ peer: '200001', from: '11', to: '12' }]);
  store.ingest([record(2, '200001', 11)], 'aio');
  assert.deepStrictEqual(store.gaps('200001'), [{ peer: '200001', from: '12', to: '12' }]);
  store.ingest([record(3, '200001', 12)], 'aio');
  assert.deepStrictEqual(store.gaps('200001'), []);
});

check('recent returns newest last, ordered by time then seq', () => {
  const store = createBotStore();
  store.ingest([record(2, '200001'), record(0, '200001'), record(1, '200001')], 'recv');
  const list = store.recent('200001', 3).map((m) => m.msgId);
  assert.deepStrictEqual(list, [record(0, '200001').msgId, record(1, '200001').msgId, record(2, '200001').msgId]);
  assert.strictEqual(store.recent('200001', 2).length, 2);
});

check('bySeq resolves the reply target from the real reply fixture', () => {
  const store = createBotStore();
  // The quoted message the fixture replies to: seq 999 on the same peer.
  const quoted = { ...record(900, '200001', 999), msgTime: '1796280800' };
  store.ingest([quoted], 'recv');
  const [reply] = store.ingest([samples.reply], 'recv').added;
  const stored = store.get(reply);
  const target = store.bySeq(stored.peerUid, '999');
  assert.ok(target, 'bySeq must find the quoted message');
  assert.strictEqual(target.msgId, quoted.msgId);
  // The fixture's own reply element carries only the seq, not an id.
  const segment = stored.elems.find((item) => item.type === 'reply');
  assert.strictEqual(segment.sourceMsgId, null);
});

check('LRU capacity evicts the oldest and unlinks its seq', () => {
  const store = createBotStore({ capacity: 20 });
  const batch = Array.from({ length: 30 }, (_, i) => record(i, '200001'));
  store.ingest(batch, 'recv');
  assert.strictEqual(store.size, 20);
  assert.strictEqual(store.get(batch[0].msgId), null);
  assert.strictEqual(store.get(batch[29].msgId).msgId, batch[29].msgId);
  assert.strictEqual(store.bySeq('200001', '1000'), null, 'evicted seq must not resolve');
  assert.ok(store.bySeq('200001', '1029'));
});

check('re-ingesting after eviction can re-add (no phantom duplicate)', () => {
  const store = createBotStore({ capacity: 20 });
  const batch = Array.from({ length: 30 }, (_, i) => record(i, '200001'));
  store.ingest(batch, 'recv');
  const again = store.ingest([batch[0]], 'aio');
  assert.strictEqual(again.added.length, 1, 'evicted message is new again');
  assert.strictEqual(again.duplicates, 0);
});

check('nested quote snapshots are not new messages but sibling sends still count', () => {
  const store = createBotStore();
  const quote = { ...record(2, '200001'), msgType: 9, records: [record(0, '200001')] };
  const sibling = record(4, '200001');
  const records = store.frameRecords({ payload: [{ msgList: [quote, sibling] }] });
  assert.deepStrictEqual(store.ingest(records, 'onAddSendMsg').added, [quote.msgId, sibling.msgId]);
  assert.strictEqual(store.get(quote.records[0].msgId), null);
});

check('a group quote joins a unique live self send despite provisional seq and snapshot IDs', () => {
  const sent = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  const snapshot = { ...sent, msgId: '8000000000000000001', msgTime: '1796282003', msgSeq: '1003' };
  const reply = { senderUidStr: sent.senderUid, replayMsgId: '0', sourceMsgIdInRecords: snapshot.msgId,
    replayMsgSeq: snapshot.msgSeq, replyMsgTime: snapshot.msgTime };
  function resolve(overrides = {}, extra = [], hints = {}) {
    const store = createBotStore({ selfUid: 'u_SELF' });
    const incoming = { ...record(5, '200001'), records: [{ ...snapshot, ...overrides }],
      elements: [{ elementType: 7, replyElement: { ...reply, ...hints } }] };
    store.ingest([sent, ...extra, incoming], 'recv');
    assert.strictEqual(store.get(snapshot.msgId), null);
    return store.get(incoming.msgId).elems[0].sourceMsgId;
  }
  assert.strictEqual(resolve(), sent.msgId);
  for (const change of [{ peerUid: '200002' }, { senderUid: 'u_OTHER' }, { msgRandom: '1' },
    { clientSeq: '0' }, { msgSeq: '1002' }, { msgTime: '1796282004' }]) {
    assert.strictEqual(resolve(change), null);
  }
  assert.strictEqual(resolve({}, [{ ...sent, msgId: '7000000000000000004', msgSeq: '1004' }]), null);
  assert.strictEqual(resolve({}, [], { replayMsgId: 2 ** 60 }), null);
});

check('a group quote resolves after a real JSON snapshot round-trip', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const sent = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  const { snapshot, incoming } = groupQuote(sent, { msgTime: '1796282003', msgSeq: '1003' });
  store.ingest([sent], 'recv');
  const { doc, clone, result } = roundTrip(store);
  assert.strictEqual(result.restored, 1);
  // raw is still dropped; only the two matching fields are persisted beside it.
  assert.strictEqual(doc.messages[0].message.raw, null);
  assert.deepStrictEqual(doc.messages[0].quote, { msgRandom: '3456789', clientSeq: '123' });
  assert.ok(!('quote' in doc.messages[0].message), 'metadata must not join the message model');
  clone.ingest([incoming], 'recv');
  assert.strictEqual(clone.get(snapshot.msgId), null, 'the snapshot is never imported');
  assert.strictEqual(clone.get(incoming.msgId).elems[0].sourceMsgId, sent.msgId);
  const restored = clone.get(sent.msgId);
  assert.strictEqual(restored.raw, null);
  assert.ok(!('quote' in restored), 'the bridge view stays free of store metadata');
  assert.strictEqual(clone.ingest([sent], 'aio').duplicates, 1, 'the restored id still dedups');
});

check('only own group sends with a known self are persisted as quote targets', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const ownGroup = { ...record(2, '200001'), msgRandom: '100', clientSeq: '1' };
  const ownPrivate = { ...record(0, 'u_PEER'), chatType: 1, msgRandom: '101', clientSeq: '2' };
  const otherGroup = { ...record(1, '200001'), msgRandom: '102', clientSeq: '3' };
  store.ingest([ownGroup, ownPrivate, otherGroup], 'recv');
  const byId = new Map(store.snapshot().messages.map((item) => [item.message.msgId, item]));
  assert.deepStrictEqual(byId.get(ownGroup.msgId).quote, { msgRandom: '100', clientSeq: '1' });
  assert.strictEqual(byId.get(ownPrivate.msgId).quote, undefined);
  assert.strictEqual(byId.get(otherGroup.msgId).quote, undefined);
});

check('an unknown self identity persists no quote target', () => {
  const store = createBotStore();
  const sent = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  store.ingest([sent], 'recv');
  assert.strictEqual(store.snapshot().messages[0].quote, undefined);
  // A hand-written key is ignored on restore while self is unknown.
  const doc = JSON.parse(JSON.stringify(store.snapshot()));
  doc.messages[0].quote = { msgRandom: '3456789', clientSeq: '123' };
  const clone = createBotStore();
  clone.restore(doc);
  clone.setSelfUid('u_SELF');
  const { incoming } = groupQuote(sent, { msgTime: '1796282003', msgSeq: '1003' });
  clone.ingest([incoming], 'recv');
  assert.strictEqual(clone.get(incoming.msgId).elems[0].sourceMsgId, null);
});

check('restore drops quote metadata that is not an own group send', () => {
  const sent = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  const store = createBotStore({ selfUid: 'u_SELF' });
  store.ingest([sent], 'recv');
  const base = JSON.parse(JSON.stringify(store.snapshot()));
  assert.deepStrictEqual(base.messages[0].quote, { msgRandom: '3456789', clientSeq: '123' });
  const changes = [
    (doc) => { doc.messages[0].message.chatType = 1; },
    (doc) => { doc.messages[0].message.senderUid = 'u_OTHER'; },
    (doc) => { doc.selfUid = null; },
  ];
  for (const change of changes) {
    const doc = JSON.parse(JSON.stringify(base));
    change(doc);
    const clone = createBotStore();
    assert.strictEqual(clone.restore(doc).restored, 1);
    assert.strictEqual(clone.snapshot().messages[0].quote, undefined);
  }
});

check('quote matching uses the stored key without re-reading candidate.raw', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const sent = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  store.ingest([sent], 'recv');
  store.get(sent.msgId).raw = null; // only the entry-level key is left
  const { incoming } = groupQuote(sent, { msgTime: '1796282003', msgSeq: '1003' });
  store.ingest([incoming], 'recv');
  assert.strictEqual(store.get(incoming.msgId).elems[0].sourceMsgId, sent.msgId);
});

check('quote matching stays unique after restore', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const first = { ...record(0, '200001'), msgRandom: '555', clientSeq: '9', msgTime: '1796282000' };
  const second = { ...record(2, '200001'), msgRandom: '555', clientSeq: '9', msgTime: '1796282002' };
  store.ingest([first, second], 'recv');
  const { clone } = roundTrip(store);
  const { incoming } = groupQuote(first, { msgId: '8000000000000000002', msgSeq: '1001', msgTime: '1796282001' });
  clone.ingest([incoming], 'recv');
  assert.strictEqual(clone.get(incoming.msgId).elems[0].sourceMsgId, null);
});

check('an old snapshot without quote metadata restores safely but cannot resolve', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const sent = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  const { incoming } = groupQuote(sent, { msgTime: '1796282003', msgSeq: '1003' });
  store.ingest([sent], 'recv');
  const doc = JSON.parse(JSON.stringify(store.snapshot()));
  delete doc.messages[0].quote; // shape written before the key was persisted
  const clone = createBotStore();
  assert.strictEqual(clone.restore(doc).restored, 1);
  assert.strictEqual(clone.get(sent.msgId).msgId, sent.msgId);
  clone.ingest([incoming], 'recv');
  assert.strictEqual(clone.get(incoming.msgId).elems[0].sourceMsgId, null);
  assert.strictEqual(clone.ingest([sent], 'aio').duplicates, 1);
  // A malformed key is ignored, and an unknown document version restores nothing.
  const malformedDoc = JSON.parse(JSON.stringify(doc));
  malformedDoc.messages[0].quote = { msgRandom: '0', clientSeq: '123' };
  const malformed = createBotStore();
  assert.strictEqual(malformed.restore(malformedDoc).restored, 1);
  malformed.ingest([incoming], 'recv');
  assert.strictEqual(malformed.get(incoming.msgId).elems[0].sourceMsgId, null);
  assert.deepStrictEqual(createBotStore().restore({ ...doc, version: 0 }), { restored: 0 });
});

check('a restored self send in another group is not a quote target', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const sent = { ...record(2, '200001'), msgRandom: '777', clientSeq: '12' };
  store.ingest([sent], 'recv');
  const { clone } = roundTrip(store);
  const { incoming } = groupQuote(sent, { peerUid: '200002', msgId: '8000000000000000003', msgTime: '1796282003', msgSeq: '1003' });
  clone.ingest([incoming], 'recv');
  assert.strictEqual(clone.get(incoming.msgId).elems[0].sourceMsgId, null);
});

check('a recalled self send is not a quote target after restore', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const sent = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  const { incoming } = groupQuote(sent, { msgTime: '1796282003', msgSeq: '1003' });
  store.ingest([sent], 'recv');
  const { msgRandom, clientSeq, ...recallBase } = sent;
  store.ingest([{
    ...recallBase,
    msgType: 5,
    elements: [{ elementType: 8, grayTipElement: { subElementType: 1, revokeElement: { operatorUid: 'u_SELF', origMsgSenderUid: 'u_SELF' } } }],
  }], 'recv');
  const { doc, clone } = roundTrip(store);
  assert.strictEqual(clone.get(sent.msgId).msgType, 5);
  // The key survives the recall's raw replacement; the msgType guard rejects it.
  assert.deepStrictEqual(doc.messages[0].quote, { msgRandom: '3456789', clientSeq: '123' });
  clone.ingest([incoming], 'recv');
  assert.strictEqual(clone.get(incoming.msgId).elems[0].sourceMsgId, null);
});

check('a private reply backfills an empty replayMsgId from the unique cached original', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const image = privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  store.ingest([image], 'recv');
  const { incoming } = privateQuote(image);
  assert.deepStrictEqual(store.ingest([incoming], 'recv').added, [incoming.msgId]);
  const segment = store.get(incoming.msgId).elems[0];
  assert.strictEqual(segment.sourceMsgId, image.msgId);
  assert.strictEqual(segment.sourceSeq, '321');
  assert.strictEqual(segment.sourceSenderUid, 'u_PEER');
});

check('private backfill still resolves after a snapshot round-trip', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const image = privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  store.ingest([image], 'recv');
  const { clone } = roundTrip(store);
  const { incoming } = privateQuote(image);
  clone.ingest([incoming], 'recv');
  assert.strictEqual(clone.get(incoming.msgId).elems[0].sourceMsgId, image.msgId);
  // The resolved ID is part of the persisted model and survives another trip.
  assert.strictEqual(roundTrip(clone).clone.get(incoming.msgId).elems[0].sourceMsgId, image.msgId);
});

check('private backfill accepts only exact seq, sender and time', () => {
  const image = privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  assert.strictEqual(resolvePrivate({ original: image }), image.msgId);
  for (const reply of [
    { replayMsgId: undefined },
    { replayMsgSeq: '0' },
    { replayMsgSeq: '322' },
    { replayMsgSeq: undefined },
    { senderUidStr: 'u_OTHER' },
    { senderUidStr: undefined },
    { replyMsgTime: '1796282101' },
    { replyMsgTime: '0' },
    { replyMsgTime: undefined },
  ]) {
    assert.strictEqual(resolvePrivate({ original: image, reply }), null, JSON.stringify(reply));
  }
});

check('private backfill rejects cross-conversation and wrong-chat originals', () => {
  const image = privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  assert.strictEqual(resolvePrivate({ original: image, incoming: { peerUid: 'u_OTHER' } }), null);
  const groupOriginal = { ...record(4, 'u_PEER'), chatType: 2, senderUid: 'u_PEER', msgSeq: '321', msgTime: '1796282100' };
  assert.strictEqual(resolvePrivate({ original: groupOriginal }), null);
});

check('a group reply without a server snapshot is still not backfilled', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  const group = { ...record(2, '200001'), msgRandom: '3456789', clientSeq: '123' };
  store.ingest([group], 'recv');
  const incoming = {
    ...record(5, '200001'),
    elements: [{ elementType: 7, replyElement: {
      replayMsgId: '0', replayMsgSeq: group.msgSeq, senderUidStr: group.senderUid, replyMsgTime: group.msgTime,
    } }],
  };
  store.ingest([incoming], 'recv');
  assert.strictEqual(store.get(incoming.msgId).elems[0].sourceMsgId, null);
});

check('private backfill refuses recalled, ambiguous and uncached originals', () => {
  const recalled = privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  const store = createBotStore();
  store.ingest([recalled], 'recv');
  store.ingest([{
    ...recalled,
    msgType: 5,
    elements: [{ elementType: 8, grayTipElement: { subElementType: 1, revokeElement: { operatorUid: 'u_PEER', origMsgSenderUid: 'u_PEER' } } }],
  }], 'recv');
  const { incoming } = privateQuote(recalled);
  store.ingest([incoming], 'recv');
  assert.strictEqual(store.get(incoming.msgId).elems[0].sourceMsgId, null);

  const first = privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  const second = privateImage(6, 'u_PEER', { msgSeq: '321', msgTime: '1796282200' });
  const ambiguous = createBotStore();
  ambiguous.ingest([first, second], 'recv');
  const { incoming: ambiguousReply } = privateQuote(first);
  ambiguous.ingest([ambiguousReply], 'recv');
  assert.strictEqual(ambiguous.get(ambiguousReply.msgId).elems[0].sourceMsgId, null);

  assert.strictEqual(resolvePrivate({ cache: false }), null);
});

check('a private reply keeps a valid direct replayMsgId', () => {
  const store = createBotStore();
  const image = privateImage(4, 'u_PEER', { msgSeq: '321', msgTime: '1796282100' });
  store.ingest([image], 'recv');
  const direct = '7000000000001999999';
  const { incoming } = privateQuote(image, { replayMsgId: direct });
  store.ingest([incoming], 'recv');
  assert.strictEqual(store.get(incoming.msgId).elems[0].sourceMsgId, direct);
  // An unsafe numeric ID is cleared, never rounded into a guess.
  const unsafe = privateQuote(image, { replayMsgId: 2 ** 60 }, 10);
  store.ingest([unsafe.incoming], 'recv');
  assert.strictEqual(store.get(unsafe.incoming.msgId).elems[0].sourceMsgId, null);
});

check('an unsafe numeric quoted ID never becomes a rounded reply target', () => {
  const store = createBotStore();
  const item = record(1, '200001');
  item.elements = [{ elementType: 7, replyElement: { replayMsgId: 2 ** 60 } }];
  store.ingest([item], 'recv');
  assert.strictEqual(store.get(item.msgId).elems[0].sourceMsgId, null);
});

check('provisional sequence zero, sender changes and unsafe IDs cannot alias sends', () => {
  const store = createBotStore();
  const a = record(1, '200001', 0);
  const b = { ...a, msgId: '8000000000000000001' };
  const c = { ...a, msgId: '8000000000000000002', msgSeq: '7' };
  const d = { ...c, msgId: '8000000000000000003', senderUid: 'u_B' };
  const result = store.ingest([a, b, c, d, { ...a, msgId: '0' }, { ...a, msgId: 2 ** 60 }], 'recv');
  assert.deepStrictEqual(result.added, [a.msgId, b.msgId, c.msgId, d.msgId]);
});

check('same message under a new id becomes an alias, not a second event', () => {
  const store = createBotStore();
  const first = record(0, '200001', 42);
  const sameMessage = { ...first, msgId: '7000000000001999999' };
  store.ingest([first], 'recv');
  const result = store.ingest([sameMessage], 'recv');
  assert.strictEqual(result.added.length, 0);
  assert.strictEqual(result.aliases, 1);
  assert.strictEqual(store.size, 1);
  // Both ids resolve to the one stored message.
  assert.strictEqual(store.get(sameMessage.msgId).msgId, first.msgId);
  assert.strictEqual(store.bySeq('200001', '42').msgId, first.msgId);
});

check('reused seq with a different msgTime stays a distinct message', () => {
  const store = createBotStore();
  const first = record(0, '200001', 42);
  const later = { ...record(1, '200001', 42), msgTime: '1796282999' };
  store.ingest([first], 'recv');
  const result = store.ingest([later], 'recv');
  assert.strictEqual(result.added.length, 1);
  assert.strictEqual(store.summary().stats.conflicts, 1);
  // Newest time wins for a bare seq lookup; a time hint picks the older one.
  assert.strictEqual(store.bySeq('200001', '42').msgId, later.msgId);
  assert.strictEqual(store.bySeq('200001', '42', first.msgTime).msgId, first.msgId);
});

check('reconnect replay of 100 contiguous records: no duplicate, no new gap', () => {
  const store = createBotStore();
  const window = Array.from({ length: 100 }, (_, i) => record(i, '200001', 200000 + i));
  assert.strictEqual(store.ingest(window, 'recv').added.length, 100);
  assert.deepStrictEqual(store.gaps('200001'), []);
  // The client re-reads the same window after a reconnect.
  const replay = store.ingest(window, 'aio');
  assert.strictEqual(replay.added.length, 0);
  assert.strictEqual(replay.duplicates, 100);
  assert.deepStrictEqual(store.gaps('200001'), []);
  assert.strictEqual(store.recent('200001', 100).length, 100);
});

check('snapshot/restore keeps messages, peers and gaps; re-ingest is a no-op', () => {
  const store = createBotStore({ selfUid: 'u_SELF' });
  store.ingest([record(0, '200001', 10), record(1, '200001', 12)], 'recv');
  const doc = JSON.parse(JSON.stringify(store.snapshot()));
  const clone = createBotStore();
  const restored = clone.restore(doc);
  assert.strictEqual(restored.restored, 2);
  assert.strictEqual(clone.size, 2);
  assert.strictEqual(clone.selfUid, 'u_SELF');
  assert.deepStrictEqual(clone.gaps('200001'), [{ peer: '200001', from: '11', to: '11' }]);
  const again = clone.ingest([record(0, '200001', 10)], 'recv');
  assert.strictEqual(again.added.length, 0);
  assert.strictEqual(again.duplicates, 1);
});

check('ark jsonData survives a persistence round-trip byte-for-byte', () => {
  const store = createBotStore();
  const original = samples.ark.elements[0].arkElement.bytesData;
  store.ingest([samples.ark], 'recv');
  assert.strictEqual(store.get(samples.ark.msgId).elems[0].jsonData, original);
  const { doc, clone } = roundTrip(store);
  assert.strictEqual(doc.messages[0].message.raw, null);
  assert.strictEqual(doc.messages[0].message.elems[0].jsonData, original);
  const restored = clone.get(samples.ark.msgId);
  assert.strictEqual(restored.elems[0].jsonData, original);
  assert.strictEqual(restored.elems[0].app, 'com.tencent.miniapp_01');
  assert.strictEqual(restored.elems[0].title, '示例标题');
});

check('an oversized card keeps no summary and its original bytes are not persisted', () => {
  const store = createBotStore();
  const head = '{"app":"x","meta":{"detail_1":{"title":"t"}},"pad":"';
  const oversized = `${head}${'a'.repeat(65536)}"}`;
  const record = {
    msgId: '7000000000000000999',
    chatType: 1,
    peerUid: 'u_PEER',
    senderUid: 'u_SENDER',
    msgTime: '1796282000',
    elements: [{ elementType: 10, arkElement: { bytesData: oversized } }],
  };
  store.ingest([record], 'recv');
  const element = store.get(record.msgId).elems[0];
  assert.strictEqual(element.jsonData, undefined);
  // Not even the summary is kept: it would duplicate data the budget refused.
  assert.strictEqual(element.app, null);
  assert.strictEqual(element.title, null);
  assert.strictEqual(element.prompt, null);
  assert.strictEqual(element.desc, null);
  assert.ok(!JSON.stringify(store.snapshot()).includes(oversized),
    'the oversized original must not reach disk');
});

check('a 70 kB prompt does not bypass the persistence budget', () => {
  const store = createBotStore();
  const source = JSON.stringify({ app: 'qa', prompt: 'a'.repeat(70000) });
  const record = {
    msgId: '7000000000000000998',
    chatType: 1,
    peerUid: 'u_PEER',
    senderUid: 'u_SENDER',
    msgTime: '1796282001',
    elements: [{ elementType: 10, arkElement: { bytesData: source } }],
  };
  store.ingest([record], 'recv');
  const element = store.get(record.msgId).elems[0];
  assert.strictEqual(element.jsonData, undefined);
  assert.strictEqual(element.app, null);
  assert.strictEqual(element.prompt, null);
  const persisted = JSON.stringify(store.snapshot());
  assert.ok(!persisted.includes('a'.repeat(70000)), 'the oversized prompt is not persisted');
  assert.ok(!persisted.includes('"app":"qa"'), 'its summary is not persisted either');
});

check('a valid card persists exact jsonData and only a capped summary', () => {
  const store = createBotStore();
  const source = JSON.stringify({
    app: 'a'.repeat(1000),
    prompt: 'p'.repeat(1000),
    meta: { detail_1: { title: 't'.repeat(1000), desc: 'd'.repeat(1000) } },
  });
  const record = {
    msgId: '7000000000000000997',
    chatType: 1,
    peerUid: 'u_PEER',
    senderUid: 'u_SENDER',
    msgTime: '1796282002',
    elements: [{ elementType: 10, arkElement: { bytesData: source } }],
  };
  store.ingest([record], 'recv');
  const element = store.get(record.msgId).elems[0];
  assert.strictEqual(element.jsonData, source);
  for (const field of ['app', 'prompt', 'title', 'desc']) {
    assert.strictEqual(element[field].length, ARK_SUMMARY_CHARS, field);
  }
  const restored = roundTrip(store).clone.get(record.msgId);
  assert.strictEqual(restored.elems[0].jsonData, source);
  assert.strictEqual(restored.elems[0].prompt.length, ARK_SUMMARY_CHARS);
});

check('a multi-card message persists only the cards inside the budget', () => {
  const store = createBotStore();
  const cards = Array.from({ length: 5 },
    (_, index) => `{"app":"card${index}","pad":"${String(index).repeat(60 * 1024)}"}`);
  const record = {
    msgId: '7000000000000000996',
    chatType: 1,
    peerUid: 'u_PEER',
    senderUid: 'u_SENDER',
    msgTime: '1796282003',
    elements: cards.map((bytesData) => ({ elementType: 10, arkElement: { bytesData } })),
  };
  store.ingest([record], 'recv');
  const { doc } = roundTrip(store);
  const elems = doc.messages[0].message.elems;
  assert.deepStrictEqual(elems.slice(0, 4).map((element) => element.jsonData), cards.slice(0, 4));
  assert.strictEqual(elems[4].jsonData, undefined);
  assert.strictEqual(elems[4].app, null);
  assert.strictEqual(elems[4].prompt, null);
  assert.ok(!JSON.stringify(doc).includes(cards[4]), 'the over-budget card is not persisted');
});

(async () => {
  await checkAsync('flush writes 0600 and load restores it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-store-'));
    const file = path.join(dir, 'bot-store.json');
    const store = createBotStore({ persistPath: file });
    store.ingest([record(0, '200001'), record(1, '200001')], 'recv');
    assert.strictEqual(await store.flush(), true);
    const mode = fs.statSync(file).mode & 0o777;
    assert.strictEqual(mode, 0o600, `store file mode ${mode.toString(8)}`);
    const reopened = createBotStore({ persistPath: file });
    const loaded = await reopened.load();
    assert.strictEqual(loaded.restored, 2);
    assert.strictEqual(reopened.recent('200001', 5).length, 2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await checkAsync('persistence drops message.raw and element.raw', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-store-'));
    const file = path.join(dir, 'bot-store.json');
    const store = createBotStore({ persistPath: file });
    // A real msgList item is ~4 KB of nested nulls; ten of them are enough to
    // show the difference without building a fake multi-megabyte fixture.
    const fat = record(0, '200002');
    fat.raw = { pads: Array.from({ length: 400 }, () => ({ a: null, b: null, c: null })) };
    fat.elems = [{ type: 'text', text: 'hi', raw: { pads: Array.from({ length: 200 }, () => null) } }];
    store.ingest([fat], 'recv');
    const inline = JSON.stringify(store.snapshot().messages[0].message).length;
    assert.ok(inline < 500, `snapshot keeps raw (${inline} bytes)`);
    assert.strictEqual(await store.flush(), true);
    const bytes = fs.statSync(file).size;
    assert.ok(bytes < 2000, `store file grew to ${bytes} bytes`);
    const reopened = createBotStore({ persistPath: file });
    assert.strictEqual((await reopened.load()).restored, 1);
    const back = reopened.get(fat.msgId);
    assert.strictEqual(back.raw, null, 'raw is null after a disk round-trip');
    assert.strictEqual(back.elems[0].raw, undefined, 'element raw is not persisted');
    assert.strictEqual(back.elems[0].text, 'hi', 'the normalised element survives');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const line of checks) console.log(line);
  console.log(`store: ${checks.filter((l) => l.startsWith('ok')).length}/${checks.length} ok`);
})();
