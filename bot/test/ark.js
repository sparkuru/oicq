'use strict';
// Inbound JSON/Ark cards (P19-A): exact passthrough, stable fallback, CQ
// escaping and the outbound refusal. No QQ, no socket.

const assert = require('node:assert/strict');
const path = require('node:path');
const { OneBot } = require('../src/onebot');
const cq = require('../src/cq');
const { createBotStore } = require(path.join(__dirname, '..', '..', 'runtime', 'bot-store.js'));

const BASE = {
  msgId: '7719000000000000001',
  chatType: 2,
  peerUid: '30001',
  senderUid: 'u_PEER',
  senderUin: '10001',
  msgType: 2,
  time: 1796000000,
  seq: '91',
};

const VALID = '{"app":"com.tencent.miniapp_01","prompt":"[QQ小程序]示例",'
  + '"meta":{"detail_1":{"title":"示例标题","desc":"示例描述",'
  + '"url":"https://example.invalid/a?b=1&c=[2],3"}},"config":{"n":9007199254740993,"z":1,"a":2}}';
const OVERSIZED = `{"app":"x","pad":"${'a'.repeat(65536)}"}`;

function setup(overrides = {}) {
  const calls = [];
  const bridge = {
    connected: true,
    on() {},
    emit() {},
    async request(method, params, timeout) {
      calls.push({ method, params, timeout });
      const handler = overrides[method];
      if (handler === undefined) throw Object.assign(new Error('unknown'), { code: 'unknown-method' });
      return typeof handler === 'function' ? handler(params) : handler;
    },
  };
  const bot = new OneBot({ bridge });
  bot.self = { uid: 'u_SELF', user_id: 10000, nickname: '机器人' };
  return { bot, calls };
}

