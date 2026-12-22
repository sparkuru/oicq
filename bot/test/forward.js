'use strict';
// Forwarded records: token-only event/get_msg segments, get_forward_msg over
// the forward.get bridge contract, and the negative paths. No QQ, no socket.

const assert = require('node:assert/strict');

const { OneBot } = require('../src/onebot');

const forwardToken = (char) => `ofwd_${char.repeat(32)}`;
const imageToken = (char) => `oicq-image-${char.repeat(32)}`;
const fileToken = (char) => `ofile_${char.repeat(32)}`;

const BASE = {
  msgId: '7716000000000000500',
  chatType: 2,
  peerUid: '30001',
  senderUid: 'u_PEER',
  senderUin: '10001',
  msgType: 2,
  time: 1796000000,
  seq: '90',
};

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
      const value = typeof handler === 'function' ? handler(params) : handler;
      if (value && value.__reject) throw Object.assign(new Error('boom'), { code: value.code });
      return value;
    },
  };
  const bot = new OneBot({ bridge });
  bot.self = { uid: 'u_SELF', user_id: 10000, nickname: '机器人' };
  return { bot, bridge, calls };
}

const snapshot = (bot) => ({
  next: bot.ids.next,
  byLong: bot.ids.byLong.size,
  byShort: bot.ids.byShort.size,
  seen: bot.ids.seen.size,
  uncertain: bot.ids.uncertain.size,
});

