'use strict';
// Login state machine and kick policy (bot mode).
//
// Five states, one of them terminal:
//
//   offline    no session, not held — waiting for a login attempt
//   logging-in a quick login is in flight
//   online     main window session established
//   kicked     the account was taken over by another device; a hold is on
//              disk and nothing logs in until a timer or an operator says so
//   failed     the login supervisor gave up (attempts exhausted, no accounts)
//
// The hold is the whole point: `systemd Restart=always` restarts this process
// within seconds of any exit, so a policy that lives only in memory would log
// the account straight back in and kick the other device again. Everything the
// next process needs is therefore in `<data>/login-hold.json` (0600):
//
//   {
//     "version": 1,
//     "reason": "kicked" | "relogin-failed" | "unknown-probe" | null,
//     "since":  <epoch ms>,          when the kick was observed
//     "until":  <epoch ms> | null,   scheduled relogin; null = no timer
//     "permanent": true|false,       no automatic login at all
//     "kickedType": 0,               client's kU32KickedType
//     "securityKickedType": 0,       client's security kick flavour
//     "sameDevice": false,
//     "tipsTitle": "下线通知",
//     "instanceId": 537304107,       the client's own kick instance id
//     "uin": "1****798",             masked; the raw uin never hits the disk
//     "kicks": 1,                    kicks seen since the last resume
//     "windowStart": <epoch ms>|null first kick of the current relogin window
//     "source": "frame" | "misc-data"
//   }
//
// Rules (task 1.2/1.3):
//   kickPolicy=stay     — every kick is a permanent hold; the bot yields.
//   kickPolicy=relogin  — one login `reloginDelaySec` after the kick, but a
//                         second kick inside `reloginWindowSec` from the first
//                         one makes the hold permanent.
//   A kick whose reason is not on the relogin whitelist is always permanent.
//
// This module is pure: clock, filesystem and logger are injected so the state
// machine is unit-tested without Electron (tests/login_policy_test.js).

const crypto = require('node:crypto');
const fs = require('node:fs');

const STATES = Object.freeze(['offline', 'logging-in', 'online', 'kicked', 'failed']);
const POLICIES = Object.freeze(['stay', 'relogin']);
// What a boot probe that could not read the kick flag means (see bootVerdict).
// `login` is the historical behaviour: the flag is a fallback, so a silent flag
// is no evidence and the normal `autoLoginOnStart` path runs. `hold` refuses to
// log in and parks the bot under `reason=unknown-probe`.
const DEFER_POLICIES = Object.freeze(['login', 'hold']);
const HOLD_VERSION = 1;
const BASELINE_VERSION = 1;

const DEFAULT_POLICY = Object.freeze({
  kickPolicy: 'stay',
  reloginDelaySec: 0,
  reloginWindowSec: 600,
  autoLoginOnStart: true,
  deferPolicy: 'login',
});

// `kickedType` comes from the client's own kick protobuf
// (`gd::msg::status::kick::kU32KickedType`, wrapper.node). 0 is the only value
// observed on the lab: "another terminal logged in". Anything unknown is
// treated as not-relogin-safe, which is the conservative direction.
const KICKED_TYPE_OTHER_TERMINAL = 0;

// A relogin is a *yield* decision, so the whitelist is narrow on purpose:
// another terminal took the account and this device is not the culprit
// (`sameDevice: false`), no security flavour (that means frozen / risk
// control — logging back in is exactly wrong), and a known type.
function reloginSafe(info) {
  if (!info) return false;
  if (info.sameDevice !== false) return false;
  if (Number(info.securityKickedType) !== 0) return false;
  return Number(info.kickedType) === KICKED_TYPE_OTHER_TERMINAL;
}

// Logs, capture, store, identity and this file are all desensitised before
// they touch disk; a hold file is not an exception.
function maskUin(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (text.length <= 4) return text ? '*'.repeat(text.length) : '';
  if (text.length <= 7) return `${text.slice(0, 1)}${'*'.repeat(text.length - 2)}${text.slice(-1)}`;
  return `${text.slice(0, 1)}${'*'.repeat(text.length - 4)}${text.slice(-3)}`;
}

