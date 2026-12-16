'use strict';
// Harness for runtime/bot-store.js — dedup, ordering, gaps, persistence (T3.2).
//
//   node tests/bot_store_test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createBotStore, compareNumeric } = require(path.join(__dirname, '..', 'runtime', 'bot-store.js'));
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
