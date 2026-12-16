'use strict';
// Harness for runtime/login-policy.js — the kick state machine, the persisted
// hold, the relogin window and the reason whitelist (task 1.2/1.3).
//
//   node tests/login_policy_test.js
//
// The real shapes come from a captured kick (kernel-api.md «登录态»):
//   nodeIKernelMsgListener/onKickedOffLine {kickedInfo:{appId:1001,
//     instanceId, sameDevice:false, tipsTitle:"下线通知", kickedType:0,
//     securityKickedType:0}}

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createLoginPolicy, createKickBaseline, bootVerdict, kickSignature,
  parseKickFlag, maskUin, reloginSafe, HOLD_VERSION, BASELINE_VERSION,
} = require(path.join(__dirname, '..', 'runtime', 'login-policy.js'));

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

const KICK_INFO = {
  appId: 1001,
  instanceId: 10001,
  sameDevice: false,
  tipsTitle: '下线通知',
  tipsDesc: '您的账号已在另一台终端登录。',
  kickedType: 0,
  securityKickedType: 0,
};

function tempFile(name = 'login-hold.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-hold-'));
  return path.join(dir, name);
}

function make(options = {}) {
  const clock = { t: 1_000_000 };
  const policy = createLoginPolicy({
    enabled: options.enabled !== false,
    settings: { kickPolicy: 'stay', reloginDelaySec: 0, reloginWindowSec: 600, ...(options.settings || {}) },
    file: options.file === undefined ? tempFile() : options.file,
    now: () => clock.t,
    log: () => {},
  });
  return { policy, clock };
}

check('defaults are stay + no timer, and a kick is permanent', () => {
  const { policy } = make();
  const decision = policy.onKick(KICK_INFO, { source: 'frame' });
  assert.strictEqual(policy.state, 'kicked');
  assert.strictEqual(decision.permanent, true);
  assert.strictEqual(decision.armTimer, false);
  assert.strictEqual(decision.reloginSafe, true);
  assert.strictEqual(policy.allowLogin('boot').ok, false);
  assert.strictEqual(policy.allowLogin('boot').code, 'held');
});

check('the hold survives a process restart (systemd included)', () => {
  const file = tempFile();
  const first = make({ file }).policy;
  first.onKick(KICK_INFO, { source: 'frame', uin: '1000000798' });
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(written.version, HOLD_VERSION);
  assert.strictEqual(written.reason, 'kicked');
  assert.strictEqual(written.permanent, true);
  assert.strictEqual(written.until, null);
  assert.ok(written.since > 0);
  // The uin never lands on disk in the clear.
  assert.strictEqual(written.uin, '1******798');
  assert.ok(!JSON.stringify(written).includes('1000000798'));

  const second = make({ file }).policy;
  second.load();
  assert.strictEqual(second.state, 'kicked');
  assert.strictEqual(second.holdActive(), true);
  assert.strictEqual(second.allowLogin('boot').code, 'held');
});

check('resume clears the hold and lets a login through', () => {
  const file = tempFile();
  const policy = make({ file }).policy;
  policy.onKick(KICK_INFO, { source: 'frame' });
  const resumed = policy.resume();
  assert.strictEqual(resumed.cleared, 'kicked');
  assert.strictEqual(policy.state, 'offline');
  assert.strictEqual(policy.holdActive(), false);
  assert.strictEqual(policy.allowLogin('resume').ok, true);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(onDisk.reason, null);
});

check('relogin mode schedules exactly one login after the delay', () => {
  const { policy, clock } = make({ settings: { kickPolicy: 'relogin', reloginDelaySec: 120 } });
  const decision = policy.onKick(KICK_INFO, { source: 'frame' });
  assert.strictEqual(decision.armTimer, true);
  assert.strictEqual(decision.hold.until, clock.t + 120_000);
  // Before the deadline nothing may log in...
  assert.strictEqual(policy.allowLogin('tick').code, 'scheduled');
  clock.t += 119_000;
  assert.strictEqual(policy.allowLogin('tick').code, 'scheduled');
  // ...at the deadline the single attempt is allowed.
  clock.t += 1_000;
  assert.strictEqual(policy.allowLogin('tick').ok, true);
  assert.strictEqual(policy.allowLogin('tick').code, 'relogin-window');
});

