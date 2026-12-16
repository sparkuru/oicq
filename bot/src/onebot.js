'use strict';
// OneBot 11 semantics on top of the bridge RPC. Nothing here talks to QQ
// directly: every action is a bridge method, every event a bridge event.
//
// Deliberate limits, all of them the bridge's:
//   * sending is the UI path (D11), so a target is addressed by the chat name
//     the recent-contact list shows, not by uid. `resolvePeer` is what turns a
//     uin/uid into that name; an ambiguous or unknown target is an error, never
//     a guess.
//   * `at` and `image` cannot be composed into a UI keystroke, so multi-image sends
//     require the dedicated CKEditor path.
//   * message ids are the bridge's 19-digit strings. OneBot clients expect an
//     int, so the front-end hands out its own short ids and keeps the mapping.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const { resolveImage } = require('./image-source.js');
const cq = require('./cq.js');
const { Observation, intent, sameChat } = require('./confirmation.js');

const RETCODE = {
  ok: 0,
  badRequest: 1400,
  unsupported: 1403,
  notFound: 1404,
  ambiguous: 1405,
  rateLimited: 1406,
  internal: 1500,
};

// Bridge `code` → OneBot retcode. Everything the bridge can answer has a place
// here; a code that is not listed still never becomes 0.
const CODE_MAP = {
  'bad-params': RETCODE.badRequest,
  'empty-text': RETCODE.badRequest,
  'multiline-unsupported': RETCODE.unsupported,
  'empty-image': RETCODE.badRequest,
  'chat-not-found': RETCODE.notFound,
  'not-found': RETCODE.notFound,
  unknown: RETCODE.notFound,
  'method-not-allowed': RETCODE.unsupported,
  'chat-ambiguous': RETCODE.ambiguous,
  'rate-limited': RETCODE.rateLimited,
  busy: RETCODE.rateLimited,
  // Reply: the row has to be in the virtual list for the quote to be possible.
  // "Not there" is a target problem (1404); "the client refused to enter its
  // reply state" is a capability problem (1403).
  'msg-row-not-found': RETCODE.notFound,
  'msg-row-not-visible': RETCODE.unsupported,
  'reply-menu-missing': RETCODE.unsupported,
  'reply-state-missing': RETCODE.unsupported,
  'no-window': RETCODE.internal,
  'composer-empty': RETCODE.internal,
  'editor-zero-size': RETCODE.internal,
  'paste-not-landed': RETCODE.internal,
  'unavailable': RETCODE.internal,
};

function retcodeFor(result) {
  if (!result) return RETCODE.internal;
  if (result.ok) return RETCODE.ok;
  if (Object.prototype.hasOwnProperty.call(CODE_MAP, result.code)) return CODE_MAP[result.code];
  return RETCODE.internal;
}

// Message ids: keep the last N so a delete_msg right after a send always maps
// back, without an unbounded table in a long-running process.
const ID_TABLE_SIZE = 20000;
const UNRESOLVED_REASONS = new Set([
  'in-flight', 'dispatch-unknown', 'unexpected-send-event', 'missing-evidence',
  'no-unique-match', 'dispatch-or-readback-unknown',
]);