// Normalise whatever the kernel handed us into the fields the policy keeps.
// Two sources exist for the same fact:
//   frame     nodeIKernelMsgListener/onKickedOffLine → {kickedInfo:{…}}
//   misc-data nodeIKernelLoginService/getLoginMiscData[key=KICKED_OFF_SETTING_FLAG]
//             → value is a *string* of {"type":"onKickedOffLine","info":{…}}
function normalizeKick(input) {
  if (!input || typeof input !== 'object') return null;
  const info = input.kickedInfo || input.info || input;
  if (!info || typeof info !== 'object') return null;
  const type = Number(info.kickedType);
  const security = Number(info.securityKickedType);
  if (!Number.isFinite(type) && !Number.isFinite(security)) return null;
  return {
    kickedType: Number.isFinite(type) ? type : null,
    securityKickedType: Number.isFinite(security) ? security : null,
    sameDevice: info.sameDevice === true,
    tipsTitle: typeof info.tipsTitle === 'string' ? info.tipsTitle.slice(0, 60) : null,
    appId: Number.isFinite(Number(info.appId)) ? Number(info.appId) : null,
    instanceId: Number.isFinite(Number(info.instanceId)) ? Number(info.instanceId) : null,
  };
}

// The misc-data value is a JSON string; a stale flag from months ago looks
// exactly like a fresh one, so callers must compare it to a baseline instead of
// trusting its presence.
function parseKickFlag(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || parsed.type !== 'onKickedOffLine') return null;
  return normalizeKick(parsed.info || parsed);
}

function emptyRecord() {
  return {
    version: HOLD_VERSION,
    reason: null,
    since: null,
    until: null,
    permanent: false,
    kickedType: null,
    securityKickedType: null,
    sameDevice: null,
    tipsTitle: null,
    instanceId: null,
    uin: null,
    kicks: 0,
    windowStart: null,
    source: null,
  };
}

