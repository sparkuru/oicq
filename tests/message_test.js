'use strict';
// Harness for runtime/message.js — QQNT record → normalised Message (T3.1).
//
//   node tests/message_test.js
//
// The samples come from tests/message_fixtures.js, which is derived from real
// capture (see its header). Nothing here writes an element shape by hand: the
// previous version of this file invented `{elementType: 8, textElement: …}` and
// stayed green while production mapped a system gray tip to an @ mention.

const assert = require('assert');
const path = require('path');

const {
  ELEMENT_KIND,
  HIDDEN_KINDS,
  normalizeMessage,
  normalizeMessages,
  plainText,
  recordsFrom,
  visibleElems,
} = require(path.join(__dirname, '..', 'runtime', 'message.js'));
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

// elementType → kind, as counted over real top-level elements (4924 in the
// local + lab corpus; the ElementKind table itself came from a 5896 census).
const CENSUS = {
  1: 'text',
  2: 'image',
  3: 'file',
  4: 'audio',
  5: 'video',
  6: 'face',
  7: 'reply',
  8: 'grayTip',
  10: 'ark',
  11: 'marketFace',
  14: 'markdown',
  16: 'multiForward',
  17: 'inlineKeyboard',
};

check('ELEMENT_KIND matches the real element census', () => {
  assert.deepStrictEqual({ ...ELEMENT_KIND }, CENSUS);
  assert.strictEqual(ELEMENT_KIND[21], undefined, '21 was never observed; do not invent it');
  assert.deepStrictEqual([...HIDDEN_KINDS], ['grayTip']);
});

check('private text message keeps identity and text', () => {
  const message = normalizeMessage(samples.privateText);
  assert.strictEqual(message.msgId, '7000000000000000101');
  assert.strictEqual(message.chatType, 1);
  assert.strictEqual(message.peerUid, 'u_PEER');
  assert.strictEqual(message.senderUid, 'u_SENDER');
  assert.strictEqual(message.time, 1796282000);
  assert.strictEqual(message.seq, '165523');
  assert.strictEqual(message.sendType, 2);
  assert.strictEqual(message.text, '你好，这是一条文本');
  assert.deepStrictEqual(message.elems.map((item) => item.type), ['text']);
});

check('group text message maps peer and sender', () => {
  const message = normalizeMessage(samples.groupText);
  assert.strictEqual(message.chatType, 2);
  assert.strictEqual(message.peerUid, '200001');
  assert.strictEqual(message.elems[0].type, 'text');
  assert.strictEqual(message.text, '你好，这是一条文本');
});

check('@ is a textElement flag, not an elementType', () => {
  const message = normalizeMessage(samples.groupAt);
  const [at, text] = message.elems;
  assert.deepStrictEqual(message.elems.map((item) => item.type), ['at', 'text']);
  assert.strictEqual(at.elementType, 1);
  assert.strictEqual(at.uid, 'u_TARGET');
  assert.strictEqual(at.uin, '10002');
  assert.strictEqual(at.name, '昵称');
  assert.strictEqual(at.text, '@昵称');
  assert.strictEqual(at.atType, 2);
  // The plain text that follows the mention is untouched.
  assert.strictEqual(text.text, ' 上班好忙啊');
  assert.strictEqual(message.text, ' 上班好忙啊');
  assert.strictEqual(message.plain, '@昵称 上班好忙啊');
  assert.strictEqual(message.elems.length, 2);
});

check('gray tip is hidden and never a transport segment', () => {
  const message = normalizeMessage(samples.grayTip);
  assert.strictEqual(message.elems[0].type, 'grayTip');
  assert.strictEqual(message.elems[0].hidden, true);
  assert.strictEqual(message.elems[0].subType, 1);
  assert.deepStrictEqual(message.elems[0].revoke, { operatorUid: 'u_SENDER', origMsgSenderUid: 'u_SENDER' });
  assert.deepStrictEqual(visibleElems(message), []);
  assert.strictEqual(message.text, '');
  assert.strictEqual(message.plain, '');
});

check('image keeps file identity and size', () => {
  const message = normalizeMessage(samples.groupImage);
  const [image] = message.elems;
  assert.strictEqual(image.type, 'image');
  assert.strictEqual(image.fileId, 'uuid-pic');
  assert.strictEqual(image.fileName, 'a.jpg');
  assert.strictEqual(image.size, 4096);
  assert.strictEqual(image.width, 640);
  assert.strictEqual(image.height, 480);
  assert.strictEqual(image.hidden, false);
});

check('reply exposes the quoted source', () => {
  const message = normalizeMessage(samples.reply);
  const [reply, text] = message.elems;
  assert.strictEqual(reply.type, 'reply');
  // Real traffic always sends replayMsgId "0": only the seq is usable.
  assert.strictEqual(reply.sourceMsgId, null);
  assert.strictEqual(reply.sourceSeq, '999');
  assert.strictEqual(reply.sourceSenderUid, 'u_SOURCE');
  assert.strictEqual(reply.sourceText, '被引用的消息');
  assert.strictEqual(text.type, 'text');
  assert.strictEqual(message.plain, '[reply]回复的内容');
});

