'use strict';
// Identity directory: uid ↔ uin ↔ display name ↔ group (T3.3).
//
// The OneBot layer speaks user_id / group_id; QQ's kernels speak uid (u_…) and
// uin. Nothing exposes a "list" call that returns both: the mapping arrives in
// events, from three independent places, and this module is where they meet.
//
//   1. recent contacts — `onFirstScreenRecentContactListChanged.changedList[i]`
//      carries peerUid/peerUin/peerName (chat) and senderUid/senderUin (last
//      speaker) for both friends and groups.
//   2. profile — `getUserSimpleInfo` answers immediately with result only, the
//      details come later on the profile event (`onProfileSimpleChanged`), so
//      observeProfile() accepts both shapes.
//   3. NodeStore — the buddy/group list events, same idea as (1).
//
// Resolution rules: an exact uin or uid wins; a name resolves only when it maps
// to exactly one peer, otherwise the caller gets `chat-ambiguous` with the
// candidates. Confidence is a source count, not a guess: two independent
// sources for the same pair beats one.
//
// Persistence: one JSON document, tmp+rename, 0600, entries expire after
// ttlMs. Unknown uids are remembered in `pending` so a caller can ask for a
// backfill instead of retrying blindly.

const path = require('node:path');

const IDENTITY_VERSION = 1;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function text(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function uinOf(value) {
  const raw = text(value);
  if (!raw || raw === '0') return null;
  return raw;
}

function createIdentityDirectory(options = {}) {
  const persistPath = options.persistPath ? String(options.persistPath) : null;
  const ttlMs = Math.max(60_000, Number(options.ttlMs) || DEFAULT_TTL_MS);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};

  // uid → { uid, uin, displayName, chatType, sources:Set, at }
  const people = new Map();
  // uin → uid (the uin side of the same record)
  const byUin = new Map();
  // groupId → { groupId, name, sources:Set, at }
  const groups = new Map();
  // uid → first time we could not resolve it
  const pending = new Map();
  let dirty = false;

  function alive(entry) {
    return entry && now() - entry.at <= ttlMs;
  }

  function person(uid) {
    const key = text(uid);
    if (!key) return null;
    let entry = people.get(key);
    if (!entry) {
      entry = { uid: key, uin: null, displayName: null, chatType: null, sources: new Set(), at: now() };
      people.set(key, entry);
    }
    return entry;
  }

  function remember(source) {
    dirty = true;
    return source ? String(source) : 'unknown';
  }

  // One observation: fill what is missing, never overwrite a known name with a
  // group alias or a remark.
  function observePerson(input, source) {
    const uid = text(input && (input.uid || input.peerUid || input.senderUid));
    const uin = uinOf(input && (input.uin || input.peerUin || input.senderUin));
    if (!uid && !uin) return null;
    let entry = uid ? person(uid) : null;
    if (!entry && uin && byUin.has(uin)) entry = people.get(byUin.get(uin));
    if (!entry) {
      if (!uid) return null;
      entry = person(uid);
    }
    if (!entry.uin && uin) entry.uin = uin;
    if (!entry.displayName) {
      entry.displayName = text(input.peerName) || text(input.nick) || text(input.nickName)
        || text(input.sendNickName) || text(input.remark);
    }
    if (entry.chatType === null) entry.chatType = Number(input.chatType) || null;
    entry.sources.add(remember(source));
    entry.at = now();
    if (entry.uin) byUin.set(entry.uin, entry.uid);
    if (uid && entry.uid) byUin.set(entry.uin || '', entry.uid);
    pending.delete(entry.uid);
    return entry;
  }

  function observeGroup(input, source) {
    const groupId = text(input && (input.groupId || input.peerUid || input.id));
    if (!groupId) return null;
    let entry = groups.get(groupId);
    if (!entry) {
      entry = { groupId, name: null, sources: new Set(), at: now() };
      groups.set(groupId, entry);
    }
    if (!entry.name) entry.name = text(input.groupName) || text(input.peerName) || text(input.name);
    entry.sources.add(remember(source));
    entry.at = now();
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
          observeGroup({ groupId: item.peerUid, peerName: item.peerName }, source);
          // The last speaker also gives us one uid↔uin pair inside the group.
          if (item.senderUid) {
            observePerson({ uid: item.senderUid, uin: item.senderUin, peerName: item.sendNickName, chatType: 1 }, source);
          }
        } else {
          observePerson({
            uid: item.peerUid,
            uin: item.peerUin,
            peerName: item.peerName || item.sendNickName,
            chatType: Number(item.chatType) || 1,
          }, source);
        }
        count += 1;
      }
    }
    return count;
  }

  // `getUserSimpleInfo` response and the `onProfileSimpleChanged` event.
  function observeProfile(payload, source = 'profile') {
    if (!payload || typeof payload !== 'object') return 0;
    const buckets = [];
    for (const key of ['profiles', 'profileList', 'userList', 'list', 'changedProfileList']) {
      if (Array.isArray(payload[key])) buckets.push(payload[key]);
    }
    const items = buckets.flat();
    for (const item of items) {
      if (!item) continue;
      observePerson({
        uid: item.uid || item.uidStr,
        uin: item.uin || item.uinStr,
        peerName: item.nick || item.nickName || item.remark,
        chatType: 1,
      }, source);
    }
    return items.length;
  }

  function observeBuddyList(list, source = 'buddy') {
    let count = 0;
    for (const item of Array.isArray(list) ? list : []) {
      if (!item) continue;
      observePerson({
        uid: item.uid || item.uidStr,
        uin: item.uin || item.uinStr,
        peerName: item.nick || item.remark || item.name,
        chatType: 1,
      }, source);
      count += 1;
    }
    return count;
  }

  function observeGroupList(list, source = 'group-list') {
    let count = 0;
    for (const item of Array.isArray(list) ? list : []) {
      if (!item) continue;
      observeGroup({ groupId: item.groupCode || item.groupUin || item.groupId, groupName: item.groupName || item.name }, source);
      count += 1;
    }
    return count;
  }

  function lookup(uid) {
    const entry = people.get(text(uid));
    return alive(entry) ? entry : null;
  }

  function lookupGroup(groupId) {
    const entry = groups.get(text(groupId));
    return alive(entry) ? entry : null;
  }

  // Returns { ok, chatType, peerUid, displayName, confidence } or
  // { ok:false, code, candidates }.
  function resolve(query) {
    if (!query || typeof query !== 'object') return { ok: false, code: 'unknown' };
    const wantUin = uinOf(query.uin);
    const wantUid = text(query.uid);
    const wantGroup = text(query.groupId);
    const wantName = text(query.name);

    if (wantUid) {
      const entry = lookup(wantUid);
      if (entry) {
        return {
          ok: true,
          chatType: entry.chatType || 1,
          peerUid: entry.uid,
          displayName: entry.displayName,
          confidence: Math.min(1, 0.6 + entry.sources.size * 0.2),
        };
      }
      pending.set(wantUid, now());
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
          displayName: entry.displayName,
          confidence: Math.min(1, 0.6 + entry.sources.size * 0.2),
        };
      }
      return { ok: false, code: 'unknown', uin: wantUin };
    }
    if (wantGroup) {
      const entry = lookupGroup(wantGroup);
      if (entry) {
        return {
          ok: true,
          chatType: 2,
          peerUid: entry.groupId,
          displayName: entry.name,
          confidence: Math.min(1, 0.6 + entry.sources.size * 0.2),
        };
      }
      return { ok: false, code: 'unknown', groupId: wantGroup };
    }
    if (wantName) {
      const hits = [];
      for (const entry of people.values()) {
        if (alive(entry) && entry.displayName === wantName) hits.push(entry);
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
            displayName: wantName,
          })),
        };
      }
      return { ok: false, code: 'unknown', name: wantName };
    }
    return { ok: false, code: 'unknown' };
  }

  function pendingUids() {
    return [...pending.keys()];
  }

  function prune() {
    let removed = 0;
    const stamp = now();
    for (const [key, entry] of people) {
      if (stamp - entry.at > ttlMs) {
        people.delete(key);
        if (entry.uin) byUin.delete(entry.uin);
        removed += 1;
      }
    }
    for (const [key, entry] of groups) {
      if (stamp - entry.at > ttlMs) {
        groups.delete(key);
        removed += 1;
      }
    }
    if (removed) dirty = true;
    return removed;
  }

  function summary() {
    return {
      version: IDENTITY_VERSION,
      people: people.size,
      groups: groups.size,
      pending: pending.size,
      ttlMs,
    };
  }

  function snapshot() {
    return {
      version: IDENTITY_VERSION,
      savedAt: now(),
      people: [...people.values()].map((entry) => ({ ...entry, sources: [...entry.sources] })),
      groups: [...groups.values()].map((entry) => ({ ...entry, sources: [...entry.sources] })),
      pending: [...pending.entries()],
    };
  }

  function restore(document) {
    if (!document || document.version !== IDENTITY_VERSION) return { restored: 0 };
    let restored = 0;
    for (const entry of Array.isArray(document.people) ? document.people : []) {
      if (!entry || !entry.uid) continue;
      const record = {
        uid: String(entry.uid),
        uin: entry.uin ? String(entry.uin) : null,
        displayName: entry.displayName || null,
        chatType: entry.chatType === undefined ? null : entry.chatType,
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
        name: entry.name || null,
        sources: new Set(Array.isArray(entry.sources) ? entry.sources : []),
        at: Number(entry.at) || now(),
      });
      restored += 1;
    }
    for (const pair of Array.isArray(document.pending) ? document.pending : []) {
      if (Array.isArray(pair) && pair.length === 2) pending.set(String(pair[0]), Number(pair[1]) || now());
    }
    prune();
    return { restored };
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
    if (!persistPath) return { restored: 0 };
    const fs = require('node:fs/promises');
    try {
      return restore(JSON.parse(await fs.readFile(persistPath, 'utf8')));
    } catch (error) {
      if (!error || error.code !== 'ENOENT') log('warn', 'identity load failed:', error && error.message);
      return { restored: 0 };
    }
  }

  return {
    observeRecent,
    observeProfile,
    observeBuddyList,
    observeGroupList,
    observePerson,
    observeGroup,
    resolve,
    lookup,
    lookupGroup,
    pendingUids,
    prune,
    summary,
    snapshot,
    restore,
    save,
    load,
  };
}

module.exports = { createIdentityDirectory, IDENTITY_VERSION, DEFAULT_TTL_MS };