module.exports = async function forwards(check) {
  await check('a multiForward event exposes only its registered token', () => {
    const { bot } = setup();
    const id = forwardToken('a');
    const event = bot.toOneBotEvents({
      kind: 'message',
      message: {
        ...BASE,
        elems: [{
          type: 'multiForward',
          forwardId: id,
          resId: 'RESID_SECRET',
          fileName: 'forward-SECRET',
          title: '示例聊天记录',
          count: 3,
          xmlContent: '<msg m_resid="RESID_SECRET"><item>XML_SECRET</item></msg>',
          raw: { multiForwardMsgElement: { xmlContent: '<msg>XML_SECRET</msg>' } },
        }],
      },
    })[0];
    assert.deepEqual(event.message, [{ type: 'forward', data: { id } }]);
    assert.equal(event.raw_message, `[CQ:forward,id=${id}]`);
    const json = JSON.stringify(event);
    for (const leak of ['RESID_SECRET', 'XML_SECRET', 'forward-SECRET', '<msg', '示例聊天记录']) {
      assert.ok(!json.includes(leak), `leaked ${leak}: ${json}`);
    }
  });

  await check('an unregistered multiForward degrades to a fixed text tag', () => {
    const { bot } = setup();
    for (const forwardId of [
      undefined, null, '', 'ofwd_XYZ', `ofwd_${'A'.repeat(32)}`, `ofwd_${'a'.repeat(31)}`,
      `ofwd_${'a'.repeat(32)}x`, 42, '/tmp/forward-secret',
    ]) {
      const event = bot.toMessageEvent({
        ...BASE,
        elems: [{
          type: 'multiForward',
          forwardId,
          resId: 'RESID_SECRET',
          xmlContent: '<msg>XML_SECRET</msg>',
          fileName: 'forward-SECRET',
        }],
      });
      assert.deepEqual(event.message, [{ type: 'text', data: { text: '[multiForward]' } }], String(forwardId));
      // Text segments are CQ-escaped, exactly like the old unknown-element tag.
      assert.equal(event.raw_message, '&#91;multiForward&#93;');
      const json = JSON.stringify(event);
      for (const leak of ['RESID_SECRET', 'XML_SECRET', 'forward-SECRET', '<msg']) {
        assert.ok(!json.includes(leak), `leaked ${leak} for ${String(forwardId)}`);
      }
    }
  });

  await check('top-level at and image legacy fallbacks are unchanged', () => {
    const { bot } = setup();
    const at = bot.toMessageEvent({ ...BASE, elems: [{ type: 'at', uid: 'u_LEGACY' }] });
    assert.deepEqual(at.message, [{ type: 'at', data: { qq: 'u_LEGACY' } }]);
    const image = bot.toMessageEvent({
      ...BASE,
      elems: [{ type: 'image', fileId: 'abc123XYZ', fileName: 'photo.png' }],
    });
    assert.deepEqual(image.message, [{ type: 'image', data: { file: 'abc123XYZ', url: '' } }]);
  });

  await check('get_msg hands out the same token-only forward segment', async () => {
    const id = forwardToken('b');
    const message = {
      ...BASE,
      msgId: '7716000000000000501',
      elems: [{
        type: 'multiForward',
        forwardId: id,
        resId: 'RESID_SECRET',
        xmlContent: '<msg>XML_SECRET</msg>',
      }],
    };
    const { bot } = setup({ 'msg.get': { ok: true, message } });
    const event = bot.toOneBotEvents({ kind: 'message', message })[0];
    const fetched = await bot.action('get_msg', { message_id: event.message_id });
    assert.equal(fetched.retcode, 0, JSON.stringify(fetched));
    assert.deepEqual(fetched.data.message, [{ type: 'forward', data: { id } }]);
    assert.ok(!JSON.stringify(fetched).includes('RESID_SECRET'));
    assert.ok(!JSON.stringify(fetched).includes('XML_SECRET'));
  });

  await check('get_forward_msg maps the bridge contract in order without id side effects', async () => {
    const id = forwardToken('c');
    const nested = forwardToken('d');
    const rows = [{
      senderUin: '10001',
      nickname: '甲',
      time: 1796000000,
      elems: [
        { type: 'text', text: 'hello ' },
        { type: 'at', uin: '10002', uid: 'u_SECRET' },
        { type: 'at', uin: 'all', uid: 'u_SECRET' },
        { type: 'at', uid: 'u_SECRET' },
        { type: 'at', uin: 'not-a-number', uid: 'u_SECRET' },
        { type: 'face', faceId: 14 },
        { type: 'image', imageId: imageToken('a'), fileId: 'uuid-SECRET', fileName: 'a.png' },
        { type: 'image', fileId: '/etc/passwd', fileName: '/etc/passwd' },
        { type: 'image', fileId: 'abc123XYZ', fileName: 'photo-SECRET.png' },
        { type: 'image', fileName: 'abc123XYZ' },
        { type: 'file', attachmentId: fileToken('b'), fileName: 'report.pdf', size: 12, fileId: 'abc123XYZ' },
        { type: 'file', attachmentId: 'ofile_XYZ', fileName: 'C:\\secret.txt', size: 'many', fileId: 'abc123XYZ' },
        { type: 'file', fileId: 'abc123XYZ', fileName: 'doc.txt', size: 3 },
        { type: 'multiForward', forwardId: nested, resId: 'RESID_SECRET', xmlContent: '<msg>XML_SECRET</msg>' },
        { type: 'multiForward', resId: 'RESID_SECRET', xmlContent: '<msg>XML_SECRET</msg>' },
        { type: 'reply', sourceMsgId: '7716000000000000999', sourceText: 'quoted' },
        { type: 'grayTip', revoke: { operatorUid: 'u_SECRET', origMsgSenderUid: 'u_SECRET' } },
        { type: 'video', fileId: '/tmp/video-SECRET.mp4', fileName: 'video-SECRET.mp4' },
        { type: 'weird/../../SECRET', fileId: 'SECRET' },
      ],
    }, {
      senderUin: 'u_SECRET',
      nickname: '乙',
      time: '1796000001',
      elems: [{ type: 'text', text: 'second' }],
    }];
    const { bot, calls } = setup({ 'forward.get': { ok: true, messages: rows } });
    const before = snapshot(bot);
    const result = await bot.action('get_forward_msg', { id });
    assert.equal(result.retcode, 0, JSON.stringify(result));
    assert.deepEqual(calls, [{ method: 'forward.get', params: { id }, timeout: 20000 }]);
    assert.deepEqual(snapshot(bot), before, 'get_forward_msg must not touch the id table');
    const messages = result.data.messages;
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0].sender, { user_id: 10001, nickname: '甲' });
    assert.equal(messages[0].time, 1796000000);
    assert.deepEqual(messages[0].message, [
      { type: 'text', data: { text: 'hello ' } },
      { type: 'at', data: { qq: '10002' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'text', data: { text: '[at]' } },
      { type: 'text', data: { text: '[at]' } },
      { type: 'face', data: { id: '14' } },
      { type: 'image', data: { file: imageToken('a'), url: '' } },
      { type: 'image', data: { file: '', url: '' } },
      { type: 'image', data: { file: '', url: '' } },
      { type: 'image', data: { file: '', url: '' } },
      { type: 'file', data: { file: 'report.pdf', file_id: fileToken('b'), file_size: 12, size: 12 } },
      { type: 'file', data: { file: '' } },
      { type: 'file', data: { file: 'doc.txt', file_size: 3, size: 3 } },
      { type: 'forward', data: { id: nested } },
      { type: 'text', data: { text: '[multiForward]' } },
      { type: 'text', data: { text: '[reply]' } },
      { type: 'text', data: { text: '[grayTip]' } },
      { type: 'text', data: { text: '[video]' } },
      { type: 'text', data: { text: '[unknown]' } },
    ]);
    // A nested reply is not a quote and a nested recall tip is not a notice.
    assert.ok(!messages[0].message.some((segment) => segment.type === 'reply'));
    assert.ok(!JSON.stringify(messages).includes('notice'));
    assert.deepEqual(messages[1].sender, { user_id: null, nickname: '乙' });
    assert.equal(messages[1].time, 1796000001);
    assert.deepEqual(messages[1].message, [{ type: 'text', data: { text: 'second' } }]);
    const json = JSON.stringify(result);
    for (const leak of [
      'SECRET', 'abc123XYZ', '/etc/passwd', 'secret.txt', '7716000000000000999', '<msg', 'm_resid',
    ]) {
      assert.ok(!json.includes(leak), `leaked ${leak}: ${json}`);
    }
  });

  await check('get_forward_msg accepts id, message_id, or both when equal', async () => {
    const id = forwardToken('e');
    for (const params of [{ id }, { message_id: id }, { id, message_id: id }]) {
      const { bot, calls } = setup({ 'forward.get': { ok: true, messages: [] } });
      const result = await bot.action('get_forward_msg', params);
      assert.equal(result.retcode, 0, JSON.stringify(params));
      assert.deepEqual(result.data, { messages: [] });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], { method: 'forward.get', params: { id }, timeout: 20000 });
    }
  });

  await check('get_forward_msg refuses malformed or conflicting tokens before the bridge', async () => {
    const id = forwardToken('f');
    const other = forwardToken('0');
    const cases = [
      [{}, 1400],
      [{ id: 42 }, 1400],
      [{ message_id: true }, 1400],
      [{ id, message_id: other }, 1400],
      [{ id: '1234' }, 1404],
      [{ message_id: 'ofwd_short' }, 1404],
      [{ id: '/etc/passwd' }, 1404],
      [{ id: ` ${id}` }, 1404],
      [{ id: `ofwd_${'A'.repeat(32)}` }, 1404],
    ];
    for (const [params, retcode] of cases) {
      const { bot, calls } = setup({ 'forward.get': { ok: true, messages: [] } });
      const result = await bot.action('get_forward_msg', params);
      assert.equal(result.status, 'failed', JSON.stringify(params));
      assert.equal(result.retcode, retcode, JSON.stringify(params));
      assert.equal(calls.length, 0, `bridge called for ${JSON.stringify(params)}`);
      assert.ok(!JSON.stringify(result).includes('/etc/passwd'));
    }
  });

  await check('get_forward_msg failure codes map and stay sanitized', async () => {
    const id = forwardToken('1');
    const cases = [
      [{ ok: false, code: 'not-found' }, 1404],
      [{ ok: false, code: 'invalid-token' }, 1404],
      [{ ok: false, code: 'denied' }, 1403],
      [{ ok: false, code: 'metadata-mismatch' }, 1403],
      [{ ok: false, code: 'busy' }, 1406],
      [{ ok: false, code: 'cache-error' }, 1500],
      [{ ok: false, code: '../../etc/passwd' }, 1404],
      [{ ok: false }, 1404],
      [{ ok: true, messages: 'nope' }, 1500],
      [{ ok: true }, 1500],
    ];
    for (const [response, retcode] of cases) {
      const { bot } = setup({ 'forward.get': response });
      const result = await bot.action('get_forward_msg', { id });
      assert.equal(result.retcode, retcode, JSON.stringify(response));
      assert.equal(result.status, 'failed');
      assert.ok(!JSON.stringify(result).includes('/etc/passwd'));
    }
  });

  await check('get_forward_msg thrown bridge errors map without leaking', async () => {
    const id = forwardToken('2');
    const cases = [
      [{ __reject: true, code: 'rpc-timeout' }, 1500],
      [{ __reject: true, code: 'bridge-disconnected' }, 1500],
      [{ __reject: true, code: 'unknown-method' }, 1403],
      [{ __reject: true, code: '/etc/passwd' }, 1500],
    ];
    for (const [response, retcode] of cases) {
      const { bot } = setup({ 'forward.get': response });
      const result = await bot.action('get_forward_msg', { id });
      assert.equal(result.retcode, retcode, JSON.stringify(response));
      assert.equal(result.status, 'failed');
      assert.ok(!JSON.stringify(result).includes('/etc/passwd'));
    }
  });

  await check('nested ark cards map exactly like top-level ones', async () => {
    const valid = '{"app":"com.tencent.miniapp_01","meta":{"detail_1":{"title":"标题"}},"n":9007199254740993}';
    const rows = [{
      senderUin: '10001',
      nickname: '甲',
      time: 1796000000,
      elems: [
        { type: 'ark', jsonData: valid },
        { type: 'ark', app: 'x', prompt: 'p', title: 't', desc: 'd' },
        { type: 'ark', jsonData: '[]' },
        { type: 'ark', jsonData: '{' },
      ],
    }];
    const { bot } = setup({ 'forward.get': { ok: true, messages: rows } });
    const result = await bot.action('get_forward_msg', { id: forwardToken('9') });
    assert.equal(result.retcode, 0, JSON.stringify(result));
    assert.deepEqual(result.data.messages[0].message, [
      { type: 'json', data: { data: valid } },
      { type: 'text', data: { text: '[ark]' } },
      { type: 'text', data: { text: '[ark]' } },
      { type: 'text', data: { text: '[ark]' } },
    ]);
    assert.ok(!JSON.stringify(result).includes('"app":"x"'), 'the old summary is not echoed');
  });
};
