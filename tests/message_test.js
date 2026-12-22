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
  ARK_JSON_MAX_BYTES,
  ARK_JSON_TOTAL_BYTES,
  ARK_SUMMARY_CHARS,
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

check('multi forward never trusts a forwardId carried by the raw element', () => {
  const message = normalizeMessage({
    msgId: '1',
    chatType: 1,
    peerUid: 'u_PEER',
    senderUid: 'u_SENDER',
    elements: [{
      elementType: 16,
      multiForwardMsgElement: {
        xmlContent: '<msg serviceID="35" brief="[聊天记录]"/>',
        resId: 'r',
        fileName: 'f',
        records: [],
        forwardId: `ofwd_${'f'.repeat(32)}`,
      },
    }],
  });
  assert.strictEqual(message.elems[0].type, 'multiForward');
  assert.strictEqual(message.elems[0].resId, 'r');
  assert.strictEqual(message.elems[0].fileName, 'f');
  assert.strictEqual(message.elems[0].forwardId, undefined);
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

function arkElement(bytesData) {
  return normalizeMessage({
    msgId: '1',
    elements: [{ elementType: 10, arkElement: bytesData === undefined ? {} : { bytesData } }],
  }).elems[0];
}

// A valid JSON object of exactly `total` UTF-8 bytes (ASCII padding).
function paddedJson(total, extra = '') {
  const head = `{"app":"x",${extra}"pad":"`;
  const tail = '"}';
  return head + 'a'.repeat(total - Buffer.byteLength(head + tail)) + tail;
}

check('ark preserves the original JSON string byte-for-byte', () => {
  const source = '{ "app" : "com.tencent.miniapp_01", "meta": {"detail_1": '
    + '{"title": "示例", "desc": "a,b&c [d] \\"e\\" 😀"}}, "config": {"n": 9007199254740993, "z": 1, "a": 2} }';
  const element = arkElement(source);
  assert.strictEqual(element.jsonData, source);
  assert.strictEqual(element.app, 'com.tencent.miniapp_01');
  assert.strictEqual(element.title, '示例');
  assert.strictEqual(element.desc, 'a,b&c [d] "e" 😀');
  // A re-parse/re-serialise would have rounded the integer and reordered keys.
  assert.ok(element.jsonData.includes('9007199254740993'));
  assert.ok(element.jsonData.indexOf('"z"') < element.jsonData.indexOf('"a"'));
});

check('mini-program link card keeps its link only as data', () => {
  const source = '{"app":"com.tencent.miniapp_01","prompt":"[QQ小程序]示例","meta":{"detail_1":'
    + '{"title":"示例标题","desc":"示例描述","url":"https://example.invalid/a?b=1&c=[2],3",'
    + '"qqdocurl":"https://example.invalid/doc"}}}';
  const element = arkElement(source);
  assert.strictEqual(element.jsonData, source);
  assert.strictEqual(element.prompt, '[QQ小程序]示例');
  assert.strictEqual(element.title, '示例标题');
  assert.strictEqual(element.desc, '示例描述');
});

check('malformed, array, null and scalar bytesData never become jsonData', () => {
  for (const source of ['', '{', 'not json', '[]', '[{"app":"x"}]', 'null', '"text"', '42', 'true']) {
    const element = arkElement(source);
    assert.strictEqual(element.type, 'ark');
    assert.strictEqual(element.jsonData, undefined, JSON.stringify(source));
  }
  assert.strictEqual(arkElement(undefined).jsonData, undefined, 'no bytesData');
});

check('jsonData is derived from bytesData, never copied from the raw element', () => {
  const element = normalizeMessage({
    msgId: '1',
    elements: [{ elementType: 10, arkElement: { bytesData: '{"app":"x"}', jsonData: '{"injected":true}' } }],
  }).elems[0];
  assert.strictEqual(element.jsonData, '{"app":"x"}');
});

check('the card cap is UTF-8 bytes: exactly 65536 fits, one more is not parsed', () => {
  const at = paddedJson(ARK_JSON_MAX_BYTES);
  assert.strictEqual(Buffer.byteLength(at), ARK_JSON_MAX_BYTES);
  assert.strictEqual(arkElement(at).jsonData, at);
  const over = arkElement(paddedJson(ARK_JSON_MAX_BYTES + 1));
  assert.strictEqual(over.jsonData, undefined);
  assert.strictEqual(over.app, null, 'an oversized card keeps no summary');
  assert.strictEqual(over.prompt, null);
  assert.strictEqual(over.title, null);
  assert.strictEqual(over.desc, null);
  // Only the card fields are cleared; the element itself is still an ark.
  assert.strictEqual(over.type, 'ark');
  assert.strictEqual(over.elementType, 10);
  assert.strictEqual(over.hidden, false);
  // A short string of Chinese characters can still exceed the byte cap.
  const chinese = `{"app":"中${'文'.repeat(21845)}"}`;
  assert.ok(chinese.length < ARK_JSON_MAX_BYTES);
  assert.ok(Buffer.byteLength(chinese) > ARK_JSON_MAX_BYTES);
  assert.strictEqual(arkElement(chinese).jsonData, undefined);
  assert.strictEqual(arkElement(chinese).app, null);
});

check('an oversized prompt cannot bypass the summary budget', () => {
  const source = JSON.stringify({ app: 'qa', prompt: 'a'.repeat(70000) });
  const element = arkElement(source);
  assert.strictEqual(element.jsonData, undefined);
  assert.strictEqual(element.app, null);
  assert.strictEqual(element.prompt, null);
  assert.strictEqual(element.title, null);
  assert.strictEqual(element.desc, null);
});

check('summary fields are capped by code point, never splitting a surrogate pair', () => {
  const source = JSON.stringify({
    app: 'a'.repeat(1000),
    prompt: 'p'.repeat(1000),
    meta: { detail_1: { title: 't'.repeat(1000), desc: 'd'.repeat(1000) } },
  });
  const element = arkElement(source);
  assert.strictEqual(element.jsonData, source, 'the original is still complete');
  for (const field of ['app', 'prompt', 'title', 'desc']) {
    assert.strictEqual(element[field].length, ARK_SUMMARY_CHARS, field);
  }
  // A pair that starts one code point before the cap is kept whole.
  const kept = arkElement(JSON.stringify({ prompt: `${'a'.repeat(ARK_SUMMARY_CHARS - 1)}😀tail` }));
  assert.ok(kept.prompt.endsWith('😀'));
  assert.strictEqual([...kept.prompt].length, ARK_SUMMARY_CHARS);
  assert.ok(!/[\uD800-\uDBFF]$/.test(kept.prompt), 'no lone high surrogate');
  // A pair that would cross the cap is dropped whole, not cut in half.
  const cut = arkElement(JSON.stringify({ prompt: `${'a'.repeat(ARK_SUMMARY_CHARS)}😀tail` }));
  assert.strictEqual(cut.prompt, 'a'.repeat(ARK_SUMMARY_CHARS));
  assert.ok(!/[\uD800-\uDBFF]$/.test(cut.prompt), 'no lone high surrogate');
});

check('a message keeps whole cards only up to the cumulative budget', () => {
  const card = paddedJson(60 * 1024);
  const message = normalizeMessage({
    msgId: '1',
    elements: Array.from({ length: 5 }, () => ({ elementType: 10, arkElement: { bytesData: card } })),
  });
  const kept = message.elems.filter((element) => typeof element.jsonData === 'string');
  assert.strictEqual(kept.length, 4);
  assert.ok(kept.reduce((sum, element) => sum + Buffer.byteLength(element.jsonData), 0)
    <= ARK_JSON_TOTAL_BYTES);
  assert.strictEqual(kept[0].app, 'x', 'cards inside the budget keep their summary');
  assert.strictEqual(message.elems[4].jsonData, undefined);
  for (const field of ['app', 'prompt', 'title', 'desc']) {
    assert.strictEqual(message.elems[4][field], null, `over-budget ${field}`);
  }
  assert.strictEqual(message.elems[4].type, 'ark');
});

check('ptt duration comes from duration seconds, normalised to a non-negative integer', () => {
  const audio = (ptt) => normalizeMessage({
    msgId: '1',
    elements: [{ elementType: 4, pttElement: ptt }],
  }).elems[0];
  const real = audio({
    filePath: '/private/qq/nt_data/Ptt/voice.amr',
    fileSize: '123',
    md5HexStr: 'a'.repeat(32),
    duration: 4,
    fileUuid: 'uuid-ptt',
    fileTime: 99,
  });
  assert.strictEqual(real.type, 'audio');
  assert.strictEqual(real.duration, 4, 'ptt duration wins over fileTime');
  assert.strictEqual(real.size, 123);
  assert.strictEqual(real.fileId, 'uuid-ptt');
  assert.strictEqual(real.md5, 'a'.repeat(32));
  assert.strictEqual(audio({ duration: '7' }).duration, 7);
  assert.strictEqual(audio({ duration: -2 }).duration, 0);
  assert.strictEqual(audio({ duration: 2.9 }).duration, 2);
  assert.strictEqual(audio({ fileTime: 12 }).duration, 12, 'other media still use fileTime');
  assert.strictEqual(audio({}).duration, null);
});

check('marketFace, face, video, file, markdown, inlineKeyboard map to their kinds', () => {  const kind = (record, index = 0) => normalizeMessage(record).elems[index];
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

check('file identity uses the whole-file digest, never the 10 MB digest', () => {
  const element = normalizeMessage({
    msgId: '1',
    elements: [{
      elementType: 3,
      fileElement: {
        fileName: 'a.bin', fileSize: '7', fileMd5: 'a'.repeat(32), file10MMd5: 'b'.repeat(32),
      },
    }],
  }).elems[0];
  assert.strictEqual(element.md5, 'a'.repeat(32));
  assert.strictEqual(element.size, 7);
  const partial = normalizeMessage({
    msgId: '2',
    elements: [{ elementType: 3, fileElement: { fileName: 'a.bin', file10MMd5: 'b'.repeat(32) } }],
  }).elems[0];
  assert.strictEqual(partial.md5, null);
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
