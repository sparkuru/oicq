'use strict';
// oicq host runtime — injected into the QQNT main process.
//
// This file is embedded into the shared library at build time and written to
// <tmp>/oicq/boot.cjs by the native layer. The native side only knows how to
// prepend `require('<that file>')`; everything below is plain JavaScript and is
// meant to be edited freely — it is the mod, not a reconstruction of anything.
//
// Responsibilities
//   1. own the data root (<root>/config.json, plugins/, data/, logs/)
//   2. host plugins in isolated vm contexts with a small permission model
//   3. serve the renderer UI over IPC (window.oicq in the renderer)
//   4. expose globalThis.__oicq__ so the inject expression is one-shot
//
// Channel names are defined exactly once, here and in renderer.js.

(function installOicq() {
  if (globalThis.__oicq__) return;

  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const vm = require('vm');

  const VERSION = '0.2.2';
  const API_VERSION = 2;

  const CHANNELS = {
    request: 'oicq:request',
    bundle: 'oicq:bundle',
    invoke: 'oicq:invoke',
    push: 'oicq:push',
  };

  // Schema, mode presets and validation live in config.js so tests and the
  // runtime agree on one definition. The file is the only knob on Linux: the
  // launcher strips OICQ_* variables.
  const { loadConfig, normalize, merge } = require(path.join(__dirname, 'config.js'));
  const { createRateLimiter } = require(path.join(__dirname, 'rate-limit.js'));

  // ---------------------------------------------------------------- data root
  function resolveRoot() {
    const configured = process.env.OICQ_DATA_DIR;
    if (configured && path.isAbsolute(configured)) return configured;
    return path.join(os.homedir(), '.oicq');
  }

  const root = resolveRoot();
  const paths = {
    root,
    config: path.join(root, 'config.json'),
    plugins: path.join(root, 'plugins'),
    data: path.join(root, 'data'),
    logs: path.join(root, 'logs'),
    logFile: path.join(root, 'logs', 'runtime.log'),
    botSocket: null,
  };

  function ensureDirs() {
    for (const dir of [paths.root, paths.plugins, paths.data, paths.logs]) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch (error) {
        // A read-only root must not take the client down; logging degrades.
      }
    }
  }

  function readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  function writeJson(file, value) {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
      fs.renameSync(temp, file);
      return true;
    } catch {
      try {
        fs.unlinkSync(temp);
      } catch {
        /* nothing to clean */
      }
      return false;
    }
  }

  ensureDirs();

  // ---------------------------------------------------------------------- log
  const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
  const loaded = loadConfig(paths.config);
  const startupWarnings = loaded.warnings.slice();
  let config = loaded.config;
  delete config.__warnings;
  let level = LEVELS[config.log && config.log.level] ?? LEVELS.info;
  // Derived transport path: an explicit path wins, otherwise the data root
  // owns the socket (one HOME / instance = one path).
  paths.botSocket = config.bot.transport.path || path.join(root, 'bot.sock');
  let botRate = createRateLimiter(config.bot.rate);

  function mergeConfig(base, patch) {
    if (!patch || typeof patch !== 'object') return base;
    return normalize(merge(base, patch));
  }

  function stamp() {
    return new Date().toISOString().replace('T', ' ').replace('Z', '');
  }

  // Logging must never stall the main process. QQNT's own console output bursts
  // during login, and one synchronous append per line (plus a stat for rotation)
  // is enough to make the app look hung and get relaunched by its watchdog.
  // Lines are buffered and flushed asynchronously; rotation is checked at most
  // once a minute.
  let pending = [];
  let flushTimer = null;
  let lastRotateCheck = 0;

  // `sync` is for explicit drains (process exit, diagnostics); the hot path
  // always goes through the async flush.
  function flush(sync = false) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pending.length === 0) return;
    const chunk = `${pending.join('\n')}\n`;
    pending = [];
    try {
      if (sync) fs.appendFileSync(paths.logFile, chunk);
      else fs.appendFile(paths.logFile, chunk, () => {});
    } catch {
      /* never break the host over a log line */
    }
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, 250);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  function maybeRotate() {
    const now = Date.now();
    if (now - lastRotateCheck < 60_000) return;
    lastRotateCheck = now;
    // stat() on the data root is one of the paths the observation-surface layer
    // answers with ENOENT, so size is read through a descriptor: open() is not
    // part of the hidden surface.
    try {
      const fd = fs.openSync(paths.logFile, 'r');
      let size = 0;
      try {
        size = fs.fstatSync(fd).size;
      } finally {
        fs.closeSync(fd);
      }
      if (size > 2 * 1024 * 1024) fs.renameSync(paths.logFile, `${paths.logFile}.1`);
    } catch {
      /* no file yet */
    }
  }

  function log(lvl, ...parts) {
    const value = LEVELS[lvl] ?? LEVELS.info;
    if (value > level) return;
    const text = parts
      .map((part) => (typeof part === 'string' ? part : stringify(part)))
      .join(' ')
      .replace(/\s+/g, ' ')
      .slice(0, 600);
    const line = `${stamp()} ${lvl.toUpperCase().padEnd(5)} ${text}`;
    if (lvl === 'error' || lvl === 'warn') process.stderr.write(`[oicq] ${line}\n`);
    pending.push(line);
    if (pending.length > 400) flush();
    else scheduleFlush();
    maybeRotate();
  }

  for (const warning of startupWarnings) log('warn', 'config:', warning);
  log('info', `mode ${config.mode}`);
  if (config.mode === 'bot') {
    log('info', 'bot transport', config.bot.transport.type, paths.botSocket,
        `rate ${config.bot.rate.privatePerSecond}/s private, ${config.bot.rate.groupPerMinute}/min group, burst ${config.bot.rate.burst}`);
  }

  function stringify(value) {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  // --------------------------------------------------------- bot data plane
  // Store + identity only exist in bot mode: common mode keeps its previous
  // behaviour and memory profile. They are fed from the down-link frames the
  // bridge already sees (msgList read-backs, onRecvMsg batches, recent-contact
  // events), which is the same path the capture uses.
  let botStore = null;
  let botIdentity = null;
  let imageRegistry = null;
  let fileRegistry = null;
  let forwardRegistry = null;
  let recordRegistry = null;
  let registerImagesFromMessage = null;
  let registerFilesFromMessage = null;
  let registerForwardsFromMessage = null;
  let registerRecordsFromMessage = null;
  const botEventSinks = new Set();
  let botEventSeq = 0;

  function botEmit(event) {
    const stamped = { cursor: ++botEventSeq, at: Date.now(), ...event };
    for (const sink of botEventSinks) {
      try {
        sink(stamped);
      } catch (error) {
        log('warn', 'bot event sink:', error && error.message);
      }
    }
    return stamped;
  }

  function onBotEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    botEventSinks.add(fn);
    return () => botEventSinks.delete(fn);
  }

  function botIngestPayload(payload, source) {
    if (!botStore) return;
    if (!payload || typeof payload !== 'object') return;
    botIngestRecords(botStore.frameRecords(payload), source);
  }

  // Link image and file elements of a frame to their registries. The raw
  // element array is the only place a source path exists; the stored message
  // keeps the opaque token, so events, get_msg and a restart all agree on the
  // identifier while the QQ path stays out of the store, the socket and logs.
  function registerInboundMedia(records) {
    if (!botStore || !Array.isArray(records)) return;
    if (!imageRegistry && !fileRegistry && !recordRegistry) return;
    for (const record of records) {
      const rawId = record && (record.msgId ?? record.messageId);
      if (rawId === undefined || rawId === null || !Array.isArray(record.elements)) continue;
      const message = botStore.get(String(rawId));
      if (!message) continue;
      try {
        // Direction comes from sender vs the account's own uid: sendType is
        // not reliable for inbound media (real traffic shows 0).
        if (imageRegistry && registerImagesFromMessage) {
          registerImagesFromMessage(imageRegistry, message, record.elements, botStore.selfUid);
        }
        if (fileRegistry && registerFilesFromMessage) {
          registerFilesFromMessage(fileRegistry, message, record.elements, botStore.selfUid);
        }
        if (recordRegistry && registerRecordsFromMessage) {
          registerRecordsFromMessage(recordRegistry, message, record.elements, botStore.selfUid);
        }
      } catch (error) {
        log('warn', 'media registration failed:', error && error.message);
      }
    }
  }

  // A merged-forward card is linked to its opaque token exactly like media:
  // the raw element is the source, the stored element keeps only the token.
  // The registry never reuses a token supplied by the element, so an inbound
  // payload cannot inject an old one.
  function registerInboundForwards(records) {
    if (!botStore || !forwardRegistry || !registerForwardsFromMessage) return;
    if (!Array.isArray(records)) return;
    for (const record of records) {
      const rawId = record && (record.msgId ?? record.messageId);
      if (rawId === undefined || rawId === null || !Array.isArray(record.elements)) continue;
      const message = botStore.get(String(rawId));
      if (!message) continue;
      try {
        registerForwardsFromMessage(
          forwardRegistry,
          message,
          record.elements,
          botStore.selfUid,
        );
      } catch (error) {
        log('warn', 'forward registration failed:', error && error.message);
      }
    }
  }

  function botIngestRecords(records, source) {
    if (!botStore || !Array.isArray(records) || records.length === 0) return;
    // A recall can arrive two ways: as an update of a record we already hold
    // (same msgId, msgType 5) or as a record we have never seen (another
    // message id for the same event). Both must produce a notice, so the raw
    // records are checked as well as the store's `updated` list.
    const recalled = new Set();
    for (const record of records) {
      if (record && Number(record.msgType) === 5 && record.msgId) recalled.add(String(record.msgId));
    }
    const result = botStore.ingest(records, source);
    registerInboundMedia(records);
    registerInboundForwards(records);
    for (const msgId of result.updated || []) {
      const message = botStore.get(msgId);
      if (!message) continue;
      // A recall is an update, not a new message: the OneBot layer turns this
      // into notice.group_recall / notice.friend_recall.
      botEmit({
        kind: 'recall',
        message: leanMessage(message),
        peer: message.peerUid,
        operator: message.elems.find(element => element.revoke)?.revoke.operatorUid || null,
        source,
      });
    }
    for (const msgId of recalled) {
      // Only a record that is *new* in this batch produces its own notice.
      // Updates are handled above, and a repeat of a recall we already stored
      // arrives on several frames (push + our own read-back); emitting per
      // frame is what duplicated the notice.
      if (!result.added.includes(msgId)) continue;
      const message = botStore.get(msgId);
      if (!message) continue;
      botEmit({
        kind: 'recall',
        message: leanMessage(message),
        peer: message.peerUid,
        operator: message.elems.find(element => element.revoke)?.revoke.operatorUid || null,
        source,
      });
    }
    for (const msgId of result.added) {
      const message = botStore.get(msgId);
      // The socket gets a lean copy: `raw` stays in the store. A real msgList
      // item is several KB of nested nulls and would dominate the ring buffer
      // and the client's read budget.
      if (message && Number(message.msgType) !== 5) botEmit({ kind: 'message', message: leanMessage(message), source });
    }
    if (result.aliases) log('debug', 'bot store aliases', result.aliases);
  }

  // A recall does not push a new message: the kernel rewrites the stored record
  // (msgType 5) and only refreshes it when a window reads it back. With no UI
  // open, that read-back never happens, so the recall path asks for it itself —
  // real data from `getMsgsBySeqAndCount`, then through the normal ingest, which
  // is what emits the OneBot notice.
  async function refreshAfterRecall(peer, seq) {
    if (!kernelRpc || !botStore) return { ok: false, code: 'unavailable' };
    const chatType = Number(peer && peer.chatType) || 1;
    const peerUid = String((peer && peer.peerUid) || '');
    if (!peerUid || !seq) return { ok: false, code: 'bad-params' };
    try {
      const response = await kernelRpc.call(
        'nodeIKernelMsgService/getMsgsBySeqAndCount',
        [{
          peer: { chatType, peerUid, guildId: '' },
          msgSeq: String(seq),
          cnt: 5,
          isReverseOrder: true,
          isIncludeSelf: true,
        }],
        { timeout: 5000 },
      );
      const list = (response && response.body && response.body.msgList) || [];
      botIngestRecords(list, 'recall');
      return { ok: true, records: list.length };
    } catch (error) {
      return { ok: false, code: 'call-failed', message: error && error.message };
    }
  }

  function leanMessage(message) {
    const elems = (message.elems || []).map((element) => {
      const { raw, ...rest } = element;
      if (rest.revoke && botIdentity) {
        const { operatorUid, origMsgSenderUid } = rest.revoke;
        rest.revoke = {
          ...rest.revoke,
          operatorUin: operatorUid ? botIdentity.lookup(operatorUid)?.uin || null : null,
          origMsgSenderUin: origMsgSenderUid ? botIdentity.lookup(origMsgSenderUid)?.uin || null : null,
        };
      }
      return rest;
    });
    const { raw, ...rest } = message;
    if (message.chatType === 2 && botIdentity) {
      const evidence = botIdentity.memberRole(message.peerUid, message.senderUid, message.senderUin);
      if (evidence) rest.senderRole = evidence;
    }
    return { ...rest, elems };
  }

  // Down-link event → identity observer. Two naming conventions arrive on the
  // same wire: the kernel listener emits the full method path
  // (`nodeIKernelProfileListener/onProfileSimpleChanged`) and the store shim
  // emits the bare name (`onGroupListUpdate`). Normalising to the last segment
  // is what makes one table cover both.
  const BOT_IDENTITY_EVENTS = Object.freeze({
    onFirstScreenRecentContactListChanged: 'recent',
    onRecentContactListChangedVer2: 'recent',
    onProfileSimpleChanged: 'profile',
    onBuddyListChange: 'buddy',
    onGroupListUpdate: 'group-list',
    onMemberListChange: 'member-list',
    onMemberInfoChange: 'member-info',
    // `getUserDetailInfo` / `getUserSimpleInfo` answers land here, not on the
    // reply: `{info:{uid, uin, simpleInfo:{coreInfo:{nick}}}}`.
    onUserDetailInfoChanged: 'profile',
  });
  // Per-event counters: cheap, bounded, and the only way to tell "the source
  // never fired" from "the source fired and was rejected".
  const botIdentityCounts = new Map();
  // Last `onMemberInfoChange` body, kept for diagnosis: it is the only place
  // the kernel reports per-member state (mute, role) it will not return inline.
  let botLastMemberInfo = null;
  // `onGroupAllInfoChange` is where the kernel reports our own mute expiry
  // (`shutUpMeTimestamp`) and our privilege (`cmdUinPrivilege`); kept for the
  // same reason as lastMemberInfo.
  let botLastGroupAll = null;
  const botIdentityObserved = { recent: 0, profile: 0, buddy: 0, groupList: 0, memberList: 0, memberInfo: 0 };
  let botIdentityFrames = 0;

  function shortEventName(name) {
    if (typeof name !== 'string') return '';
    const cut = name.lastIndexOf('/');
    return cut === -1 ? name : name.slice(cut + 1);
  }

  function botIdentityStats() {
    const counts = {};
    for (const [key, value] of botIdentityCounts) counts[key] = value;
    return { frames: botIdentityFrames, observed: { ...botIdentityObserved }, counts };
  }

  // Scene the member pages are keyed by. The client builds it as
  // `<groupCode>_<scene>`; we only ever use the MainWindow scene.
  const MEMBER_SCENE = 'groupMemberList_MainWindow';
  const memberFetches = new Map(); // groupId → promise
  let backfillTimer = null;
  let backfillBusy = false;

  function memberSceneId(groupId) {
    return `${groupId}_${MEMBER_SCENE}`;
  }

  // Full member list for one group.
  //
  // Verified shape (2026-12-07, 3.2.18): `getNextMemberList` takes
  // `{sceneId, num}` where `num` is the **window size counted from index 0**,
  // not a page size — there is no offset/cursor parameter (`getMemberList`,
  // `getPrevMemberList`, `getMemberList({offset})` all answer fail+{}). So the
  // way to get everyone is to ask for at least the member count:
  //   num 500  → 500 ids, finish:false        (more exist)
  //   num 1000 → 845 ids, finish:true         (whole group)
  // The first call after `createMemberListScene` often returns `{ids:[],finish:true}`
  // while the scene is still being filled; that is a warm-up, not an empty group.
  const MEMBER_WINDOW_MAX = 3000;

  async function fetchGroupMembers(groupId, options = {}) {
    const id = String(groupId || '');
    if (!id) return { ok: false, code: 'bad-group' };
    if (!kernelRpc || !botIdentity) return { ok: false, code: 'unavailable' };
    if (!options.refresh) {
      const known = botIdentity.groupMembers(id);
      if (known.complete && known.members.length > 0 && botIdentity.hasFreshMemberPage(id)) {
        return { ok: true, cached: true, ...known, ...botIdentity.coverage(id) };
      }
    }
    const running = memberFetches.get(id);
    if (running) return running;
    const knownGroup = botIdentity.lookupGroup(id);
    const expected = knownGroup && knownGroup.memberCount ? Number(knownGroup.memberCount) : 0;
    const task = (async () => {
      const sceneId = memberSceneId(id);
      const pages = [];
      const created = await kernelRpc
        .call('nodeIKernelGroupService/createMemberListScene', [{ groupCode: id, scene: MEMBER_SCENE }], { timeout: 5000 })
        .catch((error) => {
          log('warn', 'member scene create:', error && error.message);
          return null;
        });
      if (!created || created.promiseStatue !== 'full') {
        return { ok: false, code: 'scene-failed', sceneId, promiseStatue: created && created.promiseStatue };
      }
      let wanted = options.pageSize
        ? Math.max(30, Math.min(MEMBER_WINDOW_MAX, Number(options.pageSize)))
        : Math.max(100, Math.min(MEMBER_WINDOW_MAX, (expected || 0) + 20));
      let complete = false;
      let calls = 0;
      for (; calls < 5; calls += 1) {
        // eslint-disable-next-line no-await-in-loop
        const response = await kernelRpc
          .call('nodeIKernelGroupService/getNextMemberList', [{ sceneId, num: wanted }], { timeout: 8000 })
          .catch((error) => {
            log('warn', 'member window:', error && error.message);
            return null;
          });
        const page = response && response.body && response.body.result;
        const ids = page && Array.isArray(page.ids) ? page.ids : [];
        pages.push({ num: wanted, n: ids.length, finish: page ? page.finish : null });
        if (ids.length > 0) {
          botIdentity.observeMemberList({
            info: {
              sceneId,
              groupCode: id,
              ids,
              infos: page.infos || {},
              hasNext: page.finish === false,
            },
          }, 'member-list');
        }
        if (page && page.finish !== false && ids.length > 0) {
          complete = true;
          break;
        }
        if (ids.length === 0) {
          // Warm-up: the scene has not been populated yet.
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 400);
            if (timer && typeof timer.unref === 'function') timer.unref();
          });
          continue;
        }
        if (wanted >= MEMBER_WINDOW_MAX) break;
        wanted = Math.min(MEMBER_WINDOW_MAX, wanted * 2);
      }
      await kernelRpc
        .call('nodeIKernelGroupService/destroyMemberListScene', [{ sceneId }], { timeout: 3000 })
        .catch(() => {});
      const coverage = botIdentity.coverage(id);
      // `num` is a window, so a group larger than the window (or a caller that
      // asked for a smaller one) yields a partial list. Saying so is the
      // difference between a usable answer and a silent truncation.
      const truncated = !complete || (expected > 0 && coverage.total < expected);
      log('info', 'group members', id, `calls=${calls + 1}`, `complete=${complete}`,
          `total=${coverage.total}`, `uin=${coverage.withUin}`, `expected=${expected}`,
          `truncated=${truncated}`);
      return {
        ok: true,
        cached: false,
        calls: calls + 1,
        complete,
        truncated,
        expected,
        pages,
        ...botIdentity.groupMembers(id),
        ...coverage,
      };
    })().finally(() => memberFetches.delete(id));
    memberFetches.set(id, task);
    return task;
  }

  // Ask the kernel for profiles of members it has not described yet. The reply
  // is only `{result}`; the uin and the nickname arrive as
  // `onProfileSimpleChanged` and are picked up by botObserveFrame.
  // Profile backfill.
  //
  // Verified against a cold stranger (no friend relation, no local cache):
  //   getUserSimpleInfo({force,uids:[…]})  → reply {result}, no profile event
  //   getCoreAndBaseInfo({callFrom,uids})  → reply {}, no profile event
  //   getMemberInfo({forceUpdate,groupCode,uids}) → reply {result}, event empty
  //   getUserDetailInfo({uid})             → reply {result}, `onUserDetailInfoChanged`
  //                                          carries uin + coreInfo.nick
  // So the only path that resolves an arbitrary uid is per-uid `getUserDetailInfo`.
  // It is cheap and local; the loop keeps a small concurrency and a time budget
  // so a 900-member group drains over a few ticks without stalling anything.
  const PROFILE_FANOUT = 6;

  async function backfillProfiles(limit = 30) {
    if (backfillBusy || !kernelRpc || !botIdentity) return { ok: false, code: 'busy' };
    const uids = botIdentity.backfillUids(limit);
    if (uids.length === 0) return { ok: true, requested: 0 };
    backfillBusy = true;
    const started = Date.now();
    const report = { requested: uids.length, called: 0, failed: 0, ms: 0 };
    try {
      botIdentity.markBackfill(uids);
      let index = 0;
      const worker = async () => {
        while (index < uids.length) {
          const uid = uids[index];
          index += 1;
          try {
            // eslint-disable-next-line no-await-in-loop
            const response = await kernelRpc.call(
              'nodeIKernelProfileService/getUserDetailInfo',
              [{ uid }],
              { timeout: 5000 },
            );
            if (response && response.promiseStatue === 'full') report.called += 1;
            else report.failed += 1;
          } catch (error) {
            report.failed += 1;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(PROFILE_FANOUT, uids.length) }, worker));
      report.ms = Date.now() - started;
      const resolved = uids.filter((uid) => {
        const entry = botIdentity.lookup(uid);
        return entry && entry.uin;
      }).length;
      report.resolved = resolved;
      log('debug', 'identity backfill', JSON.stringify(report));
      return { ok: true, ...report };
    } finally {
      backfillBusy = false;
    }
  }

  async function seedSelfFromLoginList() {
    if (!kernelRpc || !botIdentity) return null;
    const response = await kernelRpc
      .call('nodeIKernelLoginService/getLoginList', [], { timeout: 5000 })
      .catch(() => null);
    const list = response && response.body && response.body.LocalLoginInfoList;
    if (!Array.isArray(list)) return null;
    const current = botIdentity.self();
    if (!current) return null;
    const hit = list.find((item) => item && (item.uid === current.uid || String(item.uin) === String(current.uin)));
    if (!hit) return null;
    botIdentity.setSelf({ uid: hit.uid, uin: hit.uin, nickName: hit.nickName }, 'login-list');
    if (botStore) botStore.setSelfUid(hit.uid);
    log('info', 'identity self resolved');
    return hit;
  }

  function botObserveFrame(context) {
    if (!botIdentity && !botStore) return;
    const body = context && context.payload;
    if (!body || typeof body !== 'object') return;
    botIdentityFrames += 1;
    const eventName = (context && context.eventName) || null;
    const rawName = typeof body.cmdName === 'string' ? body.cmdName : eventName;
    if (!rawName) return;
    const cmd = shortEventName(rawName);
    botIdentityCounts.set(cmd, (botIdentityCounts.get(cmd) || 0) + 1);
    if (botIdentityCounts.size > 200) botIdentityCounts.delete(botIdentityCounts.keys().next().value);
    const inner = body.payload !== undefined && (body.cmdName || body.cmdType) ? body.payload : body;
    if (!botIdentity) return;

    if (cmd === 'onLoginConnected') {
      // The login window announces itself on every start, including the start
      // that follows a kick. While a hold is on, that is not a login attempt
      // of ours and must not demote the terminal `kicked` state.
      if (!loginPolicy.holdActive()) setLoginState('logging-in', { via: 'frame' });
      return;
    }
    if (cmd === 'onGroupAllInfoChange') {
      const info = (inner && inner.groupAll) || inner;
      botLastGroupAll = { at: Date.now(), body: info };
      return;
    }
    if (cmd === 'GlobalDataApi') {
      botIdentity.setSelf(body, 'global-data');
      if (botStore && body.uid) botStore.setSelfUid(body.uid);
      // The account object only exists once the session is up.
      publishLoginTransition(
        loginPolicy.onLoginSuccess({ uin: body.uin ? String(body.uin) : null, via: 'global-data' }),
        { via: 'global-data' },
      );
      return;
    }
    if (cmd === 'onSelfStatusChanged') {
      const info = (inner && inner.info) || inner;
      botIdentity.setSelf(info, 'self-status');
      if (botStore && info && info.uid) botStore.setSelfUid(info.uid);
      return;
    }
    const source = BOT_IDENTITY_EVENTS[cmd];
    if (!source) return;
    try {
      let seen = 0;
      switch (source) {
        case 'recent':
          seen = botIdentity.observeRecent(inner, 'recent');
          break;
        case 'profile':
          seen = botIdentity.observeProfile(inner, 'profile');
          break;
        case 'buddy':
          seen = botIdentity.observeBuddyList(inner, 'buddy');
          break;
        case 'group-list':
          seen = botIdentity.observeGroupList(inner, 'group-list');
          break;
        case 'member-list':
          // The same page also arrives as an event; observing both is what
          // makes a later rename or a silent page still land in the model.
          seen = botIdentity.observeMemberList(inner, 'member-list');
          break;
        case 'member-info': {
          const info = (inner && inner.info) || inner;
          if (info && typeof info === 'object') {
            botLastMemberInfo = { at: Date.now(), body: info };
          }
          seen = botIdentity.observeMemberInfo(inner, 'member-info');
          break;
        }
        default:
          break;
      }
      if (seen) {
        const key = source === 'group-list' ? 'groupList'
          : source === 'member-list' ? 'memberList'
            : source === 'member-info' ? 'memberInfo' : source;
        if (botIdentityObserved[key] !== undefined) botIdentityObserved[key] += seen;
      }
    } catch (error) {
      log('warn', `identity ${source} failed:`, error && error.message);
    }
  }

  async function startBotDataPlane() {
    try {
      const { createBotStore } = require(path.join(__dirname, 'bot-store.js'));
      const { createIdentityDirectory } = require(path.join(__dirname, 'identity.js'));
      const { createImageRegistry, registerMessageImages } = require(path.join(__dirname, 'image-registry.js'));
      const { createFileRegistry, registerMessageFiles } = require(path.join(__dirname, 'file-registry.js'));
      const { createForwardRegistry, registerMessageForwards } = require(path.join(__dirname, 'forward-registry.js'));
      const { createRecordRegistry, registerMessageRecords } = require(path.join(__dirname, 'record-registry.js'));
      registerImagesFromMessage = registerMessageImages;
      registerFilesFromMessage = registerMessageFiles;
      registerForwardsFromMessage = registerMessageForwards;
      registerRecordsFromMessage = registerMessageRecords;
      botStore = createBotStore({
        persistPath: path.join(paths.data, 'bot-store.json'),
        log,
      });
      botIdentity = createIdentityDirectory({
        persistPath: path.join(paths.data, 'identity.json'),
        log,
      });
      const imageConfig = (config.bot && config.bot.image) || {};
      const imageRoots = Array.isArray(imageConfig.roots) ? imageConfig.roots : [];
      const imageCacheDir = imageConfig.cacheDir || path.join(paths.data, 'images');
      // One kernel call for inbound media. The registry owns every
      // eligibility check, the request shape and the bounded wait; this only
      // forwards the request object it built. No window switch, no message
      // send, no URL, and it is not part of the bridge's kernel.call whitelist.
      const downloadRichMedia = async (request) => {
        if (!kernelRpc) {
          throw Object.assign(new Error('kernel rpc is unavailable'), { code: 'unavailable' });
        }
        // The renderer method takes one wrapper object: a bare request
        // answers promiseStatue fail. The registry's request stays the same
        // inner object.
        const response = await kernelRpc.call(
          'nodeIKernelMsgService/downloadRichMedia',
          [{ getReq: request }],
          { timeout: config.bot.rpc.timeoutMs },
        );
        // Diagnosis only: the status and a numeric result code. Never the
        // request, a path, a message id or any other identifier.
        const body = response && response.body;
        let resultCode = null;
        if (body && typeof body === 'object') {
          for (const key of ['result', 'errCode', 'errorCode', 'code']) {
            const value = body[key];
            if (typeof value === 'number' && Number.isFinite(value)) {
              resultCode = value;
              break;
            }
          }
        }
        const status = response && typeof response.promiseStatue === 'string'
          ? response.promiseStatue
          : '-';
        log('debug', 'media download', status, resultCode === null ? '-' : resultCode);
        return response;
      };
      imageRegistry = createImageRegistry({
        enabled: imageConfig.enabled !== false,
        roots: imageRoots,
        cacheDir: imageCacheDir,
        maxBytes: imageConfig.maxBytes,
        maxEntries: imageConfig.maxEntries,
        maxTotalBytes: imageConfig.maxTotalBytes,
        ttlMs: imageConfig.ttlMs,
        log,
        // On-demand original for a registered inbound image whose source is
        // under an allowed root but not on disk yet.
        download: downloadRichMedia,
      });
      // Inbound ordinary files reuse the image configuration on purpose: they
      // are enabled only when the image registry is enabled and has roots,
      // share its isolated cache, and live in a dedicated files/ subdirectory.
      // Their own limits (10 MiB per file, count, bytes, TTL) are enforced by
      // the registry.
      fileRegistry = createFileRegistry({
        enabled: imageConfig.enabled !== false && imageRoots.length > 0,
        roots: imageRoots,
        cacheDir: path.join(imageCacheDir, 'files'),
        maxEntries: imageConfig.maxEntries,
        maxTotalBytes: imageConfig.maxTotalBytes,
        ttlMs: imageConfig.ttlMs,
        log,
        download: downloadRichMedia,
      });
      // Inbound voice has its own root allow-list (QQ's private Ptt directory)
      // but shares the image cache: copies live in records/ as <token>.silk.
      // Limits are the same media budget; the per-file cap is hard 2 MiB.
      const recordConfig = (config.bot && config.bot.record) || {};
      const recordRoots = Array.isArray(recordConfig.roots) ? recordConfig.roots : [];
      recordRegistry = createRecordRegistry({
        enabled: recordConfig.enabled !== false && recordRoots.length > 0,
        roots: recordRoots,
        cacheDir: path.join(imageCacheDir, 'records'),
        maxEntries: imageConfig.maxEntries,
        maxTotalBytes: imageConfig.maxTotalBytes,
        ttlMs: imageConfig.ttlMs,
        log,
        download: downloadRichMedia,
      });
      // The merged-forward source is kept here, never in the message store.
      // One kernel method, called only with the peer/root/current ids of an
      // entry the registry itself created; the bridge never supplies them.
      const fetchMultiMsg = async (request, callOptions = {}) => {
        if (!kernelRpc) {
          throw Object.assign(new Error('kernel rpc is unavailable'), { code: 'unavailable' });
        }
        return kernelRpc.call(
          'nodeIKernelMsgService/getMultiMsg',
          [{
            peer: {
              chatType: request.peer.chatType,
              peerUid: request.peer.peerUid,
              guildId: '',
            },
            rootMsgId: request.rootMsgId,
            // Renderer-side name for the current node; the native dispatcher's
            // semantic is (peer, rootMsgId, currentMsgId). Verified on the real
            // client for private and group top-level expansion; nested
            // requests keep peer/root and change only this id.
            parentMsgId: request.currentMsgId,
          }],
          {
            timeout: config.bot.rpc.timeoutMs,
            callbackId: callOptions.callbackId,
          },
        );
      };
      forwardRegistry = createForwardRegistry({
        fetchMultiMsg,
        imageRegistry,
        fileRegistry,
        recordRegistry,
        // Every in-flight forward call has one callback id to suppress. Keep
        // room for the configured RPC window (plus a margin) so a busy account
        // never drops an id while its reply can still arrive.
        maxSuppressed: Math.max(256, Number(config.bot.rpc.maxPending) * 2 || 0),
        // A late reply is still a reply: keep the id longer than the RPC can
        // possibly wait, so the down-link is never ingested after a timeout.
        suppressionMs: Math.max(60000, Number(config.bot.rpc.timeoutMs) + 30000),
        selfUid: () => botStore.selfUid || (botIdentity.self() && botIdentity.self().uid) || null,
        resolveSender: (uid) => {
          const hit = botIdentity.lookup(uid);
          return hit ? { uin: hit.uin, nickname: hit.displayName } : null;
        },
        log,
      });
      const loaded = await botStore.load();
      const known = await botIdentity.load();
      // The self uid survives a restart with identity.json; hand it to the
      // store before the first message so "did I send this" is answered.
      const restoredSelf = botIdentity.self();
      if (restoredSelf && restoredSelf.uid) botStore.setSelfUid(restoredSelf.uid);
      log('info', 'bot data plane', `store=${botStore.size}`, `identity=${botIdentity.summary().people}`,
          `members=${botIdentity.summary().members}`,
          `restored=${loaded.restored}/${known.restored}+${known.members}`);
      if (kernelBridge && typeof kernelBridge.onFrame === 'function') {
        // Opening a merged forward by hand in QQ is a real renderer RPC. Its
        // response is history, not new messages, so remember that callback id
        // for the same bounded suppression the runtime's own calls use. The
        // registry accepts only getMultiMsg; every other RPC is untouched.
        kernelBridge.onFrame('receive', (context) => {
          try {
            if (forwardRegistry) {
              forwardRegistry.suppressRendererCall(
                context && context.method,
                context && context.callbackId,
              );
            }
          } catch (error) {
            log('warn', 'forward receive suppression failed:', error && error.message);
          }
        });
        kernelBridge.onFrame('send', (context) => {
          // A forward.get kernel reply travels on the same down-link as a
          // message push. Its msgList is history, not new messages: ingesting
          // it would store every node (and make it recallable) and emit them
          // as events. The registry marks its own callback ids; the id is
          // never logged.
          if (forwardRegistry && context && forwardRegistry.isSuppressed(context.callbackId)) {
            return;
          }
          try {
            botObserveFrame(context);
          } catch (error) {
            log('warn', 'identity observe failed:', error && error.message);
          }
          try {
            const payload = context && context.payload;
            const name = shortEventName((payload && payload.cmdName) || (context && context.eventName));
            botIngestPayload(payload, name === 'onAddSendMsg' ? name : 'recv');
          } catch (error) {
            log('warn', 'bot ingest failed:', error && error.message);
          }
        });
      }
      // Persist periodically; unref so a bot process can still exit.
      const timer = setInterval(() => {
        Promise.all([
          botStore.flush().catch(() => {}),
          botIdentity.save().catch(() => {}),
        ]);
      }, 30_000);
      if (timer && typeof timer.unref === 'function') timer.unref();
      // `getLoginList` is the local account book; the live session is what
      // GlobalDataApi/onSelfStatusChanged report, but the book is where the
      // nickname and uin for that uid are, so adopt them once at start.
      seedSelfFromLoginList().catch(() => {});
      // Headless start: drive the quick login instead of waiting for a click
      // that will never come. The supervisor exits on its first tick when the
      // session is already up.
      //
      // A hold outranks `autoLoginOnStart`: being restarted by systemd is not a
      // reason to take the account back from the device that currently owns it
      // (task 1.3).
      if (config.mode === 'bot') {
        installLoginObserver();
        // Cross-restart kick check first: a hold from the check must stop the
        // boot login below, so this cannot be fire-and-forget.
        await bootKickCheck().catch((error) => log('warn', 'login kick boot check failed:', error && error.message));
        if (loginPolicy.holdActive()) {
          const hold = loginPolicy.summary().hold;
          log('info', 'login hold active at boot',
              `reason=${hold && hold.reason}`,
              `since=${hold && hold.since}`,
              `until=${hold && hold.until === null ? 'none' : hold && hold.until}`,
              `permanent=${hold && hold.permanent}`);
          if (hold && !hold.permanent && Number.isFinite(Number(hold.until))) armReloginTimer(hold.until);
        } else if (config.bot.login.autoLoginOnStart) {
          startLoginSupervisor('boot');
        } else {
          log('info', 'login auto login disabled', 'bot.login.autoLoginOnStart=false');
        }
        const watcher = setInterval(() => {
          watchSession().catch(() => {});
        }, 10000);
        if (watcher && typeof watcher.unref === 'function') watcher.unref();
      }
      // Profile backfill: the queue is drained, never awaited by a caller.
      backfillTimer = setInterval(() => {
        backfillProfiles().catch(() => {});
      }, 15_000);
      if (backfillTimer && typeof backfillTimer.unref === 'function') backfillTimer.unref();
    } catch (error) {
      log('warn', 'bot data plane failed:', error && error.message);
    }
  }

  // ------------------------------------------------------- frame shape probe
  // T2.1: dump the shape (not the content) of every sendMsg-family frame the
  // bridge sees. Records are queued and appended outside the synchronous
  // ipcMain.emit path; nothing here may block a frame. Off unless
  // test.frameDump is set, so common mode keeps its previous behaviour.
  const frameDumpQueue = [];
  let frameDumpScheduled = false;

  function flushFrameDump() {
    frameDumpScheduled = false;
    if (frameDumpQueue.length === 0) return;
    const lines = frameDumpQueue.splice(0).join('');
    try {
      fs.appendFileSync(path.join(paths.root, 'frame-dump.jsonl'), lines, { mode: 0o600 });
    } catch (error) {
      log('warn', 'frame dump:', error && error.message);
    }
  }

  function dumpFrameShape(record) {
    let line;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch {
      return;
    }
    frameDumpQueue.push(line);
    if (frameDumpScheduled) return;
    frameDumpScheduled = true;
    setImmediate(flushFrameDump);
  }

  // ------------------------------------------------------------------ command
  const commands = new Map(); // id -> {id, title, hint, run, plugin}
  const listeners = new Map(); // event -> Set<{fn, owner}>
  const pipelines = new Map(); // kind -> [{owner, fn}]

  function registerCommand(entry) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.run !== 'function') {
      throw new Error('command needs {id, run}');
    }
    if (commands.has(entry.id)) throw new Error(`duplicate command ${entry.id}`);
    commands.set(entry.id, {
      id: entry.id,
      title: entry.title || entry.id,
      hint: entry.hint || '',
      plugin: entry.plugin || null,
      run: entry.run,
    });
  }

  function on(event, handler, owner = null) {
    if (typeof handler !== 'function') throw new Error('listener must be a function');
    if (!listeners.has(event)) listeners.set(event, new Set());
    const entry = { fn: handler, owner };
    listeners.get(event).add(entry);
    return () => listeners.get(event)?.delete(entry);
  }

  async function emit(event, payload) {
    // Host events run through the same interceptor shape as command:run, so a
    // plugin can rewrite or veto its own delivery without wrapping emit.
    const chain = pipelines.get('event');
    if (chain && chain.length) {
      const context = await runPipeline('event', {
        kind: 'event',
        event,
        payload,
        cancel: false,
      });
      if (context.cancel) return [];
      payload = context.payload;
    }
    const handlers = listeners.get(event);
    if (!handlers) return [];
    const results = [];
    for (const entry of handlers) {
      try {
        results.push(await entry.fn(payload));
      } catch (error) {
        log('warn', `listener ${event} failed:`, error && error.message);
      }
    }
    return results;
  }

  // Interceptors. These are the host's own entry points, not QQNT's IPC: a
  // plugin registers a function, the host runs it in registration order before
  // it acts, and `{cancel:true}` on the context stops the chain and the action.
  // That keeps the capability equivalent to a middleware chain while leaving
  // `ipcMain`/`sender.send` untouched (see docs/12-visibility.md).
  function addPipeline(owner, kind, fn) {
    if (typeof kind !== 'string' || !kind) throw new Error('pipeline kind must be a string');
    if (typeof fn !== 'function') throw new Error('pipeline handler must be a function');
    if (!pipelines.has(kind)) pipelines.set(kind, []);
    const entry = { owner, fn };
    pipelines.get(kind).push(entry);
    return () => {
      const chain = pipelines.get(kind);
      if (!chain) return false;
      const index = chain.indexOf(entry);
      if (index === -1) return false;
      chain.splice(index, 1);
      if (!chain.length) pipelines.delete(kind);
      return true;
    };
  }

  function removePipelines(owner) {
    for (const [kind, chain] of pipelines) {
      const kept = chain.filter((entry) => entry.owner !== owner);
      if (kept.length) pipelines.set(kind, kept);
      else pipelines.delete(kind);
    }
  }

  async function runPipeline(kind, context) {
    const chain = pipelines.get(kind);
    if (!chain || !chain.length) return context;
    for (const entry of chain.slice()) {
      if (context.cancel) break;
      try {
        const result = await entry.fn(context);
        if (result && typeof result === 'object') Object.assign(context, result);
      } catch (error) {
        log('warn', `pipeline ${kind} (${entry.owner || 'host'}) failed:`,
            error && error.message);
      }
    }
    return context;
  }

  function pipelineSummary() {
    return [...pipelines.entries()].map(([kind, chain]) => ({
      kind,
      handlers: chain.map((entry) => entry.owner || 'host'),
    }));
  }

  // ------------------------------------------------------------- kernel sender
  // The renderer that owns the frame. Prefer the main window; the login window
  // is the only one that exists early, and getLoginList works from it too.
  function kernelSender(kind) {
    if (!electron) return null;
    if (typeof kind === 'number' && electron.webContents) {
      try {
        const byId = electron.webContents.fromId(kind);
        return byId && !byId.isDestroyed() ? byId : null;
      } catch {
        return null;
      }
    }
    if (!electron.BrowserWindow) return null;
    let fallback = null;
    let login = null;
    for (const window of electron.BrowserWindow.getAllWindows()) {
      try {
        if (window.isDestroyed()) continue;
        const contents = window.webContents;
        if (!contents || contents.isDestroyed()) continue;
        const url = String((contents.getURL && contents.getURL()) || '');
        if (kind === 'login' && url.includes('renderer/login.html')) return contents;
        if (kind !== 'login' && url.includes('renderer/index.html')) return contents;
        if (!login && url.includes('renderer/login.html')) login = contents;
        if (!fallback) fallback = contents;
      } catch {
        /* window vanished mid-iteration */
      }
    }
    return login || fallback;
  }

  // ------------------------------------------------------------- kernel hooks
  // Synchronous, matcher-scoped interceptors for the optional kernel bridge
  // (runtime/kernel.js). Kept separate from `pipelines` on purpose: an IPC frame
  // cannot await, so an async handler here would silently lose its effect.
  const kernelHooks = { receive: [], send: [] };
  let kernelBridge = null;
  let kernelRpc = null;
  // Frame counters: enough to prove the bridge parses real traffic without
  // turning every IPC into a log line. The first frames also go to debug.
  const kernelStats = { receive: 0, send: 0, methods: new Map(), events: new Map() };
  let frameLogBudget = 40;

  function noteKernelFrame(stage, context) {
    kernelStats[stage] += 1;
    const key = stage === 'receive'
      ? context.method
      : (context.eventName || context.cmd);
    if (key) {
      const table = stage === 'receive' ? kernelStats.methods : kernelStats.events;
      if (table.size < 200 || table.has(key)) table.set(key, (table.get(key) || 0) + 1);
    }
    if (frameLogBudget > 0) {
      frameLogBudget -= 1;
      log(
        'debug',
        `kernel ${stage}`,
        context.channel || '-',
        stage === 'receive' ? (context.method || '-') : (context.eventName || context.cmd || '-'),
        stage === 'receive' ? `callback=${context.callbackId}` : `cmd=${context.cmd || '-'}`,
      );
    }
  }

  // One gate for every kernel capability. The bridge installs only with
  // OICQ_KERNEL_HOOKS=1, and a plugin that asks for a hook while it is off gets
  // a hard failure instead of a registration that never fires.
  const kernelEnabled = () => Boolean(kernelBridge && kernelBridge.isInstalled());
  const kernelHooksRequested = () =>
    config.mode === 'bot'
    || process.env.OICQ_KERNEL_HOOKS === '1'
    || Boolean(config.kernel && config.kernel.hooks === true);

  function makeKernelMatcher(spec) {
    if (!spec || typeof spec !== 'object') return () => true;
    const test = (value, want) => {
      if (want === undefined || want === null) return true;
      if (Array.isArray(want)) return want.includes(value);
      if (want instanceof RegExp) return want.test(String(value));
      return value === want;
    };
    return (context) =>
      test(context.channel, spec.channel) &&
      test(context.method, spec.method) &&
      test(context.eventName, spec.event) &&
      test(context.cmd, spec.cmd);
  }

  function addKernelHook(stage, owner, spec, fn) {
    if (!kernelEnabled()) {
      throw new Error('kernel hooks are disabled (start with OICQ_KERNEL_HOOKS=1)');
    }
    if (typeof fn !== 'function') throw new Error('kernel hook must be a function');
    if (fn.constructor && fn.constructor.name === 'AsyncFunction') {
      throw new Error('kernel hooks are synchronous; use api.pipeline for async work');
    }
    const entry = { owner, matcher: makeKernelMatcher(spec), fn };
    kernelHooks[stage].push(entry);
    return () => {
      const chain = kernelHooks[stage];
      const index = chain.indexOf(entry);
      if (index === -1) return false;
      chain.splice(index, 1);
      return true;
    };
  }

  function removeKernelHooks(owner) {
    for (const stage of ['receive', 'send']) {
      kernelHooks[stage] = kernelHooks[stage].filter((entry) => entry.owner !== owner);
    }
  }

  function dispatchKernel(stage, context) {
    noteKernelFrame(stage, context);
    for (const entry of kernelHooks[stage].slice()) {
      if (context.cancel) break;
      if (!entry.matcher(context)) continue;
      try {
        const result = entry.fn(context);
        if (result && typeof result.then === 'function') {
          log('warn', `kernel ${stage} hook ${entry.owner} returned a promise; ignored`);
        } else if (result && typeof result === 'object') {
          Object.assign(context, result);
        }
      } catch (error) {
        log('warn', `kernel ${stage} hook ${entry.owner} failed:`, error && error.message);
      }
    }
    return context;
  }

  function kernelSummary() {
    const top = (table) => [...table.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    return {
      installed: Boolean(kernelBridge && kernelBridge.isInstalled()),
      receive: kernelHooks.receive.map((entry) => entry.owner),
      send: kernelHooks.send.map((entry) => entry.owner),
      frames: {
        receive: kernelStats.receive,
        send: kernelStats.send,
        methods: top(kernelStats.methods),
        events: top(kernelStats.events),
      },
      rpc: kernelRpc ? kernelRpc.summary() : null,
    };
  }

  // --------------------------------------------------------------- plugin host
  const plugins = new Map(); // id -> {manifest, api, state}

  function validateRendererContribution(contribution) {
    const validFile = (file) =>
      typeof file === 'string' && file.length > 0 && !file.includes('..');
    if (contribution == null) return null;
    if (typeof contribution === 'string') {
      return validFile(contribution) ? null : 'invalid renderer contribution';
    }
    if (typeof contribution === 'object' && !Array.isArray(contribution)) {
      for (const [route, file] of Object.entries(contribution)) {
        // "*" applies everywhere; anything else must be a hash route such as
        // "#/setting/settings", which is what the client puts in location.hash.
        if (route !== '*' && !route.startsWith('#/')) return `invalid renderer route ${route}`;
        if (!validFile(file)) return `invalid renderer contribution ${route}`;
      }
      return null;
    }
    return 'invalid renderer contribution';
  }

  function validateManifest(manifest) {
    if (!manifest || typeof manifest !== 'object') return 'manifest is not an object';
    if (typeof manifest.id !== 'string' || !/^[a-z0-9_.-]+$/i.test(manifest.id)) {
      return 'invalid id';
    }
    if (manifest.api !== API_VERSION) return `unsupported api ${manifest.api}`;
    if (Array.isArray(manifest.permissions) && manifest.permissions.includes('kernel')) {
      return 'kernel permission is builtin-only';
    }
    if (Array.isArray(manifest.requires) && manifest.requires.includes('kernel')) {
      return 'kernel requirement is builtin-only';
    }
    if (typeof manifest.main !== 'string' || manifest.main.includes('..')) {
      return 'invalid main';
    }
    if (manifest.contributes && manifest.contributes.renderer) {
      return validateRendererContribution(manifest.contributes.renderer);
    }
    return null;
  }

  function pluginApi(manifest, pluginDir, lifecycle) {
    const permissions = new Set(Array.isArray(manifest.permissions) ? manifest.permissions : []);
    const dataFile = path.join(paths.data, `${manifest.id}.json`);
    const deny = (what) => {
      throw new Error(`permission denied: ${what}`);
    };
    const scopedFs = {
      read(file) {
        if (!permissions.has('fs')) return deny('fs');
        const resolved = path.resolve(pluginDir, file);
        if (!resolved.startsWith(pluginDir + path.sep)) return deny('fs scope');
        return fs.readFileSync(resolved, 'utf8');
      },
      readData() {
        return readJson(dataFile, {});
      },
      writeData(value) {
        if (!permissions.has('storage')) return deny('storage');
        return writeJson(dataFile, value);
      },
    };
    return Object.freeze({
      version: API_VERSION,
      id: manifest.id,
      log: (...parts) => log('info', `[${manifest.id}]`, ...parts),
      debug: (...parts) => log('debug', `[${manifest.id}]`, ...parts),
      fs: scopedFs,
      commands: {
        register: (entry) => registerCommand({ ...entry, plugin: manifest.id }),
        list: () => [...commands.values()].filter((c) => c.plugin === manifest.id),
      },
      events: {
        on: (event, handler) => on(event, handler, manifest.id),
        emit,
      },
      lifecycle: {
        onDispose: (fn) => lifecycle.addDispose(fn),
      },
      pipeline: {
        before: (kind, fn) => addPipeline(manifest.id, kind, fn),
        list: () => pipelineSummary(),
      },
      // Kernel hooks are builtin-only: an external plugin has no signature and
      // must not be able to observe or rewrite every IPC frame. `enabled` is
      // false unless OICQ_KERNEL_HOOKS=1 actually installed the bridge.
      // Bot surface is builtin-only for the same reason as kernel hooks: an
      // external plugin must not pace or inspect the bot transport.
      bot: manifest.builtin
        ? Object.freeze({
          get mode() {
            return config.mode;
          },
          get socket() {
            return paths.botSocket;
          },
          config: () => config.bot,
          rate: (kind) => botRate.take(kind),
          peek: (kind) => botRate.peek(kind),
          refund: (kind) => botRate.refund(kind),
          // Data plane (bot mode only; null in common mode).
          store: () => (botStore ? botStore.summary() : null),
          ingest: (records, source) => {
            if (!botStore) return { added: [], duplicates: 0, aliases: 0 };
            return botStore.ingest(records, source);
          },
          getMessage: (msgId) => (botStore ? botStore.get(msgId) : null),
          recentMessages: (peer, count) => (botStore ? botStore.recent(peer, count) : []),
          identity: () => (botIdentity ? botIdentity.summary() : null),
          resolvePeer: (query) => (botIdentity ? botIdentity.resolve(query) : { ok: false, code: 'unknown' }),
          self: () => (botIdentity ? botIdentity.self() : null),
          groups: () => (botIdentity ? botIdentity.groupIds() : []),
          friends: () => (botIdentity ? botIdentity.friends() : []),
          groupMembers: (groupId, options) => fetchGroupMembers(groupId, options),
          groupCoverage: (groupId) => (botIdentity ? botIdentity.coverage(groupId) : null),
          backfillProfiles: (limit) => backfillProfiles(limit),
          pendingUids: () => (botIdentity ? botIdentity.pendingUids() : []),
          identityStats: () => botIdentityStats(),
          lastMemberInfo: () => botLastMemberInfo,
          lastGroupAll: () => botLastGroupAll,
          loginStatus: () => loginStatus(),
          loginResume: (options) => loginResume(options || {}),
          loginKickReplay: (body) => loginKickReplay(body),
          loginQr: () => loginQr(),
          loginQuick: (options) => loginQuick(options),
          loginReconnect: (reason) => startLoginSupervisor(reason || 'manual'),
          refreshAfterRecall: (peer, seq) => refreshAfterRecall(peer, seq),
          uiEval: (code) => botUiEval(code),
          onEvent: (fn) => onBotEvent(fn),
          // D11 sends: same functions the runtime surface uses.
          sendText: (spec) => sendTextViaUi(spec),
          sendImage: (spec) => sendImageViaUi(spec),
          imageProof: (file, sha256) => pngProof(file, 'sha256', sha256),
          sentProof: (message) => sentImageProof(message),
          // Inbound originals: only tokens this instance registered resolve;
          // the answer is a local cache path, never a QQ path. `imageGet` stays
          // synchronous; `imageResolve` is the explicit get_image path that may
          // ask the kernel for a missing original and wait for it.
          imageGet: (file) => (imageRegistry
            ? imageRegistry.get(file)
            : { ok: false, code: 'disabled', detail: 'registry-unavailable' }),
          imageResolve: (file, options) => (imageRegistry
            ? imageRegistry.resolve(file, options)
            : Promise.resolve({ ok: false, code: 'disabled', detail: 'registry-unavailable' })),
          imageSummary: () => (imageRegistry ? imageRegistry.summary() : null),
          // Inbound ordinary files: the parameter is the opaque token from a
          // file segment's attachmentId. Only a token this instance registered
          // resolves; the answer is a verified local cache path.
          fileResolve: (file, options) => (fileRegistry
            ? fileRegistry.resolve(file, options)
            : Promise.resolve({ ok: false, code: 'disabled', detail: 'registry-unavailable' })),
          // Inbound voice: file is the opaque token from an audio segment's
          // recordId. The answer is a verified local SILK cache path.
          recordResolve: (file, options) => (recordRegistry
            ? recordRegistry.resolve(file, options)
            : Promise.resolve({ ok: false, code: 'disabled' })),
          recordSummary: () => (recordRegistry ? recordRegistry.summary() : null),
          // Inbound merged forward: id is the opaque token from a
          // multiForward element. The registry owns the peer/root/current
          // source and the kernel call; no other parameter reaches it.
          forwardGet: (id, options) => (forwardRegistry
            ? forwardRegistry.get(id, options)
            : Promise.resolve({ ok: false, code: 'disabled' })),
          forwardSummary: () => (forwardRegistry ? forwardRegistry.summary() : null),
          sendRich: (spec) => sendMessageViaUi(spec),
          sendAttachment: (spec) => sendAttachmentViaUi(spec),
        })
        : null,
      kernel: manifest.builtin
        ? Object.freeze({
          // Ask before registering: with the gate closed there is no bridge to
          // observe, so a plugin must report itself unavailable instead of
          // pretending to work.
          get available() {
            return kernelEnabled();
          },
          receive: (spec, fn) => addKernelHook('receive', manifest.id, spec, fn),
          send: (spec, fn) => addKernelHook('send', manifest.id, spec, fn),
          // Frame-level call: builds a renderer frame and resolves on the
          // matching IPC_DOWN callbackId. Builtin-only, same gate as hooks.
          call: (method, args, options) => {
            if (!kernelRpc) throw new Error('kernel rpc is unavailable');
            return kernelRpc.call(method, args, options);
          },
          sender: (kind) => (kernelRpc ? kernelRpc.sender(kind) : null),
          pending: () => (kernelRpc ? kernelRpc.pendingCount() : 0),
          stats: () => (kernelRpc ? kernelRpc.summary() : null),
        })
        : null,
      ui: {
        notify: (text) => push({ kind: 'toast', text: String(text) }),
        refresh: () => push({ kind: 'refresh' }),
        // Arbitrary payload for this plugin's renderer contribution. The page
        // routes it to handlers registered with oicq.onMessage(payload, id).
        push: (payload) => push({ kind: 'plugin', id: manifest.id, payload }),
      },
    });
  }

  function loadPlugin(entry) {
    const pluginDir = path.join(paths.plugins, entry);
    const manifest = readJson(path.join(pluginDir, 'manifest.json'), null);
    const error = validateManifest(manifest);
    if (error) {
      log('warn', `skip ${entry}: ${error}`);
      return null;
    }
    if (manifest.id !== entry) {
      log('warn', `skip ${entry}: id mismatch (${manifest.id})`);
      return null;
    }
    // A reload must tear the old instance down before the new one registers:
    // unloading afterwards would delete the commands, listeners and
    // interceptors the new instance just added (they carry the same owner id).
    if (plugins.has(manifest.id)) unloadPlugin(manifest.id);
    let source;
    try {
      source = fs.readFileSync(path.join(pluginDir, manifest.main), 'utf8');
    } catch (readError) {
      log('warn', `skip ${entry}: cannot read ${manifest.main}`);
      return null;
    }
    const lifecycle = createLifecycle();
    const api = pluginApi(manifest, pluginDir, lifecycle);
    const sandbox = {
      console: {
        log: (...a) => api.log(...a),
        info: (...a) => api.log(...a),
        warn: (...a) => log('warn', `[${manifest.id}]`, ...a),
        error: (...a) => log('error', `[${manifest.id}]`, ...a),
      },
      require: (name) => {
        if (name !== 'oicq/api') throw new Error(`module ${name} is not available`);
        return api;
      },
      module: { exports: {} },
      exports: {},
      process: { env: { OICQ_DATA_DIR: paths.data }, platform: process.platform },
      __filename: path.join(pluginDir, manifest.main),
      __dirname: pluginDir,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    sandbox.globalThis = sandbox;
    sandbox.exports = sandbox.module.exports;
    try {
      vm.runInNewContext(source, sandbox, {
        filename: path.join(pluginDir, manifest.main),
        timeout: 5000,
      });
    } catch (runError) {
      log('error', `failed ${manifest.id}:`, runError && runError.message);
      return null;
    }
    const record = {
      manifest,
      api,
      dir: pluginDir,
      entry: manifest.id,
      disposers: lifecycle.disposers,
      exports: sandbox.module.exports,
    };
    plugins.set(manifest.id, record);
    log('info', `loaded ${manifest.id}@${manifest.version || '0'}`);
    return record;
  }

  // Teardown order: exported dispose first (it may still want the host), then
  // every api.lifecycle.onDispose callback, then strip the registrations the
  // plugin made. Anything it forgot is removed here, so "disabled" really means
  // no commands, no listeners, no interceptors.
  function unloadPlugin(id) {
    const record = plugins.get(id);
    if (!record) return false;
    plugins.delete(id);
    if (record.exports && typeof record.exports.dispose === 'function') {
      try {
        record.exports.dispose();
      } catch (error) {
        log('warn', `${id} dispose failed:`, error && error.message);
      }
    }
    for (const fn of record.disposers) {
      try {
        fn();
      } catch (error) {
        log('warn', `${id} disposer failed:`, error && error.message);
      }
    }
    record.disposers.clear();
    for (const [commandId, command] of commands) {
      if (command.plugin === id) commands.delete(commandId);
    }
    for (const [event, set] of listeners) {
      for (const entry of set) {
        if (entry.owner === id) set.delete(entry);
      }
      if (!set.size) listeners.delete(event);
    }
    removePipelines(id);
    removeKernelHooks(id);
    log('info', `unloaded ${id}`);
    return true;
  }

  function listPluginDirs() {
    try {
      return fs
        .readdirSync(paths.plugins, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name)
        .sort();
    } catch {
      return [];
    }
  }

  // Live enable/disable. The reference implementation does the same thing with
  // one disposer per built-in plugin; here it is one code path for every
  // plugin, and it never reloads the ones that did not change.
  function setPluginEnabled(id, enabled) {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'plugin id required' };
    const isBuiltin = id.startsWith('builtin:');
    const known = isBuiltin
      ? fs.existsSync(path.join(__dirname, builtinFileFor(id)))
      : listPluginDirs().includes(id);
    if (!known && !plugins.has(id)) {
      return { ok: false, error: `unknown plugin ${id}` };
    }
    config.plugins = config.plugins && typeof config.plugins === 'object' ? config.plugins : {};
    const disabled = new Set(
      Array.isArray(config.plugins.disabled) ? config.plugins.disabled : [],
    );
    const allow = Array.isArray(config.plugins.enabled)
      ? new Set(config.plugins.enabled)
      : null;
    if (enabled) {
      disabled.delete(id);
      if (allow) allow.add(id);
    } else {
      disabled.add(id);
      if (allow) allow.delete(id);
    }
    // Config is updated before the load because the loader consults the
    // disabled list; a failed load rolls the switch back so the file never
    // claims a plugin is on when it is not.
    const previousDisabled = Array.isArray(config.plugins.disabled)
      ? [...config.plugins.disabled]
      : [];
    config.plugins.disabled = [...disabled];
    if (allow) config.plugins.enabled = [...allow];
    if (enabled) {
      if (!plugins.has(id)) {
        const record = id.startsWith('builtin:')
          ? loadBuiltin(builtinFileFor(id), id)
          : loadPlugin(id);
        if (!record) {
          config.plugins.disabled = previousDisabled;
          return { ok: false, error: `cannot load ${id}` };
        }
      }
    } else {
      unloadPlugin(id);
    }
    writeJson(paths.config, config);
    log('info', `${enabled ? 'enabled' : 'disabled'} ${id}`);
    push({ kind: 'refresh' });
    return { ok: true, state: state() };
  }

  function createLifecycle() {
    return {
      disposers: new Set(),
      addDispose(fn) {
        if (typeof fn !== 'function') return () => {};
        this.disposers.add(fn);
        return () => this.disposers.delete(fn);
      },
    };
  }

  // Builtin plugins ship inside the payload as `builtin-<name>.cjs` and are the
  // in-process counterpart of an external plugin: same api object, same
  // lifecycle, plus api.kernel and host.require. There is no manifest file; the
  // record is built here so state(), the panel and enable/disable treat them
  // exactly like external plugins (ids are namespaced `builtin:`).
  // Two layouts exist on purpose: the embedded payload is flat
  // (`builtin-<name>.cjs`, because the native writer creates no subdirectories),
  // while the source tree keeps `runtime/builtin/<name>.js`. Both are
  // enumerated here so `node tests/runtime_smoke.js` exercises the real files.
  function builtinFiles() {
    const found = new Map();
    const add = (id, file) => {
      if (!found.has(id)) found.set(id, file);
    };
    try {
      for (const name of fs.readdirSync(__dirname)) {
        if (name.startsWith('builtin-') && name.endsWith('.cjs')) {
          add(`builtin:${name.slice('builtin-'.length, -'.cjs'.length)}`, name);
        }
      }
    } catch {
      /* payload directory is always readable; a failure means no builtins */
    }
    try {
      const dir = path.join(__dirname, 'builtin');
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.js')) {
          add(`builtin:${name.slice(0, -'.js'.length)}`, path.join('builtin', name));
        }
      }
    } catch {
      /* source tree without builtins */
    }
    return [...found.entries()]
      .map(([id, file]) => ({ id, file }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function builtinFileFor(id) {
    const base = id.slice('builtin:'.length);
    const flat = `${base}.cjs`;
    if (fs.existsSync(path.join(__dirname, flat))) return flat;
    return path.join('builtin', `${base}.js`);
  }

  function hostHandle() {
    return {
      require,
      log,
      paths,
      config: () => config,
      electron,
      kernel: kernelBridge,
      version: VERSION,
      api: API_VERSION,
      openExternal(url) {
        try {
          if (electron && electron.shell) {
            electron.shell.openExternal(String(url));
            return true;
          }
        } catch (error) {
          log('warn', 'openExternal failed:', error && error.message);
        }
        return false;
      },
      openPath(file) {
        const viaXdOpen = () => {
          try {
            const { spawn } = require('node:child_process');
            const child = spawn('xdg-open', [String(file)], { detached: true, stdio: 'ignore' });
            child.unref();
            return Promise.resolve('');
          } catch (error) {
            return Promise.resolve(String(error && error.message));
          }
        };
        // shell.openPath goes through DBus/portal and can stall for over a
        // second before failing on Linux; xdg-open is immediate.
        if (process.platform === 'linux') return viaXdOpen();
        try {
          if (electron && electron.shell && typeof electron.shell.openPath === 'function') {
            return electron.shell.openPath(String(file));
          }
        } catch (error) {
          log('warn', 'openPath failed:', error && error.message);
        }
        return viaXdOpen();
      },
    };
  }

  function loadBuiltin(file, id) {
    const pluginId = id || `builtin:${path.basename(file).replace(/^builtin-/, '').replace(/\.(c|j)s$/, '')}`;
    const disabled = new Set(
      (config.plugins && Array.isArray(config.plugins.disabled) ? config.plugins.disabled : []),
    );
    if (disabled.has(pluginId)) {
      log('info', `skip ${pluginId}: disabled`);
      return null;
    }
    let source;
    try {
      source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    } catch (error) {
      log('warn', `cannot read ${file}:`, error && error.message);
      return null;
    }
    const manifest = {
      id: pluginId,
      name: pluginId.slice('builtin:'.length),
      version: VERSION,
      api: API_VERSION,
      builtin: true,
      permissions: ['fs', 'storage', 'kernel'],
    };
    const lifecycle = createLifecycle();
    const api = pluginApi(manifest, __dirname, lifecycle);
    let result;
    try {
      // Builtins run in the host realm (no vm context): they are part of the
      // payload, not third-party code, and they need host.require to touch the
      // kernel bridge and the filesystem. `module`/`exports` are passed in
      // explicitly so the file cannot reach the host module's own exports.
      const host = hostHandle();
      const mod = { exports: {} };
      const factory = vm.compileFunction(
        source,
        ['api', 'host', 'module', 'exports'],
        { filename: file },
      );
      factory(api, host, mod, mod.exports);
      if (typeof mod.exports !== 'function') {
        throw new Error('builtin must export an activate(api, host) function');
      }
      result = mod.exports(api, host);
    } catch (error) {
      log('error', `failed ${pluginId}:`, error && (error.stack || error.message));
      return null;
    }
    const exported = typeof result === 'function' ? { dispose: result } : result || {};
    const unavailable = exported.status === 'unavailable'
      ? String(exported.reason || 'unavailable')
      : null;
    const record = {
      manifest,
      api,
      dir: __dirname,
      entry: pluginId,
      disposers: lifecycle.disposers,
      exports: exported,
      rendererSource: typeof exported.renderer === 'string' ? exported.renderer : null,
      builtin: true,
      unavailable,
    };
    if (plugins.has(pluginId)) unloadPlugin(pluginId);
    plugins.set(pluginId, record);
    log('info', `loaded ${pluginId}`);
    return record;
  }

  function scanBuiltins() {
    // Bot mode loads only what the bot needs: no panel, no renderer rewrites.
    const allow = config.mode === 'bot' && Array.isArray(config.bot && config.bot.builtins)
      ? new Set(config.bot.builtins)
      : null;
    for (const entry of builtinFiles()) {
      if (allow) {
        const name = entry.id.slice('builtin:'.length);
        if (!allow.has(name)) {
          log('info', `skip ${entry.id}: not in bot.builtins`);
          continue;
        }
      }
      loadBuiltin(entry.file, entry.id);
    }
  }

  function scanPlugins() {
    const disabled = new Set(
      (config.plugins && Array.isArray(config.plugins.disabled) ? config.plugins.disabled : []),
    );
    const allow = config.plugins && Array.isArray(config.plugins.enabled)
      ? new Set(config.plugins.enabled)
      : null;
    for (const entry of listPluginDirs()) {
      if (entry.startsWith('_')) continue; // template / scratch directories
      if (disabled.has(entry)) continue;
      if (allow && !allow.has(entry)) continue;
      loadPlugin(entry);
    }
  }

  // ------------------------------------------------------------- renderer side
  let electron = null;
  try {
    electron = require('electron');
  } catch {
    log('info', 'electron not resolvable; renderer UI disabled');
  }

  // The UI script is pushed into the page from the main process. Nothing is
  // registered on the session: the reference implementation on Linux does the
  // same, and a session-level preload is an extra, host-visible surface.
  // Existence is decided by the read itself: access()/stat() on the payload
  // directory are answered with ENOENT by the observation-surface layer, while
  // open() still resolves, so a probe would reject a file that reads fine.
  function rendererSource() {
    const candidates = [process.env.OICQ_RENDERER_PATH, path.join(__dirname, 'renderer.js')]
      .filter(Boolean);
    for (const candidate of candidates) {
      try {
        return fs.readFileSync(candidate, 'utf8');
      } catch {
        continue;
      }
    }
    log('warn', 'renderer.js not found next to the runtime');
    return null;
  }

  // A contribution is either one file (loaded everywhere) or a map from
  // location.hash to file. "*" is always injected; an exact route adds its file
  // on top of it. This is the reference implementation's `frontendInjection[hash]`
  // idea, but the host decides when to inject (on load and on in-page
  // navigation) instead of the page polling its own hash every second.
  function contributionsFor(hash) {
    const route = typeof hash === 'string' ? hash : '';
    const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
    const out = [];
    for (const record of plugins.values()) {
      if (record.rendererSource) {
        // Builtins carry their renderer as source, not as a file next to them.
        out.push({ id: record.manifest.id, key: '*', source: record.rendererSource });
      }
      const contribution = record.manifest.contributes && record.manifest.contributes.renderer;
      if (!contribution) continue;
      if (typeof contribution === 'string') {
        out.push({ id: record.manifest.id, key: '*', file: contribution });
        continue;
      }
      if (has(contribution, '*')) {
        out.push({ id: record.manifest.id, key: '*', file: contribution['*'] });
      }
      if (route && route !== '*' && has(contribution, route)) {
        out.push({ id: record.manifest.id, key: route, file: contribution[route] });
      }
    }
    return out;
  }

  function rendererSnippets(hash) {
    const snippets = [];
    for (const item of contributionsFor(hash)) {
      if (typeof item.source === 'string') {
        snippets.push({ id: item.id, key: item.key, source: item.source });
        continue;
      }
      const record = plugins.get(item.id);
      if (!record) continue;
      try {
        snippets.push({
          id: item.id,
          key: item.key,
          source: fs.readFileSync(path.join(record.dir, item.file), 'utf8'),
        });
      } catch {
        log('warn', `renderer contribution missing for ${item.id} (${item.file})`);
      }
    }
    return snippets;
  }

  function currentHash(contents) {
    try {
      return new URL(contents.getURL()).hash || '';
    } catch {
      return '';
    }
  }

  function push(message) {
    if (!electron || !electron.BrowserWindow) return;
    const payload = JSON.stringify(message);
    for (const window of electron.BrowserWindow.getAllWindows()) {
      try {
        if (window.isDestroyed()) continue;
        const contents = window.webContents;
        if (!contents || contents.isDestroyed()) continue;
        contents
          .executeJavaScript(`window.__oicq_push__ && window.__oicq_push__(${payload})`)
          .catch(() => {});
      } catch {
        /* window went away between the check and the push */
      }
    }
  }

  // The panel must be able to re-enable what it just disabled, so the listing
  // is the union of "directories on disk" and "instances in memory", not just
  // the loaded ones. `enabled` is the switch state, `loaded` is the runtime
  // state; a plugin can be enabled but failed to load, and the panel shows it.
  function pluginSummary() {
    const disabled = new Set(
      (config.plugins && Array.isArray(config.plugins.disabled) ? config.plugins.disabled : []),
    );
    const rows = [];
    const seen = new Set();
    const describe = (id, manifest, record) => ({
      id,
      name: manifest.name || id,
      version: manifest.version || '0',
      description: manifest.description || '',
      enabled: !disabled.has(id),
      loaded: Boolean(record),
      builtin: Boolean(manifest.builtin),
      requires: Array.isArray(manifest.requires) ? manifest.requires : [],
      unavailable: record && record.unavailable ? record.unavailable : null,
      commands: record
        ? [...commands.values()]
          .filter((command) => command.plugin === id)
          .map((command) => command.id)
        : [],
      pipelines: record
        ? [...pipelines.entries()]
          .filter(([, chain]) => chain.some((entry) => entry.owner === id))
          .map(([kind]) => kind)
        : [],
    });
    // Builtins that are switched off have no record and no directory, so they
    // are listed from the payload itself; otherwise the switch could not be
    // turned back on.
    for (const entry of builtinFiles()) {
      const id = entry.id;
      if (seen.has(id)) continue;
      seen.add(id);
      const record = plugins.get(id) || null;
      const manifest = record
        ? record.manifest
        : { id, name: id.slice('builtin:'.length), version: VERSION, api: API_VERSION, builtin: true };
      rows.push(describe(id, manifest, record));
    }
    for (const id of listPluginDirs()) {
      if (id.startsWith('_')) continue; // template / scratch directories
      const record = plugins.get(id) || null;
      const manifest = record
        ? record.manifest
        : readJson(path.join(paths.plugins, id, 'manifest.json'), null);
      if (!manifest) continue;
      seen.add(id);
      rows.push(describe(id, manifest, record));
    }
    // A plugin whose directory vanished mid-run stays listed until unloaded.
    for (const record of plugins.values()) {
      if (seen.has(record.manifest.id)) continue;
      rows.push(describe(record.manifest.id, record.manifest, record));
    }
    return rows;
  }

  function state() {
    return {
      version: VERSION,
      api: API_VERSION,
      root: paths.root,
      mode: config.mode,
      bot: {
        socket: paths.botSocket,
        transport: config.bot.transport.type,
        rate: config.bot.rate,
        rpc: config.bot.rpc,
        builtins: config.bot.builtins,
      },
      config,
      plugins: pluginSummary(),
      pipelines: pipelineSummary(),
      kernel: kernelSummary(),
      commands: [...commands.values()].map(({ id, title, hint, plugin }) => ({
        id,
        title,
        hint,
        plugin,
      })),
    };
  }

  async function invoke(request) {
    const type = request && request.type;
    log('debug', 'invoke', type);
    switch (type) {
      case 'state':
        return state();
      case 'config:set': {
        config = mergeConfig(config, request.patch || {});
        const warnings = config.__warnings || [];
        delete config.__warnings;
        for (const warning of warnings) log('warn', 'config:', warning);
        level = LEVELS[config.log && config.log.level] ?? level;
        botRate = createRateLimiter(config.bot.rate);
        paths.botSocket = config.bot.transport.path || path.join(paths.root, 'bot.sock');
        writeJson(paths.config, config);
        push({ kind: 'refresh' });
        return state();
      }
      case 'command:run': {
        const command = commands.get(request.id);
        if (!command) return { ok: false, error: `unknown command ${request.id}` };
        const context = {
          kind: 'command:run',
          id: request.id,
          payload: request.payload,
          plugin: command.plugin || null,
          cancel: false,
        };
        await runPipeline('command:run', context);
        if (context.cancel) {
          return { ok: false, cancelled: true, error: 'cancelled by pipeline' };
        }
        try {
          const value = await command.run(context.payload);
          return { ok: true, value: value === undefined ? null : value };
        } catch (error) {
          log('warn', `command ${request.id} failed:`, error && error.message);
          return { ok: false, error: String((error && error.message) || error) };
        }
      }
      case 'plugin:enable':
        return setPluginEnabled(request.id, true);
      case 'plugin:disable':
        return setPluginEnabled(request.id, false);
      case 'plugin:list':
        return { ok: true, plugins: pluginSummary(), pipelines: pipelineSummary() };
      case 'log:tail': {
        const limit = Math.min(Number(request.lines) || 80, 400);
        try {
          const text = fs.readFileSync(paths.logFile, 'utf8');
          return { ok: true, lines: text.trim().split('\n').slice(-limit) };
        } catch {
          return { ok: true, lines: [] };
        }
      }
      case 'plugin:reload': {
        for (const id of [...plugins.keys()]) unloadPlugin(id);
        scanBuiltins();
        scanPlugins();
        push({ kind: 'refresh' });
        return state();
      }
      case 'window:devtools': {
        if (electron && electron.BrowserWindow) {
          const focused = electron.BrowserWindow.getFocusedWindow();
          if (focused) focused.webContents.toggleDevTools();
        }
        return { ok: true };
      }
      default:
        return { ok: false, error: `unknown request ${String(type)}` };
    }
  }

  // The UI rides on a session preload instead of a patched preload script, so
  // nothing in QQNT's own bootstrap has to change.
  const MAIN_UI_URL = /(^|[\\/])renderer\/index\.html(\?|#|$)/;
  const isMainUi = (url) => MAIN_UI_URL.test(String(url || ''));
  const WINDOW_EVENTS = new Set([
    'close', 'closed', 'hide', 'show', 'blur', 'focus', 'minimize',
    'restore', 'unresponsive', 'responsive', 'session-end', 'destroyed',
  ]);
  let protocol = null;
  let bridgePort = 0;

  // Renderer → host fallback channel. The console protocol is enough for the
  // panel, but a page inside a guest view does not always reach it; a loopback
  // HTTP endpoint is boring and reliable for a single "open this file" call.
  function startBridge() {
    if (!electron || !electron.app || bridgePort) return;
    try {
      const http = require('node:http');
      const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname !== '/open') {
          res.writeHead(404).end();
          return;
        }
        const msgId = url.searchParams.get('msgId') || '';
        invoke({ type: 'command:run', id: 'anti-recall.open', payload: { msgId } })
          .then((result) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result));
          })
          .catch((error) => {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(error && error.message) }));
          });
      });
      server.listen(0, '127.0.0.1', () => {
        bridgePort = server.address().port;
        log('info', 'bridge listening', bridgePort);
      });
      server.unref();
    } catch (error) {
      log('warn', 'bridge unavailable:', error && error.message);
    }
  }

  function eligibleWindow(contents) {
    if (!isMainUi(contents.getURL())) return null;
    const window = electron.BrowserWindow.fromWebContents(contents);
    if (!window || window.isDestroyed()) return null;
    const bounds = window.getBounds();
    // Auxiliary windows (settings, about) are small; the main window is not.
    if (bounds.width < 640 || bounds.height < 480) return null;
    return { window, bounds };
  }

  function deliverUi(contents) {
    const target = eligibleWindow(contents);
    if (!target) {
      log('debug', `no UI for ${contents.id} (${contents.getURL()})`);
      return;
    }
    const source = rendererSource();
    if (!source) return;
    const hash = currentHash(contents);
    const prelude = `window.__oicq_boot__ = ${JSON.stringify({
      version: VERSION,
      config,
      hash,
      bridgePort,
      snippets: rendererSnippets(hash),
    })};`;
    contents
      .executeJavaScript(prelude)
      .then(() => contents.executeJavaScript(source))
      .then(() => {
        // Anything route-matched after the first paint is added the same way
        // an in-page navigation adds it.
        deliverContributions(contents);
        log('debug', 'renderer UI delivered', contents.id, JSON.stringify(target.bounds));
        maybeAutoOpenChat(contents).catch((error) =>
          log('warn', 'auto-open-chat failed:', error && error.message));
        watchUiCommands(contents);
        maybePlaceWindow(contents)
          .then(() => maybeUiClick(contents))
          .catch((error) => log('warn', 'ui click failed:', error && error.message));
        maybeSendSelf(contents).catch((error) =>
          log('warn', 'send-self failed:', error && error.message));
        maybeSendText(contents).catch((error) =>
          log('warn', 'send-text failed:', error && error.message));
        maybeDumpDom(contents).catch((error) =>
          log('warn', 'dom dump failed:', error && error.message));
        maybeDumpUi(contents).catch((error) =>
          log('warn', 'ui dump failed:', error && error.message));
        maybeMarkFirst(contents).catch((error) =>
          log('warn', 'mark self-test failed:', error && error.message));
      })
      .catch((error) =>
        log('warn', `renderer UI failed for ${contents.id}:`, error && error.message));
  }

  // Route-scoped contributions. Each snippet carries an id and a key, and the
  // page keeps a set of `<id>#<key>` already evaluated, so re-running this on
  // every hash change only adds what is new and never duplicates a tab.
  function deliverContributions(contents) {
    if (!eligibleWindow(contents)) return;
    for (const snippet of rendererSnippets(currentHash(contents))) {
      const payload = JSON.stringify(snippet);
      contents
        .executeJavaScript(`window.__oicq_contrib__ && window.__oicq_contrib__(${payload})`)
        .catch((error) =>
          log('warn', `contribution ${snippet.id} failed:`, error && error.message));
    }
  }

  async function handleAction(contents, action) {
    const reply = (payload) => {
      try {
        if (contents.isDestroyed()) return;
        contents
          .executeJavaScript(
            `window.__oicq_reply__ && window.__oicq_reply__(${JSON.stringify(action.id)}, ${JSON.stringify(payload)})`,
          )
          .catch(() => {});
      } catch {
        /* window already gone */
      }
    };
    reply(await invoke(action));
  }

  // Login-window automation for the local test harness. Mirrors ref's
  // AutoLoginPlugin (launcher.js `g0`): wait for the login page, optionally
  // expand the account list and pick an avatar by its style substring, then
  // click the login button. ref injects with `$$$`; this is the same thing via
  // executeJavaScript. Off by default, only reachable through config.
  async function maybeAutoLogin(contents) {
    if (config.mode === 'bot') return;
    const test = config.test || {};
    if (!test.autoLogin && !test.dumpLogin) return;
    let url = '';
    try {
      url = contents.getURL();
    } catch {
      return;
    }
    if (!/login\.html/.test(url)) return;

    const style = (() => {
      try {
        return electron.app.commandLine.getSwitchValue('auto-login-qq') || '';
      } catch {
        return '';
      }
    })();
    // ref waits 3 s after the page is up before touching the DOM.
    await new Promise((resolve) => setTimeout(resolve, 3000));

    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (contents.isDestroyed()) return;
      let result = null;
      try {
        result = await contents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const style = ${JSON.stringify(style)};
          const visible = (el) => el && el.getBoundingClientRect().width > 0;
          const buttons = [...document.querySelectorAll('button, .q-button, .auto-login button')]
            .filter(visible)
            .slice(0, 40)
            .map((el) => ({
              tag: el.tagName,
              cls: String(el.className || '').slice(0, 80),
              text: String(el.textContent || '').trim().slice(0, 30),
            }));
          const avatars = [...document.querySelectorAll('.avatar')]
            .slice(0, 20)
            .map((el) => ({ style: String(el.getAttribute('style') || '').slice(0, 120) }));
          const hasAutoLogin = Boolean(document.querySelector('.auto-login button'));
          let clicked = '';
          if (style) {
            document.querySelector('[aria-label="更多帐号"]')?.click();
            await sleep(30);
            document.querySelector('.avatar[style*="' + style + '"]')?.click();
            await sleep(100);
            if (document.querySelector('.auto-login button')) {
              document.querySelector('.auto-login button').click();
              clicked = 'auto-login+avatar';
            }
          }
          if (!clicked) {
            const auto = document.querySelector('.auto-login button');
            if (auto && !auto.disabled) {
              auto.click();
              clicked = 'auto-login';
            }
          }
          if (!clicked) {
            const target = [...document.querySelectorAll('button, .q-button')].find(
              (el) => visible(el) && !el.disabled && /登录|登 录|Sign in|Login/i.test(el.textContent || ''),
            );
            if (target) {
              target.click();
              clicked = 'text:' + String(target.textContent || '').trim().slice(0, 20);
            }
          }
          return { buttons, avatars, hasAutoLogin, clicked };
        })()`);
      } catch (error) {
        log('debug', 'auto-login probe failed:', error && error.message);
      }
      if (result && test.dumpLogin && attempt === 0) {
        log('info', 'login dom', JSON.stringify({
          hasAutoLogin: result.hasAutoLogin,
          buttons: result.buttons,
          avatars: result.avatars,
        }));
      }
      if (result && test.dumpLogin && !test.autoLogin) return;
      if (result && result.clicked) {
        log('info', 'auto-login clicked', result.clicked, style ? `style=${style}` : '');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    log('warn', 'auto-login: no enabled login button found');
  }

  // Test-only: open the first conversation so the client loads message history
  // through the normal kernel path. This is how the harness gets message frames
  // without sending anything.
  async function maybeAutoOpenChat(contents) {
    if (!(config.test && config.test.autoOpenChat)) return;
    const openChatSwitch = (() => {
      try {
        return electron.app.commandLine.getSwitchValue('oicq-test-open-chat') || '';
      } catch {
        return '';
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (contents.isDestroyed()) return;
      let result = null;
      try {
        result = await contents.executeJavaScript(`(() => {
          const forced = ${JSON.stringify(openChatSwitch)};
          const selectors = [
            '.recent-contact-item', '.recent-contact-list .item',
            '.chat-list-item', '.contact-list-item',
            '[class*="recent-contact"] [class*="item"]',
          ];
          const candidates = [];
          if (forced) {
            const item = [...document.querySelectorAll('.recent-contact-item')]
              .find((el) => (el.textContent || '').includes(forced));
            if (item) {
              const rect = item.getBoundingClientRect();
              return {
                clicked: 'forced',
                count: 1,
                x: Math.round(rect.left + rect.width / 2),
                y: Math.round(rect.top + rect.height / 2),
              };
            }
          }
          for (const sel of selectors) {
            const nodes = [...document.querySelectorAll(sel)].filter(
              (el) => el.getBoundingClientRect().width > 0,
            );
            if (nodes.length) {
              nodes[0].click();
              return { clicked: sel, count: nodes.length };
            }
            candidates.push(sel + ':' + document.querySelectorAll(sel).length);
          }
          const classes = [...document.querySelectorAll('*')]
            .map((el) => String(el.className || ''))
            .filter((name) => /contact|chat/i.test(name))
            .slice(0, 20);
          return { clicked: '', candidates, classes };
        })()`);
      } catch (error) {
        log('debug', 'auto-open-chat probe failed:', error && error.message);
      }
      if (result && result.clicked) {
        try {
          if (result.x != null) {
            contents.sendInputEvent({ type: 'mouseDown', x: result.x, y: result.y, button: 'left', clickCount: 1 });
            contents.sendInputEvent({ type: 'mouseUp', x: result.x, y: result.y, button: 'left', clickCount: 1 });
            contents.sendInputEvent({ type: 'mouseDown', x: result.x, y: result.y, button: 'left', clickCount: 2 });
            contents.sendInputEvent({ type: 'mouseUp', x: result.x, y: result.y, button: 'left', clickCount: 2 });
          }
        } catch {
          /* input injection unavailable */
        }
        log('info', 'auto-open-chat clicked', result.clicked, `count=${result.count}`,
            `url=${contents.getURL()}`);
        return;
      }
      if (result && attempt === 0) {
        log('info', 'auto-open-chat miss', JSON.stringify(result));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  // Test-only: send one message through the renderer's real input pipeline.
  //
  // Purpose: produce one real outbound frame (nodeIKernelMsgService/sendMsg)
  // for T2.1 without guessing the payload. The automation types the way a user
  // does: open the target chat, put the caret in the composer, insertText,
  // Return.
  //
  // Three facts about this client shape the code:
  //   - the main window paints `#/blank` first and routes to `#/main/message`
  //     a moment later, so typing has to wait for the route;
  //   - a freshly logged-in profile has an empty session list until the roster
  //     syncs (tens of seconds), so opening the target is a retry loop;
  //   - the composer is CKEditor: an unopened chat leaves `.ck-content` at 0x0,
  //     and the caret has to be placed explicitly before insertText.
  async function maybeSendSelf(contents) {
    const switchText = (() => {
      try {
        return electron.app.commandLine.getSwitchValue('oicq-test-text') || '';
      } catch {
        return '';
      }
    })();
    const switchChat = (() => {
      try {
        return electron.app.commandLine.getSwitchValue('oicq-test-chat') || '';
      } catch {
        return '';
      }
    })();
    const text = switchText || (config.test && config.test.sendSelf);
    if (!text) return;
    const current = Boolean(config.test && config.test.sendSelfCurrent);
    // Target chat: the command-line switch wins, then the config knob. The
    // built-in list is a fresh-profile guess; an existing profile usually has
    // neither of those entries, so a lab run names the chat it already has.
    const configChat = (config.test && config.test.sendSelfChat) || '';
    const names = switchChat
      ? [switchChat]
      : configChat
        ? [String(configChat)]
        : ['我的电脑', '文件传输助手', '我的手机', '我的设备', 'File Transfer'];
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const evaluate = (source) => contents.executeJavaScript(source);
    const click = (point) => {
      contents.sendInputEvent({
        type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1,
      });
      contents.sendInputEvent({
        type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1,
      });
    };

    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (contents.isDestroyed()) return;
      let hash = '';
      try {
        hash = String(await evaluate('String(location.hash || "")'));
      } catch (error) {
        log('debug', 'send-self route probe failed:', error && error.message);
      }
      if (/^#\/main/.test(hash)) break;
      await wait(500);
    }
    if (contents.isDestroyed()) return;

    const findRows = `(() => {
      const names = ${JSON.stringify(names)};
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const rows = [...document.querySelectorAll('.recent-contact-item')].filter(visible);
      const hit = rows.find((el) => names.some((n) => (el.textContent || '').includes(n)));
      const box = [...document.querySelectorAll('input')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 10 && /搜索|search/i.test(el.placeholder || '');
      })[0];
      return {
        hash: String(location.hash || ''),
        rows: rows.length,
        hit: hit ? String(hit.textContent || '').trim().slice(0, 24) : '',
        box: box
          ? (() => {
            const r = box.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()
          : null,
      };
    })()`;

    let opened = current ? { ok: true, via: 'current' } : { ok: false };
    let lastState = null;

    // Phase A: the roster syncs a few seconds to a minute after login. Wait for
    // the recent-contact list instead of typing into an empty client, then take
    // the row whose text matches the target.
    for (let round = 0; round < 90 && !(opened && opened.ok); round += 1) {
      if (contents.isDestroyed()) return;
      try {
        lastState = await evaluate(findRows);
      } catch (error) {
        log('debug', 'send-self open probe failed:', error && error.message);
      }
      if (lastState && lastState.hit) {
        try {
          // A DOM .click() on a session row does not open the chat in this
          // client: the row listens for the mouse sequence. Ask the renderer
          // where the row is and press it with real input events instead.
          const res = await evaluate(`(() => {
            const names = ${JSON.stringify(names)};
            const rows = [...document.querySelectorAll('.recent-contact-item')]
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
            const hit = rows.find((el) => names.some((n) => (el.textContent || '').includes(n)));
            if (!hit) return { ok: false };
            const r = hit.getBoundingClientRect();
            return {
              ok: true,
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              text: String(hit.textContent || '').trim().slice(0, 24),
            };
          })()`);
          if (res && res.ok) {
            click(res);
            opened = { ok: true, via: 'session', text: res.text };
          }
        } catch (error) {
          log('debug', 'send-self session click failed:', error && error.message);
        }
        if (opened.ok) break;
      }
      if (round === 0) log('debug', 'send-self waiting for session list', JSON.stringify(lastState));
      // A loaded session list without the target means it is not a recent
      // chat: stop waiting early and go to search.
      if (lastState && lastState.rows > 0 && round >= 6) break;
      await wait(2000);
    }

    // Phase B: no session row carries the target (a fresh profile has no
    // 文件传输助手 yet). Use the search box, which opens the search page, then
    // wait for the server-side result row and click it.
    if (!(opened && opened.ok) && lastState && lastState.box) {
      try {
        await evaluate(`(() => {
          const box = [...document.querySelectorAll('input')].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 40 && r.height > 10 && /搜索|search/i.test(el.placeholder || '');
          })[0];
          if (!box) return false;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(box, '');
          box.dispatchEvent(new Event('input', { bubbles: true }));
          box.focus();
          return true;
        })()`);
      } catch (error) {
        log('debug', 'send-self search clear failed:', error && error.message);
      }
      await wait(220);
      contents.insertText(names[0]);
      log('info', 'send-self search', names[0]);

      for (let round = 0; round < 20 && !(opened && opened.ok); round += 1) {
        if (contents.isDestroyed()) return;
        let hit = null;
        try {
          hit = await evaluate(`(() => {
            const names = ${JSON.stringify(names)};
            const rows = [...document.querySelectorAll('div, li')]
              .filter((el) => {
                const r = el.getBoundingClientRect();
                if (r.width < 200 || r.height < 36 || r.height > 96) return false;
                const text = String(el.innerText || '').replace(/\s+/g, '');
                if (/进入全网搜索|查找用户/.test(text)) return false;
                return names.some((n) => text.includes(n));
              })
              .map((el) => {
                const r = el.getBoundingClientRect();
                return {
                  el,
                  area: r.width * r.height,
                  text: String(el.innerText || '').replace(/\s+/g, ' ').slice(0, 32),
                  cls: String(el.className || '').slice(0, 48),
                };
              })
              .sort((a, b) => a.area - b.area);
            if (!rows.length) {
              return {
                ok: false,
                reason: 'no-result',
                hash: String(location.hash || ''),
                rows: document.querySelectorAll('[class*="search-result"], .list-item').length,
              };
            }
            rows[0].el.click();
            return { ok: true, text: rows[0].text, cls: rows[0].cls, area: Math.round(rows[0].area) };
          })()`);
        } catch (error) {
          log('debug', 'send-self search result probe failed:', error && error.message);
        }
        if (hit && hit.ok) {
          opened = { ok: true, via: 'search', text: hit.text };
          log('info', 'send-self search hit', hit.text, hit.cls || '', `area=${hit.area}`);
          break;
        }
        if (round === 0 || round === 5) log('debug', 'send-self search poll', JSON.stringify(hit));
        await wait(1500);
      }
    }

    if (!(opened && opened.ok)) {
      log('warn', 'send-self: no chat to open', JSON.stringify({ opened, lastState }));
      return;
    }
    if (opened.via !== 'current') {
      log('info', 'send-self opened', opened.via, opened.text || '');
      await wait(1500);
    }

    // Composer: poll until the chat view has laid the editor out.
    let prep = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (contents.isDestroyed()) return;
      try {
        prep = await evaluate(`(() => {
          const editors = [...document.querySelectorAll(
            '[contenteditable="true"], .ck-content, .ck-editor__editable, textarea',
          )]
            .filter((el) => !el.disabled)
            .map((el) => ({ el, r: el.getBoundingClientRect() }))
            .filter((item) => item.r.width > 100 && item.r.height > 10)
            .sort((a, b) => b.r.bottom - a.r.bottom);
          if (!editors.length) {
            const box = document.querySelector('.ck-content');
            const r = box ? box.getBoundingClientRect() : null;
            return {
              ok: false,
              reason: box ? 'editor-zero-size' : 'editor-missing',
              rect: r ? [Math.round(r.width), Math.round(r.height)] : null,
            };
          }
          const el = editors[0].el;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return {
            ok: true,
            via: String(el.className || el.tagName).slice(0, 60),
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          };
        })()`);
      } catch (error) {
        log('debug', 'send-self composer probe failed:', error && error.message);
      }
      if (prep && prep.ok) break;
      if (prep && prep.reason && attempt % 6 === 5) {
        log('debug', 'send-self composer attempt', attempt, JSON.stringify(prep));
      }
      await wait(500);
    }
    if (!prep || !prep.ok) {
      log('warn', 'send-self: gave up', JSON.stringify(prep));
      return;
    }
    if (config.test && config.test.sendSelfDry) {
      log('info', 'send-self ok', 'dry', prep.via);
      return;
    }
    try {
      // CKEditor's editable is a contenteditable: focusing it and collapsing a
      // range to its end puts the caret where insertText needs it.
      let focused = false;
      try {
        focused = await evaluate(`(() => {
          const editor = [...document.querySelectorAll('.ck-content, [contenteditable="true"]')]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 100 && r.height > 10;
            })[0];
          if (!editor) return false;
          editor.focus();
          const range = document.createRange();
          range.selectNodeContents(editor);
          range.collapse(false);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          return document.activeElement === editor || editor.contains(document.activeElement);
        })()`);
      } catch (error) {
        log('debug', 'send-self focus failed:', error && error.message);
      }
      if (!focused) {
        try {
          contents.focus();
        } catch {
          /* window may be unfocused */
        }
        click(prep);
        await wait(250);
      }
      contents.insertText(String(text));
      await wait(250);
      const readComposer = `(() => {
        const active = document.activeElement;
        const editor = document.querySelector('.ck-content') || active;
        return {
          tag: active ? active.tagName : '',
          cls: active ? String(active.className || '').slice(0, 60) : '',
          len: editor ? String(editor.innerText || editor.value || '').length : 0,
          text: editor ? String(editor.innerText || editor.value || '').slice(0, 40) : '',
        };
      })()`;
      let state = null;
      try {
        state = await evaluate(readComposer);
      } catch (error) {
        log('debug', 'send-self state failed:', error && error.message);
      }
      log('debug', 'send-self editor state', JSON.stringify(state));
      if (!state || !state.len) {
        click(prep);
        await wait(300);
        contents.insertText(String(text));
        await wait(300);
        try {
          state = await evaluate(readComposer);
        } catch (error) {
          log('debug', 'send-self state retry failed:', error && error.message);
        }
        log('debug', 'send-self editor state (retry)', JSON.stringify(state));
      }
      if (!state || !state.len) {
        log('warn', 'send-self: composer still empty after insertText');
        return;
      }
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      contents.sendInputEvent({ type: 'char', keyCode: '\r' });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      log('info', 'send-self submitted', prep.via, `len=${state.len}`);
    } catch (error) {
      log('warn', 'send-self submit failed:', error && error.message);
    }
  }

  // Test-only: drive sendTextViaUi from config.test.sendText
  // ({chat, text, kind?, count?, delayMs?, triggerFile?}). With a triggerFile
  // the knob stays armed and fires once per mtime change, which is how the
  // failure codes are reproduced on a live client (change the window state,
  // touch the file, read the result). Without one it fires once after delayMs.
  let uiSendWatcher = null;
  async function maybeSendText(contents) {
    const spec = config.test && config.test.sendText;
    if (!spec || !spec.chat || !spec.text) return;
    if (contents && contents.isDestroyed()) return;
    if (uiSendWatcher) return;
    const chat = String(spec.chat);
    const text = String(spec.text);
    // A command file turns the knob into a small scenario runner: rewrite the
    // JSON between triggers instead of restarting the client.
    const loadSpec = () => {
      if (!spec.commandFile) return spec;
      try {
        return { ...spec, ...JSON.parse(fs.readFileSync(String(spec.commandFile), 'utf8')) };
      } catch (error) {
        log('warn', 'send-text command file:', error && error.message);
        return spec;
      }
    };
    const fire = async (tag) => {
      const current = loadSpec();
      const width = Math.max(1, Math.min(8, Number(current.count) || 1));
      const once = () => (current.image
        ? sendImageViaUi({
          chat: String(current.chat),
          image: String(current.image),
          kind: current.kind === 'group' ? 'group' : 'private',
          queueTimeoutMs: current.queueTimeoutMs,
        })
        : sendTextViaUi({
          chat: String(current.chat),
          text: String(current.text),
          kind: current.kind === 'group' ? 'group' : 'private',
          bounds: current.bounds,
          queueTimeoutMs: current.queueTimeoutMs,
          composerTimeoutMs: current.composerTimeoutMs,
        }));
      const results = await Promise.all(Array.from({ length: width }, once));
      log('info', 'send-text result', tag, JSON.stringify(results));
    };
    const delay = Number(spec.delayMs || 4000);
    const trigger = spec.triggerFile ? String(spec.triggerFile) : null;
    uiSendWatcher = (async () => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (!trigger) {
        await fire('once');
        return;
      }
      // An existing trigger file is not a trigger: only a change fires, so a
      // restart cannot inherit the previous run's mtime and send on boot.
      let last = 0;
      try {
        const stat = fs.statSync(trigger);
        last = stat.mtimeMs || 0;
      } catch {
        last = 0;
      }
      for (;;) {
        try {
          const stat = fs.statSync(trigger);
          if (stat.mtimeMs && stat.mtimeMs !== last) {
            last = stat.mtimeMs;
            await fire('trigger');
          }
        } catch {
          /* trigger not created yet */
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    })().catch((error) => log('warn', 'send-text watcher failed:', error && error.message));
  }

  // ------------------------------------------------------ UI send channel
  // T2.1 / D11: the only outbound path the host accepts is the client's own.
  // A frame forged anywhere (main process or renderer) is answered `fail` even
  // when the event, frame, command and payload are byte-identical to the real
  // one, so the bot sends by driving the UI the way a person does.
  //
  // The contract that comes with it:
  //   - the main window must be on screen and laid out (offscreen leaves the
  //     editor at 0x0 and nothing is sent);
  //   - the composer takes focus, so a human typing at the same time interleaves;
  //   - the selectors are DOM-versioned: .recent-contact-item, .ck-content, Return;
  //   - one message costs roughly 1-2 s (open + paint + type + submit).
  //
  // `chat` is a visible recent-contact name, because the UI opens chats by name.
  // Everything goes through api.bot.rate before the first keystroke.

  // Lab-only: run JS in the main window. Gated by bot.ui.eval (default off);
  // it exists so the @ picker and the reply menu can be inspected against the
  // real DOM instead of guessed selectors. It is not an OneBot capability.
  async function botUiEval(code) {
    if (!(config.bot && config.bot.ui && config.bot.ui.eval)) {
      return { ok: false, code: 'disabled', detail: 'bot.ui.eval is false' };
    }
    const contents = await mainUiContents(5000);
    if (!contents) return { ok: false, code: 'no-window' };
    try {
      const value = await contents.executeJavaScript(String(code), true);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, code: 'threw', detail: error && error.message };
    }
  }

  async function mainUiContents(timeoutMs = 20000) {
    if (!electron || !electron.BrowserWindow) return null;
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      for (const window of electron.BrowserWindow.getAllWindows()) {
        try {
          if (window.isDestroyed()) continue;
          const contents = window.webContents;
          if (!contents || contents.isDestroyed()) continue;
          const url = String((contents.getURL && contents.getURL()) || '');
          if (!url.includes('renderer/index.html')) continue;
          const hash = String(await contents.executeJavaScript('String(location.hash || "")'));
          if (/^#\/main/.test(hash)) return contents;
        } catch {
          /* window vanished mid-iteration */
        }
      }
      if (Date.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return null;
  }

  async function openChatByName(contents, chat, timeoutMs = 40000, group = false) {
    const name = String(chat || '');
    if (!name) return { ok: false, code: 'chat-not-found', detail: 'chat name required' };
    const deadline = Date.now() + timeoutMs;
    const locate = `(() => {
      const name = ${JSON.stringify(name)};
      const rows = [...document.querySelectorAll('.recent-contact-item')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      // A group preview can contain a friend's name. On clients with a
      // dedicated title never let that preview select a conversation.
      const titles = ${config.mode === 'bot'} && rows.some(el => el.querySelector('.main-info'));
      const hits = rows
        .filter((el) => titles ? el.querySelector('.main-info')?.textContent.trim() === name
          : (el.textContent || '').includes(name))
        .map((el) => ({ el, text: String(el.textContent || '').trim() }));
      // One chat can paint two rows (pinned + list). Identical text is the same
      // chat; different texts are different chats and must not be guessed.
      const distinct = [...new Set(hits.map((hit) => hit.text))];
      if (distinct.length !== 1) return { ok: false, rows: rows.length, matches: distinct.length, hits: hits.length };
      // Pinned rows can be painted twice at different widths. Do not click
      // through an overlay, or let visibility resolve distinct namesakes.
      const hit = titles ? hits.find(({ el }) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(Math.round(r.left + r.width / 2),
          Math.round(r.top + r.height / 2)));
      }) : hits[0];
      if (!hit) return { ok: false, rows: rows.length, matches: 1 };
      const r = hit.el.getBoundingClientRect();
      return {
        ok: true,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        rows: rows.length,
        hits: hits.length,
        titles,
      };
    })()`;
    let last = null;
    while (Date.now() < deadline) {
      if (contents.isDestroyed()) return { ok: false, code: 'no-window', detail: 'window destroyed' };
      let found = null;
      try {
        found = await contents.executeJavaScript(locate);
      } catch (error) {
        log('debug', 'send-text locate failed:', error && error.message);
      }
      last = found;
      if (found && found.ok) {
        // The row listens for the mouse sequence; element.click() does nothing.
        contents.sendInputEvent({ type: 'mouseDown', x: found.x, y: found.y, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseUp', x: found.x, y: found.y, button: 'left', clickCount: 1 });
        if (await waitChatOpen(contents, name, 2000, found.titles, group)) {
          return { ok: true, x: found.x, y: found.y, via: 'input' };
        }
        // 3.2.35: the same coordinates open the chat through a real click but
        // not through injected mouse events. Replay the row's DOM sequence and
        // require the open state before returning success.
        await dispatchDomClick(contents, found.x, found.y);
        if (await waitChatOpen(contents, name, 3000, found.titles, group)) {
          log('info', 'chat opened through dom click', name);
          return { ok: true, x: found.x, y: found.y, via: 'dom' };
        }
        return { ok: false, code: 'chat-click-ineffective', detail: `x=${found.x} y=${found.y}` };
      }
      // Two rows carrying the same text is an operator mistake, not something to
      // resolve by guessing: the wrong chat would receive the message.
      if (found && found.matches > 1) {
        return { ok: false, code: 'chat-ambiguous', detail: `matches=${found.matches}` };
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return {
      ok: false,
      code: 'chat-not-found',
      detail: `rows=${(last && last.rows) || 0}`,
    };
  }

  // Client-owned modals (the update prompt is the one that actually happens)
  // sit above the chat pane and stop the composer from laying out — the send
  // path then times out with `editor-zero-size` even though the window is on
  // screen. Dismiss them by clicking their own button; never "立即更新".
  async function dismissClientDialogs(contents) {
    if (!contents || contents.isDestroyed()) return 0;
    // The update prompt is its own BrowserWindow, not a node in the main
    // window's DOM, so the click has to run in every live window.
    let total = 0;
    const windows = [];
    try {
      for (const win of electron.BrowserWindow.getAllWindows()) {
        if (win && !win.isDestroyed() && win.webContents) windows.push(win.webContents);
      }
    } catch {
      /* window list unavailable */
    }
    if (!windows.includes(contents)) windows.push(contents);
    if (windows.length > 1) {
      try {
        const labels = electron.BrowserWindow.getAllWindows().map((win) => {
          const wc = win && win.webContents ? win.webContents : null;
          return `${win && win.getTitle ? win.getTitle() : '?'} ${wc && wc.getURL ? String(wc.getURL()).slice(-40) : ''}`;
        });
        log('debug', 'client windows', labels.join(' | '));
      } catch {
        /* window list unavailable */
      }
    }
    for (const target of windows) {
      if (target.isDestroyed()) continue;
      // eslint-disable-next-line no-await-in-loop
      total += await dismissIn(target);
    }
    return total;
  }

  async function dismissIn(contents) {
    if (!contents || contents.isDestroyed()) return 0;
    try {
      return await contents.executeJavaScript(`(async () => {
        // "Never update now" answers only. An update prompt that offers
        // "立即重启更新" must be answered with the deferral button, and 3.2.35
        // words it "下次启动更新" (3.2.18 used 下次再说).
        const labels = /^(下次再说|稍后再说|以后再说|暂不更新|忽略此版本|关闭|知道了|下次启动更新|稍后更新|下次提醒|稍后提醒|暂不重启|稍后重启)$/;
        // The 3.2.18 modal backdrop still intercepts clicks for several
        // animation frames after the deferral handler runs. Only click the
        // identified button once and wait for the backdrop to leave.
        const update = document.querySelector('.update-dialog');
        if (update) {
          const later = [...update.querySelectorAll('button')].find(button =>
            button.getClientRects().length && !button.disabled && labels.test(button.textContent.trim()));
          if (!later) return 0;
          const modal = update.closest('.q-dialog') || update;
          later.click();
          for (let n = 0; n < 30 && modal.isConnected && modal.getClientRects().length; n++) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          return 1;
        }
        const press = (el) => {
          const box = el.getBoundingClientRect();
          const x = Math.round(box.left + box.width / 2);
          const y = Math.round(box.top + box.height / 2);
          const target = document.elementFromPoint(x, y) || el;
          const base = {
            bubbles: true, cancelable: true, composed: true,
            clientX: x, clientY: y, screenX: x, screenY: y,
            button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true,
          };
          target.dispatchEvent(new PointerEvent("pointerdown", base));
          target.dispatchEvent(new MouseEvent("mousedown", base));
          target.dispatchEvent(new PointerEvent("pointerup", { ...base, buttons: 0 }));
          target.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0 }));
          target.dispatchEvent(new MouseEvent("click", { ...base, buttons: 0 }));
        };
        let clicked = 0;
        for (const el of document.querySelectorAll('button, [role="button"], .btn, span, div')) {
          const text = (el.textContent || '').trim();
          if (!text || text.length > 8 || !labels.test(text)) continue;
          const box = el.getBoundingClientRect();
          if (box.width < 8 || box.height < 8) continue;
          const style = getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none' || style.pointerEvents === 'none') continue;
          press(el);
          clicked += 1;
          if (clicked >= 2) break;
        }
        if (!clicked) {
          // A modal whose buttons are not in the vocabulary gets closed by its
          // own close control, but only when it is an update notice: any other
          // modal may be the operator's.
          const modal = [...document.querySelectorAll('[class*="q-dialog-modal"], [role="dialog"]')]
            .find((el) => /更新|升级|update/i.test(String(el.textContent || "")));
          const close = modal ? modal.querySelector('[class*="close"], [aria-label*="close"], .q-icon') : null;
          if (close) {
            press(close);
            clicked += 1;
          }
        }
        return clicked;
      })()`);
    } catch (error) {
      log('debug', 'dismiss dialogs failed:', error && error.message);
      return 0;
    }
  }

  // Resize by a pixel and back: a real configure event forces Chromium to lay
  // the chat pane out even when the window was considered occluded.
  async function nudgeWindow(contents) {
    const win = electron.BrowserWindow.fromWebContents(contents);
    if (!win || win.isDestroyed()) return;
    const box = win.getBounds();
    win.setBounds({ ...box, width: box.width + 1 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    win.setBounds(box);
    win.moveTop();
  }

  // ------------------------------------------------------------------- login
  // Login is driven from frames and from the login window's own DOM; nothing is
  // injected into it (docs: the login window must not be modified).
  //
  //   offline     no session, no hold — an attempt may start
  //   logging-in  a login attempt is in flight
  //   online      main window session established
  //   kicked      another device took the account; a persisted hold is on disk
  //               and nothing logs in until a timer fires or login.resume
  //   failed      the supervisor gave up (attempts exhausted / no accounts)
  //
  // The machine itself — hold file, relogin window, reason whitelist — lives in
  // login-policy.js so it is unit-tested without Electron. This file only
  // decides *when* to ask it something.
  const {
    createLoginPolicy, createKickBaseline, bootVerdict, parseKickFlag, maskUin,
  } = require(path.join(__dirname, 'login-policy.js'));
  const loginPolicy = createLoginPolicy({
    enabled: config.mode === 'bot',
    settings: config.bot.login,
    file: path.join(paths.data, 'login-hold.json'),
    fs,
    log,
  });
  loginPolicy.load();
  // The kick flag is compared against a *persisted* baseline, not an in-memory
  // one: the case that matters is "the process was down (or had just restarted)
  // while another device took the account over", and an in-memory baseline
  // would be re-seeded from the already-changed flag and call it "nothing new".
  const kickBaseline = createKickBaseline({
    file: path.join(paths.data, 'login-kick-baseline.json'),
    fs,
    log,
  });
  let loginReloginTimer = null;
  let loginObserverInstalled = false;
  // Set when the boot probe could not read the flag: that run has no flag
  // evidence at all, so only a real kick frame may produce a hold.
  let loginKickProbeFailed = false;

  function describeDetail(detail) {
    if (!detail || typeof detail !== 'object') return '';
    return Object.entries(detail)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      // Same rule as the hold file: the account number is identifiable from
      // four digits, and the full one never lands in a log line.
      .map(([key, value]) => {
        const shown = key === 'uin' ? maskUin(value) : value;
        return `${key}=${typeof shown === 'object' ? JSON.stringify(shown) : shown}`;
      })
      .join(' ');
  }

  // One line per transition, always carrying a reason: the log is the only
  // place an operator can reconstruct why the bot is (not) online.
  function publishLoginTransition(result, fallbackDetail) {
    if (!result || !result.changed) return false;
    const detail = result.detail || fallbackDetail || null;
    const extra = describeDetail(detail);
    log('info', `login state ${result.state}${extra ? ` ${extra}` : ''}`);
    botEmit({ kind: 'state', state: result.state, detail });
    return true;
  }

  function setLoginState(next, detail) {
    return publishLoginTransition(loginPolicy.setState(next, detail), detail);
  }

  function loginStatus() {
    const summary = loginPolicy.summary();
    return {
      state: summary.state,
      detail: summary.detail,
      hold: summary.hold,
      policy: {
        kickPolicy: summary.policy,
        reloginDelaySec: summary.windows.reloginDelaySec,
        reloginWindowSec: summary.windows.reloginWindowSec,
        autoLoginOnStart: summary.autoLoginOnStart,
        // Visible so `login.state` (and /healthz) says which way an
        // unreadable boot probe was resolved.
        deferPolicy: summary.deferPolicy,
      },
    };
  }

  // A session is "up" when the main window exists and is on a #/main route.
  // That is what the client itself uses: when the session drops it swaps back
  // to the login window, which is the signal we can observe without polling the
  // network stack.
  async function mainSessionPresent() {
    if (!electron || !electron.BrowserWindow) return false;
    for (const window of electron.BrowserWindow.getAllWindows()) {
      try {
        if (window.isDestroyed()) continue;
        const contents = window.webContents;
        if (!contents || contents.isDestroyed()) continue;
        const url = String((contents.getURL && contents.getURL()) || '');
        if (!url.includes('renderer/index.html')) continue;
        const hash = String(await contents.executeJavaScript('String(location.hash || "")'));
        if (/^#\/main/.test(hash)) return true;
      } catch {
        /* window vanished */
      }
    }
    return false;
  }

  async function watchSession() {
    // A hold outranks observation: while the bot is yielding to another device
    // it must not interpret the (deliberately) absent main window as a fault.
    if (loginPolicy.state === 'kicked') return;
    const present = await mainSessionPresent();
    if (present) {
      if (loginPolicy.state !== 'online') {
        publishLoginTransition(loginPolicy.onLoginSuccess({ via: 'window' }), { via: 'window' });
      }
      return;
    }
    // No main window: either the first login has not happened yet (supervisor
    // runs) or the session dropped. Which one it is decides whether we log back
    // in (network) or yield (someone took the account over).
    if (loginPolicy.state === 'online') {
      const kick = await kickProbeFresh().catch(() => null);
      if (kick) {
        log('info', 'session lost with a new kick record; treating as a kick');
        handleKick(kick, 'misc-data');
        return;
      }
      const lost = loginPolicy.onSessionLost({ reason: 'main-window-gone' });
      publishLoginTransition(lost.transition, { reason: 'main-window-gone' });
      startLoginSupervisor('session-lost');
    }
  }

  // ------------------------------------------------------------- kick inputs
  // Two independent sources carry the same fact:
  //
  //   1. frame  nodeIKernelMsgListener/onKickedOffLine  {kickedInfo:{…}}
  //             (down `ntApi-emit`, seen live right before the window drops)
  //   2. misc   nodeIKernelLoginService/getLoginMiscData{key:"KICKED_OFF_SETTING_FLAG"}
  //             → body.value is a JSON *string* "{\"type\":\"onKickedOffLine\",…}"
  //             (what the login page reads to draw its kick dialog)
  //
  // The flag is sticky — a kick from months ago is still returned on a cold
  // start — so (2) is only evidence when it *changed*. A network drop produces
  // neither: it shows up as `onMSFStatusChange {status, disconnectReason}` with
  // no kick record, which is why the two are distinguishable at all
  // (kernel-api.md «登录态»).

  // `waitMs` matters at boot: the data plane comes up before the login window
  // exists, so a probe taken then always fails ("no renderer webContents") and
  // the baseline never gets written. The boot check waits for a window instead
  // of treating that as "the flag is unavailable".
  async function readKickFlag(options = {}) {
    if (!kernelRpc) return { ok: false, code: 'unavailable' };
    const deadline = Date.now() + Math.max(0, Number(options.waitMs) || 0);
    const budget = Math.max(1, Number(config.bot.login.probeTimeoutMs) || 4000);
    for (;;) {
      try {
        const response = await kernelRpc.call(
          'nodeIKernelLoginService/getLoginMiscData',
          [{ key: 'KICKED_OFF_SETTING_FLAG' }, null],
          { timeout: budget },
        );
        const body = (response && response.body) || {};
        return { ok: true, raw: typeof body.value === 'string' ? body.value : '', info: parseKickFlag(body.value) };
      } catch (error) {
        // Three failures mean "the peer is not ready yet", and `waitMs` exists
        // to absorb exactly them: no renderer at all, a renderer whose channel
        // has no listener yet (the window exists before the dispatcher binds),
        // and a delivered frame with no answer inside the budget. Measured on
        // the lab: right after a restart the probe hits ENOLISTENER within
        // 200 ms, i.e. before the login window's channel is wired — treating
        // that as "the flag is unreadable" turns every restart into a defer.
        const text = String((error && error.message) || '');
        const transient = !error
          || /no renderer webContents/.test(text)
          || /no ipcMain listener/.test(text)
          || (error && error.code === 'ETIMEDOUT');
        if (!transient || Date.now() >= deadline) {
          return { ok: false, code: (error && error.code) || 'threw', detail: text || null };
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  // Re-read the flag and persist it as the new baseline. Called after every
  // accounted kick and after login.resume, so the next boot compares against
  // something we already acted on instead of re-deciding the same kick.
  async function refreshKickBaseline(source, fallbackInfo) {
    const flag = await readKickFlag().catch(() => null);
    if (flag && flag.ok) {
      kickBaseline.record(flag.raw || '', flag.info || fallbackInfo, source);
      return kickBaseline.current;
    }
    // The flag is unreadable right now: remember the kick by instanceId so the
    // next boot can still tell "the same kick" from "a new one".
    if (fallbackInfo) {
      kickBaseline.record(null, fallbackInfo, `${source}-no-flag`);
      return kickBaseline.current;
    }
    return kickBaseline.current;
  }

  // Cross-restart check, run before any login attempt (task 1 of this round).
  // Returns {action, ...}; `hold` is applied by the caller through handleKick.
  async function bootKickCheck() {
    const persisted = kickBaseline.load();
    // Wait for the login window: without it there is no peer to bind the frame
    // to and the probe would "fail" on every cold start.
    const flag = await readKickFlag({ waitMs: 20000 }).catch(() => ({ ok: false, code: 'threw' }));
    const verdict = bootVerdict(
      persisted,
      flag && flag.ok ? { raw: flag.raw, info: flag.info } : null,
      Boolean(flag && flag.ok),
      { deferPolicy: config.bot.login.deferPolicy },
    );
    loginKickProbeFailed = verdict.action === 'defer';
    log('info', 'login kick boot check',
        `action=${verdict.action}`,
        `reason=${verdict.reason}`,
        `baseline=${persisted ? (persisted.sha256 ? persisted.sha256.slice(0, 12) : `instance:${persisted.instanceId}`) : 'none'}`,
        `current=${flag && flag.ok ? (flag.raw ? `len=${flag.raw.length}` : 'empty') : 'probe-failed'}`,
        `probe=${flag && flag.ok ? 'ok' : `${(flag && flag.code) || 'failed'}${flag && flag.detail ? `:${String(flag.detail).slice(0, 80)}` : ''}`}`,
        `deferPolicy=${verdict.deferPolicy || 'login'}`);
    if (verdict.action === 'record' || verdict.action === 'cleared') {
      await refreshKickBaseline(`boot-${verdict.reason}`, flag && flag.ok ? flag.info : null);
    }
    if (verdict.action === 'hold') {
      if (verdict.reason === 'unknown-probe') {
        // No evidence at all: `deferPolicy=hold` asked to yield rather than
        // gamble on a quick login that might kick the device that owns the
        // account right now.
        handleProbeHold();
      } else {
        // A kick happened while we were not running: do not quick login, that
        // would kick the device that currently owns the account.
        handleKick(verdict.info || {}, 'misc-data', { reason: 'kicked-elsewhere' });
      }
    }
    return verdict;
  }

  // Runtime check used when the session drops: only a *change* against the
  // persisted baseline is a kick. With no baseline at all (first run, or the
  // boot probe failed) the flag is never evidence — only frames are.
  async function kickProbeFresh() {
    if (loginKickProbeFailed) return null;
    const flag = await readKickFlag();
    if (!flag || !flag.ok) return null;
    const persisted = kickBaseline.load();
    const verdict = bootVerdict(persisted, { raw: flag.raw, info: flag.info }, true);
    if (verdict.action === 'hold') {
      await refreshKickBaseline('runtime-flag', flag.info);
      return flag.info || null;
    }
    if (verdict.action === 'cleared' || verdict.action === 'record') {
      await refreshKickBaseline(`runtime-${verdict.reason}`, flag.info);
    }
    return null;
  }

  function handleKick(info, source, options = {}) {
    const decision = loginPolicy.onKick(info, {
      source,
      reason: options.reason || 'kicked',
      uin: botIdentity && botIdentity.self() ? botIdentity.self().uin : null,
    });
    // The supervisor is what re-submits quickLoginWithUin; it has to be dead
    // before the state line is written or an in-flight tick could still fire.
    stopLoginSupervisor();
    cancelReloginTimer();
    publishLoginTransition(decision.transition, { reason: 'kicked', source });
    const hold = decision.hold || {};
    log('info', 'login kick',
        `source=${source}`,
        `policy=${decision.policy}`,
        `reloginSafe=${decision.reloginSafe}`,
        `permanent=${decision.permanent}`,
        `repeatInWindow=${decision.repeatInWindow}`,
        `until=${hold.until === undefined || hold.until === null ? 'none' : hold.until}`);
    if (decision.armTimer) armReloginTimer(hold.until);
    // Whatever produced this kick, the flag now describes it; remember it so a
    // restart does not re-hold (or, worse, treat it as "nothing new").
    refreshKickBaseline(`kick-${source}`, info).catch(() => {});
    return decision;
  }

  // `deferPolicy=hold` applied: the boot probe told us nothing, so park under
  // `reason=unknown-probe` instead of logging in. Nothing is refreshed in the
  // baseline, because there is no new evidence to record — the flag is exactly
  // as unreadable as it was before the check.
  function handleProbeHold() {
    const decision = loginPolicy.onProbeUnknown({
      source: 'boot-probe',
      uin: botIdentity && botIdentity.self() ? botIdentity.self().uin : null,
    });
    stopLoginSupervisor();
    cancelReloginTimer();
    publishLoginTransition(decision.transition, { reason: 'unknown-probe', source: 'boot-probe' });
    const hold = decision.hold || {};
    log('info', 'login probe hold',
        `policy=${config.bot.login.deferPolicy}`,
        `reason=${decision.reason}`,
        `permanent=${hold.permanent === undefined ? 'n/a' : hold.permanent}`,
        'detail=kick flag unreadable at boot; not logging in');
    return decision;
  }

  // Lab hook: replay a *recorded* kick frame through the same parser the live
  // path uses (archive/bot/kernel-api.md §登录态). A headless lab has no second
  // device, so this is how the state machine is exercised end to end. Gated by
  // bot.login.replayKick, off by default.
  function loginKickReplay(body) {
    if (!(config.bot && config.bot.login && config.bot.login.replayKick)) {
      return { ok: false, code: 'disabled', detail: 'bot.login.replayKick is false' };
    }
    if (!body || typeof body !== 'object') return { ok: false, code: 'bad-payload' };
    observeLoginFrame({ payload: body, eventName: body.cmdName ? null : 'ntApi-emit' });
    return { ok: true, ...loginStatus() };
  }

  function installLoginObserver() {
    if (loginObserverInstalled) return true;
    if (!kernelBridge || typeof kernelBridge.onFrame !== 'function') return false;
    loginObserverInstalled = true;
    kernelBridge.onFrame('send', (context) => {
      try {
        observeLoginFrame(context);
      } catch (error) {
        log('warn', 'login observer:', error && error.message);
      }
    });
    return true;
  }

  function observeLoginFrame(context) {
    const body = context && context.payload;
    if (!body || typeof body !== 'object') return;
    const rawName = typeof body.cmdName === 'string' ? body.cmdName : (context.eventName || '');
    if (shortEventName(rawName) !== 'onKickedOffLine') return;
    const inner = body.payload !== undefined && body.cmdName ? body.payload : body;
    const info = (inner && (inner.kickedInfo || inner.info)) || inner;
    log('info', 'kick frame observed', shortEventName(rawName), JSON.stringify(info).slice(0, 200));
    handleKick(info, 'frame');
  }

  // ---------------------------------------------------------- relogin timer
  // `kickPolicy=relogin`: exactly one login, `reloginDelaySec` after the kick.
  // A second kick inside `reloginWindowSec` is decided in the policy (permanent
  // hold); here we only honour `until`.
  function cancelReloginTimer() {
    if (loginReloginTimer) clearTimeout(loginReloginTimer);
    loginReloginTimer = null;
  }

  function armReloginTimer(until) {
    cancelReloginTimer();
    if (!Number.isFinite(Number(until))) return;
    const delay = Math.max(0, Number(until) - Date.now());
    loginReloginTimer = setTimeout(() => {
      loginReloginTimer = null;
      reloginOnce('relogin-timer').catch((error) => log('warn', 'relogin:', error && error.message));
    }, delay);
    if (loginReloginTimer && typeof loginReloginTimer.unref === 'function') loginReloginTimer.unref();
    log('info', 'login relogin scheduled', `in=${Math.round(delay / 1000)}s`);
  }

  // One attempt, not a supervisor run: a scheduled relogin that fails has to
  // leave a permanent hold behind, not a fresh retry loop.
  async function reloginOnce(reason) {
    const allowed = loginPolicy.allowLogin(reason);
    if (!allowed.ok) {
      log('info', 'login relogin skipped', allowed.code);
      return { ok: false, code: allowed.code };
    }
    const result = await loginQuick({ reason }).catch((error) => ({ ok: false, code: 'threw', detail: error && error.message }));
    if (result.ok) {
      log('info', 'login relogin submitted', result.code || 'ok');
      return result;
    }
    const failed = loginPolicy.onLoginFailed({ reason: 'relogin-failed', code: result.code });
    publishLoginTransition(failed, { reason: 'relogin-failed', code: result.code });
    log('info', 'login hold now permanent', `code=${result.code}`);
    return result;
  }

  // The single manual exit (bridge RPC login.resume, local socket + token).
  async function loginResume(options = {}) {
    cancelReloginTimer();
    stopLoginSupervisor();
    const resumed = loginPolicy.resume({ reason: 'resume' });
    publishLoginTransition(resumed.transition, { reason: 'resume' });
    log('info', 'login resume', `cleared=${resumed.cleared || 'none'}`);
    // Clear the client's own kick flag too: a stale flag would otherwise look
    // like a fresh kick the next time a session drops.
    try {
      await kernelRpc.call(
        'nodeIKernelLoginService/setLoginMiscData',
        [{ key: 'KICKED_OFF_SETTING_FLAG', value: '' }, null],
        { timeout: 4000 },
      );
    } catch (error) {
      log('debug', 'kick flag clear failed:', error && error.message);
    }
    // Baseline = what the flag really reads now (empty when the clear landed,
    // the old kick when it did not), so the next boot does not re-hold.
    loginKickProbeFailed = false;
    await refreshKickBaseline('resume', null);
    const result = await loginQuick({ reason: 'resume' }).catch((error) => ({ ok: false, code: 'threw', detail: error && error.message }));
    if (!result.ok) {
      const failed = loginPolicy.onLoginFailed({ reason: 'resume-failed', code: result.code });
      publishLoginTransition(failed, { reason: 'resume-failed', code: result.code });
    }
    return { ok: Boolean(result.ok), ...result };
  }

  async function loginWindowContents(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const contents = kernelSender('login');
      if (contents && !contents.isDestroyed()) {
        const url = String(contents.getURL ? contents.getURL() : '');
        if (url.includes('renderer/login.html')) return contents;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return null;
  }

  // The QR image is not in any frame (`getQRCodePicture` returns true only), so
  // the only honest source is the login page itself. Each candidate is reported
  // with its size so a failure says what was actually on screen.
  async function loginQr() {
    const contents = await loginWindowContents();
    if (!contents) return { ok: false, code: 'no-login-window', state: loginPolicy.state };
    let found = null;
    try {
      found = await contents.executeJavaScript(`(() => {
        // The full-window background canvas is also visible on 3.2.18.
        // Only consider the QR widget, and never return unrelated image URLs.
        const nodes = document.querySelectorAll('.qr-code-img img, .qr-code-img canvas, .qr-code canvas, img[class*="qrcode" i], canvas[class*="qr" i]');
        const candidates = [];
        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          if (r.width < 80 || r.height < 80 || Math.abs(r.width - r.height) > 2
              || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) continue;
          if (el.tagName === 'IMG' && (!el.complete || !el.naturalWidth)) continue;
          candidates.push({ tag: el.tagName, x: Math.round(r.x), y: Math.round(r.y),
            width: Math.round(r.width), height: Math.round(r.height) });
        }
        return candidates;
      })()`);
      if (found.length !== 1) return { ok: false, code: 'qr-not-found', candidates: found };
      const { x, y, width, height } = found[0];
      const qr = await contents.capturePage({ x, y, width, height });
      if (qr.isEmpty()) return { ok: false, code: 'qr-empty' };
      return { ok: true, source: 'widget', png: qr.toDataURL(), candidates: found };
    } catch (error) {
      return { ok: false, code: 'eval-failed', detail: error && error.message };
    }
  }

  // Quick login through the kernel: no DOM click, no window focus. The account
  // list comes from getLoginList (the account book), the login call from
  // quickLoginWithUin; both were verified on the lab.
  // Retry policy from the task: 5 s / 15 s / 60 s, at most five attempts, then
  // report `failed` instead of retrying forever. Runs once the data plane is up
  // and can be re-armed through `login.reconnect`.
  const LOGIN_BACKOFF_MS = [5000, 15000, 60000, 60000, 60000];
  let loginSupervisor = null;
  let loginAttempts = 0;

  function stopLoginSupervisor() {
    if (loginSupervisor) clearTimeout(loginSupervisor.timer);
    loginSupervisor = null;
  }

  function startLoginSupervisor(reason) {
    if (loginSupervisor) return { ok: true, code: 'already-running' };
    // The hold is checked here, not at the call sites: every path (boot,
    // session-lost, login.reconnect) has to be filtered by the same rule, and
    // a hold on disk outranks `autoLoginOnStart`.
    const allowed = loginPolicy.allowLogin(reason || 'supervisor');
    if (!allowed.ok) {
      log('info', 'login supervisor refused', allowed.code,
          allowed.hold ? `reason=${allowed.hold.reason} since=${allowed.hold.since} until=${allowed.hold.until}` : '');
      if (allowed.code === 'scheduled') armReloginTimer(allowed.hold.until);
      return { ok: false, code: allowed.code, hold: allowed.hold };
    }
    loginAttempts = 0;
    const supervisor = { timer: null };
    loginSupervisor = supervisor;
    log('info', 'login supervisor start', reason || '');
    const startedAt = Date.now();
    const step = async () => {
      if (loginSupervisor !== supervisor) return;
      if (loginPolicy.state === 'online') {
        log('info', 'login supervisor: online, done');
        stopLoginSupervisor();
        return;
      }
      if (loginAttempts >= LOGIN_BACKOFF_MS.length) {
        const failed = loginPolicy.onLoginFailed({ reason: 'attempts-exhausted', attempts: loginAttempts });
        publishLoginTransition(failed, { reason: 'attempts-exhausted', attempts: loginAttempts });
        stopLoginSupervisor();
        return;
      }
      const result = await loginQuick({}).catch((error) => ({ ok: false, code: 'threw', detail: error && error.message }));
      if (result.code === 'no-accounts') {
        // The account book is not loaded yet; that is not a failed attempt.
        if (Date.now() - startedAt > 90000) {
          const failed = loginPolicy.onLoginFailed({ reason: 'no-accounts' });
          publishLoginTransition(failed, { reason: 'no-accounts' });
          stopLoginSupervisor();
          return;
        }
        supervisor.timer = setTimeout(step, 3000);
        if (supervisor.timer && typeof supervisor.timer.unref === 'function') supervisor.timer.unref();
        return;
      }
      if (result.code !== 'already-online') loginAttempts += 1;
      log('info', 'login attempt', loginAttempts, result.code || 'ok');
      if (loginSupervisor !== supervisor) return;
      if (result.code === 'already-online') {
        stopLoginSupervisor();
        return;
      }
      const delay = LOGIN_BACKOFF_MS[Math.max(0, loginAttempts - 1)];
      supervisor.timer = setTimeout(step, result.ok ? 8000 : delay);
      if (supervisor.timer && typeof supervisor.timer.unref === 'function') supervisor.timer.unref();
    };
    step();
    return { ok: true, code: 'started' };
  }

  async function loginQuick(options = {}) {
    if (!kernelRpc) return { ok: false, code: 'unavailable' };
    if (loginPolicy.state === 'online') return { ok: true, code: 'already-online' };
    // Last gate before a frame leaves: a hold (or a scheduled-but-not-due
    // relogin) must never be overridden by a caller that forgot to ask.
    const allowed = loginPolicy.allowLogin(options.reason || 'quick');
    if (!allowed.ok) return { ok: false, code: allowed.code, hold: allowed.hold };
    let list = null;
    try {
      const response = await kernelRpc.call('nodeIKernelLoginService/getLoginList', [], { timeout: 5000 });
      list = (response && response.body && response.body.LocalLoginInfoList) || [];
    } catch (error) {
      return { ok: false, code: 'list-failed', detail: error && error.message };
    }
    if (!Array.isArray(list) || list.length === 0) return { ok: false, code: 'no-accounts' };
    const wanted = options.uin ? String(options.uin) : null;
    const candidates = list.filter((item) => item && (wanted ? String(item.uin) === wanted : true));
    const account = candidates.find((item) => item.isQuickLogin)
      || candidates.find((item) => item.loginType === 2)
      || candidates[0];
    if (!account || !account.uin) return { ok: false, code: 'no-quick-account' };
    publishLoginTransition(loginPolicy.onLoginStart({ uin: String(account.uin), via: 'frames' }),
        { uin: String(account.uin), via: 'frames' });
    try {
      const response = await kernelRpc.call(
        'nodeIKernelLoginService/quickLoginWithUin',
        [{ uin: String(account.uin) }],
        { timeout: 15000 },
      );
      const body = (response && response.body) || {};
      // `result` comes back as the string "0" on this build.
      if (response && response.promiseStatue === 'full' && String(body.result) === '0') {
        return { ok: true, code: 'submitted', uin: String(account.uin), body };
      }
      publishLoginTransition(loginPolicy.setState('offline', { code: 'quick-login-failed', via: 'frames' }),
          { code: 'quick-login-failed' });
      return { ok: false, code: 'quick-login-failed', body };
    } catch (error) {
      publishLoginTransition(loginPolicy.setState('offline', { code: 'quick-login-threw' }),
          { code: 'quick-login-threw' });
      return { ok: false, code: 'quick-login-threw', detail: error && error.message };
    }
  }

  // ---------------------------------------------------------- composer input
  // Everything below drives the real input pipeline: sendInputEvent for keys
  // (trusted), insertText for bulk text. element.click() is not used anywhere
  // here because the client ignores synthetic clicks on these widgets.

  function pressKey(contents, key, char) {
    contents.sendInputEvent({ type: 'keyDown', keyCode: key });
    if (char) contents.sendInputEvent({ type: 'char', keyCode: char });
    contents.sendInputEvent({ type: 'keyUp', keyCode: key });
  }

  // ------------------------------------------------- versioned composer access
  //
  // QQ 3.2.18 types into a CKEditor (`.ck-content`, mentions are `<msg-at>`).
  // QQ 3.2.35 replaced it with ProseMirror (`.ProseMirror` on a bare
  // `[contenteditable=true]`): `.ck-content` no longer exists, and
  // `webContents.insertText` is dropped by its input handler while a DOM
  // `insertText` command lands. Both builds accept the same contenteditable
  // root for reading, so the probe uses it and only the *writing* path has to
  // know the difference.
  const EDITOR_SELECTOR = ".ck-content, [contenteditable='true']";
  // A real mention, per version:
  //   3.2.18  CKEditor        `<msg-at>` inside `.ck-content`
  //   3.2.35  ProseMirror     `<span class="editor-el--inline-block editor-el__at"
  //                            contenteditable=false>@   </span>`
  // The 3.2.35 node carries no data-* attributes (identity lives in
  // ProseMirror's own node attrs and only shows up in the sendMsg payload), so
  // the DOM can only prove "a mention node exists"; correctness is still
  // verified by reading the record back from the store (`at_verified`).
  const AT_NODE_SELECTOR = ".ck-content msg-at, .editor-el__at";
  // Same filter `focusComposer` uses: the first editor that is actually laid
  // out. A hidden editor earlier in the DOM would otherwise take the text.
  const EDITOR_ROOT_JS = `(() => {
    const list = [...document.querySelectorAll(${JSON.stringify(EDITOR_SELECTOR)})].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 100 && r.height > 10;
    });
    return list[0] || null;
  })()`;

  // Composer content size, markup-agnostic: text length plus media and mention
  // nodes, so an image-only or mention-only composer is not read as empty.
  async function editorContentSize(contents, strict = false) {
    try {
      return Number(await contents.executeJavaScript(`(() => {
        const el = ${EDITOR_ROOT_JS};
        if (!el) return ${strict ? -1 : 0};
        const text = String(el.innerText || el.textContent || "")
          .replace(/[\\u200b\\u200c\\u200d\\ufeff]/g, "")
          .replace(/\u00a0/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        // An empty ProseMirror composer is not empty HTML: it keeps a
        // placeholder widget and a <img class="ProseMirror-separator">, which a
        // naive media count reads as an image (and then the composer never
        // looks cleared).
        const media = [...el.querySelectorAll('img, [class*="image"], [class*="file"], [class*="pic"]')]
          .filter((node) => !node.closest('[class*="placeholder"], [class*="Separator"], [class*="separator"]'))
          .filter((node) => !String(node.className || "").includes("ProseMirror-separator"))
          .length;
        const ats = el.querySelectorAll(${JSON.stringify(AT_NODE_SELECTOR)}).length;
        return text.length + media + ats;
      })()`));
    } catch {
      return strict ? -1 : 0;
    }
  }

  // ------------------------------------------------------------ reply (引用)
  // A reply needs two things the composer cannot be told by typing: which
  // message is being quoted, and the client's own reply state. Both come from
  // the message row, and the row is addressable after all:
  //
  //   `.ml-item` carries the *msgId itself* as its DOM id
  //     <div class="ml-item" id="7719065167470281601">
  //     <div class="message-content"><span element-id="7719065167470281602">
  //
  // (The element-id above is msgId+1, which is why "read the id from the text
  // element" would be off by one. The row id is the exact value.) Hovering a row
  // in 3.2.18 mounts no action bar — the only reply entry point is the
  // right-click menu ("引用" = quote). It can be driven from the page: a
  // pointerdown/mousedown/contextmenu sequence on `.msg-content-container`
  // opens `q-context-menu`, and a pointer/mouse/click sequence on its item
  // selects it. Verified on 3.2.18; the item is found by *text*, because the
  // menu is built from an icon list whose order changes per message type.
  //
  // After selection the composer grows a quote chip:
  //   .editor-el__reply > .editor-el__reply--name / .editor-el__reply--text
  // plus `.editor-el__reply-delete` to drop it. That chip is the only local
  // proof that the *client* accepted the quote; whether the message really
  // carries it is decided by the store (`replyElement.replayMsgSeq`), checked
  // by the caller.
  const REPLY_CHIP = '.editor-el__reply';

  async function enterReplyState(contents, msgId) {
    const id = String(msgId || '');
    if (!/^\d{6,}$/.test(id)) return { ok: false, code: 'bad-params', detail: `bad msgId ${id}` };
    try {
      const result = await contents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const id = ${JSON.stringify(id)};
        const bot = ${config.mode === 'bot'};
        const chip = () => [...document.querySelectorAll(${JSON.stringify(REPLY_CHIP)})]
          .find(node => !bot || node.getClientRects().length);
        const chipText = () => {
          const el = chip();
          if (!el) return null;
          return String(el.innerText || '').replace(/\\s+/g, ' ').trim();
        };
        // A stale quote would attach this message to the *previous* target, and
        // nothing downstream could tell. Drop it first.
        const existingDelete = document.querySelector('.editor-el__reply-delete');
        if (existingDelete) {
          const b = existingDelete.getBoundingClientRect();
          const o = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1,
            clientX: Math.round(b.x + b.width / 2), clientY: Math.round(b.y + b.height / 2) };
          for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            existingDelete.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, o));
          }
          await sleep(250);
        }
        if (bot && chip()) return { ok: false, code: 'reply-composer-mismatch' };
        const row = document.querySelector('div.ml-item[id="' + id + '"]');
        if (!row) {
          // The virtual list keeps a window of rows; a message outside it is
          // not addressable without scrolling, and guessing another row would
          // quote the wrong one.
          return { ok: false, code: 'msg-row-not-found', detail: 'msgId not in the visible list' };
        }
        row.scrollIntoView({ block: 'center' });
        await sleep(250);
        const target = row.querySelector('.msg-content-container') || row;
        const box = target.getBoundingClientRect();
        if (!(box.width && box.height)) {
          return { ok: false, code: 'msg-row-not-visible', detail: 'row has no size' };
        }
        const at = { clientX: Math.round(box.x + box.width / 2), clientY: Math.round(box.y + box.height / 2) };
        const ctx = { bubbles: true, cancelable: true, view: window, button: 2, buttons: 2, ...at };
        for (const type of ['pointerdown', 'mousedown', 'contextmenu', 'pointerup', 'mouseup']) {
          target.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, ctx));
        }
        let item = null;
        for (let i = 0; i < 20 && !item; i += 1) {
          await sleep(100);
          item = [...document.querySelectorAll('.q-context-menu-item')]
            .find((el) => /引用/.test(String(el.innerText || '')));
        }
        if (!item) {
          return { ok: false, code: 'reply-menu-missing', detail: 'no 引用 item in the context menu' };
        }
        const ib = item.getBoundingClientRect();
        const io = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1,
          clientX: Math.round(ib.x + ib.width / 2), clientY: Math.round(ib.y + ib.height / 2) };
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          item.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, io));
        }
        for (let i = 0; i < 20 && !chip(); i += 1) await sleep(100);
        if (!chip()) {
          return { ok: false, code: 'reply-state-missing', detail: 'composer never showed the quote chip' };
        }
        return { ok: true, preview: chipText() };
      })()`);
      if (!result || !result.ok) {
        return { ok: false, code: (result && result.code) || 'reply-failed', detail: result && result.detail };
      }
      log('info', 'reply state entered');
      return result;
    } catch (error) {
      return { ok: false, code: 'reply-failed', detail: `threw: ${error && error.message}` };
    }
  }

  // Inserts through the renderer's own editing command. This is the path
  // ProseMirror accepts; CKEditor accepts it too, so it is the fallback only.
  async function domInsertText(contents, value) {
    try {
      return Boolean(await contents.executeJavaScript(`(() => {
        const el = ${EDITOR_ROOT_JS};
        if (!el) return false;
        el.focus();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return document.execCommand("insertText", false, ${JSON.stringify(value)});
      })()`));
    } catch {
      return false;
    }
  }

  // Selects everything in the composer and deletes it: the keyboard route
  // (ctrl+a, Backspace) is sent as injected keys, and a build that ignores
  // injected keys would leave the previous draft in place.
  async function domClearComposer(contents) {
    try {
      return Boolean(await contents.executeJavaScript(`(() => {
        const el = ${EDITOR_ROOT_JS};
        if (!el) return false;
        el.focus();
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand("delete");
        return true;
      })()`));
    } catch {
      return false;
    }
  }

  async function waitComposerEmpty(contents, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      if ((await editorContentSize(contents)) === 0) return true;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  }

  // Is the requested chat the one on screen? A session row click that the
  // client ignored looks exactly like a click that worked, so the open state
  // has to be read back before typing into whatever composer happens to be
  // mounted.
  async function chatOpenState(contents, group = false) {
    try {
      return await contents.executeJavaScript(`(() => {
        const aio = document.querySelector(".aio");
        const header = document.querySelector('.chat-header, .aio-header, [class*="chat-title"]');
        const contact = [...document.querySelectorAll('.chat-header__contact-name')]
          .find(el => el.getBoundingClientRect().width > 0);
        return {
          width: aio ? Math.round(aio.getBoundingClientRect().width) : 0,
          header: header ? String(header.textContent || "").trim() : "",
          // In a group the surrounding node also includes a member count.
          contact: (${group === true} && contact?.querySelector('.text-ellipsis')
            || contact)?.textContent.trim(),
        };
      })()`);
    } catch {
      return { width: 0, header: '' };
    }
  }

  async function waitChatOpen(contents, name, timeoutMs, requireTitle = false, group = false) {
    const deadline = Date.now() + Math.max(200, timeoutMs);
    let last = null;
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      last = await chatOpenState(contents, group);
      if (last && last.width > 0 && (requireTitle ? last.contact === name
        : (!last.header || last.header.includes(name)))) return true;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    log('debug', 'chat open probe', JSON.stringify(last), name);
    return false;
  }

  // The DOM sequence a real click produces. QQ 3.2.35's session rows ignore
  // injected mouse events but accept these (verified on both builds).
  async function dispatchDomClick(contents, x, y) {
    try {
      return Boolean(await contents.executeJavaScript(`(() => {
        const target = document.elementFromPoint(${Number(x)}, ${Number(y)});
        if (!target) return false;
        const base = {
          bubbles: true, cancelable: true, composed: true,
          clientX: ${Number(x)}, clientY: ${Number(y)},
          screenX: ${Number(x)}, screenY: ${Number(y)},
          button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true,
        };
        target.dispatchEvent(new PointerEvent("pointerdown", base));
        target.dispatchEvent(new MouseEvent("mousedown", base));
        target.dispatchEvent(new PointerEvent("pointerup", { ...base, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("click", { ...base, buttons: 0 }));
        return true;
      })()`));
    } catch {
      return false;
    }
  }

  // Enter as the renderer's own keyboard event. QQ 3.2.35 commits the message
  // from a keydown listener that the injected key event does not reach.
  async function domPressEnter(contents) {
    try {
      return Boolean(await contents.executeJavaScript(`(() => {
        const el = ${EDITOR_ROOT_JS};
        if (!el) return false;
        el.focus();
        const base = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
        el.dispatchEvent(new KeyboardEvent("keydown", base));
        el.dispatchEvent(new KeyboardEvent("keypress", base));
        el.dispatchEvent(new KeyboardEvent("keyup", base));
        return true;
      })()`));
    } catch {
      return false;
    }
  }

  // The send button is the second way to commit a composed message; it exists
  // on both builds and does not depend on a keystroke being trusted.
  async function clickSendButton(contents) {
    try {
      return Boolean(await contents.executeJavaScript(`(() => {
        const nodes = [...document.querySelectorAll('button, [class*="send"], [class*="btn"]')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            const label = String(el.textContent || "").trim();
            return r.width > 0 && r.height > 0 && (/^发送$/.test(label) || /send/i.test(String(el.className || "")));
          });
        if (!nodes.length) return false;
        const el = nodes[nodes.length - 1];
        const r = el.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const base = {
          bubbles: true, cancelable: true, composed: true,
          clientX: x, clientY: y, screenX: x, screenY: y,
          button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true,
        };
        el.dispatchEvent(new PointerEvent("pointerdown", base));
        el.dispatchEvent(new MouseEvent("mousedown", base));
        el.dispatchEvent(new PointerEvent("pointerup", { ...base, buttons: 0 }));
        el.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0 }));
        el.dispatchEvent(new MouseEvent("click", { ...base, buttons: 0 }));
        return true;
      })()`));
    } catch {
      return false;
    }
  }

  // Type one character at a time through the same path a keyboard uses. The @
  // picker listens to key eventts, so insertText is not enough to open it.
  async function typeChars(contents, value, gapMs = 35) {
    for (const ch of String(value)) {
      contents.sendInputEvent({ type: 'char', keyCode: ch });
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, gapMs));
    }
  }

  // Focus the composer and leave the caret at the end. A window that is
  // occluded by the client's own `#/blank` window stops laying the composer
  // out; one nudge (resize + raise) is usually enough.
  async function focusComposer(contents, timeoutMs = 15000, onStall = null, startedAt = Date.now()) {
    const deadline = Date.now() + timeoutMs;
    let stalled = false;
    let prep = null;
    while (Date.now() < deadline) {
      if (!stalled && prep && !prep.ok && Date.now() - startedAt > 3000) {
        stalled = true;
        try {
          if (onStall) await onStall();
        } catch (error) {
          log('debug', 'send-text relayout nudge failed:', error && error.message);
        }
      }
      if (contents.isDestroyed()) return { ok: false, code: 'no-window', detail: 'window destroyed' };
      try {
        prep = await contents.executeJavaScript(`(() => {
          const editors = [...document.querySelectorAll('.ck-content, [contenteditable="true"]')]
            .map((el) => ({ el, r: el.getBoundingClientRect() }))
            .filter((item) => item.r.width > 100 && item.r.height > 10);
          if (!editors.length) return { ok: false, reason: 'editor-zero-size' };
          const el = editors[0].el;
          el.focus();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          return { ok: true, via: String(el.className || '').slice(0, 40), html: el.innerHTML.length };
        })()`);
      } catch (error) {
        log('debug', 'send-text composer probe failed:', error && error.message);
      }
      if (prep && prep.ok) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!prep || !prep.ok) {
      return { ok: false, code: 'composer-empty', detail: (prep && prep.reason) || 'editor-missing' };
    }
    return prep;
  }

  // The composer is a shared resource: a previous attempt that failed mid-way
  // can leave text behind, and that text would ride along with the next send.
  async function clearComposer(contents) {
    if ((await editorContentSize(contents)) === 0) return { cleared: false };
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'a', modifiers: ['control'] });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'a', modifiers: ['control'] });
    await new Promise((resolve) => setTimeout(resolve, 60));
    pressKey(contents, 'Backspace');
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (!(await waitComposerEmpty(contents, 1500))) {
      // A build that ignores injected keys keeps the previous draft; a leftover
      // message would ride along with this one, so clear it in the renderer.
      await domClearComposer(contents);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (!(await waitComposerEmpty(contents, 1500))) {
      log('warn', 'composer still holds content before send');
      return { cleared: false };
    }
    log('debug', 'composer cleared before send');
    return { cleared: true };
  }

  // Type "@", wait for the member picker, filter, select with Enter.
  //
  // The picker is the client's own widget: `.editor-at-panel` with rows of
  // `.editor-at-panel__item`, the highlighted row carrying `.item-wrap.active`.
  // Filtering is done with the QQ number because member display names can be
  // blank in the DOM (group-card names that are only whitespace) while the
  // number filter is exact. Selecting replaces the typed text with a mention
  // node (`msg-at` on 3.2.18, `span.editor-el__at` on 3.2.35, see
  // AT_NODE_SELECTOR) — that node is what makes it a real mention.
  async function typeMention(contents, target) {
    const uin = String((target && (target.uin || target.qq)) || '').replace(/^@/, '');
    const name = String((target && (target.name || target.cardName)) || '');
    const filter = /^\d{5,12}$/.test(uin) ? uin : name;
    if (!filter) return { ok: false, code: 'at-unsupported', detail: 'no uin or name to filter by' };
    const before = Number(await contents.executeJavaScript(
      `document.querySelectorAll(${JSON.stringify(AT_NODE_SELECTOR)}).length`,
    ));
    contents.sendInputEvent({ type: 'char', keyCode: '@' });
    // 2 s is the budget from the task; a picker that has not appeared by then
    // is a failure, not a reason to fall back to plain text.
    const panelDeadline = Date.now() + 2000;
    let panel = null;
    while (Date.now() < panelDeadline) {
      // eslint-disable-next-line no-await-in-loop
      panel = await contents.executeJavaScript(`(() => {
        const panel = document.querySelector('.editor-at-panel');
        if (!panel) return { ok: false };
        const rows = [...panel.querySelectorAll('.editor-at-panel__item')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 20 && r.height > 10; });
        return { ok: true, rows: rows.length };
      })()`).catch(() => null);
      if (panel && panel.ok && panel.rows > 0) break;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!panel || !panel.ok) return { ok: false, code: 'at-panel-missing' };

    // eslint-disable-next-line no-await-in-loop
    await typeChars(contents, filter, 30);
    const matchDeadline = Date.now() + 2000;
    let found = null;
    while (Date.now() < matchDeadline) {
      // eslint-disable-next-line no-await-in-loop
      found = await contents.executeJavaScript(`(() => {
        const panel = document.querySelector('.editor-at-panel');
        if (!panel) return { ok: false, panel: false };
        const rows = [...panel.querySelectorAll('.editor-at-panel__item')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 20 && r.height > 10; });
        const active = rows.filter((el) => el.querySelector('.item-wrap.active')
          || el.classList.contains('active')
          || el.querySelector('.active'));
        const chosen = active[0] || (rows.length === 1 ? rows[0] : null);
        return { ok: true, panel: true, rows: rows.length, active: active.length, chosen: Boolean(chosen) };
      })()`).catch(() => null);
      if (found && found.ok && found.chosen) break;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!found || !found.ok || !found.panel) return { ok: false, code: 'at-panel-closed' };
    if (found.rows === 0) return { ok: false, code: 'at-member-not-found' };
    if (!found.chosen) return { ok: false, code: 'at-ambiguous', detail: `rows=${found.rows}` };

    pressKey(contents, 'Return', '\r');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const state = await contents.executeJavaScript(`(() => {
      const panel = document.querySelector('.editor-at-panel');
      return {
        panel: Boolean(panel),
        ats: document.querySelectorAll(${JSON.stringify(AT_NODE_SELECTOR)}).length,
      };
    })()`).catch(() => null);
    if (!state || state.panel) return { ok: false, code: 'at-select-failed', detail: 'panel still open' };
    // `.editor-el__at` on 3.2.35, `msg-at` on 3.2.18 — both are "the typed text
    // became a mention node".
    if (state.ats <= before) return { ok: false, code: 'at-select-failed', detail: 'no mention node inserted' };
    return { ok: true, added: state.ats - before };
  }

  // Hash decoded opaque PNGs only. Never use size, a thumbnail or a
  // perceptual distance as a substitute for identical pixel data.
  function pngProof(file, algorithm, digest) {
    try {
      if (!digest || !path.isAbsolute(file)) return null;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size < 33 || stat.size > 16 * 1024 * 1024) return null;
      const bytes = fs.readFileSync(file);
      const crypto = require('node:crypto');
      if (crypto.createHash(algorithm).update(bytes).digest('hex') !== digest
          || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a'
          || bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes[24] !== 8
          || ![2, 6].includes(bytes[25]) || bytes.includes(Buffer.from('acTL'))) return null;
      const w = bytes.readUInt32BE(16);
      const h = bytes.readUInt32BE(20);
      if (!w || !h || w * h > 4096 * 4096) return null;
      const image = electron.nativeImage.createFromBuffer(bytes);
      const size = image.getSize();
      if (image.isEmpty() || size.width !== w || size.height !== h) return null;
      const pixels = image.toBitmap();
      if (pixels.length !== w * h * 4) return null;
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return null;
      return crypto.createHash('sha256').update('opaque-v1:' + w + 'x' + h + ':').update(pixels).digest('hex');
    } catch { return null; }
  }

  function sentImageProof(message) {
    try {
      const self = botIdentity?.self();
      if (!self?.uid || message.senderUid !== self.uid || !Number.isInteger(message.time)) return null;
      const pictures = message.elems.filter(e => !e.hidden && e.type === 'image');
      if (!pictures.length || pictures.length > 7) return null;
      const base = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'QQ');
      const profiles = fs.readdirSync(base).filter(name => /^nt_qq_[a-f0-9]{32}$/i.test(name));
      if (profiles.length !== 1) return null;
      const date = new Date(message.time * 1000);
      const month = date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
      const dir = path.join(base, profiles[0], 'nt_data', 'Pic', month, 'Ori');
      if (fs.realpathSync(dir) !== dir) return null;
      return pictures.map(e => {
        if (!/^[a-f0-9]{32}$/i.test(e.md5)) return null;
        const md5 = e.md5.toLowerCase();
        return pngProof(path.join(dir, md5 + '.png'), 'md5', md5);
      });
    } catch { return null; }
  }

  // Paste an image into the composer (the UI path has no file dialog).
  async function pasteImage(contents, imagePath) {
    const fsLocal = require('node:fs');
    if (!imagePath || !fsLocal.existsSync(imagePath)) {
      return { ok: false, code: 'empty-image', detail: 'file missing' };
    }
    try {
      const image = electron.nativeImage.createFromPath(imagePath);
      if (!image || image.isEmpty()) return { ok: false, code: 'empty-image', detail: 'nativeImage empty' };
      electron.clipboard.writeImage(image);
    } catch (error) {
      return { ok: false, code: 'empty-image', detail: `clipboard: ${error && error.message}` };
    }
    contents.paste();
    const deadline = Date.now() + 4000;
    let pasted = null;
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      pasted = await contents.executeJavaScript(`(() => {
        // Same root the rest of the composer code uses: 3.2.18 has .ck-content,
        // 3.2.35 has .ProseMirror, and probing .ck-content on 3.2.35 could
        // never see a paste land (it reported paste-not-landed on success).
        const el = ${EDITOR_ROOT_JS};
        if (!el) return { ok: false, reason: 'no-editor' };
        const media = [...el.querySelectorAll('img, [class*="image"], [class*="file"], [class*="pic"]')]
          .filter((node) => !node.closest('[class*="placeholder"], [class*="Separator"], [class*="separator"]'))
          .filter((node) => !String(node.className || "").includes("ProseMirror-separator"))
          .length;
        return { ok: media > 0, media };
      })()`).catch(() => null);
      if (pasted && pasted.ok) return pasted;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return { ok: false, code: 'composer-empty', detail: 'paste-not-landed' };
  }

  function hasLineBreak(value) {
    return /[\r\n\u2028\u2029]/.test(value || '');
  }

  // No keyboard events, clipboard or insertText with embedded returns.
  // Whitelist only the CKEditor model we can read back losslessly.
  async function multilineModel(contents, value, write, expectedImages = 0, append = false) {
    try {
      return await contents.executeJavaScript(`(() => {
        const editor = ${EDITOR_ROOT_JS};
        const model = editor?.ckeditorInstance?.model;
        if (!model || !editor.contains(document.activeElement)) return false;
        const root = model.document.getRoot();
        const p = root.getChild(0);
        if (root.childCount !== 1 || p?.name !== 'paragraph') return false;
        const body = ${JSON.stringify(value)};
        if (${write}) {
          if (p.childCount || !model.schema.checkChild(p, 'softBreak')) return false;
          model.change(w => {
            body.split('\\n').forEach((line, i) => {
              if (i) w.appendElement('softBreak', p);
              if (line) w.appendText(line, p);
            });
            w.setSelection(p, 'end');
          });
        }
        let actual = '';
        let images = 0;
        for (const node of p.getChildren()) {
          if (images && node.name !== 'msg-img') return false;
          if (node.name === 'softBreak') actual += '\\n';
          else if (node.is('$text')) actual += node.data;
          else if (${expectedImages} && node.name === 'msg-img') {
            const view = editor.ckeditorInstance.editing;
            const element = view.view.domConverter.mapViewToDom(view.mapper.toViewElement(node));
            const img = element?.matches('img') ? element : element?.querySelector('img');
            if (!img || !img.complete || !img.naturalWidth || !editor.contains(img)) return false;
            // Remember model identity between pastes without changing CKEditor data.
            const slot = Symbol.for('oicq.album.index');
            if (${append} && images === ${expectedImages} - 1 && node[slot] === undefined) {
              Object.defineProperty(node, slot, { value: images });
            }
            if (node[slot] !== images) return false;
            images++;
          } else return false;
        }
        return actual === body && images === Number(${expectedImages});
      })()`);
    } catch { return false; }
  }

  // 3.2.18 renders the quote with CSS, so innerText may be empty. Its model
  // retains the full message ID. Ctrl+A would remove the quote as well.
  async function replyMentionCount(contents, preview, expectedId, removeAuto = false) {
    try {
      return await contents.executeJavaScript(`(() => {
        const editor = ${EDITOR_ROOT_JS};
        const chips = [...document.querySelectorAll(${JSON.stringify(REPLY_CHIP)})]
          .filter(node => node.getClientRects().length);
        if (${!expectedId}) return editor && !chips.length ? 0 : null;
        if (!editor || chips.length !== 1) return null;
        const model = editor.ckeditorInstance?.model;
        if (model) {
          const root = model.document.getRoot();
          const quote = root.getChild(0);
          if (quote?.name !== 'msg-reply' ||
              JSON.parse(quote.getAttribute('data')).reply.msgId !== ${JSON.stringify(expectedId)}) return null;
          if (${removeAuto}) {
            const p = root.getChild(1);
            if (root.childCount !== 2 || p?.name !== 'paragraph' || p.getChild(0)?.name !== 'msg-at'
                || p.childCount > 2 || (p.childCount === 2 && !/^\\s*$/.test(p.getChild(1).data))) return null;
            model.change(w => {
              w.remove(w.createRangeIn(p));
              w.setSelection(p, 0);
            });
            return p.maxOffset === 0 ? 0 : null;
          }
        } else if (${removeAuto} || !${JSON.stringify(preview || '')} ||
            String(chips[0].innerText || '').replace(/\\s+/g, ' ').trim() !== ${JSON.stringify(preview || '')}) return null;
        return editor.querySelectorAll(${JSON.stringify(AT_NODE_SELECTOR)}).length;
      })()`);
    } catch {
      return null;
    }
  }

  // Compose one message: optional image, zero or more real mentions, then the
  // body text, then Return. Everything goes out as a single message — the UI
  // path has no "send segment" primitive, so splitting would silently change
  // what the caller asked for.
  async function submitPlan(contents, plan, timeoutMs = 15000, onStall = null) {
    const startedAt = Date.now();
    const prep = await focusComposer(contents, timeoutMs, onStall, startedAt);
    if (!prep.ok) return prep;
    await clearComposer(contents);
    // Quote first, then type into the composer the client just re-rendered:
    // selecting the menu item moves focus to the menu, so the editor has to be
    // focused again before the first keystroke. The chip is deliberately
    // entered *after* clearComposer — clearing the editor is what would drop it.
    const mismatch = { ok: false, code: 'reply-composer-mismatch' };
    if (plan.observeCommit && await editorContentSize(contents, true) !== 0) return mismatch;
    let reply = null;
    if (plan && plan.replyTo) {
      reply = await enterReplyState(contents, plan.replyTo);
      if (!reply.ok) return reply;
      const refocus = await focusComposer(contents, timeoutMs, onStall, startedAt);
      if (!refocus.ok) return refocus;
      if (plan.group) {
        const count = await replyMentionCount(contents, reply.preview, plan.replyTo);
        if (count === 1) {
          if (await replyMentionCount(contents, reply.preview, plan.replyTo, true) !== 0) return mismatch;
          if (await replyMentionCount(contents, reply.preview, plan.replyTo) !== 0) return mismatch;
        } else if (count !== 0) return mismatch;
        if (await editorContentSize(contents, true) !== 0) return mismatch;
      }
    }

    // `steps` keeps the caller's order: text run, mention, text run, image…
    // The plain {text, ats, image} shape is the older contract and becomes
    // image → mentions → text.
    const steps = Array.isArray(plan && plan.steps) ? plan.steps : null;
    const ordered = steps || [
      ...(plan && plan.image ? [{ type: 'image', path: plan.image }] : []),
      ...((Array.isArray(plan && plan.ats) ? plan.ats : []).map((target) => ({ type: 'at', ...target }))),
      ...(plan && plan.text ? [{ type: 'text', text: String(plan.text) }] : []),
    ];
    let media = 0;
    let ats = 0;
    const checked = plan.multiline !== undefined;
    if (checked && !plan.multiline && !await multilineModel(contents, '', false)) return mismatch;
    for (const step of ordered) {
      if (plan.multiline && step.type === 'text') {
        if (!await multilineModel(contents, plan.multiline, true)) {
          return { ok: false, code: 'multiline-unsupported' };
        }
        continue;
      }
      if (step.type === 'image') {
        // eslint-disable-next-line no-await-in-loop
        const pasted = await pasteImage(contents, step.path);
        if (!pasted.ok) return pasted;
        if (checked) {
          media++;
          const deadline = Date.now() + 3000;
          while (!await multilineModel(contents, plan.multiline, false, media, true)) {
            if (Date.now() >= deadline) return { ok: false, code: 'multiline-unsupported' };
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        } else media += pasted.media || 1;
      } else if (step.type === 'at') {
        // eslint-disable-next-line no-await-in-loop
        const mention = await typeMention(contents, step);
        if (!mention.ok) return mention;
        ats += 1;
      } else if (step.type === 'text') {
        const value = String(step.text || '');
        if (!value) continue;
        const before = await editorContentSize(contents);
        contents.insertText(value);
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 250));
        // eslint-disable-next-line no-await-in-loop
        if ((await editorContentSize(contents)) <= before) {
          // eslint-disable-next-line no-await-in-loop
          const inserted = await domInsertText(contents, value);
          log('info', 'composer insertText dropped; dom insert', inserted ? 'landed' : 'failed');
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    }
    const typed = await editorContentSize(contents);
    // "insertText did not land" is its own failure: the composer stayed empty,
    // so nothing was submitted.
    if (!typed) return { ok: false, code: 'composer-empty', detail: 'insertText dropped' };
    // Mark the actual commit, after chat selection, paste, mentions and quoting.
    const useDom = plan.observeCommit && await contents.executeJavaScript(
      `Boolean((${EDITOR_ROOT_JS})?.classList.contains('ProseMirror'))`,
    );
    if (plan.observeCommit) {
      const count = await replyMentionCount(contents, reply ? reply.preview : null, plan.replyTo);
      if (count !== (reply ? ats : 0)) return mismatch;
    }
    if (checked && !await multilineModel(contents, plan.multiline, false, media)) {
      return { ok: false, code: 'multiline-unsupported' };
    }
    if (plan.observeCommit) plan.observeCommit();
    if (useDom) await domPressEnter(contents);
    else pressKey(contents, 'Return', '\r');
    let submit = useDom ? 'enter-dom' : 'enter';
    // Once the bot has committed, never try a second submit gesture.
    if (!plan.observeCommit && !(await waitComposerEmpty(contents, 2500))) {
      // The injected key did not commit: replay it as a DOM keyboard event,
      // which is what the ProseMirror build listens for.
      await domPressEnter(contents);
      submit = 'enter-dom';
    }
    if (!plan.observeCommit && !(await waitComposerEmpty(contents, 2500))) {
      const clicked = await clickSendButton(contents);
      submit = clicked ? 'button' : submit;
    }
    if (!(await waitComposerEmpty(contents, 2500))) {
      return { ok: false, code: 'composer-empty', detail: 'submit dropped' };
    }
    return {
      ok: true,
      via: prep.via,
      len: typed,
      ats,
      media,
      submit,
      reply: reply ? reply.preview || '' : null,
    };
  }

  // Backwards-compatible entry point for text-only sends.
  async function submitComposer(contents, text, timeoutMs = 15000, onStall = null) {
    return submitPlan(contents, { text }, timeoutMs, onStall);
  }

  // One sendText at a time: the composer is a single shared resource, and two
  // overlapping calls would interleave keystrokes into the wrong chat.
  // A caller that has to wait is bounded by queueTimeoutMs; the caller that
  // finds the channel idle never waits, so a slow but legitimate send cannot
  // time itself out.
  const uiSendQueue = [];
  let uiSendRunning = false;
  // A chat name that just failed to resolve is not retried on the next call:
  // the search costs the whole lookup budget, and a consumer that retries on
  // failure (NoneBot2 does) would otherwise hold the send slot for minutes and
  // starve every other chat. `chatLookupMs` bounds one search; a miss is
  // remembered for `chatMissTtlMs`.
  const chatMissUntil = new Map();

  function drainUiSend() {
    const next = uiSendQueue.shift();
    if (!next) return;
    if (next.timer) clearTimeout(next.timer);
    uiSendRunning = true;
    Promise.resolve()
      .then(next.task)
      .then(
        (value) => next.resolve(value),
        (error) => next.resolve({ ok: false, code: 'no-window', detail: `threw: ${error && error.message}` }),
      )
      .then(() => {
        uiSendRunning = false;
        drainUiSend();
      });
  }

  function withUiSendLock(waitMs, task) {
    if (!uiSendRunning && uiSendQueue.length === 0) {
      uiSendRunning = true;
      return Promise.resolve()
        .then(task)
        .catch((error) => ({ ok: false, code: 'no-window', detail: `threw: ${error && error.message}` }))
        .then((value) => {
          uiSendRunning = false;
          drainUiSend();
          return value;
        });
    }
    const queueMax = Number((config.bot && config.bot.ui && config.bot.ui.queueMax) || 16);
    if (uiSendQueue.length >= queueMax) {
      // Refusing immediately is the honest answer: the caller learns the slot
      // is saturated instead of waiting five seconds to hear `busy`.
      return Promise.resolve({ ok: false, code: 'busy', detail: `queue full (${queueMax})` });
    }
    return new Promise((resolve) => {
      const entry = { task, resolve, timer: null };
      const timeoutMs = Number(waitMs) || 0;
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const index = uiSendQueue.indexOf(entry);
          if (index !== -1) uiSendQueue.splice(index, 1);
          resolve({ ok: false, code: 'busy', detail: `waited ${timeoutMs}ms` });
        }, timeoutMs);
        if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
      }
      uiSendQueue.push(entry);
    });
  }

  // Public send for the bot surface. One message per call: optional image,
  // optional mentions, body text. Returns a plain result; an expected failure
  // is a code, not a throw.
  //
  //   at-unsupported       mentions were asked for but this chat cannot carry
  //                        them (private chat) or the picker never appeared
  //   at-ambiguous         the picker did not narrow to exactly one member
  //   at-select-failed     Enter did not turn the filter text into a msg-at
  //   mixed-* is not used: image + text are composed into one message
  async function sendMessageViaUi(spec) {
    const chat = String((spec && spec.chat) || '');
    const text = String((spec && spec.text) || '');
    const steps = Array.isArray(spec && spec.steps) ? spec.steps : null;
    const ats = steps
      ? steps.filter((step) => step && step.type === 'at')
      : (Array.isArray(spec && spec.ats) ? spec.ats : []);
    const imagePath = steps
      ? String((steps.find((step) => step && step.type === 'image') || {}).path || '')
      : (spec && spec.image ? String(spec.image) : '');
    // `kind` arrives both as a label and as the numeric chatType from the
    // OneBot side; treat 2 the same as 'group' or the group rate limit and the
    // @ capability check both silently use the private rules.
    const kindValue = spec && spec.kind;
    const kind = (kindValue === 'group' || Number(kindValue) === 2) ? 'group' : 'private';
    const cost = imagePath ? 'ui-image' : 'ui';
    const fail = (code, extra) => ({ ok: false, code, chat, len: 0, cost, ...(extra || {}) });
    // On 3.2.18 insertText with a newline can submit the first line
    // before the intended commit. Only a dedicated multiline RPC may opt in.
    const multiline = config.mode === 'bot' && spec?.multiline === true
      && (steps?.length === 1 || (steps?.length === 2 && steps[1]?.type === 'image' && steps[1].path))
      && steps[0]?.type === 'text' && !spec.replyTo && !text && !spec.image
      && typeof steps[0].text === 'string' && steps[0].text.includes('\n')
      && !/[\r\u2028\u2029]/.test(steps[0].text) && steps[0].text.trim() === steps[0].text;
    const imageCount = steps?.filter(s => s?.type === 'image').length || 0;
    const prefix = steps?.[0]?.type === 'text' ? steps[0].text : '';
    const album = config.mode === 'bot' && spec?.album === true && !spec.replyTo && !text && !spec.image
      && imageCount >= 2 && imageCount <= 7 && steps.length === imageCount + Number(!!prefix)
      && typeof prefix === 'string' && prefix.trim() === prefix && !/[\r\u2028\u2029]/.test(prefix)
      && steps.slice(prefix ? 1 : 0).every(s => typeof s.path === 'string' && s.path);
    if (config.mode === 'bot' && (spec?.album || imageCount > 1) && !album) return fail('multiline-unsupported');
    if (config.mode === 'bot' && !album && !multiline && (hasLineBreak(text) || steps?.some(step => hasLineBreak(step?.text))
      || ats.some(at => hasLineBreak(at?.name || at?.cardName)))) return fail('multiline-unsupported');
    if (!chat) return fail('chat-not-found', { detail: 'chat name required' });
    if (!text && ats.length === 0 && !imagePath && !(steps && steps.length)) return fail('empty-text');
    // A mention in a private chat is not a QQ concept; saying so is better than
    // typing "@name" and letting the caller believe it was a mention.
    if (ats.length > 0 && kind !== 'group') {
      return fail('at-unsupported', { detail: 'mentions need a group chat' });
    }

    const uiConfig = config.bot && config.bot.ui ? config.bot.ui : {};
    const queueTimeoutMs = Number((spec && spec.queueTimeoutMs) || uiConfig.queueTimeoutMs) || 0;
    const boundsOverride = spec && Array.isArray(spec.bounds) ? spec.bounds : null;
    const composerTimeoutMs = Number((spec && spec.composerTimeoutMs) || uiConfig.composerTimeoutMs)
      || 15000;
    const replyTo = spec && spec.replyTo ? String(spec.replyTo) : '';
    const plan = steps
      ? { steps, replyTo: replyTo || null }
      : { text, ats, image: imagePath || null, replyTo: replyTo || null };

    if (album || multiline) plan.multiline = prefix;
    if (config.mode === 'bot') plan.group = kind === 'group';
    let boundary;
    const result = await withUiSendLock(queueTimeoutMs, async () => {
      // Pace first: a rate-limited call must not open a chat or touch the
      // composer. A failure below refunds the token.
      const ticket = botRate.take(kind);
      if (!ticket.ok) return fail('rate-limited', { waitMs: ticket.waitMs });
      let refund = true;
      if (config.mode === 'bot') plan.observeCommit = () => {
        boundary = { seq: botEventSeq, at: Date.now() };
        refund = false;
      };
      try {
        const contents = await mainUiContents();
        if (!contents) return fail('no-window', { detail: 'no #/main window yet' });
        // An occluded or parked window leaves the composer at 0x0 (D11's first
        // cost). Bring it to the front, and to bot.ui.bounds when configured.
        try {
          const win = electron.BrowserWindow.fromWebContents(contents);
          if (win && !win.isDestroyed()) {
            const bounds = boundsOverride
              || ((uiConfig.bounds || (config.test && config.test.windowBounds)) || null);
            if (Array.isArray(bounds) && bounds.length >= 4) {
              win.setBounds({
                x: Number(bounds[0]),
                y: Number(bounds[1]),
                width: Number(bounds[2]),
                height: Number(bounds[3]),
              });
            }
            win.show();
            win.focus();
            win.moveTop();
            // The client keeps a same-size `#/blank` window that can sit on top
            // and freeze this window's layout (composer 0x0).
            try {
              win.setAlwaysOnTop(true);
              win.setAlwaysOnTop(false);
            } catch {
              /* platform without always-on-top */
            }
          }
        } catch (error) {
          log('debug', 'send-text window raise failed:', error && error.message);
        }
        // Client modals (update prompt) block layout below the chat pane.
        const dismissed = await dismissClientDialogs(contents);
        if (dismissed) log('debug', 'send-text dismissed', dismissed, 'client dialog(s)');
        const lookupMs = Number(uiConfig.chatLookupMs) || 8000;
        const missTtlMs = Number(uiConfig.chatMissTtlMs) || 60000;
        const missKey = chat.toLowerCase();
        const missUntil = chatMissUntil.get(missKey);
        if (missUntil && missUntil > Date.now()) {
          return fail('chat-not-found', {
            detail: `cached miss for ${Math.ceil((missUntil - Date.now()) / 1000)}s (lookup is expensive)`,
          });
        }
        let opened = await openChatByName(contents, chat, lookupMs, plan.group);
        if (!opened.ok) {
          if (opened.code === 'chat-not-found' || opened.code === 'chat-click-ineffective') {
            chatMissUntil.set(missKey, Date.now() + missTtlMs);
          }
          return fail(opened.code, { detail: opened.detail });
        }
        chatMissUntil.delete(missKey);
        await new Promise((resolve) => setTimeout(resolve, 900));
        let submitted = await submitPlan(contents, plan, composerTimeoutMs, async () => {
          await dismissClientDialogs(contents);
          await nudgeWindow(contents);
        });
        // First send after a restart races the client's own start-up modal: the
        // click on the conversation row lands on the modal, the chat never
        // opens, and the composer reports 0x0. One retry after clearing the
        // modal is worth more than a longer timeout.
        if (!boundary && !submitted.ok && submitted.code === 'composer-empty' && (dismissed || 0) > 0) {
          await dismissClientDialogs(contents);
          opened = await openChatByName(contents, chat, lookupMs, plan.group);
          if (opened.ok) {
            await new Promise((resolve) => setTimeout(resolve, 900));
            submitted = await submitPlan(contents, plan, composerTimeoutMs, async () => {
              await dismissClientDialogs(contents);
              await nudgeWindow(contents);
            });
          }
        }
        if (!submitted.ok) return fail(submitted.code, { detail: submitted.detail, windowId: contents.id });
        refund = false; // the message really left: the token is spent
        log('info', imagePath ? 'send-image' : 'send-text', 'submitted',
            `len=${submitted.len}`, `ats=${submitted.ats || 0}`, `media=${submitted.media || 0}`,
            `wid=${contents.id}`);
        return {
          ok: true,
          code: 'ok',
          chat,
          len: submitted.len || 0,
          ats: submitted.ats || 0,
          media: submitted.media || 0,
          replyTo: replyTo || null,
          replyPreview: submitted.reply || null,
          windowId: contents.id,
          cost,
        };
      } finally {
        if (refund) botRate.refund(kind);
      }
    });
    if (boundary) {
      result.boundary = boundary;
      if (!result.ok) result.uncertain = true;
    }
    if (!result.ok) {
      log('info', imagePath ? 'send-image' : 'send-text', `failed: ${result.code}`);
    }
    return result;
  }

  // Text-only and image-only callers keep their old contract.
  function sendTextViaUi(spec) {
    return sendMessageViaUi({ ...(spec || {}), image: null });
  }

  function sendImageViaUi(spec) {
    return sendMessageViaUi({ ...(spec || {}), text: '', ats: [] });
  }

  // --------------------------------------------------------- attachment send
  // P17: native file/video send through the client's own UI. The OneBot front
  // end owns `onebot.attachmentRoots`, the stable snapshot and
  // `basename(path) === name`; this side validates the snapshot again before
  // anything touches the composer. A path is never typed as text and no
  // sendMsg frame is forged: the file is offered as one text/uri-list paste,
  // and the send is committed only after the exact attachment is visible in
  // the editor or in a send dialog.
  const ATTACHMENT_NAME_MAX = 255;
  const ATTACHMENT_HINT = 'file|attach|video|media|upload|transfer';
  // Pasted as a file, these are what the composer turns into an image element.
  // They are not refused any more: a `file` with one of these extensions goes
  // through the client's own file chooser (P17-B) and is accepted only when the
  // send dialog shows it in file mode. It never falls back to a paste or to an
  // image send.
  const ATTACHMENT_IMAGE_EXT = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff',
    '.ico', '.avif', '.heic', '.svg',
  ]);

  function imageFileStep(step) {
    return Boolean(step) && step.type === 'file'
      && ATTACHMENT_IMAGE_EXT.has(path.extname(String(step.name || '')).toLowerCase());
  }

  // Hash the file instead of trusting the caller's md5: the front end hashed
  // its snapshot, and this is what proves the bytes did not change since.
  function md5File(file) {
    return new Promise((resolve) => {
      let hash;
      let stream;
      try {
        hash = require('node:crypto').createHash('md5');
        stream = fs.createReadStream(file);
      } catch {
        resolve(null);
        return;
      }
      stream.on('error', () => resolve(null));
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }

  // Every declared field is checked against the file on disk. Failures are
  // codes: the path, the name and the content never enter a log or an answer.
  async function validateAttachmentSteps(steps) {
    if (!Array.isArray(steps) || steps.length !== 1) return { ok: false, code: 'one-attachment' };
    const step = steps[0];
    if (!step || typeof step !== 'object') return { ok: false, code: 'bad-step' };
    if (step.type !== 'file' && step.type !== 'video') return { ok: false, code: 'unsupported-type' };
    const file = typeof step.path === 'string' ? step.path : '';
    if (!file || !path.isAbsolute(file) || file.includes('\0') || /[\r\n]/.test(file)) {
      return { ok: false, code: 'bad-path' };
    }
    const name = typeof step.name === 'string' ? step.name : '';
    if (!name || Buffer.byteLength(name, 'utf8') > ATTACHMENT_NAME_MAX
        || name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/.test(name)
        || path.basename(name) !== name) {
      return { ok: false, code: 'bad-name' };
    }
    if (path.basename(file) !== name) return { ok: false, code: 'name-mismatch' };
    const size = step.size;
    if (!Number.isSafeInteger(size) || size < 0) return { ok: false, code: 'bad-size' };
    const md5 = typeof step.md5 === 'string' ? step.md5 : '';
    if (!/^[0-9a-f]{32}$/.test(md5)) return { ok: false, code: 'bad-md5' };
    // lstat is the only way to see a symlink, but the observation surface can
    // answer ENOENT for a path it hides. open() is not hidden, so a failed
    // lstat is not proof the file is missing; the descriptor decides.
    try {
      if (!fs.lstatSync(file).isFile()) return { ok: false, code: 'not-a-file' };
    } catch {
      /* hidden or missing; open decides */
    }
    let fd;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      return { ok: false, code: 'missing' };
    }
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile()) return { ok: false, code: 'not-a-file' };
      if (before.size !== size) return { ok: false, code: 'size-mismatch' };
      if (step.type === 'video') {
        // Same container rule as the front end: .mp4 by name, and a real MP4
        // header ("ftyp" at offset 4) instead of a renamed file.
        if (path.extname(name).toLowerCase() !== '.mp4') return { ok: false, code: 'not-mp4' };
        const head = Buffer.alloc(12);
        const read = fs.readSync(fd, head, 0, 12, 0);
        if (read < 12 || head.toString('latin1', 4, 8) !== 'ftyp') {
          return { ok: false, code: 'not-mp4' };
        }
      }
      const digest = await md5File(file);
      if (!digest) return { ok: false, code: 'unreadable' };
      if (digest !== md5) return { ok: false, code: 'md5-mismatch' };
      const after = fs.fstatSync(fd);
      if (after.size !== size || after.mtimeMs !== before.mtimeMs) return { ok: false, code: 'changed' };
      // The descriptor follows the old inode if the path was replaced; a fresh
      // open of the path has to describe the same file.
      let verify;
      try {
        verify = fs.openSync(file, 'r');
      } catch {
        return { ok: false, code: 'changed' };
      }
      try {
        const now = fs.fstatSync(verify);
        if (now.dev !== before.dev || now.ino !== before.ino
            || now.size !== size || now.mtimeMs !== before.mtimeMs) {
          return { ok: false, code: 'changed' };
        }
      } finally {
        fs.closeSync(verify);
      }
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, step: { type: step.type, path: file, name, size, md5 } };
  }

  // One dialog lookup shared by the probe and the click. Nested wrappers (a
  // q-dialog-modal around a q-dialog) describe the same dialog: merging by
  // containment keeps one representative per nested group, so one real dialog
  // counts once while two independent dialogs stay two and conflict.
  const ATTACHMENT_DIALOG_HELPERS = `
    const laidOut = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const visible = (el) => {
      if (!laidOut(el)) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
    };
    const classList = (el) => String((el && el.className) || '').split(/\\s+/).filter(Boolean);
    const findDialogs = () => {
      const candidates = [...document.querySelectorAll('[role="dialog"], .q-dialog, [class*="modal"]')]
        .filter((el) => {
          if (!visible(el)) return false;
          const r = el.getBoundingClientRect();
          return r.width > 150 && r.height > 80;
        });
      // One nested group is one dialog; its outermost member carries the whole
      // title, body, options and footer. Independent dialogs are not nested and
      // therefore stay separate.
      return candidates.filter((el) => !candidates.some((other) => other !== el && other.contains(el)));
    };
    const findButtons = (dialog) => {
      const all = [...dialog.querySelectorAll(
        'button, [role="button"], [class*="btn"], .q-button, [class*="q-button"]',
      )].filter(visible);
      // Innermost widget: a click dispatched there bubbles to every wrapper
      // handler, while a click on the wrapper would never reach the control.
      return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
    };
    const isSend = (el) => /^(发送|发送文件|确定|Send)/.test(String(el.textContent || '').trim());
    const dialogInfo = (el, name) => {
      const buttons = findButtons(el);
      const boxes = [...el.querySelectorAll(
        'input[type="checkbox"], [role="checkbox"], [class*="checkbox"]',
      )].filter(visible);
      const checked = boxes.filter((box) => box.checked === true
        || (box.getAttribute && box.getAttribute('aria-checked') === 'true')
        || /checked|active|selected/i.test(String(box.className || '')));
      const videoControls = [...el.querySelectorAll(
        'input, label, [role="tab"], [role="radio"], [class*="switch"], [class*="tab"], [class*="option"]',
      )].filter(visible).filter((node) => /视频/.test(String(node.textContent || '') + ' '
        + String(node.getAttribute ? node.getAttribute('aria-label') : '')));
      const videoOn = videoControls.some((node) => node.checked === true
        || (node.getAttribute && (node.getAttribute('aria-checked') === 'true'
          || node.getAttribute('aria-selected') === 'true'))
        || /checked|active|selected/i.test(String(node.className || '')));
      const largeImage = [...el.querySelectorAll('img')].filter(visible).some((img) => {
        const r = img.getBoundingClientRect();
        return r.width >= 120 && r.height >= 120;
      });
      // Real file dialog: q-dialog > .send-file-msg > … > .file-item >
      // .file-name + .file-info. The dialog's textContent concatenates the name
      // and the size, so the name is compared on the .file-name node alone.
      const rawItems = [...el.querySelectorAll('.file-item')].filter(visible);
      const items = rawItems.filter((item) =>
        !rawItems.some((other) => other !== item && other.contains(item)));
      const names = items.flatMap((item) => [...item.querySelectorAll('.file-name')].filter(visible));
      const named = items.length === 1 && names.length === 1
        && (String(names[0].textContent || '').trim() === name
          || String(names[0].getAttribute ? names[0].getAttribute('title') : '').trim() === name);
      return {
        named,
        fileMode: [...el.querySelectorAll('.send-file-msg')].some(visible),
        sends: buttons.filter(isSend).length,
        checkboxChecked: checked.length > 0,
        videoTag: [...el.querySelectorAll('video')].some(visible),
        videoSwitchOn: videoOn,
        sendVideoTitle: String(el.textContent || '').includes('发送视频'),
        imageMode: String(el.textContent || '').includes('发送图片') || largeImage,
      };
    };
  `;

  // SAFE diagnostics: booleans, counts and DOM class names only. The name and
  // the path are matched inside the page and are never returned.
  async function attachmentProbe(contents, name, file) {
    try {
      return await contents.executeJavaScript(`(() => {
        ${ATTACHMENT_DIALOG_HELPERS}
        const name = ${JSON.stringify(String(name || ''))};
        const file = ${JSON.stringify(String(file || ''))};
        const editor = ${EDITOR_ROOT_JS};
        const hint = new RegExp(${JSON.stringify(ATTACHMENT_HINT)}, 'i');
        const nodes = editor ? [...editor.querySelectorAll('*')].filter(laidOut) : [];
        const carriesName = (el) => {
          const text = String(el.textContent || '');
          const attrs = ['title', 'aria-label', 'alt', 'data-file-name', 'data-name']
            .map((key) => (el.getAttribute ? el.getAttribute(key) : ''))
            .filter(Boolean).join(' ');
          return Boolean(name) && (text.includes(name) || attrs.includes(name));
        };
        const named = nodes.filter(carriesName);
        const hinted = nodes.filter((el) => hint.test(String(el.className || ''))
          || el.tagName === 'VIDEO' || el.tagName === 'FILE');
        // One chip is a wrapper plus inner nodes: keep the outermost only.
        const roots = hinted.filter((el) => !hinted.some((other) => other !== el && other.contains(el)));
        const text = editor ? String(editor.innerText || editor.textContent || '') : '';
        // Text that is not part of an attachment root would be sent along with
        // it. Placeholder and separator widgets are not content.
        const strayText = (() => {
          let out = '';
          const visit = (node) => {
            for (const child of node.childNodes || []) {
              if (roots.some((root) => root === child || root.contains(child))) continue;
              if (child.nodeType === 3) {
                out += child.nodeValue || '';
                continue;
              }
              if (/placeholder|separator/i.test(String(child.className || ''))) continue;
              visit(child);
            }
          };
          if (editor) visit(editor);
          return out.replace(/[\\s\\u200b\\u200c\\u200d\\ufeff]/g, '').length > 0;
        })();
        const images = nodes.filter((el) => el.tagName === 'IMG');
        const dialogs = findDialogs().slice(0, 4).map((el) => dialogInfo(el, name));
        return {
          editor: Boolean(editor),
          named: named.length,
          roots: roots.length,
          namedRoots: roots.filter(carriesName).length,
          classes: [...new Set(roots.flatMap(classList))]
            .filter((value) => /^[a-z0-9_-]{1,40}$/i.test(value)).slice(0, 8),
          images: images.length,
          // An icon or thumbnail inside the chip is expected; an image next to
          // it is a stray paste and must veto the send.
          strayImages: images.filter((img) => !roots.some((root) => root.contains(img))).length,
          videos: nodes.filter((el) => el.tagName === 'VIDEO').length,
          strayText,
          pathText: Boolean(editor && file && text.includes(file)),
          uriText: Boolean(editor) && /file:\\/\\//i.test(text),
          dialogs,
        };
      })()`);
    } catch {
      return null;
    }
  }

  // Turn the probe into one decision. Nothing is submitted unless exactly one
  // attachment is positively identified and no stray text rides along.
  function attachmentVerdict(probe, type) {
    if (!probe || typeof probe !== 'object') return { state: 'none' };
    const dialogs = Array.isArray(probe.dialogs) ? probe.dialogs : [];
    if (dialogs.length) {
      const recognized = dialogs.filter((dialog) => dialog && dialog.named && dialog.sends > 0);
      // A chip in the editor next to the dialog would be left behind as a
      // draft, and text would be sent later: both make the outcome unclear.
      if (dialogs.length !== 1 || recognized.length !== 1 || probe.roots > 0 || probe.strayText) {
        return { state: 'dialog-ambiguous' };
      }
      return { state: 'dialog' };
    }
    if (probe.roots === 1 && probe.namedRoots === 1 && !probe.strayText) {
      // A file must never ride along with an image; for a video the thumbnail
      // is expected, so only the file case can rule images out. An image
      // inside the chip (icon, thumbnail) is not a stray one.
      const strayImages = probe.strayImages === undefined ? probe.images : probe.strayImages;
      if (type === 'file' && strayImages > 0) return { state: 'mixed' };
      return { state: 'editor' };
    }
    if (probe.named > 0 || probe.uriText) return { state: 'text' };
    return { state: 'none' };
  }

  // Clipboard insertion: a file manager copies files as text/uri-list, so the
  // composer sees a real file paste. Everything else is cleared first so a
  // stale image or text cannot be pasted instead.
  async function pasteUriList(contents, file) {
    try {
      if (!electron || !electron.clipboard) return { ok: false, code: 'attachment-insert-failed' };
      const { pathToFileURL } = require('node:url');
      const list = `${pathToFileURL(file).href}\r\n`;
      // Only the URI list: a stale image or text must not be pasted instead.
      electron.clipboard.clear();
      electron.clipboard.writeBuffer('text/uri-list', Buffer.from(list, 'utf8'));
      contents.paste();
      return { ok: true };
    } catch {
      return { ok: false, code: 'attachment-insert-failed' };
    }
  }

  async function waitAttachmentState(contents, name, file, type, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let probe = null;
    let verdict = { state: 'none' };
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      probe = await attachmentProbe(contents, name, file);
      verdict = attachmentVerdict(probe, type);
      if (verdict.state !== 'none') return { probe, verdict };
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return { probe, verdict };
  }

  async function resetComposer(contents) {
    await clearComposer(contents);
    if (!(await waitComposerEmpty(contents, 2000))) return false;
    // A reply chip is composer state, not content: clearing the editor leaves
    // it behind, and the attachment would go out as a reply to a stale target.
    // Drop it through the client's own delete control; refuse when it stays.
    try {
      const chip = await contents.executeJavaScript(
        `Boolean([...document.querySelectorAll('.editor-el__reply')].find((el) => el.getClientRects().length))`,
      );
      if (chip) {
        await contents.executeJavaScript(`(() => {
          const del = document.querySelector('.editor-el__reply-delete');
          if (!del) return false;
          const r = del.getBoundingClientRect();
          const base = {
            bubbles: true, cancelable: true, view: window, button: 0, buttons: 1,
            clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
          };
          for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            del.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, base));
          }
          return true;
        })()`);
        await new Promise((resolve) => setTimeout(resolve, 250));
        const still = await contents.executeJavaScript(
          `Boolean([...document.querySelectorAll('.editor-el__reply')].find((el) => el.getClientRects().length))`,
        );
        if (still) return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  // A video may only be sent when the dialog proves both the video preview and
  // the video mode. Anything less would silently upload the MP4 as a file.
  function videoDialogProof(info) {
    return Boolean(info)
      && info.named === true
      && info.videoTag === true
      && info.fileMode !== true
      && info.checkboxChecked !== true
      && (info.videoSwitchOn === true || info.sendVideoTitle === true);
  }

  // The dialog has to agree with the requested kind. A matched .file-item in
  // .send-file-msg is file mode: video is refused rather than uploaded as a
  // file, and a file that the dialog would treat as an image is refused too.
  function attachmentDialogAllowed(info, type) {
    if (!info || info.named !== true || info.sends < 1) {
      return { ok: false, code: 'attachment-dialog-ambiguous' };
    }
    if (type === 'video') {
      return videoDialogProof(info) ? { ok: true } : { ok: false, code: 'video-unsupported' };
    }
    if (info.imageMode === true && info.fileMode !== true) {
      return { ok: false, code: 'file-unsupported' };
    }
    return { ok: true };
  }

  // An editor chip is reliable evidence for video only when it is a real video
  // node with a video class; a generic file card is not.
  function attachmentEditorAllowed(probe, type) {
    if (type !== 'video') return { ok: true };
    const classes = probe && Array.isArray(probe.classes) ? probe.classes.join(' ') : '';
    if (probe && probe.videos > 0 && /video/i.test(classes)) return { ok: true };
    return { ok: false, code: 'video-unsupported' };
  }

  // Linux QQ opens a native GTK chooser from the chat function bar; there is
  // no <input type=file> to drive. The button was verified on the real client:
  // one visible #id-func-bar-folder with aria-label 文件, and a DOM click opens
  // the chooser.
  async function clickFilePicker(contents) {
    try {
      const result = await contents.executeJavaScript(`(() => {
        const buttons = [...document.querySelectorAll(
          '.chat-func-bar #id-func-bar-folder[aria-label="文件"]',
        )].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (buttons.length !== 1) {
          return { ok: false, code: 'file-picker-ambiguous', count: buttons.length };
        }
        buttons[0].click();
        return { ok: true };
      })()`);
      if (result && result.ok) return { ok: true };
      return {
        ok: false,
        code: (result && result.code) || 'file-picker-missing',
        count: result && result.count,
      };
    } catch {
      return { ok: false, code: 'file-picker-missing' };
    }
  }

  // Capture exactly one native chooser call for this window while the button
  // click runs, and answer it with the already validated snapshot. The call is
  // served only when the initiating window is this one and the chooser accepts
  // one file of this type; every other call is handed to the real dialog
  // untouched. All branches, including a timeout, restore the functions.
  async function withFileDialogCapture(contents, step, timeoutMs, task) {
    const diag = {
      args: 'none', window: false, openFile: false, multi: false,
      filter: false, served: false, restored: false,
    };
    const host = typeof electron === 'undefined' ? null : electron;
    const dialogApi = host && host.dialog;
    const hasAsync = Boolean(dialogApi && typeof dialogApi.showOpenDialog === 'function');
    const hasSync = Boolean(dialogApi && typeof dialogApi.showOpenDialogSync === 'function');
    if (!hasAsync && !hasSync) return { ok: false, code: 'file-picker-unavailable', diag };
    const original = {
      async: hasAsync ? dialogApi.showOpenDialog : null,
      sync: hasSync ? dialogApi.showOpenDialogSync : null,
    };
    let served = false;
    let settle = () => {};
    let expire = () => {};
    const captured = new Promise((resolve) => { settle = resolve; });
    const expired = new Promise((resolve) => { expire = resolve; });
    const targetId = Number(contents && contents.id);
    const sameWindow = (win) => {
      try {
        if (!win || !win.webContents) return false;
        if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false;
        return Number(win.webContents.id) === targetId;
      } catch {
        return false;
      }
    };
    const focusedMatch = () => {
      try {
        const win = host.BrowserWindow && host.BrowserWindow.getFocusedWindow
          ? host.BrowserWindow.getFocusedWindow() : null;
        return sameWindow(win);
      } catch {
        return false;
      }
    };
    const split = (args) => {
      const list = Array.from(args || []);
      const first = list[0];
      if (first && typeof first === 'object' && first.webContents) {
        return { win: first, options: list[1] || {}, shape: 'window+options' };
      }
      return { win: null, options: first || {}, shape: 'options' };
    };
    const acceptable = (args) => {
      const { win, options, shape } = split(args);
      const props = Array.isArray(options.properties) && options.properties.length
        ? options.properties : ['openFile'];
      const windowMatch = win ? sameWindow(win) : focusedMatch();
      const openFile = props.includes('openFile') && !props.includes('openDirectory');
      const multi = props.includes('multiSelections');
      const ext = path.extname(String(step.name || '')).slice(1).toLowerCase();
      const filters = Array.isArray(options.filters) ? options.filters : [];
      const filterMatch = filters.length === 0 || filters.some((filter) => {
        const list = filter && Array.isArray(filter.extensions) ? filter.extensions : [];
        return list.some((value) => {
          const item = String(value || '').toLowerCase().replace(/^\*?\./, '');
          return item === ext || item === '*';
        });
      });
      // The snapshot must still be the same regular file.
      let fileOk = false;
      try {
        const stat = fs.statSync(step.path);
        fileOk = stat.isFile() && stat.size === step.size;
      } catch {
        fileOk = false;
      }
      diag.args = shape;
      diag.window = windowMatch;
      diag.openFile = openFile;
      diag.multi = multi;
      diag.filter = filterMatch;
      // Diagnosis only: shape and booleans, never a path, name or extension.
      log('debug', 'native file dialog', `shape=${shape}`, `window=${windowMatch}`,
          `openFile=${openFile}`, `multi=${multi}`, `filter=${filterMatch}`);
      // A multi-select chooser still gets exactly one validated file: allowing
      // more would be a choice we cannot verify.
      return windowMatch && openFile && filterMatch && fileOk;
    };
    const answer = (args, sync) => {
      if (served || !acceptable(args)) return null;
      served = true;
      diag.served = true;
      settle({ ok: true });
      return sync ? [step.path] : { canceled: false, filePaths: [step.path] };
    };
    const wrappedAsync = hasAsync
      ? function (...args) {
        const value = answer(args, false);
        if (value) return Promise.resolve(value);
        return original.async.apply(this, args);
      }
      : null;
    const wrappedSync = hasSync
      ? function (...args) {
        const value = answer(args, true);
        if (value) return value;
        return original.sync.apply(this, args);
      }
      : null;
    try {
      if (wrappedAsync) dialogApi.showOpenDialog = wrappedAsync;
      if (wrappedSync) dialogApi.showOpenDialogSync = wrappedSync;
    } catch {
      // A partial install must not survive the failure.
      if (wrappedAsync && dialogApi.showOpenDialog === wrappedAsync) {
        dialogApi.showOpenDialog = original.async;
      }
      if (wrappedSync && dialogApi.showOpenDialogSync === wrappedSync) {
        dialogApi.showOpenDialogSync = original.sync;
      }
      return { ok: false, code: 'file-picker-unavailable', diag };
    }
    const waitMs = Math.max(100, Number(timeoutMs) || 15000);
    // Kept referenced: this timer is the bound that restores the dialog
    // functions when the click never produces a chooser call.
    const timer = setTimeout(() => {
      expire({ ok: false, code: 'file-picker-timeout' });
      settle({ ok: false, code: 'file-picker-timeout' });
    }, waitMs);
    try {
      const clicked = await Promise.race([Promise.resolve().then(task), expired]);
      if (!clicked || !clicked.ok) {
        return { ok: false, code: (clicked && clicked.code) || 'file-picker-missing', diag };
      }
      const result = await captured;
      return result.ok ? { ok: true, diag } : { ok: false, code: result.code, diag };
    } finally {
      clearTimeout(timer);
      // Only undo our own wrappers: another owner may have replaced them.
      if (wrappedAsync && dialogApi.showOpenDialog === wrappedAsync) {
        dialogApi.showOpenDialog = original.async;
      }
      if (wrappedSync && dialogApi.showOpenDialogSync === wrappedSync) {
        dialogApi.showOpenDialogSync = original.sync;
      }
      diag.restored = (!wrappedAsync || dialogApi.showOpenDialog === original.async)
        && (!wrappedSync || dialogApi.showOpenDialogSync === original.sync);
    }
  }

  // Image file: use the client's chooser, then accept only its file-mode send
  // dialog. An editor chip would be the image path, and an image-mode dialog is
  // refused; neither is ever submitted and there is no clipboard fallback.
  async function insertImageAsFile(contents, step, timeoutMs) {
    const diag = {
      type: step.type, via: 'file-picker', attempts: ['file-picker'],
      roots: 0, named: 0, namedRoots: 0, images: 0, strayImages: 0,
      videos: 0, dialogs: 0, strayText: false, classes: [], capture: null,
    };
    if (!(await resetComposer(contents))) return { ok: false, code: 'composer-empty', diag };
    // The chooser attaches to an empty draft: anything composed would ride
    // along, so it is checked again right before the click.
    if (!(await waitComposerEmpty(contents, 2000))) return { ok: false, code: 'composer-empty', diag };
    let captured;
    try {
      captured = await withFileDialogCapture(contents, step, timeoutMs, () => clickFilePicker(contents));
    } catch {
      captured = { ok: false, code: 'file-picker-failed', diag: null };
    }
    diag.capture = captured.diag || null;
    if (!captured.ok) {
      log('debug', 'file picker capture failed', `code=${captured.code}`);
      return { ok: false, code: captured.code, diag };
    }
    const { probe, verdict } = await waitAttachmentState(contents, step.name, step.path, step.type, 10000);
    if (probe) {
      diag.roots = probe.roots || 0;
      diag.named = probe.named || 0;
      diag.namedRoots = probe.namedRoots || 0;
      diag.images = probe.images || 0;
      diag.strayImages = probe.strayImages || 0;
      diag.videos = probe.videos || 0;
      diag.dialogs = (probe.dialogs || []).length;
      diag.strayText = Boolean(probe.strayText);
      diag.classes = probe.classes || [];
    }
    // Safe stage summary: state, counts and mode booleans, never the name.
    const first = (probe && probe.dialogs && probe.dialogs[0]) || null;
    log('debug', 'file picker dialog', `state=${verdict.state}`, `dialogs=${diag.dialogs}`,
        `fileMode=${Boolean(first && first.fileMode)}`,
        `named=${Boolean(first && first.named)}`,
        `sends=${first && Number.isFinite(first.sends) ? first.sends : 0}`);
    if (verdict.state !== 'dialog') {
      await dismissAttachmentDialog(contents);
      await resetComposer(contents);
      return {
        ok: false,
        code: verdict.state === 'dialog-ambiguous'
          ? 'attachment-dialog-ambiguous' : 'attachment-insert-failed',
        diag,
      };
    }
    const dialog = first;
    const allowed = attachmentDialogAllowed(dialog, step.type);
    if (!allowed.ok || !dialog || dialog.fileMode !== true) {
      await dismissAttachmentDialog(contents);
      await resetComposer(contents);
      return { ok: false, code: allowed.ok ? 'file-unsupported' : allowed.code, diag };
    }
    if (!(await waitComposerEmpty(contents, 2000))) {
      await dismissAttachmentDialog(contents);
      return { ok: false, code: 'composer-empty', diag };
    }
    return { ok: true, via: 'file-picker', target: 'dialog', diag };
  }

  // One clipboard URI paste, never a second insertion. Once the paste has
  // been dispatched, a missing confirmation means the client may still be
  // processing it: the only safe move is to stop, clear a possible draft and
  // report it as uncertain.
  async function insertAttachment(contents, step, timeoutMs) {
    // A common image pasted as a file becomes an image element, so it takes
    // the client's file chooser instead. No clipboard, no fallback.
    if (imageFileStep(step)) return insertImageAsFile(contents, step, timeoutMs);
    const diag = {
      type: step.type,
      attempts: [], roots: 0, named: 0, namedRoots: 0, images: 0, strayImages: 0,
      videos: 0, dialogs: 0, strayText: false, classes: [],
    };
    if (!(await resetComposer(contents))) return { ok: false, code: 'composer-empty', diag };
    const focused = await focusComposer(contents, timeoutMs);
    if (!focused.ok) return { ok: false, code: focused.code, diag };
    diag.attempts.push('uri-list');
    const attempt = await pasteUriList(contents, step.path);
    if (!attempt.ok) return { ok: false, code: attempt.code, diag };
    const { probe, verdict } = await waitAttachmentState(contents, step.name, step.path, step.type, 8000);
    if (probe) {
      diag.roots = probe.roots || 0;
      diag.named = probe.named || 0;
      diag.namedRoots = probe.namedRoots || 0;
      diag.images = probe.images || 0;
      diag.strayImages = probe.strayImages || 0;
      diag.videos = probe.videos || 0;
      diag.dialogs = (probe.dialogs || []).length;
      diag.strayText = Boolean(probe.strayText);
      diag.classes = probe.classes || [];
    }
    if (verdict.state === 'dialog') {
      const dialog = (probe && probe.dialogs && probe.dialogs[0]) || null;
      const allowed = attachmentDialogAllowed(dialog, step.type);
      if (!allowed.ok) {
        await dismissAttachmentDialog(contents);
        return { ok: false, code: allowed.code, diag };
      }
      return { ok: true, via: 'uri-list', target: 'dialog', diag };
    }
    if (verdict.state === 'editor') {
      const allowed = attachmentEditorAllowed(probe, step.type);
      if (!allowed.ok) {
        await resetComposer(contents);
        return { ok: false, code: allowed.code, diag };
      }
      return { ok: true, via: 'uri-list', target: 'editor', diag };
    }
    if (verdict.state === 'dialog-ambiguous') {
      await dismissAttachmentDialog(contents);
      return { ok: false, code: 'attachment-dialog-ambiguous', diag };
    }
    if (verdict.state === 'mixed') {
      await resetComposer(contents);
      return { ok: false, code: 'attachment-mixed-content', diag };
    }
    await resetComposer(contents);
    return {
      ok: false,
      code: verdict.state === 'text' ? 'attachment-insert-failed' : 'attachment-insert-uncertain',
      diag,
      uncertain: true,
    };
  }

  async function dismissAttachmentDialog(contents) {
    try {
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    } catch {
      /* window may be gone */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  // Click the send button of the one dialog that carries the exact name.
  // Answers a code, never the dialog's text.
  async function clickDialogSend(contents, name) {
    try {
      return await contents.executeJavaScript(`(() => {
        ${ATTACHMENT_DIALOG_HELPERS}
        const name = ${JSON.stringify(String(name || ''))};
        const infos = findDialogs().map((el) => ({ el, info: dialogInfo(el, name) }));
        // Re-verify right before clicking: exactly one logical dialog, and the
        // target name must match as a whole token, not as a substring.
        if (infos.length !== 1 || !infos[0].info.named) {
          return { ok: false, code: 'attachment-dialog-ambiguous' };
        }
        const buttons = findButtons(infos[0].el).filter(isSend);
        if (buttons.length !== 1) return { ok: false, code: 'attachment-dialog-ambiguous' };
        const el = buttons[0];
        const r = el.getBoundingClientRect();
        const base = {
          bubbles: true, cancelable: true, composed: true,
          clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2),
          button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true,
        };
        el.dispatchEvent(new PointerEvent('pointerdown', base));
        el.dispatchEvent(new MouseEvent('mousedown', base));
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
        return { ok: true };
      })()`);
    } catch {
      return { ok: false, code: 'attachment-dialog-ambiguous' };
    }
  }

  async function waitDialogGone(contents, name, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      const probe = await attachmentProbe(contents, name, '');
      if (!probe || (probe.dialogs || []).length === 0) return true;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }

  // The send dialog belongs to the chat opened before the native picker. Read
  // the open session again right before the one submit click: a chat switch
  // while the chooser was up would deliver the file to the wrong peer.
  async function chatStillOpen(contents, chat, group) {
    try {
      const state = await chatOpenState(contents, group);
      if (!state || !(Number(state.width) > 0)) return false;
      const contact = String(state.contact || '').trim();
      if (contact) return contact === chat;
      // No title on screen means the session cannot be confirmed: refuse.
      const header = String(state.header || '').trim();
      return Boolean(header) && header.includes(chat);
    } catch {
      return false;
    }
  }

  // One attachment per message. Same contract as sendMessageViaUi: a plain
  // result object, a `boundary` once the commit gesture was attempted, and
  // `uncertain` when the outcome after that gesture is unknown (never retried
  // from here).
  async function sendAttachmentViaUi(spec) {
    const chat = String((spec && spec.chat) || '');
    const kindValue = spec && spec.kind;
    const kind = (kindValue === 'group' || Number(kindValue) === 2) ? 'group' : 'private';
    const cost = 'ui-attachment';
    const fail = (code, extra) => ({ ok: false, code, chat, len: 0, media: 0, cost, ...(extra || {}) });
    if (!chat) return fail('chat-not-found', { detail: 'chat name required' });
    const validated = await validateAttachmentSteps(spec && spec.steps);
    if (!validated.ok) {
      const code = validated.code === 'file-unsupported' ? 'file-unsupported' : 'attachment-invalid';
      return fail(code, { detail: validated.code });
    }
    const step = validated.step;

    const uiConfig = config.bot && config.bot.ui ? config.bot.ui : {};
    const queueTimeoutMs = Number((spec && spec.queueTimeoutMs) || uiConfig.queueTimeoutMs) || 0;
    const boundsOverride = spec && Array.isArray(spec.bounds) ? spec.bounds : null;
    const composerTimeoutMs = Number((spec && spec.composerTimeoutMs) || uiConfig.composerTimeoutMs)
      || 15000;
    let boundary;

    const result = await withUiSendLock(queueTimeoutMs, async () => {
      // Pace first: a rate-limited call must not open a chat or touch the
      // composer. A failure below refunds the token.
      const ticket = botRate.take(kind);
      if (!ticket.ok) return fail('rate-limited', { waitMs: ticket.waitMs });
      let refund = true;
      // The boundary is the last moment before the commit gesture: after it
      // the outcome is unknown and must not be retried.
      const mark = () => {
        if (config.mode !== 'bot') return;
        boundary = { seq: botEventSeq, at: Date.now() };
        refund = false;
      };
      try {
        const contents = await mainUiContents();
        if (!contents) return fail('no-window', { detail: 'no #/main window yet' });
        // Same layout requirements as a rich send: the window has to be on
        // screen, in front, and free of client modals.
        try {
          const win = electron.BrowserWindow.fromWebContents(contents);
          if (win && !win.isDestroyed()) {
            const bounds = boundsOverride
              || ((uiConfig.bounds || (config.test && config.test.windowBounds)) || null);
            if (Array.isArray(bounds) && bounds.length >= 4) {
              win.setBounds({
                x: Number(bounds[0]),
                y: Number(bounds[1]),
                width: Number(bounds[2]),
                height: Number(bounds[3]),
              });
            }
            win.show();
            win.focus();
            win.moveTop();
            try {
              win.setAlwaysOnTop(true);
              win.setAlwaysOnTop(false);
            } catch {
              /* platform without always-on-top */
            }
          }
        } catch {
          /* window raise is best effort */
        }
        await dismissClientDialogs(contents);
        const lookupMs = Number(uiConfig.chatLookupMs) || 8000;
        const missTtlMs = Number(uiConfig.chatMissTtlMs) || 60000;
        const missKey = chat.toLowerCase();
        const missUntil = chatMissUntil.get(missKey);
        if (missUntil && missUntil > Date.now()) {
          return fail('chat-not-found', {
            detail: `cached miss for ${Math.ceil((missUntil - Date.now()) / 1000)}s (lookup is expensive)`,
          });
        }
        const opened = await openChatByName(contents, chat, lookupMs, kind === 'group');
        if (!opened.ok) {
          if (opened.code === 'chat-not-found' || opened.code === 'chat-click-ineffective') {
            chatMissUntil.set(missKey, Date.now() + missTtlMs);
          }
          return fail(opened.code, { detail: opened.detail });
        }
        chatMissUntil.delete(missKey);
        await new Promise((resolve) => setTimeout(resolve, 900));
        const inserted = await insertAttachment(contents, step, composerTimeoutMs);
        if (!inserted.ok) {
          await resetComposer(contents);
          return fail(inserted.code, {
            diag: inserted.diag,
            ...(inserted.uncertain ? { uncertain: true } : {}),
          });
        }
        if (inserted.target === 'dialog') {
          // The chooser path re-reads the session before the click; a mismatch
          // closes the dialog and returns without a submit or a boundary.
          if (inserted.via === 'file-picker'
              && !(await chatStillOpen(contents, chat, kind === 'group'))) {
            await dismissAttachmentDialog(contents);
            return fail('chat-not-found', { detail: 'session changed before submit', diag: inserted.diag });
          }
          mark();
          const clicked = await clickDialogSend(contents, step.name);
          if (!clicked.ok) {
            await dismissAttachmentDialog(contents);
            return fail(clicked.code || 'attachment-dialog-ambiguous', { diag: inserted.diag });
          }
          const gone = await waitDialogGone(contents, step.name, 10000);
          const empty = await waitComposerEmpty(contents, 3000);
          if (!gone || !empty) {
            return fail('composer-empty', { detail: 'submit unconfirmed', diag: inserted.diag });
          }
          refund = false;
          log('info', 'send-attachment', 'submitted', `type=${step.type}`, `size=${step.size}`,
              `via=${inserted.via}`, 'submit=dialog', `wid=${contents.id}`);
          return {
            ok: true,
            code: 'ok',
            chat,
            attachment: { type: step.type, name: step.name, size: step.size },
            len: 0,
            ats: 0,
            media: 1,
            cost,
            windowId: contents.id,
            submit: 'dialog',
            via: inserted.via,
          };
        }
        const useDom = await contents.executeJavaScript(
          `Boolean((${EDITOR_ROOT_JS})?.classList.contains('ProseMirror'))`,
        ).catch(() => false);
        const submit = useDom ? 'enter-dom' : 'enter';
        mark();
        if (useDom) await domPressEnter(contents);
        else pressKey(contents, 'Return', '\r');
        const emptied = await waitComposerEmpty(contents, 10000);
        if (!emptied) {
          return fail('composer-empty', { detail: 'submit unconfirmed', diag: inserted.diag });
        }
        refund = false;
        log('info', 'send-attachment', 'submitted', `type=${step.type}`, `size=${step.size}`,
            `via=${inserted.via}`, `submit=${submit}`, `wid=${contents.id}`);
        return {
          ok: true,
          code: 'ok',
          chat,
          attachment: { type: step.type, name: step.name, size: step.size },
          len: 0,
          ats: 0,
          media: 1,
          cost,
          windowId: contents.id,
          submit,
          via: inserted.via,
        };
      } finally {
        if (refund) botRate.refund(kind);
      }
    });
    if (boundary) {
      result.boundary = boundary;
      if (!result.ok) result.uncertain = true;
    }
    return result;
  }

  // Test-only: dump the message container structure so selectors are based on
  // the real DOM instead of guesses.
  async function maybeDumpDom(contents) {
    if (!(config.test && config.test.dumpDom)) return;
    try {
      const win = electron.BrowserWindow.fromWebContents(contents);
      if (win) {
        win.show();
        win.focus();
      }
    } catch {
      /* headless */
    }
    await new Promise((resolve) => setTimeout(resolve, 9000));
    if (contents.isDestroyed()) return;
    try {
      const dump = await contents.executeJavaScript(`(() => {
        const area = document.querySelector('.chat-msg-area')
          || document.querySelector('.ml-list')
          || document.querySelector('[class*="chat-msg"]');
        if (!area) return { error: 'no-area' };
        const classes = [...new Set([...area.querySelectorAll('*')]
          .map((el) => String(el.className || ''))
          .filter((name) => /msg|bubble|item|row|container|time/i.test(name)))]
          .slice(0, 120);
        const sample = [...area.querySelectorAll('*')]
          .filter((el) => /bubble|msg-item|message-container|ml-item/i.test(String(el.className || '')))
          .slice(0, 5)
          .map((el) => ({
            cls: String(el.className || '').slice(0, 80),
            attrs: [...el.attributes].map((a) => a.name + '=' + String(a.value).slice(0, 30)),
          }));
        return {
          classes,
          sample,
          count: area.querySelectorAll('*').length,
          vlist: document.querySelectorAll('.chat-msg-area__vlist > *').length,
          frames: [...document.querySelectorAll('iframe, webview')]
            .map((el) => el.tagName + ':' + (el.src || '')),
          bodyLen: document.body.innerHTML.length,
        };
      })()`);
      const frameUrls = [];
      try {
        const walk = (frame) => {
          frameUrls.push(frame.url);
          for (const child of frame.frames) walk(child);
        };
        walk(contents.mainFrame);
      } catch {
        /* older Electron */
      }
      log('info', 'dom dump', JSON.stringify(dump), 'frames=' + JSON.stringify(frameUrls));
    } catch (error) {
      log('warn', 'dom dump failed:', error && error.message);
    }
  }


  // Test-only: a one-file command channel into the live renderer. Point
  // test.uiCmdFile at a file; whenever its mtime changes its contents are
  // evaluated in the main window and the value is written next to it as
  // `<file>.result`. This is how selectors are discovered against a running
  // client instead of guessing them between restarts.
  const uiCmdBound = new Set();
  function watchUiCommands(contents) {
    const file = config.test && config.test.uiCmdFile;
    if (!file || uiCmdBound.has(contents.id)) return;
    uiCmdBound.add(contents.id);
    let last = 0;
    const timer = setInterval(() => {
      try {
        if (contents.isDestroyed()) {
          clearInterval(timer);
          return;
        }
        const stat = fs.statSync(file);
        if (!stat.mtimeMs || stat.mtimeMs === last) return;
        last = stat.mtimeMs;
        const source = fs.readFileSync(file, 'utf8');
        contents
          .executeJavaScript(source)
          .then((value) => {
            fs.writeFileSync(`${file}.${contents.id}.result`, `${JSON.stringify({ at: new Date().toISOString(), value }, null, 2)}\n`);
          })
          .catch((error) => {
            fs.writeFileSync(`${file}.${contents.id}.result`, `${JSON.stringify({ at: new Date().toISOString(), error: String(error && error.message) }, null, 2)}\n`);
          });
      } catch {
        /* no command file yet */
      }
    }, 800);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  // Test-only: put the main window at a known place on screen. The desktop
  // profile remembers its last position, and a window parked off-screen leaves
  // the composer laid out at 0x0, which looks exactly like the headless
  // editor-zero-size failure.
  async function maybePlaceWindow(contents) {
    const bounds = config.test && config.test.windowBounds;
    if (!Array.isArray(bounds) || bounds.length < 4) return;
    try {
      const win = electron.BrowserWindow.fromWebContents(contents);
      if (!win || win.isDestroyed()) return;
      win.setBounds({
        x: Number(bounds[0]),
        y: Number(bounds[1]),
        width: Number(bounds[2]),
        height: Number(bounds[3]),
      });
      win.show();
      win.focus();
      await new Promise((resolve) => setTimeout(resolve, 500));
      log('info', 'window placed', JSON.stringify(win.getBounds()), `visible=${win.isVisible()}`);
    } catch (error) {
      log('warn', 'window place failed:', error && error.message);
    }
  }

  // Test-only: replay a list of viewport clicks ([[x, y], ...]) so a state that
  // only appears after a real click — a tab, a folder, a chat row — can be
  // reached and then dumped. Real input events, not element.click().
  async function maybeUiClick(contents) {
    const points = config.test && Array.isArray(config.test.uiClick) ? config.test.uiClick : [];
    if (!points.length) return;
    await new Promise((resolve) => setTimeout(resolve, 8000));
    for (const point of points) {
      if (contents.isDestroyed()) return;
      if (typeof point === 'string' && point) {
        // DOM click by label or selector: tabs and list rows are ordinary
        // React handlers, and this makes walking the UI deterministic. The
        // composer still needs a real input event (see maybeSendSelf).
        let result = null;
        for (let attempt = 0; attempt < 15 && !(result && result.ok); attempt += 1) {
        try {
          result = await contents.executeJavaScript(`(() => {
            const want = ${JSON.stringify(point)};
            const bySelector = want.startsWith('#') || want.startsWith('.')
              ? document.querySelector(want)
              : null;
            const el = bySelector || [...document.querySelectorAll('*')]
              .filter((node) => {
                const text = String(node.innerText || '').replace(/\s+/g, ' ').trim();
                const title = String(node.getAttribute('title') || '');
                if (title === want) return true;
                if (text === want) return true;
                // A label inside a row: match the smallest element that
                // carries it, then let the click bubble to the row handler.
                return text.includes(want) && text.length <= want.length + 12;
              })
              .sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height
                - b.getBoundingClientRect().width * b.getBoundingClientRect().height)[0];
            if (!el) {
              return {
                ok: false,
                nav: [...document.querySelectorAll('.nav-item')]
                  .map((node) => String(node.getAttribute('title') || node.innerText || '').trim())
                  .slice(0, 8),
              };
            }
            el.click();
            return { ok: true, cls: String(el.className || '').slice(0, 50), text: String(el.innerText || '').trim().slice(0, 20) };
          })()`);
        } catch (error) {
          log('warn', 'ui dom click failed:', error && error.message);
        }
        if (!result || !result.ok) await new Promise((resolve) => setTimeout(resolve, 700));
        }
        log('info', 'ui dom click', point, JSON.stringify(result));
        await new Promise((resolve) => setTimeout(resolve, 2000));
        continue;
      }
      if (!Array.isArray(point) || point.length < 2) continue;
      const x = Number(point[0]);
      const y = Number(point[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      try {
        contents.focus();
      } catch {
        /* window may be unfocused */
      }
      contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      let hash = '';
      try {
        hash = String(await contents.executeJavaScript('String(location.hash || "")'));
      } catch {
        /* renderer may be busy */
      }
      log('info', 'ui click', `${x},${y}`, `hash=${hash}`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  // Test-only: map the window the way a user sees it — route, nav rail,
  // session list, search box and composer — so T2.1 target selection is based
  // on the real DOM instead of guessed selectors. One line of JSON in the log.
  async function maybeDumpUi(contents) {
    if (!(config.test && config.test.dumpUi)) return;
    try {
      const win = electron.BrowserWindow.fromWebContents(contents);
      if (win) {
        win.show();
        win.focus();
      }
    } catch {
      /* headless */
    }
    await new Promise((resolve) => setTimeout(resolve, 15000));
    if (contents.isDestroyed()) return;
    try {
      const dump = await contents.executeJavaScript(`(() => {
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
        };
        const brief = (el) => ({
          cls: String(el.className || '').slice(0, 70),
          text: String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 24),
          rect: rect(el),
        });
        const navItems = [...document.querySelectorAll('.nav-item, .tab-item, .sidebar__nav > *')]
          .map((el) => Object.assign({ tag: el.tagName, title: String(el.getAttribute('title') || el.getAttribute('aria-label') || '').slice(0, 20) }, brief(el)))
          .slice(0, 12);
        const left = [...document.querySelectorAll('*')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.left < 70 && r.width >= 18 && r.height >= 18 && r.top < innerHeight - 20;
          })
          .map((el) => Object.assign(
            { tag: el.tagName, title: String(el.getAttribute('title') || el.getAttribute('aria-label') || '').slice(0, 20) },
            brief(el),
          ))
          .slice(0, 24);
        return {
          href: location.href,
          hash: location.hash,
          navItems,
          leftRail: left,
          title: document.title,
          bodyLen: document.body.innerHTML.length,
          dpr: window.devicePixelRatio,
          viewport: [window.innerWidth, window.innerHeight],
          inputs: [...document.querySelectorAll('input, textarea')].slice(0, 8).map((el) => Object.assign(
            { ph: el.placeholder || '', type: el.type || '', val: String(el.value || '').slice(0, 16) },
            brief(el),
          )),
          edits: [...document.querySelectorAll('[contenteditable="true"], .ck-content, .ck-editor__editable')]
            .slice(0, 4).map(brief),
          sessions: [...document.querySelectorAll(
            '[class*="recent-contact"], [class*="session-item"], [class*="chat-item"]',
          )].slice(0, 12).map(brief),
          contacts: [...document.querySelectorAll('[class*="contact-item"], [class*="list-item"]')]
            .slice(0, 12).map(brief),
          rail: [...document.querySelectorAll('[class*="nav"] *, [class*="tab"] *, [class*="sidebar"] > *')]
            .filter((el) => String(el.innerText || '').trim().length > 0
              && String(el.innerText || '').trim().length < 8)
            .slice(0, 14).map(brief),
          anchors: [...document.querySelectorAll('a[href]')].slice(0, 10)
            .map((el) => String(el.getAttribute('href') || '').slice(0, 60)),
          // Leaf text nodes: a readable outline of whatever panel is open.
          textNodes: [...document.querySelectorAll('div, span, li, button, a')]
            .filter((el) => {
              const text = String(el.innerText || '').trim();
              if (!text || text.length > 24) return false;
              if (el.querySelector('div, span, li, button, a')) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            .slice(0, 40)
            .map((el) => ({
              cls: String(el.className || '').slice(0, 36),
              text: String(el.innerText || '').trim().slice(0, 24),
              rect: rect(el),
            })),
        };
      })()`);
      // Log lines are truncated by the logger, so the full map goes to a
      // file next to the capture; the log keeps a one-line summary.
      const file = path.join(paths.root, `ui-dump-${contents.id}.json`);
      try {
        fs.writeFileSync(file, `${JSON.stringify(dump, null, 2)}\n`);
      } catch (error) {
        log('warn', 'ui dump write failed:', error && error.message);
      }
      const summary = {
        hash: dump.hash,
        inputs: dump.inputs.length,
        sessions: dump.sessions.length,
        contacts: dump.contacts.length,
        edits: dump.edits.map((el) => el.rect),
      };
      log('info', 'ui dump', JSON.stringify(summary), `file=${file}`);
    } catch (error) {
      log('warn', 'ui dump failed:', error && error.message);
    }
  }

  // Test-only: mark the first rendered message as recalled to verify the
  // renderer styling without waiting for a real revoke.
  async function maybeMarkFirst(contents) {
    if (!(config.test && config.test.markFirst)) return;
    await new Promise((resolve) => setTimeout(resolve, 8000));
    if (contents.isDestroyed()) return;
    try {
      const forcedId = (() => {
        try {
          return electron.app.commandLine.getSwitchValue('oicq-test-mark-id') || '';
        } catch {
          return '';
        }
      })();
      const msgId = forcedId || await contents.executeJavaScript(
        "(() => { const rows = [...document.querySelectorAll('.ml-item[id]')];"
        + " const el = rows.find((row) => row.querySelector('.mix-message__container--pic')) || rows[0];"
        + " return el ? el.id : ''; })()",
      );
      if (!msgId) {
        log('warn', 'mark self-test: no message row found');
        return;
      }
      push({ kind: 'plugin', id: 'builtin:anti-recall-pro', payload: { type: 'recalled', msgId } });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const state = await contents.executeJavaScript(`(() => {
        const rows = [...document.querySelectorAll('.ml-item[id]')];
        const imageRows = rows.filter((row) => row.querySelector('[class*="image"], img, canvas')).map((row) => ({
          id: row.id,
          cls: String(row.className || ''),
          all: [...row.querySelectorAll('*')]
            .map((el) => el.tagName + '.' + String(el.className || ''))
            .slice(0, 14),
        }));
        const tail = rows.slice(-8).map((row) => ({
          id: row.id,
          text: String(row.innerText || '').replace(/\s+/g, ' ').slice(0, 30),
          cls: String(row.className || ''),
          kids: [...row.querySelectorAll('*')]
            .map((el) => String(el.className || ''))
            .filter((name) => /image|pic|msg-content|message-content|bubble/i.test(name))
            .slice(0, 6),
          marked: Boolean(row.querySelector('.oq-recalled-bubble')),
        }));
        const picRows = [...document.querySelectorAll('.ml-item')]
          .filter((row) => row.querySelector('.mix-message__container--pic'))
          .slice(0, 6)
          .map((row) => {
            const img = row.querySelector('img');
            return {
              id: row.id,
              hasImg: Boolean(img),
              src: img ? String(img.src || '').slice(0, 90) : '',
              w: img ? img.naturalWidth : 0,
              badge: Boolean(row.querySelector('.oq-recall-badge')),
            };
          });
        const target = document.getElementById(${JSON.stringify(msgId)});
        const bubble = target && target.querySelector('.msg-content-container');
        const after = bubble ? getComputedStyle(bubble, '::after').content : '';
        return {
          picRows,
          imageRows,
          tail,
          after,
          bubble: bubble ? String(bubble.className || '').slice(0, 60) : '',
          dim: document.querySelectorAll('.oq-recalled-bubble').length,
          tag: document.querySelectorAll('.oq-recalled-inline').length,
          imageRows,
        };
      })()`);
      try {
        const image = await contents.capturePage();
        fs.writeFileSync('/tmp/oicq-mark.png', image.toPNG());
      } catch (error) {
        log('debug', 'mark self-test capture failed:', error && error.message);
      }
      try {
        const pageResult = await contents.executeJavaScript(
          `window.__oqTestOpen ? window.__oqTestOpen(${JSON.stringify(msgId)}) : 'no-hook'`,
        );
        log('info', 'page invoke test', msgId, JSON.stringify(pageResult));
      } catch (error) {
        log('warn', 'page invoke test failed:', error && error.message);
      }
      try {
        const clicked = await contents.executeJavaScript(`(() => {
          let row = document.getElementById(${JSON.stringify(msgId)});
          if (!row) {
            row = [...document.querySelectorAll('.ml-item')]
              .find((item) => item.querySelector('.mix-message__container--pic'));
          }
          if (!row) return 'no-row';
          const target = row.querySelector('.image, .pic-element')
            || row.querySelector('img') || row.querySelector('.message-content');
          if (!target) return 'no-target';
          target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return 'id:' + row.id + ' dispatched:' + (window.__oqClicks || 0);
        })()`);
        log('info', 'click self-test', msgId, clicked);
      } catch (error) {
        log('debug', 'click self-test failed:', error && error.message);
      }
      try {
        const opened = await invoke({
          type: 'command:run', id: 'anti-recall.open', payload: { msgId },
        });
        log('info', 'open self-test', msgId, JSON.stringify(opened));
      } catch (error) {
        log('debug', 'open self-test failed:', error && error.message);
      }
      log('info', 'mark self-test', msgId, JSON.stringify(state));
    } catch (error) {
      log('warn', 'mark self-test failed:', error && error.message);
    }
  }

  function wireRenderer() {
    if (!electron || !electron.app) return;
    if (config.mode === 'bot') {
      log('info', 'bot mode: renderer UI disabled');
      // No UI is injected, but every down frame still has to reach the bridge:
      // the data plane (store/identity) and the socket both read from it.
      try {
        if (kernelBridge) {
          for (const window of electron.BrowserWindow.getAllWindows()) {
            if (window && window.webContents) kernelBridge.wrapContents(window.webContents);
          }
          electron.app.on('web-contents-created', (_event, contents) => {
            try {
              kernelBridge.wrapContents(contents);
            } catch (error) {
              log('warn', 'bot mode frame tap:', error && error.message);
            }
          });
          log('info', 'bot mode: frame tap on');
        }
      } catch (error) {
        log('warn', 'bot mode frame tap failed:', error && error.message);
      }
      return;
    }
    if (config.ui && config.ui.enabled === false) {
      log('info', 'ui.enabled=false: renderer UI disabled for this run');
      return;
    }
    if (process.env.OICQ_NO_UI === '1') {
      log('info', 'OICQ_NO_UI=1: renderer UI disabled for this run');
      return;
    }
    startBridge();
    try {
      protocol = require(path.join(__dirname, 'protocol.js'));
    } catch (error) {
      log('warn', 'protocol.js missing; renderer actions unavailable:', error && error.message);
    }

    // Window lifecycle: QQNT's own handlers call app.quit() from window events,
    // so the event name (and which window) is the missing half of every
    // "back to the login screen" report.
    electron.app.on('browser-window-created', (_event, window) => {
      try {
        log('debug', `window created id=${window.id}`);
        const originalEmit = window.emit.bind(window);
        window.emit = function emitWithLog(name, ...args) {
          try {
            if (WINDOW_EVENTS.has(name)) log('debug', `window ${window.id} event ${name}`);
          } catch {
            /* window already gone */
          }
          return originalEmit(name, ...args);
        };
      } catch (error) {
        log('warn', 'cannot instrument window:', error && error.message);
      }
    });

    electron.app.on('web-contents-created', (_event, contents) => {
      try {
        log('debug', `web-contents ${contents.id} type=${contents.getType()}`);
        if (kernelBridge) kernelBridge.wrapContents(contents);
        contents.on('did-finish-load', () => {
          try {
            deliverUi(contents);
          } catch (error) {
            log('warn', 'deliverUi failed:', error && error.message);
          }
          maybeAutoLogin(contents).catch((error) =>
            log('warn', 'auto-login failed:', error && error.message));
        });
        // Single-page navigation: QQNT's settings view is a hash route inside
        // the main window, so the document does not reload. Inject whatever
        // that route contributes, without a page-side polling loop.
        contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
          if (isMainFrame === false) return;
          try {
            deliverContributions(contents);
          } catch (error) {
            log('warn', 'deliverContributions failed:', error && error.message);
          }
        });
        contents.on('console-message', (_e, severity, message, line, source) => {
          try {
            const action = protocol ? protocol.parse(message) : null;
            if (action) {
              handleAction(contents, action).catch((error) =>
                log('warn', 'action failed:', error && error.message));
              return;
            }
            if (severity < 2 && process.env.OICQ_VERBOSE_CONSOLE !== '1') return;
            log('debug', `console[${severity}] ${String(message).slice(0, 300)} (${source}:${line})`);
          } catch {
            /* window already gone */
          }
        });
        contents.on('preload-error', (_e, preloadPath, error) => {
          try {
            log('error', `preload-error ${preloadPath}: ${error && error.message}`);
          } catch {
            /* window already gone */
          }
        });
      } catch (error) {
        log('warn', 'cannot instrument web-contents:', error && error.message);
      }
    });
  }

  // Anything that kills a process must leave a trace in runtime.log: a restart
  // that only shows up as "back to the login screen" is undebuggable otherwise.
  // Who quits the app? QQNT relaunches itself when the main window path throws,
  // and a bare exit(0) leaves no trace. Wrapping the three entry points turns
  // "back to the login screen" into a stack trace.
  function wireQuitDiagnostics() {
    if (!electron || !electron.app) return;
    if (kernelBridge) {
      const timer = setInterval(() => {
        const summary = kernelSummary().frames;
        log('debug', 'kernel frames', JSON.stringify({
          receive: summary.receive,
          send: summary.send,
          methods: summary.methods.slice(0, 6),
          events: summary.events.slice(0, 6),
        }));
      }, 10_000);
      if (typeof timer.unref === 'function') timer.unref();
    }
    for (const name of ['quit', 'exit', 'relaunch']) {
      const original = electron.app[name];
      if (typeof original !== 'function') continue;
      const wrapped = function wrappedQuit(...args) {
        log('error', `app.${name}() called with`, JSON.stringify(args),
            new Error(`app.${name}`).stack);
        return original.apply(electron.app, args);
      };
      try {
        electron.app[name] = wrapped;
      } catch {
        try {
          Object.defineProperty(electron.app, name, { value: wrapped, configurable: true });
        } catch (error) {
          log('warn', `cannot wrap app.${name}:`, error && error.message);
        }
      }
    }
    electron.app.on('before-quit', () => {
      log('error', 'before-quit');
      if (kernelBridge) log('info', 'kernel frames at quit', JSON.stringify(kernelSummary().frames));
    });
    electron.app.on('will-quit', () => log('error', 'will-quit'));
    electron.app.on('window-all-closed', () => log('error', 'window-all-closed'));
    process.on('exit', (code) => {
      log('error', 'process exit', code);
      flush(true);
    });
  }

  function wireCrashDiagnostics() {
    if (!electron) return;
    try {
      electron.app.on('render-process-gone', (_event, contents, details) =>
        log('error', `renderer gone id=${contents.id} reason=${details.reason} exitCode=${details.exitCode}`));
      electron.app.on('child-process-gone', (_event, details) =>
        log('error', `child gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`));
      electron.app.on('gpu-process-crashed', () => log('error', 'gpu process crashed'));
    } catch (error) {
      log('warn', 'crash diagnostics unavailable:', error && error.message);
    }
    process.on('uncaughtException', (error) =>
      log('error', 'uncaughtException', error && (error.stack || error.message)));
    // QQNT itself produces benign rejections (TLS teardown, internal handlers);
    // keep them visible at debug instead of filling the error stream.
    process.on('unhandledRejection', (reason) => log('debug', 'unhandledRejection', String(reason)));
  }

  // ------------------------------------------------------------- bootstrapping
  const runtime = {
    version: VERSION,
    api: API_VERSION,
    root: paths.root,
    channels: CHANNELS,
    config: () => config,
    log,
    flushLogs: () => flush(true),
    invoke,
    on,
    emit,
    commands: { register: registerCommand, list: () => [...commands.values()] },
    plugins: {
      list: pluginSummary,
      reload: () => invoke({ type: 'plugin:reload' }),
      enable: (id) => setPluginEnabled(id, true),
      disable: (id) => setPluginEnabled(id, false),
    },
    pipeline: {
      before: (kind, fn) => addPipeline('host', kind, fn),
      run: runPipeline,
      list: pipelineSummary,
    },
    kernel: kernelSummary,
    // Mode and bot transport are readable from the injected realm, which is
    // where a future external-process bridge will look for them.
    mode: () => config.mode,
    bot: () => ({
      socket: paths.botSocket,
      transport: config.bot.transport.type,
      rate: botRate.limits,
      rpc: config.bot.rpc,
      // D11: text and images leave through the UI channel, paced by bot.rate.
      sendText: (spec) => sendTextViaUi(spec),
      sendImage: (spec) => sendImageViaUi(spec),
      sendAttachment: (spec) => sendAttachmentViaUi(spec),
    }),
    // Route-scoped renderer contributions for a given hash; also the seam the
    // harness uses to verify routing without an Electron window.
    contributions: (hash) => contributionsFor(hash),
    notify: (text) => push({ kind: 'toast', text: String(text) }),
  };

  globalThis.__oicq__ = runtime;

  if (config.enabled === false) {
    log('info', 'disabled by config');
    return;
  }

  log('info', `runtime ${VERSION} root=${paths.root}`);
  if (kernelHooksRequested()) {
    try {
      const createBridge = require(path.join(__dirname, 'kernel.js'));
      const bridge = createBridge({
        ipcMain: electron && electron.ipcMain,
        log,
        dispatch: dispatchKernel,
        dumpFrame: config.test && config.test.frameDump ? dumpFrameShape : null,
      });
      if (bridge.install()) {
        kernelBridge = bridge;
        log('info', 'kernel bridge installed');
        if (config.test && config.test.frameDump) {
          log('info', 'frame dump on', path.join(paths.root, 'frame-dump.jsonl'));
        }
        try {
          const createRpc = require(path.join(__dirname, 'kernel-rpc.js'));
          kernelRpc = createRpc({
            ipcMain: electron && electron.ipcMain,
            bridge: kernelBridge,
            log,
            getSender: kernelSender,
            defaultTimeout: config.bot.rpc.timeoutMs,
            maxPending: config.bot.rpc.maxPending,
          });
          log('info', 'kernel rpc ready');
      if (config.mode === 'bot') startBotDataPlane();
        } catch (error) {
          log('warn', 'kernel rpc failed:', error && error.message);
        }
      } else {
        log('warn', 'kernel bridge requested but ipcMain is unavailable');
      }
    } catch (error) {
      log('warn', 'kernel bridge failed:', error && error.message);
    }
  }
  scanBuiltins();
  scanPlugins();
  log('info', 'kernel hooks', JSON.stringify(kernelSummary()));
  wireRenderer();
  wireCrashDiagnostics();
  wireQuitDiagnostics();
  emit('ready', state()).catch(() => {});
})();