check('a second kick inside the window is a permanent hold', () => {
  const { policy, clock } = make({ settings: { kickPolicy: 'relogin', reloginDelaySec: 120 } });
  policy.onKick(KICK_INFO, { source: 'frame' });
  clock.t += 120_000;
  policy.onLoginSuccess({ via: 'frames' });
  assert.strictEqual(policy.state, 'online');
  assert.strictEqual(policy.holdActive(), false);
  // Kicked again 200 s after the first kick, i.e. inside the 600 s window.
  clock.t += 80_000;
  const second = policy.onKick(KICK_INFO, { source: 'frame' });
  assert.strictEqual(second.permanent, true);
  assert.strictEqual(second.armTimer, false);
  assert.strictEqual(second.repeatInWindow, true);
});

check('a kick after the window is a fresh decision', () => {
  const { policy, clock } = make({ settings: { kickPolicy: 'relogin', reloginDelaySec: 120 } });
  policy.onKick(KICK_INFO, { source: 'frame' });
  clock.t += 120_000;
  policy.onLoginSuccess({ via: 'frames' });
  clock.t += 700_000;
  const later = policy.onKick(KICK_INFO, { source: 'frame' });
  assert.strictEqual(later.permanent, false);
  assert.strictEqual(later.armTimer, true);
});

check('relogin mode with a zero delay never logs back in', () => {
  const { policy } = make({ settings: { kickPolicy: 'relogin', reloginDelaySec: 0 } });
  const decision = policy.onKick(KICK_INFO, { source: 'frame' });
  assert.strictEqual(decision.armTimer, false);
  assert.strictEqual(decision.permanent, true);
});

check('a failed scheduled relogin stays held instead of looping', () => {
  const { policy, clock } = make({ settings: { kickPolicy: 'relogin', reloginDelaySec: 60 } });
  policy.onKick(KICK_INFO, { source: 'frame' });
  clock.t += 60_000;
  policy.onLoginFailed({ reason: 'relogin-failed', code: 'quick-login-failed' });
  // Still `kicked`: the reason we are out is unchanged, only the hold hardened.
  assert.strictEqual(policy.state, 'kicked');
  assert.strictEqual(policy.holdActive(), true);
  assert.strictEqual(policy.summary().hold.reason, 'relogin-failed');
  assert.strictEqual(policy.allowLogin('boot').code, 'held');
});

check('security and same-device kicks are never relogin-safe', () => {
  assert.strictEqual(reloginSafe(KICK_INFO), true);
  assert.strictEqual(reloginSafe({ ...KICK_INFO, securityKickedType: 1 }), false);
  assert.strictEqual(reloginSafe({ ...KICK_INFO, sameDevice: true }), false);
  assert.strictEqual(reloginSafe({ ...KICK_INFO, kickedType: 7 }), false);
  assert.strictEqual(reloginSafe(null), false);

  const { policy } = make({ settings: { kickPolicy: 'relogin', reloginDelaySec: 60 } });
  const decision = policy.onKick({ ...KICK_INFO, securityKickedType: 2 }, { source: 'frame' });
  assert.strictEqual(decision.reloginSafe, false);
  assert.strictEqual(decision.armTimer, false);
  assert.strictEqual(decision.permanent, true);
  assert.strictEqual(policy.summary().hold.kickedType, 0);
});

check('a session loss without a kick is not a hold', () => {
  const { policy } = make();
  policy.onLoginSuccess({ via: 'window' });
  const lost = policy.onSessionLost({ reason: 'main-window-gone' });
  assert.strictEqual(lost.blocked, false);
  assert.strictEqual(policy.state, 'offline');
  assert.strictEqual(policy.allowLogin('session-lost').ok, true);
  assert.strictEqual(policy.holdActive(), false);
});

check('a session loss while kicked stays kicked', () => {
  const { policy } = make();
  policy.onKick(KICK_INFO, { source: 'frame' });
  const lost = policy.onSessionLost({ reason: 'main-window-gone' });
  assert.strictEqual(lost.blocked, true);
  assert.strictEqual(policy.state, 'kicked');
});

check('the misc-data flag parses only a real kick record', () => {
  const value = JSON.stringify({ type: 'onKickedOffLine', info: KICK_INFO });
  const parsed = parseKickFlag(value);
  assert.strictEqual(parsed.kickedType, 0);
  assert.strictEqual(parsed.sameDevice, false);
  assert.strictEqual(parseKickFlag(''), null);
  assert.strictEqual(parseKickFlag('not json'), null);
  assert.strictEqual(parseKickFlag(JSON.stringify({ type: 'onLoginState' })), null);
});

check('state transitions are reported once and validated', () => {
  const { policy } = make();
  assert.strictEqual(policy.setState('online', { via: 'test' }).changed, true);
  assert.strictEqual(policy.setState('online', { via: 'test' }).changed, false);
  assert.strictEqual(policy.setState('nonsense').changed, false);
  assert.strictEqual(policy.state, 'online');
});

