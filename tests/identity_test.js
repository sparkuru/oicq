'use strict';
// Harness for runtime/identity.js — uid ↔ uin ↔ name ↔ group (T3.3).
//
//   node tests/identity_test.js
//
// The observation shapes come from real events: the recent-contact payload in
// archive/bot/kernel-api.md §4.4 and the profile event in §4.5, with values
// replaced by placeholders.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createIdentityDirectory } = require(path.join(__dirname, '..', 'runtime', 'identity.js'));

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

const recent = {
  cmdName: 'nodeIKernelRecentContactListener/onFirstScreenRecentContactListChanged',
  payload: {
    listType: 1,
    sortedContactList: ['7716370140363583042', '7716370140363583046'],
    changedList: [
      {
        id: 'u_PEER_A', contactId: '7716370140363583042', chatType: 1,
        senderUid: 'u_PEER_A', senderUin: '10001',
        peerUid: 'u_PEER_A', peerUin: '10001', peerName: '好友甲', sendNickName: '好友甲',
      },
      {
        id: 'u_PEER_B', contactId: '7716370140363583044', chatType: 1,
        senderUid: 'u_PEER_B', senderUin: '10002',
        peerUid: 'u_PEER_B', peerUin: '10002', peerName: '好友乙',
      },
      {
        id: '30001', contactId: '7716370140363583046', chatType: 2,
        senderUid: 'u_MEMBER', senderUin: '10003',
        peerUid: '30001', peerUin: '30001', peerName: '测试群',
        sendNickName: '群成员丙',
      },
    ],
  },
};

const profile = {
  cmdName: 'onProfileSimpleChanged',
  payload: {
    profileList: [
      { uid: 'u_PEER_A', uin: '10001', nick: '好友甲' },
      { uid: 'u_MEMBER', uin: '10003', nick: '群成员丙' },
    ],
  },
};

check('recent contacts give uid, uin and name for friends and groups', () => {
  const dir = createIdentityDirectory();
  assert.strictEqual(dir.observeRecent(recent.payload), 3);
  const byUin = dir.resolve({ uin: '10001' });
  assert.strictEqual(byUin.ok, true);
  assert.strictEqual(byUin.peerUid, 'u_PEER_A');
  assert.strictEqual(byUin.displayName, '好友甲');
  assert.strictEqual(byUin.chatType, 1);
  const group = dir.resolve({ groupId: '30001' });
  assert.strictEqual(group.ok, true);
  assert.strictEqual(group.chatType, 2);
  assert.strictEqual(group.displayName, '测试群');
  // The last speaker inside the group is a person, not a group.
  assert.strictEqual(dir.resolve({ uin: '10003' }).peerUid, 'u_MEMBER');
});

check('two sources raise confidence, one source stays lower', () => {
  const dir = createIdentityDirectory();
  dir.observeRecent(recent.payload);
  const once = dir.resolve({ uin: '10001' });
  dir.observeProfile(profile.payload);
  const twice = dir.resolve({ uin: '10001' });
  assert.ok(twice.confidence > once.confidence, `${once.confidence} → ${twice.confidence}`);
  assert.ok(twice.confidence <= 1);
});

check('name resolves only when unique, otherwise chat-ambiguous', () => {
  const dir = createIdentityDirectory();
  dir.observeRecent(recent.payload);
  const ok = dir.resolve({ name: '好友甲' });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.peerUid, 'u_PEER_A');
  assert.strictEqual(ok.confidence, 0.5, 'name-only is the weakest evidence');

  dir.observePerson({ uid: 'u_OTHER', uin: '10009', peerName: '好友甲' }, 'buddy');
  const clash = dir.resolve({ name: '好友甲' });
  assert.strictEqual(clash.ok, false);
  assert.strictEqual(clash.code, 'chat-ambiguous');
  assert.strictEqual(clash.candidates.length, 2);
});