function createLoginPolicy(options = {}) {
  const enabled = options.enabled !== false;
  const settings = { ...DEFAULT_POLICY, ...(options.settings || {}) };
  const file = options.file || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const io = options.fs || fs;

  let state = 'offline';
  let detail = null;
  let record = emptyRecord();

  const policy = POLICIES.includes(String(settings.kickPolicy)) ? String(settings.kickPolicy) : 'stay';
  const delayMs = Math.max(0, Number(settings.reloginDelaySec) || 0) * 1000;
  const windowMs = Math.max(0, Number(settings.reloginWindowSec) || 0) * 1000;

  function persist() {
    if (!enabled || !file) return false;
    const temp = `${file}.${process.pid}.tmp`;
    try {
      io.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      io.renameSync(temp, file);
      try {
        io.chmodSync(file, 0o600);
      } catch {
        /* best effort on filesystems without modes */
      }
      return true;
    } catch (error) {
      try {
        io.unlinkSync(temp);
      } catch {
        /* nothing to clean */
      }
      log('warn', 'login hold write failed:', error && error.message);
      return false;
    }
  }

  function load() {
    if (!enabled || !file) return record;
    let raw = null;
    try {
      raw = io.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code !== 'ENOENT') log('warn', 'login hold read failed:', error && error.message);
      return record;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      log('warn', 'login hold unreadable; ignoring');
      return record;
    }
    if (!parsed || typeof parsed !== 'object' || Number(parsed.version) !== HOLD_VERSION) {
      log('warn', 'login hold version mismatch; ignoring');
      return record;
    }
    record = { ...emptyRecord(), ...parsed };
    if (record.reason) {
      state = 'kicked';
      detail = holdDetail(record);
      log('info', 'login hold restored',
          `reason=${record.reason}`,
          `since=${record.since}`,
          `until=${record.until === null ? 'none' : record.until}`,
          `permanent=${record.permanent}`);
    }
    return record;
  }

  function holdDetail(entry) {
    return {
      reason: entry.reason,
      since: entry.since,
      until: entry.until,
      permanent: Boolean(entry.permanent),
      kickedType: entry.kickedType,
      sameDevice: entry.sameDevice,
    };
  }

  function setState(next, nextDetail) {
    const value = String(next || '');
    if (!STATES.includes(value)) return { changed: false, state };
    if (value === state) {
      // Same state, richer detail: keep the newest (a repeated kick updates
      // `since`), but do not emit a transition line twice.
      if (nextDetail) detail = nextDetail;
      return { changed: false, state, detail };
    }
    const previous = state;
    state = value;
    detail = nextDetail || null;
    return { changed: true, state, detail, previous };
  }

  function holdActive() {
    return Boolean(record.reason);
  }

  // What the supervisor and the boot path ask before submitting a login.
  function allowLogin(source) {
    if (!enabled) return { ok: true, code: 'policy-off' };
    if (!record.reason) return { ok: true, code: 'free' };
    if (record.permanent) return { ok: false, code: 'held', hold: holdDetail(record) };
    if (record.until !== null && now() < record.until) {
      return { ok: false, code: 'scheduled', hold: holdDetail(record) };
    }
    return { ok: true, code: 'relogin-window', hold: holdDetail(record) };
  }

  // A kick: record it, decide hold vs scheduled relogin, persist, go `kicked`.
  // Returns what the caller has to do next (`armTimer` → schedule one login).
  function onKick(info, context = {}) {
    const normalized = normalizeKick(info);
    const at = now();
    if (!enabled) {
      // Common mode has no hold and no supervisor: report the state so a panel
      // can show it, and write nothing.
      const transition = setState('kicked', { reason: 'kicked', source: context.source || null });
      return { hold: null, transition, armTimer: false, permanent: false, repeatInWindow: false, reloginSafe: false, policy };
    }
    record.kicks = Number(record.kicks || 0) + 1;
    const inWindow = record.windowStart !== null && at - Number(record.windowStart) < windowMs;
    const safe = reloginSafe(normalized);
    const canSchedule = enabled
      && policy === 'relogin' && delayMs > 0 && safe && !inWindow;
    record.reason = context.reason || 'kicked';
    record.since = at;
    record.until = canSchedule ? at + delayMs : null;
    record.permanent = !canSchedule;
    record.kickedType = normalized ? normalized.kickedType : null;
    record.securityKickedType = normalized ? normalized.securityKickedType : null;
    record.sameDevice = normalized ? normalized.sameDevice : null;
    record.tipsTitle = normalized ? normalized.tipsTitle : null;
    record.instanceId = normalized ? normalized.instanceId : null;
    record.uin = context.uin ? maskUin(context.uin) : record.uin || null;
    record.source = context.source || null;
    // A scheduled relogin opens the window at this kick; a kick inside an
    // existing window is the "second kick" that makes the hold permanent, so
    // the original windowStart is kept in that case.
    if (canSchedule) record.windowStart = at;
    persist();
    const transition = setState('kicked', holdDetail(record));
    return {
      hold: holdDetail(record),
      transition,
      armTimer: canSchedule,
      permanent: record.permanent,
      repeatInWindow: inWindow,
      reloginSafe: safe,
      policy,
    };
  }

  // Boot probe could not read the kick flag and `deferPolicy=hold` asked for a
  // hold instead of a login. This is *not* a kick: nothing is known about what
  // happened while the process was down, so the hold is permanent and carries
  // its own reason. The only reason to prefer this over logging in is a second
  // PC that owns the account right now — a wrong quick login would kick it off,
  // which is exactly what a silent probe cannot rule out.
  function onProbeUnknown(context = {}) {
    const at = now();
    if (!enabled) {
      const transition = setState('kicked', { reason: 'unknown-probe', source: context.source || null });
      return { hold: null, transition, permanent: false, reason: 'unknown-probe' };
    }
    record.reason = 'unknown-probe';
    record.since = at;
    record.until = null;
    // Permanent regardless of `kickPolicy`: `relogin` exists for a *known*
    // kick that is safe to take back; a probe that told us nothing is not.
    record.permanent = true;
    record.kickedType = null;
    record.securityKickedType = null;
    record.sameDevice = null;
    record.tipsTitle = null;
    record.instanceId = null;
    record.uin = context.uin ? maskUin(context.uin) : record.uin || null;
    record.source = context.source || 'boot-probe';
    persist();
    const transition = setState('kicked', holdDetail(record));
    return { hold: holdDetail(record), transition, permanent: true, reason: 'unknown-probe' };
  }

  // The session dropped without a kick: that is a network / process problem.
  // It must not be misread as a takeover, or the bot would refuse to reconnect
  // after every ISP hiccup.
  function onSessionLost(reasonDetail) {
    if (record.reason) {
      return { hold: holdDetail(record), blocked: true, transition: { changed: false, state } };
    }
    const transition = setState('offline', reasonDetail || { reason: 'session-lost' });
    return { hold: null, blocked: false, transition };
  }

  function onLoginStart(nextDetail) {
    return setState('logging-in', nextDetail);
  }

  // A successful login clears the hold. `windowStart` stays: the relogin
  // window is measured from the kick that scheduled the login, so a second
  // kick shortly after a successful relogin still ends in a permanent hold.
  function onLoginSuccess(nextDetail) {
    if (record.reason) {
      record.reason = null;
      record.since = null;
      record.until = null;
      record.permanent = false;
      record.source = null;
      persist();
    }
    return setState('online', nextDetail);
  }

  function onLoginFailed(nextDetail) {
    if (record.reason) {
      // A scheduled relogin that did not take: keep the hold so a broken
      // ticket (140022016 and friends) cannot turn into a login loop. The
      // state stays `kicked` — we are still out because of a kick, and
      // `failed` is reserved for a supervisor that ran out of attempts with
      // no hold behind it.
      record.reason = 'relogin-failed';
      record.permanent = true;
      record.until = null;
      persist();
      return setState('kicked', holdDetail(record));
    }
    return setState('failed', nextDetail);
  }

  // The single manual exit from a hold (login.resume over the local socket).
  function resume(nextDetail) {
    const cleared = record.reason;
    record = emptyRecord();
    persist();
    const transition = setState('offline', nextDetail || { reason: 'resume' });
    return { cleared, hold: null, transition };
  }

  function summary() {
    return {
      state,
      detail,
      hold: record.reason ? { ...holdDetail(record), kicks: record.kicks, source: record.source, uin: record.uin } : null,
      policy,
      windows: {
        reloginDelaySec: Math.floor(delayMs / 1000),
        reloginWindowSec: Math.floor(windowMs / 1000),
      },
      autoLoginOnStart: settings.autoLoginOnStart !== false,
      deferPolicy: DEFER_POLICIES.includes(String(settings.deferPolicy)) ? String(settings.deferPolicy) : 'login',
      enabled,
    };
  }

  return {
    STATES,
    POLICIES,
    load,
    setState,
    holdActive,
    allowLogin,
    onKick,
    onProbeUnknown,
    onSessionLost,
    onLoginStart,
    onLoginSuccess,
    onLoginFailed,
    resume,
    summary,
    get state() {
      return state;
    },
    get detail() {
      return detail;
    },
    get record() {
      return record;
    },
  };
}

