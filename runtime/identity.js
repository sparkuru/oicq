'use strict';
// Identity directory: uid ↔ uin ↔ display name ↔ group ↔ group membership (T3.3).
//
// The OneBot layer speaks user_id / group_id; QQ's kernels speak uid (u_…) and
// uin. Nothing exposes a "list" call that returns both: the mapping arrives in
// events, from three independent places, and this module is where they meet.
//
//   1. recent contacts — `onFirstScreenRecentContactListChanged.changedList[i]`
//      carries peerUid/peerUin/peerName (chat) and senderUid/senderUin (last
//      speaker) for both friends and groups.
//   2. profile — `onProfileSimpleChanged` (NodeStoreApi-emit and ntApi-emit)
//      carries `profiles` keyed by uid, each with `uin` and `coreInfo.nick`.
//      `getUserSimpleInfo` answers with `{result}` only; the data lands here.
//   3. NodeStore — `onGroupListUpdate` / `onBuddyListChange` list events, plus
//      `onMemberListChange` / `onMemberInfoChange` for group membership.
//
// Group membership needs its own model because the member-list API returns
// uids only: `createMemberListScene` → `getNextMemberList` pages arrive as
// `onMemberListChange {sceneId, groupCode, ids:[{uid,index}], hasNext}`. The
// uin and the nickname come from (2), one profile per member.
//
// Resolution rules: an exact uin or uid wins; a name resolves only when it maps
// to exactly one peer, otherwise the caller gets `chat-ambiguous` with the
// candidates. Confidence is a source count, not a guess: two independent
// sources for the same pair beats one.
//
// Persistence: one JSON document, tmp+rename, 0600, entries expire after ttlMs.
// Unknown uids/uins are remembered in `pending` so a caller can ask for a
// backfill instead of retrying blindly.

const path = require('node:path');

const IDENTITY_VERSION = 2;
const ROLE_TTL_MS = 60_000;

function memberEntries(rows) {
  return rows instanceof Map ? rows.entries() : Object.entries(rows);
}
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A pending entry is offered to the backfill loop again after this long; keeps
// one unreachable stranger from burning a request every tick.
const DEFAULT_BACKFILL_AFTER_MS = 60_000;