check('unknown uids are queued for backfill and cleared on first sight', () => {
  const dir = createIdentityDirectory();
  const miss = dir.resolve({ uid: 'u_LATE' });
  assert.strictEqual(miss.ok, false);
  assert.strictEqual(miss.code, 'unknown');
  assert.deepStrictEqual(dir.pendingUids(), ['u_LATE']);
  dir.observePerson({ uid: 'u_LATE', uin: '10010', peerName: '迟到' }, 'profile');
  assert.deepStrictEqual(dir.pendingUids(), []);
  assert.strictEqual(dir.resolve({ uin: '10010' }).peerUid, 'u_LATE');
});

check('buddy and group list events fill the same records', () => {
  const dir = createIdentityDirectory();
  dir.observeBuddyList([{ uid: 'u_B1', uin: '10011', nick: '好友一' }], 'buddy');
  dir.observeGroupList([{ groupCode: '200002', groupName: '另一个群' }], 'group-list');
  assert.strictEqual(dir.resolve({ uin: '10011' }).displayName, '好友一');
  assert.strictEqual(dir.resolve({ groupId: '200002' }).displayName, '另一个群');
});

check('entries expire after the TTL', () => {
  let clock = 1_000_000;
  const dir = createIdentityDirectory({ ttlMs: 60_000, now: () => clock });
  dir.observePerson({ uid: 'u_OLD', uin: '10012', peerName: '会过期' }, 'recent');
  assert.strictEqual(dir.resolve({ uin: '10012' }).ok, true);
  clock += 61_000;
  assert.strictEqual(dir.resolve({ uin: '10012' }).ok, false);
  assert.strictEqual(dir.prune(), 1);
});

check('snapshot/restore keeps both directions', () => {
  const dir = createIdentityDirectory();
  dir.observeRecent(recent.payload);
  dir.observeGroupList([{ groupCode: '200003', groupName: '群三' }]);
  const clone = createIdentityDirectory();
  const { restored } = clone.restore(JSON.parse(JSON.stringify(dir.snapshot())));
  // 3 people (A, B, the group's last speaker) + 2 groups (30001, 200003)
  assert.strictEqual(restored, 5);
  assert.strictEqual(clone.resolve({ uin: '10002' }).peerUid, 'u_PEER_B');
  assert.strictEqual(clone.resolve({ groupId: '200003' }).displayName, '群三');
});

// --- T3.3 wiring: the three real source shapes -----------------------------
// Copied field-for-field from the capture, values replaced. Anything that is
// not in these objects is not in the payload either, so a test that passes here
// is a claim about the real frame.

const nodeStoreProfiles = {
  cmdName: 'onProfileSimpleChanged',
  cmdType: 'emit',
  payload: {
    profiles: {
      u_PEER_A: {
        uid: 'u_PEER_A', uin: '10001', coreInfo: { uid: 'u_PEER_A', uin: '10001', nick: '好友甲', remark: '' }, baseInfo: { longNick: '' },
      },
      u_MEMBER: {
        uid: 'u_MEMBER', uin: '10003', coreInfo: { uid: 'u_MEMBER', uin: '10003', nick: '群成员丙', remark: '' }, baseInfo: null,
      },
    },
  },
};

const groupListEvent = {
  cmdName: 'onGroupListUpdate',
  cmdType: 'emit',
  payload: {
    updateType: 1,
    groupList: [{
      groupCode: '30001',
      groupUin: '2189368794',
      groupName: '测试群',
      memberCount: 3,
      maxMember: 500,
      groupOwnerId: { memberUin: '0', memberUid: 'u_OWNER', memberQid: '' },
    }],
  },
};

const memberPageOne = {
  info: {
    sceneId: '30001_groupMemberList_MainWindow',
    groupCode: '30001',
    ids: [
      { uid: 'u_OWNER', index: 0 },
      { uid: 'u_MEMBER', index: 1 },
      { uid: 'u_STRANGER', index: 2 },
    ],
    infos: {},
    hasPrev: false,
    hasNext: false,
    hasRobot: false,
  },
};

check('NodeStore profile event is keyed by uid and read through coreInfo', () => {
  const dir = createIdentityDirectory();
  const seen = dir.observeProfile(nodeStoreProfiles.payload, 'profile');
  assert.strictEqual(seen, 2);
  const hit = dir.resolve({ uin: '10003' });
  assert.strictEqual(hit.ok, true);
  assert.strictEqual(hit.peerUid, 'u_MEMBER');
  assert.strictEqual(hit.displayName, '群成员丙');
});