function checksum(state) {
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

function validatedSet(rows, pattern) {
  if (!Array.isArray(rows) || rows.length > ID_TABLE_SIZE
      || rows.some(row => typeof row !== 'string' || !pattern.test(row))
      || new Set(rows).size !== rows.length) throw Error('invalid id state entries');
  return new Set(rows);
}

class IdTable {
  // `statePath` makes the mapping survive a restart: OneBot clients keep
  // message ids around (a reply quote, a delayed delete) and a new process that
  // started numbering at 1000 again would answer with the wrong message. The
  // file is a bounded long→short map, 0600, replaced atomically before publishing.
  constructor(options = {}) {
    this.byShort = new Map();
    this.byLong = new Map();
    this.next = 1000;
    this.statePath = options.statePath ? String(options.statePath) : null;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.uncertain = new Set();
    this.details = new Map();
    this.seen = new Set();
    if (this.statePath) this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const { digest, ...doc } = JSON.parse(raw);
      if (![1, 2, 3].includes(doc.version) || !Number.isSafeInteger(doc.next)
          || doc.next < 1000 || doc.next > 2147483648 || !Array.isArray(doc.ids)
          || doc.ids.length > ID_TABLE_SIZE) throw Error('invalid id state');
      if ((doc.version === 3 || digest !== undefined) && digest !== checksum(doc)) {
        throw Error('id state checksum mismatch');
      }
      this.next = doc.next;
      if (doc.version !== 1) {
        this.uncertain = validatedSet(doc.uncertain, /^[a-f0-9]{64}$/);
        this.seen = validatedSet(doc.seen, /^(message|recall):[1-9]\d*$/);
      } else if (doc.seen !== undefined || doc.uncertain !== undefined) throw Error('invalid legacy state');
      if (doc.uncertainDetails !== undefined) {
        if (doc.version !== 3 || !Array.isArray(doc.uncertainDetails)
            || doc.uncertainDetails.length !== this.uncertain.size) throw Error('invalid uncertain details');
        doc.uncertainDetails.forEach((row, i) => {
          if (row === null) return; // Legacy digest without metadata.
          if (!Array.isArray(row) || row.length !== 2 || !Number.isSafeInteger(row[0])
              || row[0] <= 0 || !UNRESOLVED_REASONS.has(row[1])) throw Error('invalid uncertain detail');
          this.details.set(doc.uncertain[i], row);
        });
      }
      for (const pair of doc.ids) {
        if (!Array.isArray(pair) || pair.length !== 2) throw Error('invalid id row');
        const [long, short] = pair;
        if (typeof long !== 'string' || !/^[1-9]\d*$/.test(long)
            || !Number.isInteger(short) || short < 1000 || short >= this.next
            || this.byLong.has(long) || this.byShort.has(short)) throw Error('invalid id mapping');
        this.byLong.set(long, short);
        this.byShort.set(short, long);
      }
      this.loadedVersion = doc.version;
      this.log('info', `message id table restored (${this.byLong.size} ids, next ${this.next})`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  uncertainStats() {
    const reasons = {};
    let oldest = null, latest = null;
    for (const key of this.uncertain) {
      const [at, reason] = this.details.get(key) || [null, 'legacy'];
      reasons[reason] = (reasons[reason] || 0) + 1;
      if (at !== null) {
        oldest = Math.min(oldest ?? at, at);
        latest = Math.max(latest ?? at, at);
      }
    }
    return { count: this.uncertain.size, capacity: ID_TABLE_SIZE, oldest_at: oldest, latest_at: latest, reasons };
  }

  // Persist before exposing a new short ID. A crash may leave unused IDs,
  // but may never reassign an ID that a client has already received.
  save() {
    if (!this.statePath) return false;
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const state = {
      version: 3, next: this.next, ids: [...this.byLong],
      seen: [...this.seen], uncertain: [...this.uncertain],
      uncertainDetails: Array.from(this.uncertain, key => this.details.get(key) || null),
    };
    fs.writeFileSync(temporary, JSON.stringify({ ...state, digest: checksum(state) }), { mode: 0o600 });
    fs.renameSync(temporary, this.statePath);
    return true;
  }

  accept(kind, id) {
    if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) return false;
    const key = `${kind}:${id}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > ID_TABLE_SIZE) this.seen.delete(this.seen.values().next().value);
    this.save();
    return true;
  }

  shortFor(longId) {
    if (typeof longId !== 'string' || !/^[1-9]\d*$/.test(longId)) throw Error('invalid native message id');
    const key = longId;
    const known = this.byLong.get(key);
    if (known !== undefined) return known;
    if (this.next > 2147483647) throw Error('message id space exhausted');
    const short = this.next++;
    this.byLong.set(key, short);
    this.byShort.set(short, key);
    if (this.byLong.size > ID_TABLE_SIZE) {
      const oldest = this.byShort.keys().next().value;
      const long = this.byShort.get(oldest);
      this.byShort.delete(oldest);
      this.byLong.delete(long);
    }
    try { this.save(); } catch (error) {
      this.byShort.delete(short);
      this.byLong.delete(key);
      throw error;
    }
    return short;
  }

  longFor(shortId) {
    if (typeof shortId === 'number' && !Number.isSafeInteger(shortId)) return null;
    const raw = String(shortId);
    if (!/^[1-9]\d*$/.test(raw)) return null;
    if (raw.length > 10) return typeof shortId === 'string' ? raw : null;
    return this.byShort.get(Number(raw)) || null;
  }
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

// The UI send path opens a chat, waits for layout and types; 5–15 s is normal
// when the client was idle. The bridge client's default RPC timeout (10 s) is
// shorter than that, so sends ask for their own budget.
const SEND_TIMEOUT_MS = 30000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class OneBot extends EventEmitter {
  constructor(options = {}) {
    super();
    this.bridge = options.bridge;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.ids = new IdTable({ statePath: options.statePath, log: this.log });
    this.self = { user_id: null, nickname: null, uid: null };
    this.startedAt = Date.now();
    this.stats = { messages: 0, actions: 0, failed: 0, recalls: 0 };
    this.groupNames = new Map();
    this.pendingSend = new Map();
    this.observers = new Set();
    this.imageConfig = options.imageConfig;
    this.exclusiveWriter = options.exclusiveWriter === true;
    this.observeMs = options.observeMs ?? 4000;
    const invalidate = () => { for (const observer of this.observers) observer.invalid = true; };
    this.bridge?.on?.('gap', invalidate);
    this.bridge?.on?.('disconnect', invalidate);
    // Mirrors the bridge's login state; `unknown` until the first event.
    this.loginState = 'unknown';
    // Kick hold as reported by the bridge (`reason`/`since`/`until`), null when
    // there is none.
    this.loginHold = null;
    // Last time any bridge event arrived — the difference between "process
    // alive" and "process alive but the bridge is dead".
    this.lastEventAt = null;
    // Split on purpose: frames arrive from heartbeat/state chatter even on an
    // idle account, messages do not. One number cannot answer both "is the
    // bridge delivering" and "when did the account last see traffic".
    this.lastBridgeFrameAt = null;
    this.lastMessageAt = null;
  }

  async refreshSelf() {
    try {
      const response = await this.bridge.request('peer.self');
      if (response && response.self) {
        this.self = {
          user_id: toInt(response.self.uin),
          nickname: response.self.nickName || '',
          uid: response.self.uid,
        };
      }
    } catch (error) {
      this.log('warn', 'refreshSelf:', error.message);
    }
    return this.self;
  }

  // ---------------------------------------------------------------- events
  // Health for a supervisor process: liveness alone is not enough, the bridge
  // connection and the last event timestamp are what actually break.
  health() {
    return {
      // Liveness only: `systemd` owns process health, the login contract is
      // `login_state` + `hold` (a kicked bot is alive and deliberately idle).
      ok: Boolean(this.bridge && this.bridge.connected),
      bridge: {
        connected: Boolean(this.bridge && this.bridge.connected),
        cursor: this.bridge ? this.bridge.cursor : null,
        // Any event off the socket (state, recall, message, gap).
        last_event_at: this.lastEventAt,
        age_ms: this.lastEventAt ? Date.now() - this.lastEventAt : null,
        last_bridge_frame_at: this.lastBridgeFrameAt,
      },
      last_message_at: this.lastMessageAt,
      // `login` kept for older supervisors; `login_state` is the contract.
      login: this.loginState,
      login_state: this.loginState,
      // Present only while a kick hold is on, so a supervisor can tell
      // "yielding to another device" from "broken".
      hold: this.loginHold,
      self_id: this.self.user_id,
      counters: { ...this.stats },
      uncertain: this.ids.uncertainStats(),
      uptime_s: Math.floor((Date.now() - this.startedAt) / 1000),
    };
  }

  // Login → OneBot lifecycle. Only a real session is `connect`; anything else
  // is `disable` with a wording, because a client that thinks it is still
  // connected will keep queueing actions into a bot that is sitting on the
  // login page holding for another device.
  metaLifecycleFor(state) {
    const value = String(state || '');
    const base = {
      time: Math.floor(Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
    };
    if (value === 'online') return { ...base, sub_type: 'connect' };
    if (value === 'kicked') return { ...base, sub_type: 'disable', wording: 'kicked' };
    if (value === 'failed') return { ...base, sub_type: 'disable', wording: 'network' };
    if (value === 'offline') return { ...base, sub_type: 'disable', wording: 'offline' };
    // logging-in / unknown: no lifecycle event, it would only flap between
    // disable and connect within a second.
    return null;
  }

  // Single place where a login state is adopted, so a state learned through a
  // heartbeat poll produces the same lifecycle event as a pushed one.
  applyLoginState(next) {
    const value = String(next || '');
    if (!value || value === 'unknown' || value === this.loginState) return [];
    this.loginState = value;
    const event = this.metaLifecycleFor(value);
    return event ? [event] : [];
  }

  toOneBotEvents(event) {
    if (!event) return [];
    this.lastEventAt = Date.now();
    this.lastBridgeFrameAt = this.lastEventAt;
    const elems = Array.isArray(event.message?.elems) ? event.message.elems : [];
    const tips = elems.filter(element => element?.type === 'grayTip');
    const systemLine = event.kind === 'message' && tips.length > 0 && tips.length === elems.length;
    if (event.message && (event.kind === 'recall' || systemLine)) {
      // A gray system line alone is not proof of a recall. Legacy bridges
      // can also emit a dedicated recall without any element information.
      if (tips.length && (tips.length !== 1 || !tips[0].revoke)) return [];
      const notice = this.toRecallEvent(event.message, tips[0]?.revoke);
      if (!notice || !this.ids.accept('recall', event.message.msgId)) return [];
      this.stats.recalls += 1;
      return [notice];
    }
    if (event.kind === 'message' && event.message) {
      const m = event.message;
      if (typeof m.msgId !== 'string' || !m.msgId || m.msgId === '0' || Number(m.msgType) === 5) return [];
      for (const observer of this.observers) observer.record(event);
      if (!this.self.user_id || !Number.isSafeInteger(Number(m.senderUin)) || Number(m.senderUin) <= 0
          || (this.self.uid && m.senderUid === this.self.uid)
          || String(m.senderUin) === String(this.self.user_id)) return [];
      if (!this.ids.accept('message', m.msgId)) return [];
      this.stats.messages += 1;
      this.lastMessageAt = this.lastEventAt;
      return [this.toMessageEvent(event.message)];
    }
    if (event.kind === 'state' && event.state) {
      // The bridge reports offline / logging-in / online / kicked / failed;
      // lifecycle is the OneBot-shaped projection of the same fact.
      if (event.hold !== undefined) this.loginHold = event.hold;
      else if (event.state !== 'kicked') this.loginHold = null;
      return this.applyLoginState(event.state);
    }
    return [];
  }

  senderOf(message) {
    const uin = message.senderUin ? toInt(message.senderUin) : null;
    return {
      user_id: uin,
      uid: message.senderUid || null,
      nickname: null,
      card: null,
    };
  }

  toMessageEvent(message) {
    const chatType = Number(message.chatType);
    const isGroup = chatType === 2;
    const segments = [];
    for (const element of Array.isArray(message.elems) ? message.elems : []) {
      if (element.hidden) continue;
      if (element.type === 'text') {
        segments.push({ type: 'text', data: { text: element.text || '' } });
      } else if (element.type === 'at') {
        segments.push({ type: 'at', data: { qq: element.uin ? String(element.uin) : String(element.uid || '') } });
      } else if (element.type === 'image') {
        const file = element.fileId || element.fileName || '';
        segments.push({ type: 'image', data: { file, url: element.url || '' } });
      } else if (element.type === 'reply') {
        // Same id space clients see: the quoted message's short id, so a client
        // can echo it back as [CQ:reply,id=…] and get the same quote.
        const source = String(element.sourceMsgId || '');
        if (!/^[1-9]\d*$/.test(source) || (typeof element.sourceMsgId === 'number'
            && !Number.isSafeInteger(element.sourceMsgId))) continue;
        segments.push({
          type: 'reply',
          data: { id: String(this.ids.shortFor(source)) },
        });
      } else if (element.type === 'face') {
        segments.push({ type: 'face', data: { id: String(element.id ?? element.faceId ?? '') } });
      } else {
        // Keep the shape visible instead of dropping the element.
        segments.push({ type: 'text', data: { text: `[${element.type}]` } });
      }
    }
    const sender = this.senderOf(message);
    const event = {
      time: Math.floor(Number(message.time) || Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'message',
      message_type: isGroup ? 'group' : 'private',
      sub_type: isGroup ? 'normal' : 'friend',
      message_id: this.ids.shortFor(message.msgId),
      message_seq: Number(message.seq) || 0,
      user_id: sender.user_id,
      message: segments,
      raw_message: cq.toCQString(segments),
      font: 0,
      sender: {
        user_id: sender.user_id,
        nickname: sender.nickname || '',
        card: sender.card || '',
        sex: 'unknown',
        age: 0,
      },
      raw: {
        uid: sender.uid,
        chatType,
        msgId: String(message.msgId || ''),
      },
    };
    if (isGroup) event.group_id = toInt(message.peerUid);
    return event;
  }

  toRecallEvent(message, revoke) {
    const chatType = Number(message.chatType);
    const isGroup = chatType === 2;
    const positive = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
    if (typeof message.msgId !== 'string' || !/^[1-9]\d*$/.test(message.msgId)
        || !positive(this.self.user_id) || (!isGroup && chatType !== 1)
        || (isGroup && !positive(message.peerUid))) return null;
    // The old bridge's top-level operator duplicates senderUid, even for
    // moderator recalls. Only the revoke element identifies the operator.
    const resolve = (uid, knownUin) => {
      if (uid && positive(knownUin)) return Number(knownUin);
      if (uid && uid === this.self.uid) return this.self.user_id;
      if (uid && uid === message.senderUid && positive(message.senderUin)) return Number(message.senderUin);
      return null;
    };
    const uid = revoke?.origMsgSenderUid || message.senderUid;
    const userId = resolve(uid, revoke?.origMsgSenderUin);
    const operator = resolve(revoke?.operatorUid, revoke?.operatorUin);
    if (!userId || (isGroup && !operator)) return null;
    const event = {
      time: Math.floor(Number(message.time) || Date.now() / 1000),
      self_id: this.self.user_id,
      post_type: 'notice',
      notice_type: isGroup ? 'group_recall' : 'friend_recall',
      message_id: this.ids.shortFor(message.msgId),
      user_id: userId,
      raw: { uid, msgId: message.msgId },
    };
    if (isGroup) {
      event.group_id = Number(message.peerUid);
      event.raw.operatorUid = revoke.operatorUid;
      event.operator_id = operator;
    }
    return event;
  }

  metaLifecycle(subType = 'connect') {
    return {
      time: Math.floor(Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
      sub_type: subType,
    };
  }

  online() {
    return this.bridge.connected !== false && this.loginState === 'online';
  }

  metaHeartbeat(interval = 15000) {
    return {
      time: Math.floor(Date.now() / 1000),
      self_id: this.self.user_id === null ? 0 : this.self.user_id,
      post_type: 'meta_event',
      meta_event_type: 'heartbeat',
      status: { online: this.online(), good: this.online() },
      interval,
    };
  }

  // --------------------------------------------------------------- actions
  async action(name, params = {}) {
    this.stats.actions += 1;
    const handler = Object.hasOwn(this.actions, name) && this.actions[name];
    if (!handler) {
      return this.fail(RETCODE.unsupported, `unsupported action: ${name}`, params.echo);
    }
    try {
      const data = await handler.call(this, params || {});
      if (data && data.__failed) {
        this.stats.failed += 1;
        return this.fail(data.retcode, data.wording, params.echo);
      }
      // Actions that succeed but carry a caveat (an unverified unit, a
      // pass-through value) put it in `wording` next to `status: ok`, the same
      // way a truncated list does. OneBot clients read `wording` on failure;
      // keeping it here costs nothing and makes the caveat visible.
      if (data && Object.prototype.hasOwnProperty.call(data, '__wording')) {
        const response = {
          status: 'ok',
          retcode: 0,
          data: Object.prototype.hasOwnProperty.call(data, '__data') ? data.__data : null,
          echo: params.echo,
        };
        response.wording = data.__wording;
        return response;
      }
      if (data && Object.prototype.hasOwnProperty.call(data, '__truncated')) {
        // A list action that could not return everything: keep the array where
        // OneBot clients expect it and put the truth next to it.
        const response = {
          status: 'ok',
          retcode: 0,
          data: data.members,
          echo: params.echo,
        };
        if (data.__truncated) {
          response.truncated = true;
          response.wording = `truncated: ${data.members.length}/${data.expected || '?'}`;
        }
        return response;
      }
      return { status: 'ok', retcode: 0, data: data === undefined ? null : data, echo: params.echo };
    } catch (error) {
      this.stats.failed += 1;
      this.log('warn', `action ${name} failed:`, error && error.message);
      return this.fail(RETCODE.internal, (error && error.message) || 'internal error', params.echo);
    }
  }

  fail(retcode, wording, echo) {
    return {
      status: 'failed',
      retcode,
      data: null,
      message: wording,
      wording,
      echo,
    };
  }

  // Resolve a OneBot id (uin / group_id) into the chat name the UI knows.
  async resolveChat({ userId, groupId }) {
    const query = groupId !== undefined && groupId !== null
      ? { groupId: String(groupId) }
      : { uin: String(userId) };
    const response = await this.bridge.request('peer.resolve', query);
    if (!response || !response.ok) {
      const code = response && response.code === 'chat-ambiguous' ? RETCODE.ambiguous : RETCODE.notFound;
      const wording = response && response.code === 'chat-ambiguous'
        ? `ambiguous target: ${(response.candidates || []).length} candidates`
        : `target not found: ${groupId !== undefined && groupId !== null ? groupId : userId}`;
      return { __failed: true, retcode: code, wording };
    }
    const group = query.groupId !== undefined;
    if (!response.peerUid || Number(response.chatType) !== (group ? 2 : 1)
        || (group && String(response.peerUid) !== query.groupId)
        || (!group && response.uin && String(response.uin) !== query.uin)) {
      return { __failed: true, retcode: RETCODE.notFound, wording: 'resolved target mismatch' };
    }
    return {
      chat: response.displayName,
      peerUid: response.peerUid,
      chatType: response.chatType,
    };
  }

  // OneBot segments → the ordered steps the composer can actually perform.
  //
  // The rule is "do it or refuse it": a segment that cannot be carried is an
  // error the caller sees, never a rewrite. `at` becomes a real mention (the
  // UI types @, filters by QQ number and selects), `image` becomes a paste,
  // `text` is typed at its position. Anything else (`face`, `record`,
  // …) is reported as unsupported instead of being turned into text.
  plan(segments) {
    const steps = [];
    const unsupported = [];
    let imageCount = 0;
    // A quote is composer *state*, not content: it is carried next to the
    // steps, and it is resolved to the real 19-digit msgId the row is keyed by.
    let replyTo = null;
    for (const segment of segments) {
      const type = segment.type;
      const data = segment.data || {};
      if (type === 'reply') {
        // OneBot puts the quoted message's id here; accept both our short id
        // and the real one, because clients keep whatever they were handed.
        const raw = String(data.id === undefined || data.id === null ? '' : data.id).trim();
        if (!/^\d+$/.test(raw) || replyTo || !this.ids.longFor(data.id)) {
          // Two quotes in one message is not a thing the composer can express.
          unsupported.push('reply');
          continue;
        }
        replyTo = this.ids.longFor(raw);
        continue;
      }
      if (type === 'text') {
        const text = String(data.text === undefined ? '' : data.text);
        if (text) steps.push({ type: 'text', text });
        continue;
      }
      if (type === 'at') {
        const qq = String(data.qq || '').trim();
        if (!/^\d{4,12}$/.test(qq)) {
          unsupported.push('at');
          continue;
        }
        steps.push({ type: 'at', uin: qq, name: data.name ? String(data.name) : null });
        continue;
      }
      if (type === 'image') {
        imageCount += 1;
        const file = String(data.file || data.url || '');
        if (!file) {
          unsupported.push('image');
          continue;
        }
        if (imageCount > 7) {
          unsupported.push('image');
          continue;
        }
        steps.push({ type: 'image', path: file });
        continue;
      }
      // face / record / video / file / json / … are not implemented on the UI
      // path.
      unsupported.push(type);
    }
    return { steps, unsupported, replyTo };
  }

  async sendChat({ userId, groupId, segments }) {
    const target = await this.resolveChat({ userId, groupId });
    if (target.__failed) return target;
    const key = JSON.stringify([target.chatType, target.peerUid]);
    const queue = this.pendingSend.get(key) || { tail: Promise.resolve(), size: 0 };
    if (queue.size >= 16) {
      return { __failed: true, retcode: RETCODE.rateLimited, wording: 'send queue full' };
    }
    queue.size += 1;
    this.pendingSend.set(key, queue);
    const deadline = Date.now() + SEND_TIMEOUT_MS;
    queue.tail = queue.tail.catch(() => {}).then(() => {
      if (Date.now() >= deadline) return { __failed: true, retcode: RETCODE.rateLimited, wording: 'queue expired' };
      return this.submit(target, segments);
    });
    try { return await queue.tail; } finally {
      queue.size -= 1;
      if (!queue.size) this.pendingSend.delete(key);
    }
  }

  async submit(target, segments) {
    const { steps, unsupported, replyTo } = this.plan(segments);
    if (unsupported.length) {
      const kind = unsupported[0];
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: `${kind}-unsupported: the UI send path cannot carry a ${kind} segment`,
      };
    }
    if (steps.length === 0) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'empty message' };
    }
    const images = steps.filter(step => step.type === 'image');
    const album = images.length > 1;
    if (album) {
      const body = steps[0].type === 'text' ? steps[0].text : '';
      if (steps.length !== images.length + Number(!!body) || replyTo || body.trim() !== body
          || /[\r\u2028\u2029]/.test(body) || !(await this.bridge.request('state').catch(error => {
            if (error.code !== 'unknown-method') throw error;
            return null;
          }))?.album) {
        return { __failed: true, retcode: RETCODE.unsupported, wording: 'image-unsupported: unsafe album' };
      }
    } else if (steps.some(step => step.type === 'text' && /[\r\n\u2028\u2029]/.test(step.text))) {
      const body = steps[0].text;
      const withImage = steps.length === 2 && steps[1].type === 'image';
      const capability = withImage ? 'multilineImage' : 'multiline';
      if ((!withImage && steps.length !== 1) || replyTo || /[\r\u2028\u2029]/.test(body)
        || body.trim() !== body || !(await this.bridge.request('state'))?.[capability]) {
        return { __failed: true, retcode: RETCODE.unsupported, wording: 'multiline-unsupported: unsafe UI commit' };
      }
    }
    const ats = steps.filter((step) => step.type === 'at');
    if (ats.length > 0 && Number(target.chatType) !== 2) {
      return {
        __failed: true,
        retcode: RETCODE.unsupported,
        wording: 'at-unsupported: mentions are only possible in a group chat',
      };
    }
    if (replyTo) {
      const quote = await this.bridge.request('msg.get', { msgId: replyTo });
      if (!quote?.ok || !quote.message || !sameChat(quote.message, target)
          || quote.message.msgId !== replyTo || Number(quote.message.msgType) === 5) {
        return { __failed: true, retcode: RETCODE.notFound, wording: 'reply target unavailable in this chat' };
      }
    }
    const temporary = { album, files: [] };
    try {
      for (const image of images) {
        let source;
        try { source = await resolveImage(image.path, this.imageConfig); } catch {
          return { __failed: true, retcode: RETCODE.badRequest, wording: 'image source unavailable' };
        }
        const item = {};
        temporary.files.push(item);
        image.path = this.materializeImage(source, item);
        if (!image.path) return { __failed: true, retcode: RETCODE.badRequest, wording: 'image not found' };
      }
      return await this.dispatchSteps(target, steps, replyTo, ats, temporary);
    } finally {
      for (const item of temporary.files) {
        if (!item.dir) continue;
        const cleanup = () => {
          try {
            fs.rmSync(item.file, { force: true });
            fs.rmdirSync(item.dir);
          } catch { this.log('warn', 'temporary image cleanup failed'); }
        };
        // A lost RPC reply does not cancel the UI queue.
        if (temporary.inFlight) setTimeout(cleanup, SEND_TIMEOUT_MS).unref();
        else cleanup();
      }
    }
  }

  async dispatchSteps(target, steps, replyTo, ats, temporary) {
    if (this.bridge.connected === false) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'bridge disconnected before dispatch' };
    }
    const observer = new Observation(target, this.self);
    let match;
    if (this.exclusiveWriter) {
      try { match = await intent(target, steps, replyTo, this.bridge); } catch { /* image may only exist in QQ */ }
    }
    // Keep the byte key for compatibility with bridges without pixel proof.
    // Equivalent PNG encodings also share a pixel key across restarts.
    const keys = match ? [...new Set([match.fileKey, match.key])] : [];
    const fresh = keys.filter(key => !this.ids.uncertain.has(key));
    const pending = fresh.length !== keys.length;
    if (this.ids.uncertain.size + fresh.length > ID_TABLE_SIZE) {
      return { __failed: true, retcode: RETCODE.rateLimited, wording: 'unresolved send limit reached' };
    }
    for (const key of fresh) {
      this.ids.uncertain.add(key);
      this.ids.details.set(key, [Date.now(), 'in-flight']);
    }
    if (fresh.length) this.ids.save();
    const clear = () => {
      if (!fresh.length) return;
      const details = fresh.map(key => [key, this.ids.details.get(key)]);
      for (const key of fresh) {
        this.ids.uncertain.delete(key);
        this.ids.details.delete(key);
      }
      try { this.ids.save(); } catch (error) {
        for (const [key, detail] of details) {
          this.ids.uncertain.add(key);
          this.ids.details.set(key, detail);
        }
        throw error;
      }
    };
    const unknown = (reason) => {
      if (fresh.length) {
        for (const key of fresh) {
          const detail = this.ids.details.get(key);
          if (detail) detail[1] = reason;
        }
        try { this.ids.save(); } catch {
          this.log('warn', 'cannot persist unresolved send reason');
        }
      }
      return {
        __wording: 'send unconfirmed; do not retry automatically',
        __data: { message_id: 0, real_id: null, confirmation: 'unconfirmed', reason,
          chat: target.chat, ats: ats.length, at_verified: null, reply: null },
      };
    };
    this.observers.add(observer);
    try {
      temporary.inFlight = true;
      const method = temporary.album ? 'send.album' : steps[0].text?.includes('\n') ? 'send.multiline' : 'send.rich';
      const result = await this.bridge.request(method, {
        chat: target.chat, kind: target.chatType, steps, ...(replyTo ? { replyTo } : {}),
      }, SEND_TIMEOUT_MS);
      if (!result || result.uncertain || (!result.ok && result.boundary)) return unknown('dispatch-unknown');
      temporary.inFlight = false;
      if (result.ok === false) {
        if (observer.events.size || observer.invalid) return unknown('unexpected-send-event');
        clear();
        const code = result.code || 'failed';
        if (code === 'empty-image' && ['file missing', 'nativeImage empty'].includes(result.detail)) {
          return { __failed: true, retcode: RETCODE.badRequest, wording: code + ': ' + result.detail };
        }
        const kind = code.startsWith('at-') ? 'at' : code.startsWith('reply-') ? 'reply' : null;
        return { __failed: true, retcode: kind ? RETCODE.unsupported : retcodeFor(result),
          wording: kind ? `${kind}-unsupported: ${code}` : code };
      }
      if (!this.exclusiveWriter) return unknown('shared-writer');
      if (!match || !result.boundary || result.ok !== true) return unknown('missing-evidence');
      if (pending) return unknown('previous-unconfirmed');
      await sleep(this.observeMs);
      const sent = await observer.confirm(this.bridge, result.boundary, match.signature, this.ids, match.pixelSignature);
      if (!sent) return unknown('no-unique-match');
      const id = this.ids.shortFor(sent.msgId);
      clear();
      return {
        message_id: id, real_id: sent.msgId, confirmation: 'confirmed', chat: target.chat,
        ats: ats.length, at_verified: ats.length ? true : null,
        reply: replyTo ? { real_id: replyTo, verified: true } : null,
      };
    } catch {
      return unknown('dispatch-or-readback-unknown');
    } finally {
      this.observers.delete(observer);
    }
  }

  // base64:// → temp file (the UI path needs a path); file:// and bare paths
  // are passed through so the caller controls the file.
  materializeImage(value, temporary) {
    const raw = String(value || '');
    if (!raw) return null;
    if (raw.startsWith('base64://')) {
      if (Buffer.byteLength(raw.slice('base64://'.length), 'base64') > 8 * 1024 * 1024) return null;
      // Installed clients share the lab run directory. A visible Unix socket
      // does not imply QQ can open arbitrary files beside it.
      const botDir = process.env.OICQ_BOT_DIR;
      const root = process.env.TMPDIR || (botDir && path.resolve(botDir, '../run')) || os.tmpdir();
      try {
        temporary.dir = fs.mkdtempSync(path.resolve(root, '.oicq-image-'));
        temporary.file = path.join(temporary.dir, 'paste.img');
        fs.writeFileSync(temporary.file, Buffer.from(raw.slice('base64://'.length), 'base64'),
          { mode: 0o600, flag: 'wx' });
        return temporary.file;
      } catch {
        this.log('warn', 'temporary image write failed');
        return null;
      }
    }
    if (raw.startsWith('file://')) return raw.slice('file://'.length);
    return raw;
  }
}

function sendSegments({ message, auto_escape: escape }) {
  if (typeof message === 'string' && [true, 'true', 1, '1'].includes(escape)) {
    return [{ type: 'text', data: { text: message } }];
  }
  return cq.toSegments(message);
}

async function lookupGroupData(bot, params, member) {
  if (!params.group_id || (member && !params.user_id)) {
    return { __failed: true, retcode: RETCODE.badRequest, wording: 'missing group or member id' };
  }
  if ([true, 'true', '1', 1].includes(params.no_cache)) {
    return { __failed: true, retcode: RETCODE.unsupported, wording: 'forced refresh unavailable' };
  }
  const list = member
    ? await bot.actions.get_group_member_list.call(bot, params)
    : await bot.actions.get_group_list.call(bot);
  if (list.__failed) return list;
  const item = member
    ? list.members.find((row) => row.user_id === Number(params.user_id))
    : list.find((row) => row.group_id === Number(params.group_id));
  if (!item) return { __failed: true, retcode: RETCODE.notFound, wording: 'not in available list' };
  return { __data: item, __wording: 'partial identity data from available list' };
}

OneBot.prototype.actions = {
  async send_msg(params) {
    const type = params.message_type;
    if (type === 'group' || (type === undefined && params.group_id !== undefined)) {
      return this.sendChat({ groupId: params.group_id, segments: sendSegments(params) });
    }
    return this.sendChat({ userId: params.user_id, segments: sendSegments(params) });
  },

  async send_private_msg(params) {
    return this.sendChat({ userId: params.user_id, segments: sendSegments(params) });
  },

  async send_group_msg(params) {
    return this.sendChat({ groupId: params.group_id, segments: sendSegments(params) });
  },

  async can_send_image() {
    return { yes: true };
  },

  async can_send_record() {
    return { yes: false };
  },

  async get_group_info(params) {
    return lookupGroupData(this, params, false);
  },

  async get_group_member_info(params) {
    return lookupGroupData(this, params, true);
  },

  async get_group_list() {
    const response = await this.bridge.request('group.list');
    if (!response || response.ok === false || !Array.isArray(response.groups)) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'list unavailable' };
    }
    const groups = response.groups;
    for (const group of groups) this.groupNames.set(String(group.groupId), group.name);
    return groups.map((group) => ({
      group_id: toInt(group.groupId),
      group_name: group.name || '',
      ...(Number.isSafeInteger(group.memberCount) && group.memberCount >= 0
        ? { member_count: group.memberCount } : {}),
      ...(Number.isSafeInteger(group.maxMember) && group.maxMember > 0
        ? { max_member_count: group.maxMember } : {}),
    }));
  },

  async get_friend_list() {
    const response = await this.bridge.request('friend.list');
    if (!response || response.ok === false || !Array.isArray(response.friends)) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'list unavailable' };
    }
    const friends = response.friends;
    return friends
      .filter((friend) => friend.uin)
      .map((friend) => ({
        user_id: toInt(friend.uin),
        nickname: friend.nickname || '',
        remark: friend.remark || friend.nickname || '',
      }));
  },

  async get_group_member_list(params) {
    const groupId = params.group_id;
    if (groupId === undefined || groupId === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'group_id is required' };
    }
    const response = await this.bridge.request('group.members', { groupId: String(groupId) }, 30000);
    if (!response || response.ok === false) {
      return { __failed: true, retcode: retcodeFor(response), wording: (response && response.code) || 'failed' };
    }
    if (!Array.isArray(response.members)
        || (response.groupId != null && String(response.groupId) !== String(groupId))) {
      return { __failed: true, retcode: RETCODE.internal, wording: 'invalid member list' };
    }
    const members = response.members.filter(member => member && /^[1-9]\d*$/.test(member.uin)
      && Number.isSafeInteger(Number(member.uin)));
    // Older bridges expose the owner only in group.list. Join by group
    // code and UID, never by nickname, card, position or unresolved IDs.
    let ownerUid = null;
    let expected = response.expected;
    if (!members.some(member => member.role === 'owner') && members.some(member => member.uid)) {
      try {
        const list = await this.bridge.request('group.list');
        const group = list?.ok && Array.isArray(list.groups)
          && list.groups.find(row => String(row.groupId) === String(groupId));
        if (group) {
          if (typeof group.ownerUid === 'string' && group.ownerUid.trim() && group.ownerUid !== '0') {
            ownerUid = group.ownerUid;
          }
          expected ??= group.memberCount;
        }
      } catch { /* Optional enrichment must not discard a usable list. */ }
    }
    const truncated = Boolean(response.truncated || !response.complete
      || members.length < response.members.length || members.length < expected);
    if (truncated) {
      // A partial list is still useful, but the caller has to know: OneBot's
      // `data` is an array, so the flag rides next to it.
      this.log('warn', `get_group_member_list truncated: ${members.length}/${expected || '?'}`);
    }
    const mapped = members.map((member) => ({
      group_id: toInt(groupId),
      user_id: toInt(member.uin),
      nickname: member.nick || '',
      card: member.cardName || '',
      ...(member.role === 'owner' || (ownerUid && member.uid === ownerUid) ? { role: 'owner' } : {}),
    }));
    return { __truncated: truncated, members: mapped, expected: expected || null };
  },

  async get_msg(params) {
    const msgId = params.message_id;
    if (msgId === undefined || msgId === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'message_id is required' };
    }
    const realId = this.ids.longFor(msgId);
    if (!realId) return { __failed: true, retcode: RETCODE.notFound, wording: 'unknown message id' };
    const response = await this.bridge.request('msg.get', { msgId: realId });
    if (!response || response.ok === false || !response.message || response.message.msgId !== realId) {
      return { __failed: true, retcode: RETCODE.notFound, wording: `message not found: ${msgId}` };
    }
    const message = response.message;
    const event = this.toMessageEvent(message);
    return {
      message_id: event.message_id,
      real_id: event.message_id,
      raw_message_id: String(message.msgId),
      time: event.time,
      message_type: event.message_type,
      sender: event.sender,
      message: event.message,
      raw_message: event.raw_message,
      ...(event.group_id !== undefined ? { group_id: event.group_id } : {}),
    };
  },

  async delete_msg(params) {
    const msgId = params.message_id;
    if (msgId === undefined || msgId === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'message_id is required' };
    }
    const realId = this.ids.longFor(msgId);
    if (!realId) return { __failed: true, retcode: RETCODE.notFound, wording: 'unknown message id' };
    const response = await this.bridge.request('msg.get', { msgId: realId });
    if (!response || response.ok === false || !response.message || response.message.msgId !== realId) {
      return { __failed: true, retcode: RETCODE.notFound, wording: `message not found: ${msgId}` };
    }
    const message = response.message;
    const peer = {
      chatType: Number(message.chatType) || 1,
      peerUid: String(message.peerUid),
      guildId: '',
    };
    const recall = await this.bridge.request('message.recall', { peer, msgIds: [String(message.msgId)] });
    if (!recall || recall.ok === false) {
      return {
        __failed: true,
        retcode: retcodeFor(recall),
        wording: (recall && recall.promiseStatue === 'fail') ? 'recall rejected by kernel' : 'recall failed',
      };
    }
    return null;
  },

  async set_group_ban(params) {
    const { group_id: groupId, user_id: userId } = params;
    if (groupId === undefined || userId === undefined) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'group_id and user_id are required' };
    }
    const target = await this.bridge.request('peer.resolve', { uin: String(userId) });
    if (!target || !target.ok) {
      return { __failed: true, retcode: RETCODE.notFound, wording: `user not found: ${userId}` };
    }
    const duration = params.duration === undefined ? 1800 : Number(params.duration);
    if (!Number.isSafeInteger(duration) || duration < 0 || params.duration === '' || params.duration === null) {
      return { __failed: true, retcode: RETCODE.badRequest, wording: 'invalid duration' };
    }
    const response = await this.bridge.request('group.ban', {
      groupCode: String(groupId),
      memberUid: target.peerUid,
      seconds: duration,
    });
    if (!response || response.ok === false) {
      return {
        __failed: true,
        retcode: retcodeFor(response),
        wording: `${(response && response.result && response.result.errMsg) || 'ban failed'} (shutupTime=${duration}s)`,
      };
    }
    // The kernel answers `result: 0` for a caller without the permission too, so
    // a success here means "accepted by the client", not "in force on the
    // server". Pass the value through untouched and say so.
    return { __wording: `shutupTime=${duration}s applied as seconds (unverified: the kernel result does not reflect permission)` };
  },

  async get_login_info() {
    if (this.self.user_id === null) await this.refreshSelf();
    if (!this.self.user_id) return { __failed: true, retcode: RETCODE.internal, wording: 'identity unavailable' };
    return {
      user_id: this.self.user_id,
      nickname: this.self.nickname || '',
    };
  },

  async get_status() {
    if (this.self.user_id === null) await this.refreshSelf();
    const online = this.online();
    return {
      online,
      good: online,
      stat: {
        message_received: this.stats.messages,
        action_failed: this.stats.failed,
        uptime: Math.floor((Date.now() - this.startedAt) / 1000),
      },
    };
  },

  async get_version_info() {
    return {
      app_name: 'oicq-so',
      app_version: require('../package.json').version,
      protocol_version: 'v11',
    };
  },
};

module.exports = { OneBot, IdTable, retcodeFor, RETCODE, CODE_MAP };
