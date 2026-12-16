'use strict';
const assert = require('node:assert/strict');
const { OneBot } = require('../src/onebot');

module.exports = async function groupInfo(check) {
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
    group.ownerUid = rows[0].uid = '';
    assert.equal((await bot.action('get_group_member_info', params)).data.role, undefined);
    rows[0].role = 'owner';
    assert.equal((await bot.action('get_group_member_info', params)).data.role, 'owner');
    assert.notEqual((await bot.action('get_group_member_list', { group_id: 30002 })).retcode, 0);
  });
};
