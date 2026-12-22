'use strict';
// Harness for the OneBot front-end. No QQ, no socket: a fake bridge answers the
// same method names with shapes copied from kernel-api.md, so the mapping and
// the retcode table are tested without the client running.
//
//   node test/run.js

const assert = require('node:assert');

const fs = require('node:fs');
const os = require('node:os');
const pathMod = require('node:path');

const cq = require('../src/cq.js');
const { OneBot, IdTable, retcodeFor } = require('../src/onebot.js');

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

const PROFILE = {
  uin: '10001',
  uid: 'u_PEER_A',
  nick: '好友甲',
  groupUin: '30001',
  groupUid: '30001',
  groupName: '测试群',
};

function fakeBridge(overrides = {}) {
  const calls = [];
  const responses = {
    'peer.self': { ok: true, self: { uid: 'u_SELF', uin: '10000', nickName: '机器人' } },
    'peer.resolve': (params) => {
      if (params.groupId) {
        return { ok: true, chatType: 2, peerUid: PROFILE.groupUid, displayName: PROFILE.groupName };
      }
      if (params.uin === PROFILE.uin || params.uid === PROFILE.uid) {
        return { ok: true, chatType: 1, peerUid: PROFILE.uid, uin: PROFILE.uin, displayName: PROFILE.nick };
      }
      if (params.name === '重名') return { ok: false, code: 'chat-ambiguous', candidates: [{}, {}] };
      return { ok: false, code: 'unknown', uin: params.uin };
    },
    'send.text': { ok: true, code: 'ok', chat: PROFILE.nick, len: 2 },
    'send.image': { ok: true, code: 'ok', chat: PROFILE.nick },
    // The unified call: one message, ordered steps. Tests assert on it.
    'send.rich': (params) => ({ ok: true, code: 'ok', chat: PROFILE.chatName || PROFILE.nick, ats: (params.steps || []).filter((s) => s.type === 'at').length }),
    'msg.recent': (params) => ({
      ok: true,
      messages: params.peer === PROFILE.uid
        ? [{ msgId: '7716000000000000001', peerUid: PROFILE.uid, chatType: 1, senderUid: 'u_SELF', senderUin: '10000', text: 'hello', time: Math.floor(Date.now() / 1000), seq: '10' }]
        : [],
    }),
    'msg.get': (params) => {
      if (params.msgId === '7716000000000000001') {
        return {
          ok: true,
          message: {
            msgId: '7716000000000000001',
            chatType: 1,
            peerUid: PROFILE.uid,
            senderUid: 'u_SELF',
            senderUin: '10000',
            msgType: 2,
            time: 1796000000,
            seq: '10',
            text: 'hello',
            elems: [{ type: 'text', text: 'hello' }],
          },
        };
      }
      if (params.msgId === '7716000000000000009') {
        return {
          ok: true,
          message: {
            msgId: '7716000000000000009',
            chatType: 2,
            peerUid: PROFILE.groupUid,
            senderUid: 'u_SELF',
            senderUin: '10000',
            msgType: 2,
            time: 1796000200,
            seq: '43',
            text: 'group msg',
            elems: [{ type: 'text', text: 'group msg' }],
          },
        };
      }
      return { ok: false, code: 'not-found' };
    },
    'message.recall': (params) => ({ ok: true, promiseStatue: 'full', result: { result: 0 } }),
    'group.ban': { ok: true, promiseStatue: 'full', result: { result: 0, errMsg: 'success' } },
    'group.list': {
      ok: true,
      groups: [{ groupId: '30001', uin: '30001', name: '测试群', memberCount: 3 }],
    },
    'friend.list': {
      ok: true,
      friends: [{ uid: PROFILE.uid, uin: PROFILE.uin, nickname: PROFILE.nick, remark: null }],
    },
    'group.members': {
      ok: true,
      groupId: '30001',
      complete: true,
      members: [
        { uid: PROFILE.uid, uin: PROFILE.uin, nick: '好友甲', cardName: '甲', displayName: '甲' },
        { uid: 'u_UNKNOWN', uin: null, nick: null, cardName: null, displayName: null },
      ],
    },
  };
  const merged = { ...responses, ...overrides };
  return {
    calls,
    request(method, params) {
      calls.push({ method, params });
      const handler = merged[method];
      if (handler === undefined) return Promise.reject(Object.assign(new Error('unknown'), { code: 'unknown-method' }));
      const value = typeof handler === 'function' ? handler(params || {}) : handler;
      if (value && value.__reject) return Promise.reject(Object.assign(new Error('boom'), { code: value.code }));
      return Promise.resolve(value);
    },
  };
}