// --------------------------------------------------------------- kick baseline
//
// The kick flag (`KICKED_OFF_SETTING_FLAG`) is sticky: a kick from weeks ago is
// still returned on a cold start. The only way to use it as evidence is to
// remember what it looked like the last time we accounted for it — across
// restarts, because the window that matters most is "the process was down (or
// had just restarted) while another device took the account over".
//
//   boot: read flag → compare with <data>/login-kick-baseline.json
//     no baseline        first run: only remember it, never hold
//     same signature     nothing new happened
//     empty now          the client (or our resume) cleared it: acknowledge
//     different          a kick happened while we were away → hold
//     probe failed       no evidence, no hold; frames only for this run
//
// The file (0600) is desensitised the same way as the hold: no uin, no token,
// only the kick record's own non-identifying fields plus a sha256 of the raw
// value.
function kickSignature(raw) {
  if (typeof raw !== 'string') return null;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function createKickBaseline(options = {}) {
  const file = options.file || null;
  const io = options.fs || fs;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  let record = null;
  let loaded = false;

  function read() {
    if (loaded) return record;
    loaded = true;
    if (!file) return record;
    let raw = null;
    try {
      raw = io.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code !== 'ENOENT') log('warn', 'kick baseline read failed:', error && error.message);
      return record;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      log('warn', 'kick baseline unreadable; ignoring');
      return record;
    }
    if (!parsed || typeof parsed !== 'object' || Number(parsed.version) !== BASELINE_VERSION) {
      log('warn', 'kick baseline version mismatch; ignoring');
      return record;
    }
    record = parsed;
    return record;
  }

  function write(rawValue, info, source) {
    const raw = typeof rawValue === 'string' ? rawValue : null;
    const normalized = normalizeKick(info) || {};
    record = {
      version: BASELINE_VERSION,
      // null means "we saw a kick but could not read the flag": the next boot
      // compares by instanceId instead of pretending the flag was empty.
      raw,
      sha256: kickSignature(raw),
      at: now(),
      instanceId: normalized.instanceId === undefined ? null : normalized.instanceId,
      sameDevice: normalized.sameDevice === undefined ? null : normalized.sameDevice,
      kickedType: normalized.kickedType === undefined ? null : normalized.kickedType,
      source: source || null,
    };
    loaded = true;
    if (!file) return record;
    const temp = `${file}.${process.pid}.tmp`;
    try {
      io.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      io.renameSync(temp, file);
      try {
        io.chmodSync(file, 0o600);
      } catch {
        /* best effort */
      }
    } catch (error) {
      try {
        io.unlinkSync(temp);
      } catch {
        /* nothing to clean */
      }
      log('warn', 'kick baseline write failed:', error && error.message);
    }
    return record;
  }

  return {
    load: read,
    record: write,
    get current() {
      return record;
    },
    file,
  };
}