check('common mode never writes or restores a hold', () => {
  const file = tempFile();
  const policy = make({ enabled: false, file }).policy;
  policy.onKick(KICK_INFO, { source: 'frame' });
  assert.strictEqual(policy.allowLogin('boot').ok, true);
  assert.strictEqual(policy.holdActive(), false);
  assert.strictEqual(fs.existsSync(file), false);
});

check('a corrupt hold file is ignored, not fatal', () => {
  const file = tempFile();
  fs.writeFileSync(file, '{not json');
  const policy = make({ file }).policy;
  policy.load();
  assert.strictEqual(policy.state, 'offline');
  assert.strictEqual(policy.allowLogin('boot').ok, true);
});

check('uin masking keeps enough to identify, not enough to leak', () => {
  assert.strictEqual(maskUin('1000000798'), '1******798');
  assert.strictEqual(maskUin('12345'), '1***5');
  assert.strictEqual(maskUin('123'), '***');
  assert.strictEqual(maskUin(''), '');
  assert.strictEqual(maskUin(null), '');
});

// ------------------------------------------------------------ kick baseline
// The scenario the baseline exists for: the process is down (or has just
// restarted) while another device takes the account over. Re-seeding the
// baseline from the already-changed flag would call that "nothing new" and
// quick-login straight over the other device.

const FLAG_OLD = JSON.stringify({ type: 'onKickedOffLine', info: { ...KICK_INFO, instanceId: 111 } });
const FLAG_NEW = JSON.stringify({ type: 'onKickedOffLine', info: { ...KICK_INFO, instanceId: 222 } });

function makeBaseline(options = {}) {
  const file = options.file === undefined ? tempFile('login-kick-baseline.json') : options.file;
  const clock = { t: 1_000_000 };
  return {
    file,
    clock,
    store: createKickBaseline({ file, now: () => clock.t, log: () => {} }),
  };
}

check('baseline: no file, first run only records and never holds', () => {
  const { store, file } = makeBaseline();
  const persisted = store.load();
  assert.strictEqual(persisted, null);
  const verdict = bootVerdict(persisted, { raw: FLAG_OLD, info: parseKickFlag(FLAG_OLD) }, true);
  assert.strictEqual(verdict.action, 'record');
  assert.strictEqual(verdict.reason, 'first-baseline');
  // Recording it must make the next boot "same".
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(written.version, BASELINE_VERSION);
  assert.strictEqual(written.sha256, kickSignature(FLAG_OLD));
  assert.strictEqual(written.instanceId, 111);
  assert.deepStrictEqual(Object.keys(written).sort(), [
    'at', 'instanceId', 'kickedType', 'raw', 'sameDevice', 'sha256', 'source', 'version',
  ]);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
});

check('baseline: an unchanged flag is not a new kick', () => {
  const { store } = makeBaseline();
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  const verdict = bootVerdict(store.load(), { raw: FLAG_OLD, info: parseKickFlag(FLAG_OLD) }, true);
  assert.strictEqual(verdict.action, 'none');
  assert.strictEqual(verdict.reason, 'same');
});

check('baseline: a changed flag across a restart is kicked-elsewhere', () => {
  const { store } = makeBaseline();
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  const verdict = bootVerdict(store.load(), { raw: FLAG_NEW, info: parseKickFlag(FLAG_NEW) }, true);
  assert.strictEqual(verdict.action, 'hold');
  assert.strictEqual(verdict.reason, 'kicked-elsewhere');
  assert.strictEqual(verdict.info.instanceId, 222);
});

check('baseline: empty against empty is "same", not a transition', () => {
  const { store } = makeBaseline();
  store.record('', null, 'boot-first-baseline');
  const verdict = bootVerdict(store.load(), { raw: '', info: null }, true);
  assert.strictEqual(verdict.action, 'none');
  assert.strictEqual(verdict.reason, 'same');
});

check('baseline: a cleared flag is acknowledged, not a kick', () => {
  const { store } = makeBaseline();
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  const verdict = bootVerdict(store.load(), { raw: '', info: null }, true);
  assert.strictEqual(verdict.action, 'cleared');
});

check('baseline: a failed probe is never evidence', () => {
  const { store } = makeBaseline();
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  assert.strictEqual(bootVerdict(store.load(), null, false).action, 'defer');
  assert.strictEqual(bootVerdict(store.load(), { raw: FLAG_NEW, info: null }, false).action, 'defer');
  // No baseline at all + failed probe: still defer, never hold.
  assert.strictEqual(bootVerdict(null, null, false).action, 'defer');
});

