'use strict';
const assert = require('node:assert/strict');
const { OneBot } = require('../src/onebot');

module.exports = async function groupInfo(check) {
  await check('group sender roles expire and cannot transfer to another sender or a private event', () => {
    const bot = new OneBot({ bridge: {} });
    const message = { chatType: 2, peerUid: '30001', senderUid: 'u_B', senderUin: '10002', msgId: '113',
      senderRole: { groupId: '30001', uid: 'u_B', role: 'admin', uin: '10002', expires: Date.now() + 60000 } };
    const role = change => bot.toMessageEvent({ ...message, ...change }).sender.role;
    assert.equal(role({}), 'admin');
    assert.equal(role({ chatType: 1 }), undefined);
    assert.equal(role({ peerUid: '30002' }), undefined);
    assert.equal(role({ senderUid: 'u_A' }), undefined);
    assert.equal(role({ senderUin: '10003' }), undefined);
    message.senderRole.expires = Date.now() - 1;
    assert.equal(role({}), undefined);
  });
  await check('group queries join legacy owner by group and uid, with partial profile coverage', async () => {
    const group = { groupId: '30001', name: 'A', maxMember: 500, memberCount: 3, ownerUid: 'u_A' };
    const rows = [{ uid: 'u_A', uin: '10001', nick: 'A', cardName: 'B' },
      { uid: 'u_B', uin: '10002', nick: 'A' }, { uid: 'u_C', uin: null }];
    const bot = new OneBot({ bridge: { request: async method => {
      if (method === 'group.list') return { ok: true, groups: [{ groupId: '30002', ownerUid: 'u_B' }, group] };
      assert.equal(method, 'group.members');
      return { ok: true, complete: true, groupId: '30001', members: rows };
    } } });
    const params = { group_id: 30001, user_id: 10001 };
    const info = await bot.action('get_group_info', params);
    assert.deepEqual(info.data, { group_id: 30001, group_name: 'A', member_count: 3, max_member_count: 500 });
    const members = await bot.action('get_group_member_list', params);
    assert.equal(members.truncated, true);
    assert.equal(members.data.length, 2);
    assert.deepEqual(members.data[0], { ...params, nickname: 'A', card: 'B', role: 'owner' });
    assert.deepEqual((await bot.action('get_group_member_info', params)).data, members.data[0]);
    assert.equal(members.data[1].role, undefined);
    rows[1].role = 'admin';
    assert.equal((await bot.action('get_group_member_info', { ...params, user_id: 10002 })).data.role, 'admin');
    group.ownerUid = rows[0].uid = '';
    assert.equal((await bot.action('get_group_member_info', params)).data.role, undefined);
    rows[0].role = 'owner';
    assert.equal((await bot.action('get_group_member_info', params)).data.role, 'owner');
    assert.notEqual((await bot.action('get_group_member_list', { group_id: 30002 })).retcode, 0);
  });
};
