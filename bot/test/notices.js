'use strict';

const assert = require('node:assert/strict');
const { OneBot } = require('../src/onebot');
// Normalized bridge payload. Keep the release tests independent of the
// runtime source tree, which tests the raw QQ conversion separately.
const grayTip = {
  msgId: '7000000000000000106', chatType: 2, peerUid: '200001',
  senderUid: 'u_SENDER', senderUin: '10002', time: 1796282000,
  elems: [{ type: 'grayTip', hidden: true,
    revoke: { operatorUid: 'u_SENDER', origMsgSenderUid: 'u_SENDER' } }],
};

function setup() {
  const bot = new OneBot();
  bot.self = { uid: 'u_SELF', user_id: 10000 };
  const message = structuredClone(grayTip);
  const revoke = message.elems[0].revoke;
  const emit = (kind = 'recall') => bot.toOneBotEvents({ kind, message, operator: message.senderUid });
  return { bot, message, revoke, emit };
}

module.exports = async function notices(check) {
  await check('captured gray tip maps to one recall with the original short ID', () => {
    const { bot, message, emit } = setup();
    const id = bot.ids.shortFor(message.msgId);
    const [notice] = emit('message');
    assert.equal(notice.notice_type, 'group_recall');
    assert.equal(notice.group_id, 200001);
    assert.equal(notice.message_id, id);
    assert.equal(notice.user_id, 10002);
    assert.equal(notice.operator_id, 10002);
    assert.deepEqual(emit(), []);
    assert.equal(bot.stats.recalls, 1);
  });
  await check('moderator identity is independent from the sender and required for groups', () => {
    const { revoke, emit } = setup();
    revoke.operatorUid = 'u_ADMIN';
    assert.deepEqual(emit(), []);
    revoke.operatorUin = '10003';
    const [notice] = emit();
    assert.equal(notice.operator_id, 10003);
    assert.equal(notice.user_id, 10002);
    assert.equal(notice.raw.operatorUid, 'u_ADMIN');
  });
  await check('self moderation and the cached original author resolve separately', () => {
    const { revoke, emit } = setup();
    revoke.operatorUid = 'u_SELF';
    revoke.origMsgSenderUid = 'u_OTHER';
    assert.deepEqual(emit(), []);
    revoke.origMsgSenderUin = '10004';
    const [notice] = emit();
    assert.equal(notice.operator_id, 10000);
    assert.equal(notice.user_id, 10004);
  });
  await check('private recalls omit group-only fields', () => {
    const { message, emit } = setup();
    message.chatType = 1;
    const [notice] = emit();
    assert.equal(notice.notice_type, 'friend_recall');
    assert.equal(notice.user_id, 10002);
    assert.ok(!('operator_id' in notice) && !('group_id' in notice));
  });
  await check('unknown gray tips, malformed peers and unsafe IDs do not become notices', () => {
    const { message, emit } = setup();
    message.peerUid = 'u_UNKNOWN';
    assert.deepEqual(emit(), []);
    message.peerUid = grayTip.peerUid;
    message.msgId = Number(grayTip.msgId);
    assert.deepEqual(emit(), []);
    message.msgId = grayTip.msgId;
    delete message.elems[0].revoke;
    assert.deepEqual(emit(), []);
    assert.deepEqual(emit('message'), []);
  });
};
