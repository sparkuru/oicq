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
        id: '199368794', contactId: '7716370140363583046', chatType: 2,
        senderUid: 'u_MEMBER', senderUin: '10003',
        peerUid: '199368794', peerUin: '199368794', peerName: '测试群',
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
  const group = dir.resolve({ groupId: '199368794' });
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
  // 3 people (A, B, the group's last speaker) + 2 groups (199368794, 200003)
  assert.strictEqual(restored, 5);
  assert.strictEqual(clone.resolve({ uin: '10002' }).peerUid, 'u_PEER_B');
  assert.strictEqual(clone.resolve({ groupId: '200003' }).displayName, '群三');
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