check('group list event carries groupCode, groupUin and memberCount', () => {
  const dir = createIdentityDirectory();
  assert.strictEqual(dir.observeGroupList(groupListEvent.payload, 'group-list'), 1);
  const group = dir.resolve({ groupId: '30001' });
  assert.strictEqual(group.ok, true);
  assert.strictEqual(group.displayName, '测试群');
  const listed = dir.groupIds();
  assert.strictEqual(listed.length, 1);
  assert.strictEqual(listed[0].uin, '2189368794');
  assert.strictEqual(listed[0].memberCount, 3);
});

check('group owner and capacity survive restore and follow new group observations', () => {
  const dir = createIdentityDirectory();
  dir.observeGroupList(groupListEvent.payload);
  dir.observeMemberList(memberPageOne);
  const restored = createIdentityDirectory();
  restored.restore(JSON.parse(JSON.stringify(dir.snapshot())));
  assert.strictEqual(restored.groupIds()[0].maxMember, 500);
  assert.strictEqual(restored.groupMembers('30001').members[0].role, 'owner');
  restored.observeGroupList({ groupList: [{ groupCode: '30001', memberCount: 4,
    maxMember: 1000, groupOwnerId: { memberUid: 'u_MEMBER' } }] });
  const result = restored.groupMembers('30001');
  assert.strictEqual(result.expected, 4);
  assert.strictEqual(restored.groupIds()[0].maxMember, 1000);
  assert.strictEqual(result.members[0].role, undefined);
  assert.strictEqual(result.members[1].role, 'owner');
});

check('member pages build membership, and coverage waits for profiles', () => {
  const dir = createIdentityDirectory();
  dir.observeGroupList(groupListEvent.payload, 'group-list');
  assert.strictEqual(dir.observeMemberList(memberPageOne, 'member-list'), 3);
  assert.deepStrictEqual(dir.memberUids('30001'), ['u_OWNER', 'u_MEMBER', 'u_STRANGER']);
  const before = dir.groupMembers('30001');
  assert.strictEqual(before.complete, true, 'hasNext:false marks the scene complete');
  assert.strictEqual(before.members.length, 3);
  assert.strictEqual(before.members[0].uin, null, 'membership alone has no uin');
  // The third member was never seen by any profile source: it is queued.
  assert.ok(dir.pendingUids().includes('u_STRANGER'));

  dir.observeProfile(nodeStoreProfiles.payload, 'profile');
  const after = dir.groupMembers('30001');
  assert.strictEqual(after.members[1].uin, '10003');
  assert.strictEqual(after.members[1].displayName, '群成员丙');
  const coverage = dir.coverage('30001');
  assert.strictEqual(coverage.total, 3);
  assert.strictEqual(coverage.withUin, 1);
  assert.ok(Math.abs(coverage.uinRatio - 1 / 3) < 1e-9);
});

check('live Map roles are scoped to group and account and never survive restart', () => {
  let stamp = 100;
  const dir = createIdentityDirectory({ now: () => stamp });
  const admin = { uid: 'u_MEMBER', uin: '10003', role: 3 };
  const page = { ...memberPageOne.info, infos: new Map([
    ['u_MEMBER', admin], ['u_OWNER', { uid: 'u_OWNER', uin: '10001', role: 4 }],
    ['u_STRANGER', { uid: 'u_STRANGER', uin: '10004', role: 2 }],
  ]) };
  dir.observeGroupList(groupListEvent.payload);
  dir.observeMemberList(page);
  const role = () => dir.memberRole('30001', admin.uid, admin.uin)?.role;
  assert.deepStrictEqual(dir.groupMembers('30001').members.map(m => m.role), ['owner', 'admin', 'member']);
  assert.strictEqual(role(), 'admin');
  assert.strictEqual(dir.memberRole('30002', admin.uid, admin.uin), null);
  assert.strictEqual(dir.memberRole('30001', admin.uid, '10004'), null);
  const restored = createIdentityDirectory({ now: () => stamp });
  restored.restore(dir.snapshot());
  assert.strictEqual(restored.hasFreshMemberPage('30001'), false);
  assert.strictEqual(restored.memberRole('30001', admin.uid, admin.uin), null);
  for (const change of [{ role: 2 }, { role: 9 }, { role: 4 }, { isDelete: true }, { uid: 'u_OTHER' }]) {
    dir.observeMemberInfo({ groupCode: '30001', members: new Map([[admin.uid, { ...admin, ...change }]]) });
    assert.strictEqual(role(), change.role === 2 ? 'member' : undefined);
  }
  dir.observeMemberList(page);
  assert.strictEqual(role(), 'admin');
  stamp += 60000;
  assert.strictEqual(dir.hasFreshMemberPage('30001'), false);
  assert.strictEqual(role(), undefined);
});