// ------------------------------------------------------------ deferPolicy
// `defer` is the only branch that used to continue into `autoLoginOnStart`
// with no evidence at all. `deferPolicy` decides what that means: `login`
// (default) keeps logging in, `hold` parks the bot instead.

check('deferPolicy=login: a failed probe still logs in (default behaviour)', () => {
  const { store } = makeBaseline();
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  const verdict = bootVerdict(store.load(), null, false, { deferPolicy: 'login' });
  assert.strictEqual(verdict.action, 'defer');
  assert.strictEqual(verdict.reason, 'probe-failed');
  assert.strictEqual(verdict.deferPolicy, 'login');
  // The default is `login`: an option-less call must not start holding.
  assert.strictEqual(bootVerdict(store.load(), null, false).action, 'defer');
  // An unknown spelling degrades to the default, not to a hold.
  assert.strictEqual(bootVerdict(store.load(), null, false, { deferPolicy: 'maybe' }).action, 'defer');
  // Nothing was written: the boot path has no hold to honour.
  const policy = make().policy;
  assert.strictEqual(policy.holdActive(), false);
  assert.strictEqual(policy.allowLogin('boot').ok, true);
});

check('deferPolicy=hold: a failed probe becomes reason=unknown-probe', () => {
  const { store } = makeBaseline();
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  const verdict = bootVerdict(store.load(), null, false, { deferPolicy: 'hold' });
  assert.strictEqual(verdict.action, 'hold');
  assert.strictEqual(verdict.reason, 'unknown-probe');
  assert.strictEqual(verdict.info, null);
  assert.strictEqual(verdict.deferPolicy, 'hold');
  // Same for a probe that returned a body we could not use.
  assert.strictEqual(bootVerdict(store.load(), { raw: FLAG_NEW, info: null }, false,
      { deferPolicy: 'hold' }).reason, 'unknown-probe');
  // A successful probe is decided by the flag alone: the policy is not reached.
  assert.strictEqual(bootVerdict(store.load(), { raw: FLAG_NEW, info: parseKickFlag(FLAG_NEW) }, true,
      { deferPolicy: 'hold' }).action, 'hold');
  assert.strictEqual(bootVerdict(store.load(), { raw: FLAG_OLD, info: parseKickFlag(FLAG_OLD) }, true,
      { deferPolicy: 'hold' }).action, 'none');
});

check('unknown-probe writes a permanent hold that refuses every login', () => {
  const file = tempFile();
  // `relogin` must not schedule anything here: there is no kick to take back.
  const { policy } = make({ file, settings: { kickPolicy: 'relogin', reloginDelaySec: 60 } });
  const decision = policy.onProbeUnknown({ source: 'boot-probe', uin: '1000000798' });
  assert.strictEqual(decision.reason, 'unknown-probe');
  assert.strictEqual(decision.permanent, true);
  assert.strictEqual(policy.state, 'kicked');
  assert.strictEqual(policy.allowLogin('boot').ok, false);
  assert.strictEqual(policy.allowLogin('boot').code, 'held');
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(written.reason, 'unknown-probe');
  assert.strictEqual(written.permanent, true);
  assert.strictEqual(written.until, null);
  assert.strictEqual(written.source, 'boot-probe');
  // Desensitised like every other hold: no raw uin on disk.
  assert.strictEqual(written.uin, maskUin('1000000798'));
  assert.ok(!fs.readFileSync(file, 'utf8').includes('1000000798'));

  // The next process restores it and still refuses, until resume.
  const restarted = make({ file }).policy;
  restarted.load();
  assert.strictEqual(restarted.holdActive(), true);
  assert.strictEqual(restarted.state, 'kicked');
  assert.strictEqual(restarted.allowLogin('boot').ok, false);
  restarted.resume({ reason: 'resume' });
  assert.strictEqual(restarted.allowLogin('boot').ok, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).reason, null);
});

check('unknown-probe is its own reason, not a kick', () => {
  const { policy } = make();
  policy.onProbeUnknown({ source: 'boot-probe' });
  const summary = policy.summary();
  assert.strictEqual(summary.hold.reason, 'unknown-probe');
  assert.strictEqual(summary.hold.kickedType, null);
  assert.strictEqual(summary.hold.sameDevice, null);
  // kickPolicy=stay would also be permanent, so prove the gate is the reason:
  // a successful login clears it like any other hold.
  policy.onLoginSuccess({ via: 'window' });
  assert.strictEqual(policy.holdActive(), false);
  assert.strictEqual(policy.state, 'online');
});