module.exports = async function ark(check) {
  await check('a valid ark card is an exact json segment with escaped CQ', () => {
    const { bot, calls } = setup();
    const event = bot.toOneBotEvents({
      kind: 'message',
      message: {
        ...BASE,
        elems: [{ type: 'ark', jsonData: VALID, app: 'x', prompt: 'p', title: 't', desc: 'd' }],
      },
    })[0];
    assert.deepEqual(event.message, [{ type: 'json', data: { data: VALID } }]);
    assert.equal(event.raw_message, `[CQ:json,data=${cq.escapeText(VALID)}]`);
    assert.deepEqual(cq.toSegments(event.raw_message), [{ type: 'json', data: { data: VALID } }]);
    assert.ok(event.message[0].data.data.includes('9007199254740993'), 'big integers keep their digits');
    assert.equal(calls.length, 0, 'an inbound card is represented, never sent or opened');
  });

  await check('malformed, array, oversized and old summary cards fall back to [ark]', () => {
    const { bot } = setup();
    for (const element of [
      { type: 'ark' },
      { type: 'ark', app: 'x', prompt: 'p', title: 't', desc: 'd' },
      { type: 'ark', jsonData: '{' },
      { type: 'ark', jsonData: '[]' },
      { type: 'ark', jsonData: 'null' },
      { type: 'ark', jsonData: 42 },
      { type: 'ark', jsonData: OVERSIZED },
      { type: 'ark', jsonData: `{"app":"中${'文'.repeat(21845)}"}` },
    ]) {
      const event = bot.toMessageEvent({ ...BASE, elems: [element] });
      assert.deepEqual(event.message, [{ type: 'text', data: { text: '[ark]' } }],
        JSON.stringify(element).slice(0, 80));
      assert.equal(event.raw_message, '&#91;ark&#93;');
    }
    const over = bot.toMessageEvent({ ...BASE, elems: [{ type: 'ark', jsonData: OVERSIZED }] });
    assert.ok(!JSON.stringify(over).includes(OVERSIZED), 'the oversized original is not echoed');
  });

  await check('a message keeps whole cards only up to the front-end budget', () => {
    const { bot } = setup();
    const card = `{"app":"x","pad":"${'a'.repeat(60 * 1024)}"}`;
    const event = bot.toMessageEvent({
      ...BASE,
      elems: Array.from({ length: 5 }, () => ({ type: 'ark', jsonData: card })),
    });
    assert.equal(event.message.filter((segment) => segment.type === 'json').length, 4);
    assert.deepEqual(event.message[4], { type: 'text', data: { text: '[ark]' } });
    assert.ok(Buffer.byteLength(event.raw_message) < 4 * 1024 * 1024);
  });

  await check('a nested forward also keeps the cumulative budget', async () => {
    const card = `{"app":"x","pad":"${'a'.repeat(60 * 1024)}"}`;
    const rows = [{
      senderUin: '10001',
      nickname: '甲',
      time: 1796000000,
      elems: Array.from({ length: 5 }, () => ({ type: 'ark', jsonData: card })),
    }];
    const { bot } = setup({ 'forward.get': { ok: true, messages: rows } });
    const result = await bot.action('get_forward_msg', { id: `ofwd_${'a'.repeat(32)}` });
    assert.equal(result.retcode, 0, JSON.stringify(result));
    const segments = result.data.messages[0].message;
    assert.equal(segments.filter((segment) => segment.type === 'json').length, 4);
    assert.deepEqual(segments[4], { type: 'text', data: { text: '[ark]' } });
  });

  await check('a card is data: prototype-looking keys pollute nothing', () => {
    const source = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"app":"x"}';
    const { bot } = setup();
    const event = bot.toMessageEvent({ ...BASE, elems: [{ type: 'ark', jsonData: source }] });
    assert.deepEqual(event.message, [{ type: 'json', data: { data: source } }]);
    assert.equal({}.polluted, undefined);
  });

  await check('get_msg hands out the same json segment', async () => {
    const message = { ...BASE, msgId: '7719000000000000002', elems: [{ type: 'ark', jsonData: VALID }] };
    const { bot } = setup({ 'msg.get': { ok: true, message } });
    const event = bot.toOneBotEvents({ kind: 'message', message })[0];
    const fetched = await bot.action('get_msg', { message_id: event.message_id });
    assert.equal(fetched.retcode, 0, JSON.stringify(fetched));
    assert.deepEqual(fetched.data.message, [{ type: 'json', data: { data: VALID } }]);
    assert.equal(fetched.data.message[0].data.data, VALID);
  });

  await check('a persisted ark message still reads back through get_msg', async () => {
    const record = {
      msgId: '7719000000000000003',
      chatType: 1,
      peerUid: 'u_PEER_A',
      senderUid: 'u_PEER_A',
      senderUin: '10001',
      msgTime: '1796000000',
      msgSeq: '92',
      elements: [{ elementType: 10, arkElement: { bytesData: VALID } }],
    };
    const store = createBotStore();
    store.ingest([record], 'recv');
    const restored = createBotStore();
    restored.restore(JSON.parse(JSON.stringify(store.snapshot())));
    const message = restored.get(record.msgId);
    assert.equal(message.raw, null, 'only the normalised model is persisted');
    assert.equal(message.elems[0].jsonData, VALID);
    const { bot } = setup({ 'msg.get': { ok: true, message } });
    const event = bot.toOneBotEvents({ kind: 'message', message })[0];
    const fetched = await bot.action('get_msg', { message_id: event.message_id });
    assert.equal(fetched.retcode, 0, JSON.stringify(fetched));
    assert.deepEqual(fetched.data.message, [{ type: 'json', data: { data: VALID } }]);
  });

  await check('the send path still refuses json segments', async () => {
    const peer = { ok: true, chatType: 1, peerUid: 'u_PEER_A', uin: '10001', displayName: '好友甲' };
    for (const message of [
      `[CQ:json,data=${cq.escapeText(VALID)}]`,
      [{ type: 'json', data: { data: VALID } }],
      [{ type: 'text', data: { text: 'hi' } }, { type: 'json', data: { data: VALID } }],
    ]) {
      const { bot, calls } = setup({ 'peer.resolve': peer });
      const result = await bot.action('send_private_msg', { user_id: 10001, message });
      assert.equal(result.retcode, 1403, JSON.stringify(result));
      assert.match(result.wording, /json-unsupported/);
      assert.ok(!calls.some((call) => call.method === 'send.rich'), 'json never reaches the composer');
    }
  });
};