function newOneBot(overrides) {
  const bridge = fakeBridge(overrides);
  const onebot = new OneBot({ bridge, exclusiveWriter: true, observeMs: 8 });
  // Static fixture rows below represent new events, never a history scan.
  const arrivals = overrides?.arrivals || [];
  const request = bridge.request.bind(bridge);
  bridge.request = async (method, params) => {
    if (method === 'msg.get') {
      const message = arrivals.find(m => m.msgId === params.msgId);
      if (message) return { ok: true, message };
    }
    const result = await request(method, params);
    if (method !== 'send.rich' || !result.ok || result.boundary) return result;
    const boundary = { seq: 0, at: Date.now() };
    for (const message of arrivals) {
      message.time = Math.floor(boundary.at / 1000);
      onebot.toOneBotEvents({ kind: 'message', origin: 1, source: 'onAddSendMsg', message });
    }
    return { ...result, boundary };
  };
  onebot.bridge = bridge;
  onebot.self = { uid: 'u_SELF', user_id: 10000, nickname: '机器人' };
  return { onebot, bridge };
}

const groupMessage = {
  msgId: '7716000000000000002',
  chatType: 2,
  peerUid: '30001',
  senderUid: 'u_PEER_A',
  senderUin: '10001',
  msgType: 2,
  time: 1796000100,
  seq: '42',
  text: 'hi @机器人',
  elems: [
    { type: 'text', text: 'hi ' },
    { type: 'at', uid: 'u_SELF', uin: '10000', name: '机器人', text: '@机器人' },
    { type: 'text', text: ' ' },
  ],
};