check('baseline: a changed flag that is not a kick record is never a hold', () => {
  // 2026-12-14 lab: an SSO failure (w21) lands in the same flag slot and the old
  // rule held on it, parking a healthy bot for 4.8 h.
  const SSO = JSON.stringify({ type: 'onMSFSsoError', info: '身份验证失败，请你重新登录。(w21)' });
  const { store } = makeBaseline();
  store.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  assert.strictEqual(parseKickFlag(SSO), null);
  const verdict = bootVerdict(store.load(), { raw: SSO, info: parseKickFlag(SSO) }, true);
  assert.strictEqual(verdict.action, 'record');
  assert.strictEqual(verdict.reason, 'flag-not-kick');
  // Recording it makes the next boot "same", so the false hold cannot even be
  // deferred to the run after.
  store.record(SSO, parseKickFlag(SSO), 'boot-flag-not-kick');
  assert.strictEqual(bootVerdict(store.load(), { raw: SSO, info: parseKickFlag(SSO) }, true).action, 'none');
  // A parseable kick in the same slot still holds.
  assert.strictEqual(bootVerdict(store.load(), { raw: FLAG_NEW, info: parseKickFlag(FLAG_NEW) }, true).action, 'hold');
  // Unknown JSON shape (no type field) is not a kick either.
  const odd = JSON.stringify({ info: { kickedType: 0 } });
  assert.strictEqual(bootVerdict(store.load(), { raw: odd, info: parseKickFlag(odd) }, true).action, 'record');
});

check('baseline: without a baseline a sticky old flag is only recorded', () => {
  // This is the regression that used to turn a months-old flag into a hold:
  // kickProbeFresh() seeded the baseline with '' and then compared.
  const verdict = bootVerdict(null, { raw: FLAG_OLD, info: parseKickFlag(FLAG_OLD) }, true);
  assert.strictEqual(verdict.action, 'record');
});

check('baseline: an unreadable flag is remembered by instanceId', () => {
  const { store } = makeBaseline();
  store.record(null, parseKickFlag(FLAG_NEW), 'kick-frame-no-flag');
  assert.strictEqual(store.current.sha256, null);
  assert.strictEqual(store.current.instanceId, 222);
  const same = bootVerdict(store.load(), { raw: FLAG_NEW, info: parseKickFlag(FLAG_NEW) }, true);
  assert.strictEqual(same.action, 'none');
  assert.strictEqual(same.reason, 'same-instance');
  const other = bootVerdict(store.load(), { raw: FLAG_OLD, info: parseKickFlag(FLAG_OLD) }, true);
  assert.strictEqual(other.action, 'hold');
});

check('baseline: resume updates it so the next boot does not re-hold', () => {
  const cleared = makeBaseline().store;
  cleared.record(FLAG_OLD, parseKickFlag(FLAG_OLD), 'boot-first-baseline');
  cleared.record(FLAG_NEW, parseKickFlag(FLAG_NEW), 'kick-frame');
  // resume: the misc-data clear landed, so the flag now reads empty.
  cleared.record('', null, 'resume');
  // Same signature as the recorded empty baseline: nothing new to decide.
  assert.strictEqual(bootVerdict(cleared.load(), { raw: '', info: null }, true).action, 'none');

  // resume where the clear did *not* land: the flag still returns the kick we
  // already accounted for. The baseline must hold that value, not '', or the
  // next boot would read "changed" and hold on our own resume.
  const stubborn = makeBaseline().store;
  stubborn.record(FLAG_NEW, parseKickFlag(FLAG_NEW), 'kick-frame');
  stubborn.record(FLAG_NEW, parseKickFlag(FLAG_NEW), 'resume');
  assert.strictEqual(bootVerdict(stubborn.load(), { raw: FLAG_NEW, info: parseKickFlag(FLAG_NEW) }, true).action, 'none');
});

check('baseline: a corrupt file is ignored, not fatal', () => {
  const { file } = makeBaseline();
  fs.writeFileSync(file, '{"version":1,');
  const store = createKickBaseline({ file, log: () => {} });
  assert.strictEqual(store.load(), null);
  assert.strictEqual(bootVerdict(store.load(), { raw: FLAG_OLD, info: null }, true).action, 'record');
});

for (const line of checks) console.log(line);
console.log(`login_policy: ${checks.filter((line) => line.startsWith('ok')).length}/${checks.length} ok`);