check('member info event fills uin and card name inline', () => {
  const dir = createIdentityDirectory();
  dir.observeMemberInfo({
    groupCode: '30001',
    dataSource: 0,
    members: {
      u_MEMBER: { uid: 'u_MEMBER', uin: '10003', cardName: '群名片丙', nick: '群成员丙' },
    },
  }, 'member-info');
  const row = dir.groupMembers('30001').members[0];
  assert.strictEqual(row.uin, '10003');
  assert.strictEqual(row.cardName, '群名片丙');
  assert.strictEqual(row.displayName, '群名片丙', 'the group card wins over the account nick');
  // The account nickname is kept separately, not overwritten by the card.
  assert.strictEqual(dir.lookup('u_MEMBER').displayName, '群成员丙');
});

check('self comes from GlobalDataApi and lands in the summary', () => {
  const dir = createIdentityDirectory();
  dir.setSelf({ account: '10000', uin: '10000', uid: 'u_SELF', nickName: '机器人' }, 'global-data');
  assert.deepStrictEqual(dir.self(), { uid: 'u_SELF', uin: '10000', nickName: '机器人' });
  assert.strictEqual(dir.summary().selfUid, 'u_SELF');
  assert.strictEqual(dir.resolve({ uin: '10000' }).peerUid, 'u_SELF');
});

check('a friend and a group with the same name is chat-ambiguous, not a coin flip', () => {
  const dir = createIdentityDirectory();
  dir.observeGroupList([{ groupCode: '30001', groupName: '测试群乙' }], 'group-list');
  dir.observePerson({ uid: 'u_SAME', uin: '10020', peerName: '测试群乙' }, 'recent');
  const clash = dir.resolve({ name: '测试群乙' });
  assert.strictEqual(clash.ok, false);
  assert.strictEqual(clash.code, 'chat-ambiguous');
  assert.deepStrictEqual(clash.candidates.map((c) => c.chatType).sort(), [1, 2]);
});

check('an unknown uin queues itself and clears when the profile lands', () => {
  let clock = 5_000_000;
  const dir = createIdentityDirectory({ ttlMs: 600_000, backfillAfterMs: 1_000, now: () => clock });
  assert.strictEqual(dir.resolve({ uin: '10030' }).ok, false);
  assert.deepStrictEqual(dir.pendingEntries().map((e) => [e.kind, e.value]), [['uin', '10030']]);
  assert.deepStrictEqual(dir.backfillUids(10), [], 'a uin has no uid to ask for');
  dir.observeProfile({ profiles: { u_NEW: { uid: 'u_NEW', uin: '10030', coreInfo: { nick: '新朋友' } } } }, 'profile');
  assert.deepStrictEqual(dir.pendingEntries(), []);
  assert.strictEqual(dir.resolve({ uin: '10030' }).displayName, '新朋友');
});

check('backfill hands out member uids once per interval', () => {
  let clock = 9_000_000;
  const dir = createIdentityDirectory({ ttlMs: 600_000, backfillAfterMs: 30_000, now: () => clock });
  dir.observeMemberList(memberPageOne, 'member-list');
  const first = dir.backfillUids(10);
  assert.deepStrictEqual(first.sort(), ['u_MEMBER', 'u_OWNER', 'u_STRANGER']);
  dir.markBackfill(first);
  assert.deepStrictEqual(dir.backfillUids(10), [], 'just-asked uids are not asked again');
  clock += 31_000;
  assert.strictEqual(dir.backfillUids(10).length, 3);
});