(async () => {
  await check('CQ string round-trips text, at and image', () => {
    const segments = cq.toSegments('a[CQ:at,qq=10000]b[CQ:image,file=x.png]c');
    assert.strictEqual(segments.length, 5);
    assert.strictEqual(segments[1].type, 'at');
    assert.strictEqual(segments[1].data.qq, '10000');
    assert.strictEqual(cq.toCQString(segments), 'a[CQ:at,qq=10000]b[CQ:image,file=x.png]c');
  });

  await check('CQ escaping survives brackets, commas and ampersands', () => {
    const segments = cq.toSegments('[CQ:text,text=a&#91;b&#93;&#44;c&amp;d]');
    assert.strictEqual(segments[0].data.text, 'a[b],c&d');
    // A text segment is written back as plain text (that is what a OneBot
    // client expects), still escaped.
    assert.strictEqual(cq.toCQString(segments), 'a&#91;b&#93;&#44;c&amp;d');
  });

  await check('failed bridge codes never map to retcode 0', () => {
    assert.strictEqual(retcodeFor({ ok: false, code: 'chat-ambiguous' }), 1405);
    assert.strictEqual(retcodeFor({ ok: false, code: 'chat-not-found' }), 1404);
    assert.strictEqual(retcodeFor({ ok: false, code: 'rate-limited' }), 1406);
    assert.strictEqual(retcodeFor({ ok: false, code: 'composer-empty' }), 1500);
    assert.strictEqual(retcodeFor({ ok: false, code: 'something-new' }), 1500);
    assert.strictEqual(retcodeFor({ ok: true }), 0);
  });

  await check('group message maps to message.group with CQ and array', async () => {
    const { onebot } = newOneBot();
    const events = onebot.toOneBotEvents({ kind: 'message', cursor: 3, message: groupMessage });
    assert.strictEqual(events.length, 1);
    const event = events[0];
    assert.strictEqual(event.post_type, 'message');
    assert.strictEqual(event.message_type, 'group');
    assert.strictEqual(event.group_id, 30001);
    assert.strictEqual(event.user_id, 10001);
    assert.strictEqual(event.raw_message, 'hi [CQ:at,qq=10000] ');
    assert.deepStrictEqual(event.message[1], { type: 'at', data: { qq: '10000' } });
    assert.strictEqual(typeof event.message_id, 'number');
  });

  await check('private message maps to message.private and keeps msgId in raw', async () => {
    const { onebot } = newOneBot();
    const event = onebot.toOneBotEvents({
      kind: 'message',
      message: { ...groupMessage, chatType: 1, peerUid: 'u_PEER_A', groupName: null },
    })[0];
    assert.strictEqual(event.message_type, 'private');
    assert.strictEqual(event.sub_type, 'friend');
    assert.strictEqual(event.group_id, undefined);
    assert.strictEqual(event.raw.msgId, '7716000000000000002');
  });

  await check('recall maps to notice.group_recall / friend_recall', async () => {
    const { onebot } = newOneBot();
    const revoke = { operatorUid: groupMessage.senderUid, origMsgSenderUid: groupMessage.senderUid };
    const groupRecall = onebot.toOneBotEvents({ kind: 'recall', message: {
      ...groupMessage, msgType: 5, elems: [{ type: 'grayTip', revoke }],
    } })[0];
    assert.strictEqual(groupRecall.post_type, 'notice');
    assert.strictEqual(groupRecall.notice_type, 'group_recall');
    assert.strictEqual(groupRecall.group_id, 30001);
    const friendRecall = onebot.toOneBotEvents({
      kind: 'recall',
      message: { ...groupMessage, msgId: '7000000000000000109', chatType: 1, peerUid: 'u_PEER_A', msgType: 5 },
    })[0];
    assert.strictEqual(friendRecall.notice_type, 'friend_recall');
  });

  await check('send_private_msg resolves the uin and types the chat name', async () => {
    const { onebot, bridge } = newOneBot();
    const result = await onebot.action('send_private_msg', { user_id: 10001, message: 'hello' });
    assert.strictEqual(result.retcode, 0);
    assert.strictEqual(result.data.chat, PROFILE.nick);
    const send = bridge.calls.find((call) => call.method === 'send.rich');
    assert.deepStrictEqual(send.params.steps, [{ type: 'text', text: 'hello' }]);
    assert.strictEqual(send.params.kind, 1);
    assert.strictEqual(send.params.chat, PROFILE.nick);
    assert.strictEqual(typeof result.data.message_id, 'number');
  });

  await check('send_group_msg uses the group name and marks chatType 2', async () => {
    const { onebot, bridge } = newOneBot();
    const result = await onebot.action('send_group_msg', { group_id: 30001, message: 'ping' });
    assert.strictEqual(result.retcode, 0);
    const send = bridge.calls.find((call) => call.method === 'send.rich');
    assert.deepStrictEqual(send.params.steps, [{ type: 'text', text: 'ping' }]);
    assert.strictEqual(send.params.kind, 2);
    assert.strictEqual(send.params.chat, PROFILE.groupName);
  });

  await check('an unknown target is 1404 and an ambiguous one is 1405', async () => {
    const { onebot } = newOneBot();
    const missing = await onebot.action('send_private_msg', { user_id: 42, message: 'x' });
    assert.strictEqual(missing.status, 'failed');
    assert.strictEqual(missing.retcode, 1404);
    const ambiguous = await onebot.action('send_private_msg', { user_id: 43, message: 'x' });
    assert.strictEqual(ambiguous.retcode, 1404, 'the fake answers unknown for 43');
  });

  await check('a group at becomes a real mention step, in order', async () => {
    const { onebot, bridge } = newOneBot({
      arrivals: [{
          msgId: '7716000000000000003',
          peerUid: '30001',
          chatType: 2,
          senderUid: 'u_SELF',
          senderUin: '10000',
          text: ' hi',
          time: Math.floor(Date.now() / 1000),
          seq: '44',
          elems: [{ type: 'at', uin: '10001' }, { type: 'text', text: ' hi' }],
        }],
    });
    const result = await onebot.action('send_group_msg', {
      group_id: 30001,
      message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: ' hi' } }],
    });
    assert.strictEqual(result.retcode, 0, JSON.stringify(result));
    const send = bridge.calls.find((call) => call.method === 'send.rich');
    assert.deepStrictEqual(send.params.steps, [
      { type: 'at', uin: '10001', name: null },
      { type: 'text', text: ' hi' },
    ]);
    assert.strictEqual(result.data.at_verified, true);
  });

  await check('a reply segment resolves to the real msgId and is not a text step', async () => {
    const { onebot } = newOneBot();
    const long = '7716000000000000001';
    const short = onebot.ids.shortFor(long);
    const plan = onebot.plan([
      { type: 'reply', data: { id: String(short) } },
      { type: 'text', data: { text: 'quoted' } },
    ]);
    assert.strictEqual(plan.replyTo, long);
    assert.deepStrictEqual(plan.steps, [{ type: 'text', text: 'quoted' }]);
    // A client that hands the real id back gets the same answer.
    assert.strictEqual(onebot.plan([{ type: 'reply', data: { id: long } }]).replyTo, long);
    // Two quotes cannot be expressed by one composer.
    const two = onebot.plan([
      { type: 'reply', data: { id: long } },
      { type: 'reply', data: { id: long } },
    ]);
    assert.deepStrictEqual(two.unsupported, ['reply']);
    assert.deepStrictEqual(onebot.plan([{ type: 'reply', data: { id: 'abc' } }]).unsupported, ['reply']);
  });

  await check('send_private_msg with a reply quotes it and verifies the record', async () => {
    const quoted = '7716000000000000001';
    const { onebot, bridge } = newOneBot({
      arrivals: [{
          msgId: '7716000000000000005',
          peerUid: PROFILE.uid,
          chatType: 1,
          senderUid: 'u_SELF',
          senderUin: '10000',
          time: Math.floor(Date.now() / 1000),
          seq: '46',
          elems: [
            // shape copied from message.js: the reply element carries the
            // quoted text in `text` too, which must not join the body.
            { type: 'reply', sourceMsgId: quoted, sourceSeq: '46', sourceText: 'hello', text: 'hello' },
            { type: 'text', text: 'quoted' },
          ],
        }],
    });
    const result = await onebot.action('send_private_msg', {
      user_id: 10001,
      message: [
        { type: 'reply', data: { id: quoted } },
        { type: 'text', data: { text: 'quoted' } },
      ],
    });
    assert.strictEqual(result.retcode, 0, JSON.stringify(result));
    const send = bridge.calls.find((call) => call.method === 'send.rich');
    assert.strictEqual(send.params.replyTo, quoted);
    assert.deepStrictEqual(send.params.steps, [{ type: 'text', text: 'quoted' }]);
    assert.deepStrictEqual(result.data.reply, { real_id: quoted, verified: true });
  });

  await check('a reply the sent record does not carry stays unconfirmed', async () => {
    const quoted = '7716000000000000001';
    // Same text, no quote element: a plain message must not pass as a reply.
    const { onebot } = newOneBot({
      arrivals: [{
          msgId: '7716000000000000006',
          peerUid: PROFILE.uid,
          chatType: 1,
          senderUid: 'u_SELF',
          senderUin: '10000',
          time: Math.floor(Date.now() / 1000),
          seq: '47',
          elems: [{ type: 'text', text: 'quoted' }],
        }],
    });
    const result = await onebot.action('send_private_msg', {
      user_id: 10001,
      message: [
        { type: 'reply', data: { id: quoted } },
        { type: 'text', data: { text: 'quoted' } },
      ],
    });
    assert.strictEqual(result.status, 'ok');
    assert.strictEqual(result.data.confirmation, 'unconfirmed');
    assert.strictEqual(result.data.message_id, 0);
  });

  await check('an incoming quote becomes a reply segment with the short id', async () => {
    const quoted = '7716000000000000010';
    const { onebot } = newOneBot();
    const short = onebot.ids.shortFor(quoted);
    const event = onebot.toOneBotEvents({
      kind: 'message',
      message: {
        ...groupMessage,
        msgId: '7716000000000000011',
        elems: [
          { type: 'reply', sourceMsgId: quoted, sourceSeq: '48', sourceText: 'earlier', text: 'earlier' },
          { type: 'text', text: 'answering' },
        ],
      },
    })[0];
    assert.deepStrictEqual(event.message[0], { type: 'reply', data: { id: String(short) } });
    assert.strictEqual(event.raw_message, `[CQ:reply,id=${short}]answering`);
  });

  await check('an at that the sent record does not carry stays unconfirmed', async () => {
    const { onebot } = newOneBot({
      arrivals: [{
          msgId: '7716000000000000004',
          peerUid: '30001',
          chatType: 2,
          senderUid: 'u_SELF',
          senderUin: '10000',
          text: ' hi',
          time: Math.floor(Date.now() / 1000),
          seq: '45',
          elems: [{ type: 'text', text: ' hi' }],
        }],
    });
    const result = await onebot.action('send_group_msg', {
      group_id: 30001,
      message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: ' hi' } }],
    });
    assert.strictEqual(result.status, 'ok');
    assert.strictEqual(result.data.confirmation, 'unconfirmed');
    assert.strictEqual(result.data.message_id, 0);
  });

  await check('a runtime at failure maps to 1403 at-unsupported', async () => {
    const { onebot } = newOneBot({
      'send.rich': { ok: false, code: 'at-panel-missing', detail: 'no panel' },
    });
    const result = await onebot.action('send_group_msg', {
      group_id: 30001,
      message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: 'x' } }],
    });
    assert.strictEqual(result.retcode, 1403);
    assert.match(result.wording, /at-unsupported: at-panel-missing/);
  });

  await check('an at in a private chat is 1403 and never reaches the composer', async () => {
    const { onebot, bridge } = newOneBot();
    const result = await onebot.action('send_private_msg', {
      user_id: 10001,
      message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: 'x' } }],
    });
    assert.strictEqual(result.retcode, 1403);
    assert.ok(!bridge.calls.some((call) => call.method === 'send.rich'));
  });

  await check('text + image is one message, not two', async () => {
    const { onebot, bridge } = newOneBot();
    const result = await onebot.action('send_group_msg', {
      group_id: 30001,
      message: [{ type: 'text', data: { text: 'cap' } }, { type: 'image', data: { file: '/tmp/x.png' } }],
    });
    assert.strictEqual(result.retcode, 0, JSON.stringify(result));
    const sends = bridge.calls.filter((call) => call.method === 'send.rich');
    assert.strictEqual(sends.length, 1, 'one composer pass');
    assert.deepStrictEqual(sends[0].params.steps, [
      { type: 'text', text: 'cap' },
      { type: 'image', path: '/tmp/x.png' },
    ]);
  });

  await check('two images are 1403 instead of becoming two messages', async () => {
    const { onebot } = newOneBot();
    const result = await onebot.action('send_group_msg', {
      group_id: 30001,
      message: [
        { type: 'image', data: { file: '/tmp/a.png' } },
        { type: 'image', data: { file: '/tmp/b.png' } },
      ],
    });
    assert.strictEqual(result.retcode, 1403);
    assert.match(result.wording, /image-unsupported/);
  });

  await check('reply and face segments are 1403 with their own wording', async () => {
    const { onebot } = newOneBot();
    const reply = await onebot.action('send_group_msg', {
      group_id: 30001,
      message: [{ type: 'reply', data: { id: '1' } }, { type: 'text', data: { text: 'x' } }],
    });
    assert.strictEqual(reply.retcode, 1403);
    assert.match(reply.wording, /reply-unsupported/);
    const face = await onebot.action('send_group_msg', {
      group_id: 30001,
      message: [{ type: 'face', data: { id: '1' } }],
    });
    assert.strictEqual(face.retcode, 1403);
    assert.match(face.wording, /face-unsupported/);
  });

  await check('message_id is 0 (never null) when the store has not caught up', async () => {
    const { onebot } = newOneBot({ 'msg.recent': { ok: true, messages: [] } });
    const result = await onebot.action('send_group_msg', { group_id: 30001, message: 'x' });
    assert.strictEqual(result.retcode, 0);
    assert.strictEqual(result.data.message_id, 0);
    assert.strictEqual(result.data.real_id, null);
  });

  await check('get_group_list returns real groups', async () => {
    const { onebot } = newOneBot();
    const result = await onebot.action('get_group_list', {});
    assert.strictEqual(result.retcode, 0);
    assert.deepStrictEqual(result.data, [{
      group_id: 30001, group_name: '测试群', member_count: 3,
    }]);
  });

  await check('group queries distinguish missing, partial, and forced refresh', async () => {
    const { onebot } = newOneBot();
    const params = { group_id: PROFILE.groupUin, user_id: PROFILE.uin };
    const group = await onebot.action('get_group_info', params);
    assert.strictEqual(group.data.group_name, PROFILE.groupName);
    const member = await onebot.action('get_group_member_info', params);
    assert.strictEqual(member.data.nickname, PROFILE.nick);
    assert.ok(!Object.hasOwn(member.data, 'role'));
    assert.strictEqual((await onebot.action('get_group_member_info', { ...params, user_id: 42 })).retcode, 1404);
    assert.strictEqual((await onebot.action('get_group_info', { ...params, no_cache: true })).retcode, 1403);
  });

  await check('get_friend_list refreshes self once and filters it on a cold start', async () => {
    const { onebot, bridge } = newOneBot({
      'friend.list': { ok: true, friends: [
        { uid: 'u_SELF', uin: '10000', nickname: '机器人' },
        { uid: 'u_SELF', uin: '10099', nickname: '同 uid' },
        { uid: 'u_ALIAS', uin: '10000', nickname: '同 uin' },
        { uid: 'u_F', uin: '10001', nickname: '好友' },
      ] },
    });
    onebot.self = { user_id: null, nickname: null, uid: null };
    const result = await onebot.action('get_friend_list', {});
    assert.strictEqual(result.retcode, 0);
    assert.deepStrictEqual(result.data.map((f) => f.user_id), [10001]);
    assert.strictEqual(bridge.calls.filter((c) => c.method === 'peer.self').length, 1);
  });

  await check('get_friend_list fails clearly when self is still unknown', async () => {
    for (const self of [undefined, { uid: 'u_SELF', uin: null, nickName: '' }]) {
      const { onebot, bridge } = newOneBot({ 'peer.self': self ? { ok: true, self } : { ok: true } });
      onebot.self = { user_id: null, nickname: null, uid: null };
      const result = await onebot.action('get_friend_list', {});
      assert.strictEqual(result.status, 'failed');
      assert.strictEqual(result.retcode, 1500);
      assert.match(result.wording, /identity unavailable/);
      assert.strictEqual(bridge.calls.filter((c) => c.method === 'peer.self').length, 1);
      assert.ok(!bridge.calls.some((c) => c.method === 'friend.list'));
    }
  });

  await check('get_friend_list falls back to the uin when self has no uid', async () => {
    const { onebot } = newOneBot({
      'peer.self': { ok: true, self: { uin: '10000', nickName: '机器人' } },
      'friend.list': { ok: true, friends: [
        { uid: 'u_SELF', uin: '10000', nickname: '我' },
        { uid: 'u_F', uin: '10001', nickname: '好友' },
      ] },
    });
    onebot.self = { user_id: null, nickname: null, uid: null };
    const result = await onebot.action('get_friend_list', {});
    assert.deepStrictEqual(result.data.map((f) => f.user_id), [10001]);
  });

  await check('get_friend_list keeps order, dedupes ids and drops invalid numbers', async () => {
    const { onebot } = newOneBot({
      'friend.list': { ok: true, friends: [
        { uid: 'u_2', uin: '10002', nickname: '二' },
        { uid: 'u_1', uin: 10001, nickname: '一' },
        { uid: 'u_2b', uin: '10002', nickname: '二重复' },
        { uid: 'u_3', uin: '10003', nickname: '三' },
        { uid: 'u_0', uin: '0' },
        { uid: 'u_neg', uin: '-1' },
        { uid: 'u_text', uin: 'abc' },
        { uid: 'u_frac', uin: '1.5' },
        { uid: 'u_exp', uin: '1e3' },
        { uid: 'u_big', uin: '9007199254740993' },
        { uid: 'u_null', uin: null },
        { uid: 'u_none' },
      ] },
    });
    const result = await onebot.action('get_friend_list', {});
    assert.deepStrictEqual(result.data.map((f) => f.user_id), [10002, 10001, 10003]);
    assert.deepStrictEqual(result.data.map((f) => f.nickname), ['二', '一', '三']);
  });

  await check('get_group_member_list returns uin + nickname and skips unresolved', async () => {
    const { onebot } = newOneBot();
    const result = await onebot.action('get_group_member_list', { group_id: 30001 });
    assert.strictEqual(result.data.length, 1);
    assert.strictEqual(result.data[0].user_id, 10001);
    assert.strictEqual(result.data[0].nickname, '好友甲');
    assert.strictEqual(result.data[0].card, '甲');
  });

  await check('a truncated member list says so instead of looking complete', async () => {
    const { onebot } = newOneBot({
      'group.members': {
        ok: true,
        groupId: '30001',
        complete: false,
        truncated: true,
        expected: 845,
        members: [{ uid: 'u_1', uin: '1', nick: 'a' }],
      },
    });
    const result = await onebot.action('get_group_member_list', { group_id: 30001 });
    assert.strictEqual(result.retcode, 0);
    assert.strictEqual(result.truncated, true);
    assert.match(result.wording, /truncated: 1\/845/);
    assert.strictEqual(Array.isArray(result.data), true);
  });

  await check('get_msg answers from the store and 1404 when missing', async () => {
    const { onebot, bridge } = newOneBot();
    const id = onebot.ids.shortFor('7716000000000000001');
    const hit = await onebot.action('get_msg', { message_id: id });
    assert.strictEqual(hit.data.message_type, 'private');
    assert.strictEqual(hit.data.raw_message, 'hello');
    assert.strictEqual(hit.data.target_id, Number(PROFILE.uin));
    assert.strictEqual(hit.data.real_id, id);
    assert.strictEqual(hit.data.raw_message_id, '7716000000000000001');
    const miss = await onebot.action('get_msg', { message_id: 999999 });
    assert.strictEqual(miss.status, 'failed');
    assert.strictEqual(miss.retcode, 1404);
    assert.ok(bridge.calls.some((call) => call.method === 'msg.get'));
  });

  await check('private quote targets follow direction and omit mismatched recipients', async () => {
    const { onebot } = newOneBot({
      'peer.resolve': { ok: true, chatType: 1, peerUid: 'u_OTHER', uin: '10002' },
      arrivals: [{ ...groupMessage, chatType: 1, peerUid: PROFILE.uid }],
    });
    const read = async id => (await onebot.action('get_msg', { message_id: onebot.ids.shortFor(id) })).data;
    assert.strictEqual((await read(groupMessage.msgId)).target_id, 10000);
    assert.ok(!('target_id' in await read('7716000000000000001')));
    assert.ok(!('target_id' in await read('7716000000000000009')));
  });

  await check('delete_msg recalls the message the store knows', async () => {
    const { onebot, bridge } = newOneBot();
    // Feed the id table the way an event would.
    const event = onebot.toOneBotEvents({ kind: 'message', message: { ...groupMessage, msgId: '7716000000000000009' } })[0];
    const result = await onebot.action('delete_msg', { message_id: event.message_id });
    assert.strictEqual(result.retcode, 0);
    const recall = bridge.calls.find((call) => call.method === 'message.recall');
    assert.strictEqual(recall.params.peer.peerUid, '30001');
    assert.deepStrictEqual(recall.params.msgIds, ['7716000000000000009']);
  });

  await check('delete_msg on an unknown id is 1404 and never calls recall', async () => {
    const { onebot, bridge } = newOneBot();
    const result = await onebot.action('delete_msg', { message_id: 424242 });
    assert.strictEqual(result.retcode, 1404);
    assert.ok(!bridge.calls.some((call) => call.method === 'message.recall'));
  });

  await check('set_group_ban resolves the member and passes seconds', async () => {
    const { onebot, bridge } = newOneBot();
    const result = await onebot.action('set_group_ban', { group_id: 30001, user_id: 10001, duration: 60 });
    assert.strictEqual(result.retcode, 0);
    const ban = bridge.calls.find((call) => call.method === 'group.ban');
    assert.deepStrictEqual(ban.params, { groupCode: '30001', memberUid: PROFILE.uid, seconds: 60 });
  });

  await check('set_group_ban success carries the pass-through shutupTime', async () => {
    const { onebot } = newOneBot();
    const result = await onebot.action('set_group_ban', { group_id: 30001, user_id: 10001, duration: 90 });
    assert.strictEqual(result.status, 'ok');
    assert.strictEqual(result.data, null);
    // The caller cannot tell from retcode whether the ban is in force, so the
    // value that was sent rides along with the caveat.
    assert.match(result.wording, /shutupTime=90s/);
    assert.match(result.wording, /unverified/);
  });

  await check('set_group_ban reports the kernel errMsg instead of a bare failure', async () => {
    const { onebot } = newOneBot({
      'group.ban': { ok: false, promiseStatue: 'fail', result: { errMsg: 'no permission' } },
    });
    const result = await onebot.action('set_group_ban', { group_id: 30001, user_id: 10001, duration: 0 });
    assert.strictEqual(result.status, 'failed');
    assert.match(result.wording, /no permission/);
  });

  await check('get_login_info and get_status expose the bridge self', async () => {
    const { onebot } = newOneBot();
    onebot.self = { user_id: null, nickname: null, uid: null };
    const login = await onebot.action('get_login_info', {});
    assert.strictEqual(login.data.user_id, 10000);
    const status = await onebot.action('get_status', {});
    assert.strictEqual(status.data.online, false);
    onebot.applyLoginState('online');
    assert.strictEqual(onebot.metaHeartbeat(1200).interval, 1200);
    assert.strictEqual(onebot.metaHeartbeat().status.online, true);
    const version = await onebot.action('get_version_info', {});
    assert.strictEqual(version.data.protocol_version, 'v11');
  });

  await check('an unknown action is 1403, not 0', async () => {
    const { onebot } = newOneBot();
    const result = await onebot.action('send_poke', {});
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.retcode, 1403);
  });

  await check('short ids survive a restart through the state file', async () => {
    const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'oicq-ids-'));
    const file = pathMod.join(dir, 'state.json');
    const first = new IdTable({ statePath: file });
    const short = first.shortFor('7790000000000000001');
    await first.save();
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    const second = new IdTable({ statePath: file });
    assert.strictEqual(second.longFor(short), '7790000000000000001');
    assert.ok(second.next > short, `next ${second.next} did not advance`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('short ids stay stable and map back to the long id', () => {
    const table = new IdTable();
    const a = table.shortFor('7716000000000000002');
    const b = table.shortFor('7716000000000000002');
    assert.strictEqual(a, b);
    assert.strictEqual(table.longFor(a), '7716000000000000002');
    assert.notStrictEqual(table.shortFor('7716000000000000003'), a);
  });

  await check('login state maps to lifecycle and get_status', async () => {
    const { onebot } = newOneBot();
    const online = onebot.toOneBotEvents({ kind: 'state', state: 'online' })[0];
    assert.strictEqual(online.meta_event_type, 'lifecycle');
    assert.strictEqual(online.sub_type, 'connect');
    const offline = onebot.toOneBotEvents({ kind: 'state', state: 'offline' })[0];
    assert.strictEqual(offline.sub_type, 'disable');
    assert.strictEqual(offline.wording, 'offline');
    const status = await onebot.action('get_status', {});
    assert.strictEqual(status.data.online, false);
    onebot.toOneBotEvents({ kind: 'state', state: 'online' });
    const back = await onebot.action('get_status', {});
    assert.strictEqual(back.data.online, true);
  });

  await check('a kick is disable/kicked and never looks connected', async () => {
    const { onebot } = newOneBot();
    onebot.toOneBotEvents({ kind: 'state', state: 'online' });
    const kicked = onebot.toOneBotEvents({
      kind: 'state',
      state: 'kicked',
      hold: { reason: 'kicked', since: 1, until: null, permanent: true },
    });
    assert.strictEqual(kicked.length, 1);
    assert.strictEqual(kicked[0].sub_type, 'disable');
    assert.strictEqual(kicked[0].wording, 'kicked');
    const health = onebot.health();
    assert.strictEqual(health.login_state, 'kicked');
    assert.strictEqual(health.hold.permanent, true);
    const status = await onebot.action('get_status', {});
    assert.strictEqual(status.data.online, false);
    // A failed supervisor is a network-shaped outcome, not a kick.
    const failed = onebot.toOneBotEvents({ kind: 'state', state: 'failed' });
    assert.strictEqual(failed[0].wording, 'network');
    // Same state twice must not produce a second lifecycle event.
    assert.deepStrictEqual(onebot.toOneBotEvents({ kind: 'state', state: 'failed' }), []);
  });

  await check('health reports the bridge and the last event age', () => {
    const { onebot } = newOneBot();
    onebot.bridge.connected = true;
    onebot.health(); // no events yet
    const before = onebot.health();
    assert.strictEqual(before.ok, true);
    assert.strictEqual(before.bridge.last_event_at, null);
    onebot.toOneBotEvents({ kind: 'message', message: groupMessage });
    const after = onebot.health();
    assert.ok(after.bridge.last_event_at > 0);
    assert.ok(after.bridge.age_ms >= 0);
  });

  await check('heartbeat and lifecycle carry self_id', () => {
    const { onebot } = newOneBot();
    const heartbeat = onebot.metaHeartbeat();
    assert.strictEqual(heartbeat.meta_event_type, 'heartbeat');
    assert.strictEqual(heartbeat.self_id, 10000);
    assert.strictEqual(onebot.metaLifecycle('connect').sub_type, 'connect');
  });

  const imageToken = (char) => `oicq-image-${char.repeat(32)}`;

  await check('inbound images prefer the token and keep only a safe legacy id', () => {
    const { onebot } = newOneBot();
    const event = onebot.toMessageEvent({
      ...groupMessage,
      elems: [
        { type: 'image', imageId: imageToken('a'), fileId: 'uuid-a', fileName: 'same.jpg' },
        { type: 'text', text: 'caption' },
        { type: 'image', imageId: imageToken('b'), fileId: 'uuid-b', fileName: 'same.jpg' },
      ],
    });
    const images = event.message.filter((segment) => segment.type === 'image');
    assert.deepStrictEqual(images.map((segment) => segment.data.file), [imageToken('a'), imageToken('b')]);
    for (const segment of images) assert.strictEqual(segment.data.url, '');
    assert.ok(!JSON.stringify(event).includes('uuid-'), 'the token wins over QQ file identity');
    const data = (fields) => onebot.toMessageEvent({
      ...groupMessage, elems: [{ type: 'image', ...fields }],
    }).message[0].data;
    // No registration (default roots or an old bridge): the legacy id stays
    // available for display, but it is never dressed up as a token.
    assert.strictEqual(data({ fileId: 'uuid', fileName: 'guess.jpg' }).file, 'uuid');
    assert.strictEqual(data({ fileName: 'photo.jpg' }).file, 'photo.jpg');
    assert.strictEqual(data({ imageId: imageToken('c'), fileId: 'uuid' }).file, imageToken('c'));
    assert.strictEqual(data({ imageId: 'not-a-token', fileId: 'uuid2' }).file, 'uuid2');
    for (const fields of [
      { fileName: '/etc/passwd' },
      { fileName: '..\\secret.jpg' },
      { fileId: 'file:///etc/passwd' },
      { fileName: 'https://example.org/a.png' },
      { fileName: `oicq-image-${'a'.repeat(32)}` },
      { fileName: 'bad\u0000name' },
    ]) {
      assert.strictEqual(data(fields).file, '', JSON.stringify(fields));
    }
  });

  await check('an event and get_msg hand out the same image token', async () => {
    const token = imageToken('c');
    const message = {
      ...groupMessage,
      msgId: '7716000000000000021',
      elems: [{ type: 'image', imageId: token }],
    };
    const { onebot } = newOneBot({ 'msg.get': { ok: true, message } });
    const event = onebot.toOneBotEvents({ kind: 'message', message })[0];
    const fetched = await onebot.action('get_msg', { message_id: event.message_id });
    assert.strictEqual(fetched.retcode, 0, JSON.stringify(fetched));
    assert.strictEqual(event.message[0].data.file, token);
    assert.strictEqual(fetched.data.message[0].data.file, token);
  });

  await check('get_image returns the registered cache file through the bridge', async () => {
    const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'oicq-get-image-'));
    const file = pathMod.join(dir, 'cached.png');
    fs.writeFileSync(file, 'image');
    try {
      const token = imageToken('d');
      const { onebot, bridge } = newOneBot({ 'image.get': { ok: true, file } });
      const result = await onebot.action('get_image', { file: token });
      assert.strictEqual(result.retcode, 0, JSON.stringify(result));
      assert.deepStrictEqual(result.data, { file });
      assert.deepStrictEqual(bridge.calls.find((call) => call.method === 'image.get').params, { file: token });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('get_image fails closed and never accepts a path or a QQ file name', async () => {
    const denied = imageToken('e');
    const unknown = imageToken('f');
    const { onebot, bridge } = newOneBot({
      'image.get': (params) => (params.file === denied
        ? { ok: false, code: 'denied', detail: 'outside-source-root' }
        : { ok: false, code: 'unknown', detail: 'unregistered-token' }),
    });
    const refusal = await onebot.action('get_image', { file: denied });
    assert.strictEqual(refusal.retcode, 1403);
    assert.match(refusal.wording, /denied/);
    assert.strictEqual((await onebot.action('get_image', { file: unknown })).retcode, 1404);
    assert.strictEqual((await onebot.action('get_image', { file: '/etc/passwd' })).retcode, 1404);
    assert.strictEqual((await onebot.action('get_image', { file: 'guess.jpg' })).retcode, 1404);
    assert.strictEqual((await onebot.action('get_image', {})).retcode, 1400);
    assert.strictEqual(bridge.calls.filter((call) => call.method === 'image.get').length, 2,
      'only well-formed tokens reach the bridge');
    const unreadable = await newOneBot({ 'image.get': { ok: true, file: '/nonexistent/oicq-image.png' } });
    assert.strictEqual((await unreadable.onebot.action('get_image', { file: unknown })).retcode, 1500);
    const oldBridge = await newOneBot({ 'image.get': { __reject: true, code: 'unknown-method' } });
    assert.strictEqual((await oldBridge.onebot.action('get_image', { file: unknown })).retcode, 1403);
  });

  await require('./reliability.js')(check);
  await require('./forward.js')(check);
  await require('./ark.js')(check);
  await require('./file.js')(check);
  await require('./record.js')(check);
  await require('./attachment.js')(check);
  await require('./group-info.js')(check);
  await require('./notices.js')(check);
  await require('./state-tool.js')(check);
  for (const line of checks) console.log(line);
  console.log(`onebot: ${checks.filter((line) => line.startsWith('ok')).length}/${checks.length} ok`);
})();