check('multi forward carries brief, count and ids', () => {
  const message = normalizeMessage(samples.multiForward);
  const [forward] = message.elems;
  assert.strictEqual(forward.type, 'multiForward');
  assert.strictEqual(forward.title, '[聊天记录]');
  assert.strictEqual(forward.count, 3);
  assert.strictEqual(forward.fileName, 'forward-1');
  assert.strictEqual(forward.resId, 'res-1');
});

check('ark parses bytesData into app/title/desc', () => {
  const message = normalizeMessage(samples.ark);
  const [ark] = message.elems;
  assert.strictEqual(ark.type, 'ark');
  assert.strictEqual(ark.app, 'com.tencent.miniapp_01');
  assert.strictEqual(ark.prompt, '[QQ小程序]示例');
  assert.strictEqual(ark.title, '示例标题');
  assert.strictEqual(ark.desc, '示例描述');
});

check('marketFace, face, video, file, markdown, inlineKeyboard map to their kinds', () => {
  const kind = (record, index = 0) => normalizeMessage(record).elems[index];
  assert.strictEqual(kind(samples.marketFace).type, 'marketFace');
  assert.strictEqual(kind(samples.marketFace).text, '[好耶]');
  assert.strictEqual(kind(samples.face).type, 'face');
  assert.strictEqual(kind(samples.face).faceId, 265);
  assert.strictEqual(kind(samples.video).type, 'video');
  assert.strictEqual(kind(samples.video).fileName, 'v.mp4');
  assert.strictEqual(kind(samples.video).duration, 12);
  assert.strictEqual(kind(samples.file).type, 'file');
  assert.strictEqual(kind(samples.file).fileId, 'uuid-file');
  assert.strictEqual(kind(samples.markdown).type, 'markdown');
  assert.match(kind(samples.markdown).text, /标题/);
  assert.strictEqual(kind(samples.inlineKeyboard).type, 'inlineKeyboard');
  assert.deepStrictEqual(kind(samples.inlineKeyboard).labels, ['按钮一', '按钮二']);
});

check('every fixture element lands on the census kind', () => {
  for (const [name, record] of Object.entries(samples)) {
    const message = normalizeMessage(record);
    for (const element of message.elems) {
      const expected = CENSUS[element.elementType];
      assert.ok(expected, `${name}: unexpected elementType ${element.elementType}`);
      // elementType 1 is text *or* a mention: atType != 0 overrides the kind.
      const accepted = element.elementType === 1 ? ['text', 'at'] : [expected];
      assert.ok(accepted.includes(element.type),
        `${name}: elementType ${element.elementType} → ${element.type}`);
      assert.strictEqual(element.hidden, expected === 'grayTip', `${name}: hidden flag`);
    }
  }
});

check('unknown element type is preserved, not guessed', () => {
  const message = normalizeMessage({
    msgId: '1',
    chatType: 1,
    elements: [{ elementType: 99, futureElement: { anything: true } }],
  });
  assert.strictEqual(message.elems[0].type, 'unknown');
  assert.strictEqual(message.elems[0].elementType, 99);
  assert.deepStrictEqual(message.elems[0].raw.futureElement, { anything: true });
  assert.deepStrictEqual(visibleElems(message), []);
});

check('missing fields become null instead of throwing', () => {
  const message = normalizeMessage({});
  assert.strictEqual(message.msgId, null);
  assert.strictEqual(message.chatType, null);
  assert.strictEqual(message.peerUid, null);
  assert.strictEqual(message.time, null);
  assert.deepStrictEqual(message.elems, []);
  assert.strictEqual(message.text, '');
  assert.deepStrictEqual(normalizeMessage(null).elems, []);
  assert.deepStrictEqual(normalizeMessage({ elements: [null, 1, 'x'] }).elems.map((e) => e.type), ['unknown', 'unknown', 'unknown']);
});

check('fallback context fills an event record without a peer', () => {
  const message = normalizeMessage(
    { msgId: '2', sendType: 2, elements: [{ elementType: 1, textElement: { content: 'x' } }] },
    { chatType: 2, peerUid: '123456' },
  );
  assert.strictEqual(message.chatType, 2);
  assert.strictEqual(message.peerUid, '123456');
});

check('recordsFrom unwraps msgList / single record / array', () => {
  assert.strictEqual(recordsFrom({ msgList: [1, 2] }).length, 2);
  assert.strictEqual(recordsFrom([1]).length, 1);
  assert.strictEqual(recordsFrom({ msgId: '9', elements: [] }).length, 1);
  assert.deepStrictEqual(recordsFrom({ result: 0 }), []);
  assert.deepStrictEqual(recordsFrom(null), []);
});

check('normalizeMessages handles an empty list', () => {
  assert.deepStrictEqual(normalizeMessages({ result: 0, msgList: [] }), []);
  assert.strictEqual(normalizeMessages({ msgList: [samples.privateText] })[0].text, '你好，这是一条文本');
  assert.strictEqual(plainText([{ type: 'text', text: 'a' }, { type: 'image' }]), 'a[image]');
});

for (const line of checks) console.log(line);
console.log(`message: ${checks.length - checks.filter((l) => l.startsWith('FAIL')).length}/${checks.length} ok`);