check('snapshot/restore keeps membership and the self record', () => {
  const dir = createIdentityDirectory();
  dir.observeGroupList(groupListEvent.payload, 'group-list');
  dir.observeMemberList(memberPageOne, 'member-list');
  dir.observeProfile(nodeStoreProfiles.payload, 'profile');
  dir.setSelf({ uid: 'u_SELF', uin: '10000', nickName: '机器人' }, 'global-data');
  const clone = createIdentityDirectory();
  const result = clone.restore(JSON.parse(JSON.stringify(dir.snapshot())));
  assert.strictEqual(result.members, 3);
  assert.strictEqual(clone.groupMembers('30001').members.length, 3);
  assert.strictEqual(clone.self().uin, '10000');
  assert.strictEqual(clone.resolve({ uin: '10003' }).peerUid, 'u_MEMBER');
});

check('buddy categories are friend evidence; self is filtered by uid/uin even when it arrives later', () => {
  const dir = createIdentityDirectory();
  assert.strictEqual(dir.observeBuddyList({
    buddyCategory: [
      { categoryId: 9, buddyUids: ['u_SELF', 'u_FRIEND_A', 'u_FRIEND_A'] },
      { categoryId: 0, buddyUids: ['u_FRIEND_B'] },
    ],
  }), 3, 'duplicate uids count once');
  // Before self is known no category is treated as self.
  assert.deepStrictEqual(dir.friends().map((f) => f.uid).sort(), ['u_FRIEND_A', 'u_FRIEND_B', 'u_SELF']);
  dir.observeProfile({ profiles: {
    u_SELF: { uid: 'u_SELF', uin: '10000', coreInfo: { nick: '机器人' } },
    u_FRIEND_A: { uid: 'u_FRIEND_A', uin: '10001', coreInfo: { nick: '甲' } },
    u_FRIEND_B: { uid: 'u_FRIEND_B', uin: '10002', coreInfo: { nick: '乙' } },
  } });
  dir.setSelf({ uid: 'u_SELF', uin: '10000', nickName: '机器人' }, 'global-data');
  assert.deepStrictEqual(dir.friends().map((f) => f.uid).sort(), ['u_FRIEND_A', 'u_FRIEND_B']);
});

check('a uid listed in two categories still counts in category 9', () => {
  const dir = createIdentityDirectory();
  dir.observeBuddyList({ buddyCategory: [
    { categoryId: 0, buddyUids: ['u_BOTH'] },
    { categoryId: 9, buddyUids: ['u_BOTH'] },
  ] });
  assert.deepStrictEqual(dir.summary().buddy, { uids: 1, category9: 1, category9NonSelf: 0, unmapped: 1 });
});

check('flat buddy lists are friends, while recent contacts and group members are not', () => {
  const dir = createIdentityDirectory();
  dir.observeRecent(recent.payload);
  dir.observeMemberList(memberPageOne);
  assert.deepStrictEqual(dir.friends(), [], 'a recent contact or group member is not a friend');
  assert.strictEqual(dir.observeBuddyList([
    { uid: 'u_FLAT', uin: '10040', nick: '扁平好友' },
    { uid: 'u_FLAT', uin: '10040', nick: '扁平好友' },
  ]), 1, 'the same uid twice is one friend');
  assert.deepStrictEqual(dir.friends().map((f) => [f.uid, f.uin, f.nickname]), [['u_FLAT', '10040', '扁平好友']]);
});

check('self filtering also matches the account uin under another uid', () => {
  const dir = createIdentityDirectory();
  dir.observeBuddyList({ buddyCategory: [{ categoryId: 9, buddyUids: ['u_ALIAS', 'u_KEEP'] }] });
  dir.observeProfile({ profileList: [{ uid: 'u_ALIAS', uin: '10000', nick: '别名' }] });
  dir.setSelf({ uid: 'u_MAIN', uin: '10000', nickName: '机器人' }, 'global-data');
  assert.deepStrictEqual(dir.friends().map((f) => f.uid), ['u_KEEP']);
});