function text(value) {
  if (typeof value === 'string') {
    // Real payloads carry whitespace-only names (`sendMemberName` of a stranger
    // arrives as a run of spaces); a name that is only blanks is not a name.
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function groupCount(value) {
  const raw = text(value);
  return raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

function uinOf(value) {
  const raw = text(value);
  if (!raw || raw === '0') return null;
  return raw;
}

function firstText(...values) {
  for (const value of values) {
    const found = text(value);
    if (found) return found;
  }
  return null;
}

// Every name a profile-ish object may carry. `coreInfo` is the NodeStore shape;
// the flat keys are the recent-contact and buddy-list shapes.
function nameOf(item) {
  if (!item || typeof item !== 'object') return null;
  const core = item.coreInfo && typeof item.coreInfo === 'object' ? item.coreInfo : {};
  return firstText(
    core.nick,
    core.remark,
    item.nick,
    item.nickName,
    item.remark,
    item.peerName,
    item.sendNickName,
    item.cardName,
    item.memberName,
    item.name,
  );
}

function uidOf(item) {
  if (!item || typeof item !== 'object') return null;
  const core = item.coreInfo && typeof item.coreInfo === 'object' ? item.coreInfo : {};
  return firstText(item.uid, item.uidStr, core.uid, item.memberUid, item.peerUid);
}

function uinOfItem(item) {
  if (!item || typeof item !== 'object') return null;
  const core = item.coreInfo && typeof item.coreInfo === 'object' ? item.coreInfo : {};
  return uinOf(firstText(item.uin, item.uinStr, core.uin, item.memberUin, item.peerUin));
}

function listOf(value, keys) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

// `profiles` arrives as an object keyed by uid on the NodeStore event and as an
// array on the reply-shaped payloads. Both are the same observation.
function profileRecords(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const records = [];
  const push = (value) => {
    if (!value || typeof value !== 'object') return;
    // A uid-keyed map is the normal NodeStore shape; a bare record has a uid.
    if (!uidOf(value) && !uinOfItem(value)) {
      for (const [key, nested] of Object.entries(value)) {
        if (!nested || typeof nested !== 'object') continue;
        const uid = key.startsWith('u_') ? key : null;
        records.push(uid && !nested.uid ? { ...nested, uid } : nested);
      }
      return;
    }
    records.push(value);
  };
  for (const key of ['profiles', 'profileList', 'userList', 'list', 'changedProfileList', 'data', 'info']) {
    const bucket = payload[key];
    if (Array.isArray(bucket)) {
      for (const item of bucket) push(item);
    } else if (bucket && typeof bucket === 'object') {
      push(bucket);
    }
  }
  if (records.length === 0) push(payload);
  return records;
}

function createIdentityDirectory(options = {}) {
  const persistPath = options.persistPath ? String(options.persistPath) : null;
  const ttlMs = Math.max(60_000, Number(options.ttlMs) || DEFAULT_TTL_MS);
  const backfillAfterMs = Math.max(1_000, Number(options.backfillAfterMs) || DEFAULT_BACKFILL_AFTER_MS);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};

  // uid → { uid, uin, displayName, cardName, chatType, sources:Set, at }
  const people = new Map();
  // uin → uid (the uin side of the same record)
  const byUin = new Map();
  // groupId → { groupId, uin, name, memberCount, sources:Set, at }
  const groups = new Map();
  // groupId → { at, complete, members: Map<uid, { index, cardName, at }> }
  const membership = new Map();
  // The logged-in account. Written by GlobalDataApi / onSelfStatusChanged, and
  // read by the store to decide whether a message is ours.
  let selfRecord = null;
  // "kind:value" → { kind, value, at, tries }
  const pending = new Map();
  // Run-scoped buddy diagnostics: counts only, never a uid, uin or name.
  // Restored entries are deliberately not counted; this is "this launch".
  const buddySeen = new Set();
  const buddyCategory9 = new Set();
  let dirty = false;

  function alive(entry) {
    return entry && now() - entry.at <= ttlMs;
  }

  // Friendship has its own clock: a record kept alive by group membership (or
  // refreshed by a profile event) must not come back as a friend after the
  // buddy evidence itself has expired.
  function friendAlive(entry) {
    return Boolean(entry && entry.friend && entry.friendAt && now() - entry.friendAt <= ttlMs);
  }

  function touch() {
    dirty = true;
  }

  function person(uid) {
    const key = text(uid);
    if (!key) return null;
    let entry = people.get(key);
    if (!entry) {
      entry = {
        uid: key,
        uin: null,
        displayName: null,
        cardName: null,
        chatType: null,
        friend: false,
        // When the buddy list last carried this uid. Kept apart from `at`:
        // profile or group traffic must not resurrect an expired friendship.
        friendAt: null,
        sources: new Set(),
        at: now(),
      };
      people.set(key, entry);
    }
    return entry;
  }

  function remember(source) {
    touch();
    return source ? String(source) : 'unknown';
  }

  function queuePending(kind, value) {
    const key = `${kind}:${value}`;
    if (pending.has(key)) return false;
    pending.set(key, { kind, value, at: now(), tries: 0 });
    touch();
    return true;
  }

  function clearPending(kind, value) {
    if (pending.delete(`${kind}:${value}`)) touch();
  }

  // One observation: fill what is missing, never overwrite a known name with a
  // group alias or a remark.
  function observePerson(input, source) {
    if (!input || typeof input !== 'object') return null;
    const uid = uidOf(input);
    const uin = uinOfItem(input);
    if (!uid && !uin) return null;
    let entry = uid ? person(uid) : null;
    if (!entry && uin && byUin.has(uin)) entry = people.get(byUin.get(uin));
    if (!entry) {
      if (!uid) return null;
      entry = person(uid);
    }
    if (!entry.uin && uin) entry.uin = uin;
    const name = nameOf(input);
    // The group card is not the account nickname: keep it apart so a rename in
    // one group never rewrites what other groups (and private chat) show.
    const card = firstText(input.cardName, input.memberName);
    if (!entry.displayName && name) entry.displayName = name;
    if (!entry.cardName && card) entry.cardName = card;
    if (entry.chatType === null) entry.chatType = Number(input.chatType) || null;
    entry.sources.add(remember(source));
    entry.at = now();
    if (entry.uin) {
      byUin.set(entry.uin, entry.uid);
      clearPending('uin', entry.uin);
    }
    if (uid) clearPending('uid', uid);
    return entry;
  }

  function observeGroup(input, source) {
    if (!input || typeof input !== 'object') return null;
    const groupId = firstText(input.groupId, input.groupCode, input.peerUid, input.id);
    if (!groupId) return null;
    let entry = groups.get(groupId);
    if (!entry) {
      entry = {
        groupId, uin: null, name: null, memberCount: null, maxMember: null, ownerUid: null, sources: new Set(), at: now(),
      };
      groups.set(groupId, entry);
    }
    if (!entry.uin) entry.uin = uinOf(firstText(input.groupUin, input.uin));
    if (!entry.name) entry.name = firstText(input.groupName, input.peerName, input.name);
    const owner = firstText(input.ownerUid, input.groupOwnerUid);
    if (owner && owner !== '0') entry.ownerUid = owner;
    entry.memberCount = groupCount(input.memberCount) ?? entry.memberCount;
    const max = groupCount(input.maxMember);
    if (max) entry.maxMember = max;
    entry.sources.add(remember(source));
    entry.at = now();
    clearPending('group', groupId);
    return entry;
  }

  // `onFirstScreenRecentContactListChanged` / `onRecentContactListChangedVer2`.
  function observeRecent(payload, source = 'recent') {
    const lists = [];
    if (payload && Array.isArray(payload.changedList)) lists.push(payload.changedList);
    if (payload && Array.isArray(payload.changedRecentContactLists)) {
      for (const item of payload.changedRecentContactLists) {
        if (item && Array.isArray(item.changedList)) lists.push(item.changedList);
      }
    }
    let count = 0;
    for (const list of lists) {
      for (const item of list) {
        if (!item) continue;
        if (Number(item.chatType) === 2) {
          observeGroup({ groupId: item.peerUid, peerName: item.peerName, groupUin: item.peerUin }, source);
          // The last speaker also gives us one uid↔uin pair inside the group.
          if (item.senderUid) {
            observePerson({
              uid: item.senderUid,
              uin: item.senderUin,
              peerName: item.sendNickName,
              cardName: item.sendMemberName,
              chatType: 1,
            }, source);
          }
        } else if (Number(item.chatType) === 3) {
          // Temporary session: the peer is a person, the "chat" is disposable.
          observePerson({
            uid: item.peerUid,
            uin: item.peerUin,
            peerName: item.peerName || item.sendNickName,
            chatType: 3,
          }, source);
        } else {
          observePerson({
            uid: item.peerUid,
            uin: item.peerUin,
            peerName: item.peerName || item.sendNickName,
            remark: item.remark,
            chatType: Number(item.chatType) || 1,
          }, source);
        }
        count += 1;
      }
    }
    return count;
  }

  // `getUserSimpleInfo` response and both `onProfileSimpleChanged` events.
  function observeProfile(payload, source = 'profile') {
    const items = profileRecords(payload);
    let count = 0;
    for (const item of items) {
      if (!item) continue;
      if (observePerson({ ...item, chatType: item.chatType || 1 }, source)) count += 1;
    }
    return count;
  }

  function markFriend(uid, source) {
    const entry = person(uid);
    if (!entry) return null;
    // A repeated list event is fresh evidence: renew the entry so a friend
    // does not expire while the buddy list still contains it.
    entry.friend = true;
    entry.friendAt = now();
    entry.at = now();
    entry.sources.add(remember(source));
    // A buddy row carries no uin or nick: ask the profile backfill until both
    // are known, then stop carrying a stale request for it.
    if (entry.uin && entry.displayName) clearPending('uid', entry.uid);
    else queuePending('uid', entry.uid);
    return entry;
  }

  function buddyUid(value) {
    if (typeof value === 'string') return text(value);
    if (!value || typeof value !== 'object') return null;
    return firstText(value.uid, value.uidStr, value.buddyUid);
  }

  function observeBuddyList(payload, source = 'buddy') {
    // The real event is a category tree: `buddyCategory[i].buddyUids[]` carries
    // uids only, no uin and no nick. They are queued for the profile backfill;
    // the flat shapes below are the reply-shaped variants.
    //
    // Every category is friend evidence. categoryId is a UI bucket, not an
    // identity: the account appears as a buddy too, but real friends can sit in
    // the same bucket. Self is filtered by uid/uin when the list is read
    // (friends()), which also covers a self record that arrives later.
    const seen = new Set();
    const note = (uid, categoryId) => {
      const key = text(uid);
      if (!key) return false;
      buddySeen.add(key);
      // Category tracking is independent of the per-event duplicate guard: a
      // uid listed in two categories still belongs to category 9 if one of
      // them is 9.
      if (Number(categoryId) === 9) buddyCategory9.add(key);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    const categories = listOf(payload, ['buddyCategory', 'buddyCategories']);
    for (const category of categories) {
      if (!category || !Array.isArray(category.buddyUids)) continue;
      for (const value of category.buddyUids) {
        const uid = buddyUid(value);
        if (!note(uid, category.categoryId)) continue;
        markFriend(uid, source);
      }
    }
    const list = listOf(payload, ['buddyList', 'buddyListResponse', 'data', 'list', 'changedList']);
    for (const item of list) {
      if (!item) continue;
      if (typeof item === 'string') {
        if (!note(item, null)) continue;
        markFriend(item, source);
        continue;
      }
      const entry = observePerson({
        uid: item.uid || item.buddyUid,
        uin: item.uin || item.buddyUin,
        nick: item.nick,
        remark: item.remark,
        peerName: item.name,
        chatType: 1,
      }, source);
      if (!entry) continue;
      markFriend(entry.uid, source);
      note(entry.uid, item.categoryId);
    }
    if (seen.size) dirty = true;
    // Absence from a later list is not a deletion event: friend evidence only
    // expires with its TTL (or is renewed by the next list that carries it).
    return seen.size;
  }

  function observeGroupList(payload, source = 'group-list') {
    const list = listOf(payload, ['groupList', 'groupListResponse', 'data', 'list', 'changedList']);
    let count = 0;
    for (const item of list) {
      if (!item) continue;
      if (observeGroup({
        groupCode: item.groupCode || item.groupUin || item.groupId,
        groupUin: item.groupUin,
        groupName: item.groupName || item.name,
        memberCount: item.memberCount,
        maxMember: item.maxMember,
        ownerUid: item.groupOwnerId && item.groupOwnerId.memberUid ? item.groupOwnerId.memberUid : null,
      }, source)) count += 1;
    }
    return count;
  }

  function memberBucket(groupId, create = false) {
    const key = text(groupId);
    if (!key) return null;
    let bucket = membership.get(key);
    if (!bucket && create) {
      bucket = { at: now(), complete: false, members: new Map() };
      membership.set(key, bucket);
    }
    return bucket || null;
  }

  // 3.2.18 supplies a Map keyed by UID. Roles belong to one group and
  // one live observation, never to the account profile or disk snapshot.
  function observeRole(row, uid, value) {
    delete row.role;
    const uin = uinOf(value.uin);
    if (value.uid !== uid || !uin || !/^[1-9]\d*$/.test(uin) || value.isDelete) return;
    const role = value.role === 2 ? 'member' : value.role === 3 ? 'admin'
      : value.role === 4 ? 'owner' : null;
    if (role) row.role = { role, uin, expires: now() + ROLE_TTL_MS };
  }

  function memberRole(groupId, uid, uin) {
    const evidence = memberBucket(groupId)?.members.get(uid)?.role;
    if (!evidence || evidence.expires <= now() || evidence.uin !== text(uin)
        || lookup(uid)?.uin !== evidence.uin || byUin.get(evidence.uin) !== uid) return null;
    const owner = lookupGroup(groupId)?.ownerUid;
    if ((evidence.role === 'owner') !== (owner === uid)) return null;
    return { ...evidence, groupId: text(groupId), uid };
  }

  function hasFreshMemberPage(groupId) {
    return memberBucket(groupId)?.pageExpires > now();
  }

  // A page can be UID-only or include a Map of full member profiles.
  function observeMemberList(payload, source = 'member-list') {
    const info = payload && payload.info && typeof payload.info === 'object' ? payload.info : payload;
    if (!info || typeof info !== 'object') return 0;
    const groupId = firstText(info.groupCode, info.groupId);
    if (!groupId) return 0;
    const bucket = memberBucket(groupId, true);
    let count = 0;
    const ids = Array.isArray(info.ids) ? info.ids : [];
    for (const item of ids) {
      if (!item) continue;
      const uid = uidOf(item);
      if (!uid) continue;
      const index = Number(item.index);
      const previous = bucket.members.get(uid);
      bucket.members.set(uid, {
        index: Number.isFinite(index) ? index : (previous ? previous.index : null),
        cardName: previous ? previous.cardName : null,
        at: now(),
      });
      // Membership alone cannot answer "who is this": queue the profile.
      person(uid);
      queuePending('uid', uid);
      count += 1;
    }
    // `infos` sometimes carries the member rows (card name, uin) inline.
    const infos = info.infos && typeof info.infos === 'object' ? info.infos : {};
    for (const [uid, value] of memberEntries(infos)) {
      if (!value || typeof value !== 'object') continue;
      observePerson({
        uid,
        uin: value.uin || value.memberUin,
        cardName: value.cardName || value.memberName,
        peerName: value.nick || value.nickName,
        chatType: 1,
      }, source);
      const row = bucket.members.get(uid);
      const card = firstText(value.cardName, value.memberName);
      if (row) {
        if (card) row.cardName = card;
        observeRole(row, uid, value);
      }
    }
    if (info.hasNext === false) {
      bucket.complete = true;
      if (count && (infos instanceof Map ? infos.size : Object.keys(infos).length)) {
        bucket.pageExpires = now() + ROLE_TTL_MS;
      } else {
        delete bucket.pageExpires;
      }
      const current = new Set(ids.map(item => item && uidOf(item)));
      for (const [uid, row] of bucket.members) {
        if (!current.has(uid)) delete row.role;
      }
    }
    bucket.at = now();
    observeGroup({ groupId, groupName: info.groupName }, source);
    dirty = true;
    return count;
  }

  // `onMemberInfoChange`: `{groupCode, members:{uid:{...}}}`; often empty when
  // the local cache has nothing, hence the `members` guard.
  function observeMemberInfo(payload, source = 'member-info') {
    const info = payload && payload.info && typeof payload.info === 'object' ? payload.info : payload;
    if (!info || typeof info !== 'object') return 0;
    const groupId = firstText(info.groupCode, info.groupId);
    if (!groupId) return 0;
    const bucket = memberBucket(groupId, true);
    const members = info.members && typeof info.members === 'object' ? info.members : {};
    let count = 0;
    for (const [uid, value] of memberEntries(members)) {
      if (!value || typeof value !== 'object') continue;
      const card = firstText(value.cardName, value.memberName);
      observePerson({
        uid,
        uin: value.uin || value.memberUin,
        cardName: card,
        peerName: value.nick || value.nickName,
        chatType: 1,
      }, source);
      if (card || bucket.members.has(uid)) {
        const row = bucket.members.get(uid) || { index: null, cardName: null, at: now() };
        if (card) row.cardName = card;
        observeRole(row, uid, value);
        row.at = now();
        bucket.members.set(uid, row);
      }
      count += 1;
    }
    if (count) {
      bucket.at = now();
      dirty = true;
    }
    return count;
  }

  // GlobalDataApi / onSelfStatusChanged payloads.
  function setSelf(input, source = 'self') {
    if (!input || typeof input !== 'object') return null;
    const uid = uidOf(input);
    const uin = uinOfItem(input);
    if (!uid && !uin) return null;
    if (!uid) return null;
    const entry = observePerson({
      uid,
      uin,
      peerName: firstText(input.nickName, input.nick),
      chatType: 1,
    }, source);
    selfRecord = { uid, uin: entry ? entry.uin : uin, nickName: firstText(input.nickName, input.nick) };
    return selfRecord;
  }

  function self() {
    if (!selfRecord) return null;
    // The account object in GlobalDataApi carries an empty nickName, so the
    // nickname comes from the profile record once it lands.
    const entry = people.get(selfRecord.uid);
    return {
      uid: selfRecord.uid,
      uin: selfRecord.uin || (entry ? entry.uin : null),
      nickName: selfRecord.nickName || (entry ? entry.displayName : null),
    };
  }

  function selfUin() {
    if (!selfRecord) return null;
    return selfRecord.uin || (people.get(selfRecord.uid)?.uin ?? null);
  }

  // Self is an exact identity, never a category number. Matching both uid and
  // uin also covers an alias record that only shares the account's uin. An
  // unknown self matches nothing: the buddy list is friend evidence, and a
  // guess would drop real friends.
  function isSelf(uid) {
    const key = text(uid);
    if (!selfRecord || !key) return false;
    if (key === selfRecord.uid) return true;
    const uin = people.get(key)?.uin;
    const own = selfUin();
    return Boolean(uin && own && uin === own);
  }

  function lookup(uid) {
    const entry = people.get(text(uid));
    return alive(entry) ? entry : null;
  }

  function lookupGroup(groupId) {
    const entry = groups.get(text(groupId));
    return alive(entry) ? entry : null;
  }

  function publicPerson(entry) {
    return {
      uid: entry.uid,
      uin: entry.uin,
      displayName: entry.displayName,
      cardName: entry.cardName,
      chatType: entry.chatType || 1,
    };
  }

  // Returns { ok, chatType, peerUid, displayName, confidence } or
  // { ok:false, code, candidates }.
  function resolve(query) {
    if (!query || typeof query !== 'object') return { ok: false, code: 'unknown' };
    const wantUin = uinOf(query.uin);
    const wantUid = text(query.uid);
    const wantGroup = firstText(query.groupId, query.groupCode);
    const wantName = text(query.name);

    if (wantUid) {
      const entry = lookup(wantUid);
      if (entry) {
        return {
          ok: true,
          chatType: entry.chatType || 1,
          peerUid: entry.uid,
          uin: entry.uin,
          displayName: entry.displayName,
          cardName: entry.cardName,
          confidence: Math.min(1, 0.6 + entry.sources.size * 0.2),
        };
      }
      queuePending('uid', wantUid);
      return { ok: false, code: 'unknown', uid: wantUid };
    }
    if (wantUin) {
      const uid = byUin.get(wantUin);
      const entry = uid ? lookup(uid) : null;
      if (entry) {
        return {
          ok: true,
          chatType: entry.chatType || 1,
          peerUid: entry.uid,
          uin: entry.uin,
          displayName: entry.displayName,
          cardName: entry.cardName,
          confidence: Math.min(1, 0.6 + entry.sources.size * 0.2),
        };
      }
      // The uin may be a group: both live in the same OneBot namespace.
      const group = lookupGroup(wantUin);
      if (group) {
        return {
          ok: true,
          chatType: 2,
          peerUid: group.groupId,
          uin: group.groupId,
          displayName: group.name,
          confidence: Math.min(1, 0.6 + group.sources.size * 0.2),
        };
      }
      queuePending('uin', wantUin);
      return { ok: false, code: 'unknown', uin: wantUin };
    }
    if (wantGroup) {
      const entry = lookupGroup(wantGroup);
      if (entry) {
        return {
          ok: true,
          chatType: 2,
          peerUid: entry.groupId,
          uin: entry.groupId,
          displayName: entry.name,
          confidence: Math.min(1, 0.6 + entry.sources.size * 0.2),
        };
      }
      queuePending('group', wantGroup);
      return { ok: false, code: 'unknown', groupId: wantGroup };
    }
    if (wantName) {
      const hits = [];
      for (const entry of people.values()) {
        if (!alive(entry)) continue;
        if (entry.displayName === wantName) hits.push(entry);
      }
      for (const entry of groups.values()) {
        if (alive(entry) && entry.name === wantName) hits.push({ ...entry, chatType: 2, uid: entry.groupId });
      }
      const distinct = [...new Set(hits.map((hit) => (hit.chatType === 2 ? `g:${hit.groupId}` : `u:${hit.uid}`)))];
      if (distinct.length === 1) {
        const hit = hits[0];
        return {
          ok: true,
          chatType: hit.chatType || 1,
          peerUid: hit.chatType === 2 ? hit.groupId : hit.uid,
          uin: hit.chatType === 2 ? hit.groupId : hit.uin,
          displayName: wantName,
          confidence: 0.5,
        };
      }
      if (distinct.length > 1) {
        return {
          ok: false,
          code: 'chat-ambiguous',
          candidates: hits.map((hit) => ({
            chatType: hit.chatType || 1,
            peerUid: hit.chatType === 2 ? hit.groupId : hit.uid,
            uin: hit.chatType === 2 ? hit.groupId : hit.uin,
            displayName: wantName,
            cardName: hit.chatType === 2 ? null : hit.cardName,
          })),
        };
      }
      return { ok: false, code: 'unknown', name: wantName };
    }
    return { ok: false, code: 'unknown' };
  }

  // --- backfill -----------------------------------------------------------
  // The pending queue is what makes "not found yet" a state instead of an
  // error: a caller asks once, the loop asks the kernel later, and the next
  // look-up hits.

  function pendingEntries() {
    return [...pending.values()].map((entry) => ({ ...entry }));
  }

  function pendingUids() {
    return [...pending.values()].filter((entry) => entry.kind === 'uid').map((entry) => entry.value);
  }

  // Uids worth a profile request right now: queued ones plus members whose uin
  // is still unknown. `limit` keeps one call to a batch the kernel accepts.
  function backfillUids(limit = 50) {
    const stamp = now();
    const out = [];
    const consider = (uid) => {
      if (!uid || out.includes(uid)) return;
      const entry = people.get(uid);
      if (entry && entry.uin && entry.displayName) return;
      // Throttle only what was already asked: a fresh observation is due now.
      const asked = pending.get(`uid:${uid}`);
      if (asked && asked.tries > 0 && stamp - asked.at < backfillAfterMs) return;
      out.push(uid);
    };
    // Queued first (they were asked for by a caller), oldest first.
    const sorted = [...pending.values()].sort((a, b) => a.at - b.at);
    for (const item of sorted) {
      if (item.kind !== 'uid') continue;
      consider(item.value);
      if (out.length >= limit) return out;
    }
    for (const bucket of membership.values()) {
      for (const uid of bucket.members.keys()) {
        consider(uid);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  // Called by the loop after it fired a request, so the same uid is not asked
  // again on the next tick even if the kernel stayed silent.
  function markBackfill(uids) {
    const stamp = now();
    for (const uid of Array.isArray(uids) ? uids : []) {
      const entry = pending.get(`uid:${uid}`);
      if (entry) {
        entry.at = stamp;
        entry.tries += 1;
      } else {
        pending.set(`uid:${uid}`, { kind: 'uid', value: uid, at: stamp, tries: 1 });
      }
    }
    touch();
  }

  // --- membership ---------------------------------------------------------

  function memberUids(groupId) {
    const bucket = memberBucket(groupId);
    if (!bucket) return [];
    return [...bucket.members.entries()]
      .sort((a, b) => (a[1].index || 0) - (b[1].index || 0))
      .map(([uid]) => uid);
  }

  // uid + uin + nickname, joined from the profile observations. `complete` is
  // "the scene said hasNext:false", not "we found everything".
  function groupMembers(groupId) {
    const bucket = memberBucket(groupId);
    if (!bucket) return { groupId: text(groupId), complete: false, members: [] };
    const group = lookupGroup(groupId);
    const members = [];
    for (const uid of memberUids(groupId)) {
      const entry = lookup(uid);
      const row = bucket.members.get(uid);
      const role = memberRole(groupId, uid, entry?.uin)?.role
        || (!row?.role && group?.ownerUid === uid ? 'owner' : null);
      members.push({
        uid,
        ...(role ? { role } : {}),
        uin: entry ? entry.uin : null,
        nick: entry ? entry.displayName : null,
        cardName: row ? row.cardName : (entry ? entry.cardName : null),
        displayName: (row && row.cardName) || (entry && entry.displayName) || null,
      });
    }
    return { groupId: text(groupId), complete: bucket.complete, members,
      ...(group && group.memberCount !== null ? { expected: group.memberCount } : {}) };
  }

  // The first group a uid is a member of, or null. Used to pick the cheaper
  // per-uid path: `getMemberInfo` inside a shared group, `getUserSimpleInfo`
  // everywhere else.
  function groupOf(uid) {
    const key = text(uid);
    if (!key) return null;
    for (const [groupId, bucket] of membership) {
      if (bucket.members.has(key)) return groupId;
    }
    return null;
  }

  function coverage(groupId) {
    const { members } = groupMembers(groupId);
    const withUin = members.filter((m) => m.uin).length;
    const withName = members.filter((m) => m.displayName).length;
    const total = members.length;
    return {
      groupId: text(groupId),
      total,
      withUin,
      withName,
      uinRatio: total ? withUin / total : 0,
      nameRatio: total ? withName / total : 0,
    };
  }

  // Friends with as much of a profile as has arrived. OneBot's user_id is the
  // uin, so an entry without a uin cannot be emitted yet; the backfill queue
  // fills those in.
  function friends() {
    const out = [];
    for (const entry of people.values()) {
      if (!alive(entry) || !friendAlive(entry)) continue;
      // The buddy list is the only friend evidence, and it also carries the
      // account itself. Filter by identity at read time so a self record that
      // arrives later still wins; an unknown self filters nothing.
      if (isSelf(entry.uid)) continue;
      out.push({ uid: entry.uid, uin: entry.uin, nickname: entry.displayName, remark: null });
    }
    return out;
  }

  function groupIds() {
    return [...groups.values()].filter(alive).map((entry) => ({
      groupId: entry.groupId,
      uin: entry.uin || entry.groupId,
      name: entry.name,
      memberCount: entry.memberCount,
      maxMember: entry.maxMember,
      ownerUid: entry.ownerUid || null,
    }));
  }

  function prune() {
    let removed = 0;
    const stamp = now();
    for (const [key, entry] of people) {
      // A person who is still a group member is not stale: membership keeps the
      // record alive even when nobody spoke for a week.
      let member = false;
      for (const bucket of membership.values()) {
        if (bucket.members.has(key)) {
          member = true;
          break;
        }
      }
      if (!member && stamp - entry.at > ttlMs) {
        people.delete(key);
        if (entry.uin && byUin.get(entry.uin) === key) byUin.delete(entry.uin);
        removed += 1;
      }
    }
    for (const [key, entry] of groups) {
      if (stamp - entry.at > ttlMs) {
        groups.delete(key);
        membership.delete(key);
        removed += 1;
      }
    }
    for (const [key, entry] of pending) {
      if (stamp - entry.at > ttlMs) {
        pending.delete(key);
        removed += 1;
      }
    }
    if (removed) touch();
    return removed;
  }

  function buddySummary() {
    const uids = [...buddySeen];
    const category9 = [...buddyCategory9];
    return {
      uids: uids.length,
      category9: category9.length,
      // Counted only against a known self: without it no uid can be proven
      // non-self. summary() already exposes selfUid/selfUin, so 0 is not a
      // claim that the whole category is the account.
      category9NonSelf: selfRecord ? category9.filter((uid) => !isSelf(uid)).length : 0,
      // No uid → uin mapping yet (or the entry has expired).
      unmapped: uids.filter((uid) => !lookup(uid)?.uin).length,
    };
  }

  function summary() {
    let members = 0;
    for (const bucket of membership.values()) members += bucket.members.size;
    return {
      version: IDENTITY_VERSION,
      people: people.size,
      groups: groups.size,
      members,
      pending: pending.size,
      selfUid: selfRecord ? selfRecord.uid : null,
      selfUin: selfRecord ? selfRecord.uin : null,
      ttlMs,
      buddy: buddySummary(),
    };
  }

  function snapshot() {
    const members = {};
    for (const [groupId, bucket] of membership) {
      members[groupId] = {
        at: bucket.at,
        complete: bucket.complete,
        rows: [...bucket.members.entries()].map(([uid, row]) => [uid, row.index, row.cardName]),
      };
    }
    return {
      version: IDENTITY_VERSION,
      savedAt: now(),
      self: selfRecord,
      people: [...people.values()].map((entry) => ({ ...entry, sources: [...entry.sources] })),
      groups: [...groups.values()].map((entry) => ({ ...entry, sources: [...entry.sources] })),
      members,
      pending: [...pending.entries()],
    };
  }

  function restoreMembers(document) {
    const source = document.members && typeof document.members === 'object' ? document.members : null;
    if (!source) return 0;
    let restored = 0;
    for (const [groupId, value] of Object.entries(source)) {
      if (!value || typeof value !== 'object') continue;
      const bucket = memberBucket(groupId, true);
      bucket.complete = Boolean(value.complete);
      for (const row of Array.isArray(value.rows) ? value.rows : []) {
        if (!Array.isArray(row) || !row.length) continue;
        bucket.members.set(String(row[0]), {
          index: Number.isFinite(Number(row[1])) ? Number(row[1]) : null,
          cardName: row[2] || null,
          at: Number(value.at) || now(),
        });
        restored += 1;
      }
    }
    return restored;
  }

  function restore(document) {
    if (!document || (document.version !== 1 && document.version !== IDENTITY_VERSION)) {
      return { restored: 0, members: 0 };
    }
    let restored = 0;
    for (const entry of Array.isArray(document.people) ? document.people : []) {
      if (!entry || !entry.uid) continue;
      const record = {
        uid: String(entry.uid),
        uin: entry.uin ? String(entry.uin) : null,
        // Sanitise on the way in: an older file may hold whitespace-only names
        // that the observers now reject.
        displayName: text(entry.displayName),
        cardName: text(entry.cardName),
        chatType: entry.chatType === undefined ? null : entry.chatType,
        friend: Boolean(entry.friend),
        // Old snapshots only have `at`: treat it as the last buddy evidence.
        friendAt: Number(entry.friendAt) || (entry.friend ? Number(entry.at) || now() : null),
        sources: new Set(Array.isArray(entry.sources) ? entry.sources : []),
        at: Number(entry.at) || now(),
      };
      people.set(record.uid, record);
      if (record.uin) byUin.set(record.uin, record.uid);
      restored += 1;
    }
    for (const entry of Array.isArray(document.groups) ? document.groups : []) {
      if (!entry || !entry.groupId) continue;
      groups.set(String(entry.groupId), {
        groupId: String(entry.groupId),
        uin: entry.uin ? String(entry.uin) : null,
        name: text(entry.name),
        memberCount: groupCount(entry.memberCount),
        maxMember: groupCount(entry.maxMember) || null,
        ownerUid: entry.ownerUid || null,
        sources: new Set(Array.isArray(entry.sources) ? entry.sources : []),
        at: Number(entry.at) || now(),
      });
      restored += 1;
    }
    if (document.self && document.self.uid) selfRecord = { ...document.self };
    const members = restoreMembers(document);
    for (const item of Array.isArray(document.pending) ? document.pending : []) {
      // v1 stored [uid, at]; v2 stores [key, {kind, value, at, tries}].
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, value] = item;
      if (value && typeof value === 'object') {
        pending.set(String(key), {
          kind: String(value.kind || 'uid'),
          value: String(value.value),
          at: Number(value.at) || now(),
          tries: Number(value.tries) || 0,
        });
      } else {
        pending.set(String(key), { kind: 'uid', value: String(key), at: Number(value) || now(), tries: 0 });
      }
    }
    prune();
    return { restored, members };
  }

  async function save() {
    if (!persistPath || !dirty) return false;
    const fs = require('node:fs/promises');
    const body = `${JSON.stringify(snapshot())}\n`;
    const temporary = `${persistPath}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(persistPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, body, { mode: 0o600 });
    await fs.rename(temporary, persistPath);
    dirty = false;
    return true;
  }

  async function load() {
    if (!persistPath) return { restored: 0, members: 0 };
    const fs = require('node:fs/promises');
    try {
      return restore(JSON.parse(await fs.readFile(persistPath, 'utf8')));
    } catch (error) {
      if (!error || error.code !== 'ENOENT') log('warn', 'identity load failed:', error && error.message);
      return { restored: 0, members: 0 };
    }
  }

  return {
    observeRecent,
    observeProfile,
    observeBuddyList,
    observeGroupList,
    observeMemberList,
    observeMemberInfo,
    observePerson,
    observeGroup,
    setSelf,
    self,
    resolve,
    lookup,
    lookupGroup,
    memberUids,
    memberRole,
    hasFreshMemberPage,
    friends,
    groupOf,
    groupMembers,
    coverage,
    groupIds,
    pendingUids,
    pendingEntries,
    backfillUids,
    markBackfill,
    prune,
    summary,
    snapshot,
    restore,
    save,
    load,
  };
}

module.exports = {
  createIdentityDirectory,
  IDENTITY_VERSION,
  DEFAULT_TTL_MS,
  DEFAULT_BACKFILL_AFTER_MS,
};