// Pure decision table for "did a kick happen while we were not looking".
// `current` is the freshly read flag ({raw, info}) or null when the probe
// failed. Never turns "no baseline" or "no probe" into a hold on evidence it
// does not have — but `options.deferPolicy: 'hold'` turns "no probe" into a
// deliberate hold with reason `unknown-probe`, which is a *policy* decision,
// not evidence: the caller asked to prefer yielding over guessing.
function bootVerdict(persisted, current, probeOk, options = {}) {
  // Reported on every verdict, not only the deferred one: a boot log that says
  // `deferPolicy=login` on a `none` verdict is how a wrong default hides.
  const deferPolicy = DEFER_POLICIES.includes(String(options.deferPolicy))
    ? String(options.deferPolicy)
    : 'login';
  if (probeOk !== true || !current) {
    if (deferPolicy === 'hold') {
      return { action: 'hold', reason: 'unknown-probe', info: null, deferPolicy };
    }
    return { action: 'defer', reason: 'probe-failed', deferPolicy };
  }
  const raw = typeof current.raw === 'string' ? current.raw : '';
  const signature = kickSignature(raw);
  if (!persisted) return { action: 'record', reason: 'first-baseline', deferPolicy };
  // Equality first: an empty flag against an empty baseline is "same", not a
  // transition (the earlier ordering rewrote the file on every boot).
  if (persisted.sha256 && signature && persisted.sha256 === signature) {
    return { action: 'none', reason: 'same', deferPolicy };
  }
  if (!raw) {
    // Cleared since we last looked (our own resume does this). Not evidence of
    // a new kick — acknowledge it so the next comparison starts clean.
    return { action: 'cleared', reason: 'flag-cleared', deferPolicy };
  }
  // The flag is not a kick-only field: an SSO failure stores
  // `{"type":"onMSFSsoError","info":"身份验证失败…(w21)"}` in the same slot. The
  // 2026-12-14 lab run did exactly that and the old rule ("the value changed, so
  // someone kicked us") parked a healthy bot for 4.8 h. Only a record that
  // parses as `onKickedOffLine` is evidence of a kick; anything else is
  // remembered as the new baseline and treated as no kick at all.
  if (!current.info) {
    return { action: 'record', reason: 'flag-not-kick', deferPolicy };
  }
  if (!persisted.sha256 && persisted.instanceId !== null && persisted.instanceId !== undefined
      && current.info && Number(current.info.instanceId) === Number(persisted.instanceId)) {
    return { action: 'none', reason: 'same-instance', deferPolicy };
  }
  return { action: 'hold', reason: 'kicked-elsewhere', info: current.info || null, signature, deferPolicy };
}

module.exports = {
  createLoginPolicy,
  createKickBaseline,
  bootVerdict,
  kickSignature,
  BASELINE_VERSION,
  parseKickFlag,
  normalizeKick,
  reloginSafe,
  maskUin,
  STATES,
  POLICIES,
  DEFER_POLICIES,
  DEFAULT_POLICY,
  HOLD_VERSION,
};