check('friend evidence survives restore, renews on a later list, and expires with the TTL', () => {
  let clock = 1_000_000;
  const dir = createIdentityDirectory({ ttlMs: 60_000, now: () => clock });
  dir.observeBuddyList({ buddyCategory: [{ categoryId: 9, buddyUids: ['u_LATE'] }] });
  clock += 50_000;
  dir.observeBuddyList({ buddyCategory: [{ categoryId: 9, buddyUids: ['u_LATE'] }] });
  // A list that no longer mentions the uid is not a deletion event.
  dir.observeBuddyList({ buddyCategory: [{ categoryId: 9, buddyUids: ['u_OTHER'] }] });
  assert.strictEqual(dir.friends().length, 2);
  clock += 50_000;
  assert.strictEqual(dir.friends().length, 2, 'the second event renewed u_LATE');
  const clone = createIdentityDirectory({ ttlMs: 60_000, now: () => clock });
  clone.restore(JSON.parse(JSON.stringify(dir.snapshot())));
  assert.strictEqual(clone.friends().length, 2, 'the friend flag survives restore');
  clock += 61_000;
  assert.strictEqual(clone.friends().length, 0, 'and expires with the entry');
  clone.observeProfile({ profiles: { u_LATE: { uid: 'u_LATE', uin: '10050', coreInfo: { nick: '迟到的资料' } } } });
  assert.ok(clone.lookup('u_LATE'), 'the profile record is alive');
  assert.strictEqual(clone.friends().length, 0, 'a profile refresh does not resurrect an expired friend');
});

check('identity summary exposes buddy counts without any uid, uin or name', () => {
  const dir = createIdentityDirectory();
  assert.deepStrictEqual(dir.summary().buddy, { uids: 0, category9: 0, category9NonSelf: 0, unmapped: 0 });
  dir.observeBuddyList({
    buddyCategory: [
      { categoryId: 9, buddyUids: ['u_SELF', 'u_X'] },
      { categoryId: 0, buddyUids: ['u_Y', 'u_Y'] },
    ],
  });
  assert.deepStrictEqual(dir.summary().buddy, { uids: 3, category9: 2, category9NonSelf: 0, unmapped: 3 });
  dir.observeBuddyList({ buddyCategory: [{ categoryId: 9, buddyUids: ['u_X'] }] });
  assert.strictEqual(dir.summary().buddy.uids, 3, 'counts are deduplicated across events');
  dir.observeProfile({ profiles: {
    u_SELF: { uid: 'u_SELF', uin: '10000' },
    u_X: { uid: 'u_X', uin: '10001' },
    u_Y: { uid: 'u_Y', uin: '10002' },
  } });
  dir.setSelf({ uid: 'u_SELF', uin: '10000' }, 'global-data');
  const buddy = dir.summary().buddy;
  assert.deepStrictEqual(buddy, { uids: 3, category9: 2, category9NonSelf: 1, unmapped: 0 });
  const json = JSON.stringify(buddy);
  for (const secret of ['u_SELF', 'u_X', 'u_Y', '10000', '10001', '10002']) {
    assert.ok(!json.includes(secret), `summary leaked ${secret}`);
  }
});

(async () => {
  await checkAsync('save writes 0600 and load restores', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-identity-'));
    const file = path.join(tmp, 'identity.json');
    const dir = createIdentityDirectory({ persistPath: file });
    dir.observeRecent(recent.payload);
    assert.strictEqual(await dir.save(), true);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    const reopened = createIdentityDirectory({ persistPath: file });
    // 3 people + the group row carried by the recent-contact payload
    assert.strictEqual((await reopened.load()).restored, 4);
    assert.strictEqual(reopened.resolve({ uin: '10001' }).peerUid, 'u_PEER_A');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (const line of checks) console.log(line);
  console.log(`identity: ${checks.filter((l) => l.startsWith('ok')).length}/${checks.length} ok`);
})();
