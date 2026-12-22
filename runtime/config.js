'use strict';
// Schema, presets and validation for <data root>/config.json.
//
// The file is the only knob on Linux: QQ's launcher strips OICQ_* environment
// variables, so anything the runtime needs to know (mode, rate limits, socket
// path) has to live here. Two modes share one schema:
//
//   common — the renderer panel, builtins, and opt-in kernel hooks. Defaults
//            are the historical ones; an existing config.json keeps working.
//   bot    — no renderer delivery, kernel hooks forced on, a small builtin
//            allowlist, test automation off. Everything else (rate limits,
//            transport) is a normal config value so a deployment can tune it
//            without touching code.
//
// Loading order is defaults → mode preset → user file, then validation. A
// preset therefore only fills what the user did not write. Two invariants are
// enforced after the merge because a "bot with the panel" or a "bot without
// kernel hooks" is not a coherent mode; both are logged as warnings.
//
// This module is pure except for loadConfig(), which reads one file. Tests
// (tests/config_test.js) exercise the merge and validation without Electron.

const fs = require('fs');
const path = require('node:path');

const MODES = ['common', 'bot'];

const LOG_LEVELS = ['error', 'warn', 'info', 'debug'];

const DEFAULT_CONFIG = {
  configVersion: 1,
  mode: 'common',
  enabled: true,
  log: { level: 'info' },
  ui: {
    enabled: true,
    hotkey: 'CmdOrCtrl+Shift+O',
    palette: 'CmdOrCtrl+K',
    accent: '#5b8cff',
    density: 'comfortable',
    dock: 'right',
    width: 344,
    autoOpen: false,
  },
  plugins: { enabled: null, disabled: [] },
  // QQ's launcher strips OICQ_*, so the bridge has a config switch as well.
  kernel: { hooks: false },
  // Frame recording (builtin: kernel-capture). Off in bot mode by default:
  // a resident process should not fill the disk unless asked.
  capture: {
    enabled: true,
    dir: null,
    maxBytes: 64 * 1024,
    rotateBytes: 128 * 1024 * 1024,
  },
  // Test-only automation. Never active in bot mode.
  test: {
    autoLogin: false,
    dumpLogin: false,
    autoOpenChat: false,
    sendSelf: '',
    sendSelfCurrent: false,
    sendSelfChat: '',
    sendText: null,
    sendSelfDry: false,
    dumpDom: false,
    dumpUi: false,
    frameDump: false,
    uiClick: [],
    sendMsg: null,
    uiCmdFile: null,
    windowBounds: null,
    markFirst: false,
    kernelProbe: null,
  },
  bot: {
    // Builtins loaded in bot mode. Order does not matter; unknown names are
    // ignored by the loader and reported here as a warning.
    builtins: ['no-update', 'kernel-capture', 'bot-bridge'],
    // P6 transport for the external bot process. `path: null` derives
    // <data root>/bot.sock; permissions are applied when the socket is created.
    transport: { type: 'unix', path: null, mode: '0600' },
    // RPC limits (T1.2); kept in config so a busy account can raise them.
    rpc: { timeoutMs: 8000, maxPending: 128 },
    // P6/T2 send pacing. 0 disables the limit for that kind.
    rate: { privatePerSecond: 1, groupPerMinute: 20, burst: 3 },
    // Inbound original-image registry (P15). `roots` is the allow-list of QQ
    // media directories; empty means no inbound image is registered at all.
    // `cacheDir` must be an absolute path both the QQ process and the OneBot
    // front-end can see at the same location (null = <data root>/images).
    image: {
      enabled: true,
      roots: [],
      cacheDir: null,
      maxBytes: 16 * 1024 * 1024,
      maxEntries: 128,
      maxTotalBytes: 256 * 1024 * 1024,
      ttlMs: 24 * 60 * 60 * 1000,
    },
    // Inbound voice (P19-B). `roots` is the allow-list of QQ's private Ptt
    // directories; empty means no inbound voice is registered at all. The
    // cache lives under bot.image.cacheDir/records so one media directory
    // serves both.
    record: {
      enabled: true,
      roots: [],
    },
    // Login policy: frames only in bot mode (no DOM injection).
    //
    // Kick policy (task 1.2). Being kicked off by another device is not a
    // network failure: logging straight back in kicks *that* device, which is
    // a login tug-of-war. `stay` (the default) yields — the bot sits on the
    // login page under a persisted hold until an operator resumes it.
    //   stay     never log in automatically after a kick
    //   relogin  log in once, `reloginDelaySec` after the kick; a second kick
    //            inside `reloginWindowSec` of the first turns the hold
    //            permanent
    login: {
      mode: 'frames',
      kickPolicy: 'stay',
      reloginDelaySec: 0,
      reloginWindowSec: 600,
      autoLoginOnStart: true,
      // What a boot probe that could not read the kick flag means.
      //
      //   login  no evidence, so log in anyway (historical behaviour: the flag
      //          is a fallback, frames are the primary source)
      //   hold   no evidence, so do not log in: write a hold with
      //          `reason=unknown-probe` and wait for an operator
      //
      // `hold` is for the one setup where a wrong auto-login is expensive: a
      // second PC owns the account, so logging in here would kick it off.
      deferPolicy: 'login',
      // Budget for one `getLoginMiscData` round trip. The kernel answers in
      // 1-2 ms on a healthy client; a stalled login service is not evidence of
      // anything, so a timeout means "no flag evidence this run" (see 1 as a
      // diagnosis knob in `archive/bot/kernel-api.md` §12.8).
      probeTimeoutMs: 4000,
      // Lab-only: let the bridge replay a recorded kick frame into the
      // observer (`login.kickReplay`). Off by default and useless in the field;
      // a headless lab has no second device to take the account over with.
      replayKick: false,
    },
    // Renderer used to forge frames: 'main' after login, 'login' before it.
    sender: 'main',
    // UI send channel (D11). `bounds` is the window box the UI path needs to
    // keep the composer laid out; bot mode has no test block, so it lives here.
    // `queueTimeoutMs` is how long a second sendText waits for the first one
    // before answering busy.
    // `eval` is a lab switch: with it off (default) the bridge refuses `ui.eval`
    // so a production bot cannot be used as a remote JS console.
    // `chatLookupMs` bounds one "find the chat row and open it" search; a miss
    // is remembered for `chatMissTtlMs` so a retrying consumer cannot spend the
    // whole budget again on the same name. `queueMax` caps waiting senders.
    ui: {
      bounds: null,
      queueTimeoutMs: 5000,
      queueMax: 16,
      composerTimeoutMs: 15000,
      chatLookupMs: 8000,
      chatMissTtlMs: 60000,
      eval: false,
    },
  },
};

const MODE_PRESETS = {
  common: {},
  bot: {
    ui: { enabled: false },
    kernel: { hooks: true },
    capture: { enabled: false },
    test: {
      autoLogin: false,
      dumpLogin: false,
      autoOpenChat: false,
      sendSelf: '',
      sendSelfCurrent: false,
    sendSelfChat: '',
    sendText: null,
      sendSelfDry: false,
      dumpDom: false,
      dumpUi: false,
    frameDump: false,
      uiClick: [],
      sendMsg: null,
      uiCmdFile: null,
      windowBounds: null,
      markFirst: false,
      kernelProbe: null,
    },
    bot: { login: { mode: 'frames' } },
  },
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, patch) {
  if (!isPlainObject(patch)) return clone(base);
  const out = clone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = merge(out[key], value);
    } else if (isPlainObject(value)) {
      out[key] = clone(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function clone(value) {
  if (Array.isArray(value)) return value.slice();
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = clone(item);
    return out;
  }
  return value;
}

// Reports keys the schema does not know about. A typo ("kernel.hook") is
// silent otherwise and looks like a broken feature.
function unknownPaths(value, reference, prefix, out, depth) {
  if (!isPlainObject(value) || !isPlainObject(reference) || depth > 4) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === '__warnings') continue;
    const next = prefix ? `${prefix}.${key}` : key;
    if (!(key in reference)) {
      out.push(next);
      continue;
    }
    unknownPaths(item, reference[key], next, out, depth + 1);
  }
}

// A window box is [x, y, width, height]. Anything else is dropped with a
// warning so a typo cannot park the main window off-screen.
function validateBounds(value, warnings, label) {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length < 4) {
    if (Array.isArray(warnings)) warnings.push(`${label}: expected [x, y, width, height]; ignoring`);
    return null;
  }
  const numbers = value.slice(0, 4).map(Number);
  if (!numbers.every((item) => Number.isFinite(item)) || numbers[2] < 320 || numbers[3] < 240) {
    if (Array.isArray(warnings)) warnings.push(`${label}: need 4 finite numbers with w>=320,h>=240; ignoring`);
    return null;
  }
  return numbers;
}

function numberIn(value, fallback, min, max, warnings, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    if (value !== undefined && value !== fallback) {
      warnings.push(`${label}: expected a number in [${min}, ${max}], got ${JSON.stringify(value)}; using ${fallback}`);
    }
    return fallback;
  }
  return number;
}

function boolOr(value, fallback, warnings, label) {
  if (typeof value === 'boolean') return value;
  if (value !== undefined) {
    warnings.push(`${label}: expected a boolean, got ${JSON.stringify(value)}; using ${fallback}`);
  }
  return fallback;
}

function stringOr(value, fallback, warnings, label) {
  if (typeof value === 'string') return value;
  if (value !== undefined) {
    warnings.push(`${label}: expected a string, got ${JSON.stringify(value)}; using ${JSON.stringify(fallback)}`);
  }
  return fallback;
}

function arrayOfStrings(value, fallback, warnings, label) {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.slice();
  if (value !== undefined) {
    warnings.push(`${label}: expected an array of strings; using the default`);
  }
  return fallback.slice();
}

// Applies the mode preset (only where the user wrote nothing), then validates
// every field and returns a normalized config. `warnings` is a list of
// human-readable lines; nothing throws, a broken field falls back to default.
function normalize(userConfig) {
  const warnings = [];
  const user = isPlainObject(userConfig) ? userConfig : {};
  if (userConfig !== undefined && !isPlainObject(userConfig)) {
    warnings.push('config: top level must be an object; using defaults');
  }

  let mode = stringOr(user.mode, 'common', warnings, 'mode').trim().toLowerCase();
  if (!MODES.includes(mode)) {
    warnings.push(`mode: unknown mode ${JSON.stringify(mode)}; using common`);
    mode = 'common';
  }

  const unknown = [];
  unknownPaths(user, DEFAULT_CONFIG, '', unknown, 0);
  if (unknown.length > 0) {
    warnings.push(`unknown keys: ${unknown.slice(0, 12).join(', ')}${unknown.length > 12 ? ` (+${unknown.length - 12})` : ''}`);
  }

  const merged = merge(merge(DEFAULT_CONFIG, MODE_PRESETS[mode] || {}), user);
  const config = merge(DEFAULT_CONFIG, merged);

  config.configVersion = numberIn(config.configVersion, 1, 1, 1000, warnings, 'configVersion');
  config.mode = mode;
  config.enabled = boolOr(config.enabled, true, warnings, 'enabled');

  config.log.level = stringOr(config.log.level, 'info', warnings, 'log.level');
  if (!LOG_LEVELS.includes(config.log.level)) {
    warnings.push(`log.level: unknown level ${JSON.stringify(config.log.level)}; using info`);
    config.log.level = 'info';
  }

  config.kernel.hooks = boolOr(config.kernel.hooks, false, warnings, 'kernel.hooks');

  config.capture.enabled = boolOr(config.capture.enabled, true, warnings, 'capture.enabled');
  config.capture.dir = config.capture.dir === null
    ? null
    : stringOr(config.capture.dir, null, warnings, 'capture.dir');
  config.capture.maxBytes = numberIn(config.capture.maxBytes, 64 * 1024, 4096, 4 * 1024 * 1024, warnings, 'capture.maxBytes');
  config.capture.rotateBytes = numberIn(
    config.capture.rotateBytes, 128 * 1024 * 1024, config.capture.maxBytes, 8 * 1024 * 1024 * 1024, warnings, 'capture.rotateBytes',
  );

  config.ui.enabled = boolOr(config.ui.enabled, true, warnings, 'ui.enabled');
  config.plugins.disabled = arrayOfStrings(config.plugins.disabled, [], warnings, 'plugins.disabled');
  if (config.plugins.enabled !== null && config.plugins.enabled !== undefined) {
    config.plugins.enabled = arrayOfStrings(config.plugins.enabled, null, warnings, 'plugins.enabled');
  } else {
    config.plugins.enabled = null;
  }

  config.bot.builtins = arrayOfStrings(config.bot.builtins, DEFAULT_CONFIG.bot.builtins, warnings, 'bot.builtins');
  config.bot.transport.type = stringOr(config.bot.transport.type, 'unix', warnings, 'bot.transport.type');
  if (!['unix', 'none'].includes(config.bot.transport.type)) {
    warnings.push(`bot.transport.type: unsupported ${JSON.stringify(config.bot.transport.type)}; using unix`);
    config.bot.transport.type = 'unix';
  }
  config.bot.transport.path = config.bot.transport.path === null
    ? null
    : stringOr(config.bot.transport.path, null, warnings, 'bot.transport.path');
  config.bot.transport.mode = stringOr(config.bot.transport.mode, '0600', warnings, 'bot.transport.mode');
  if (!/^0?[0-7]{3,4}$/.test(config.bot.transport.mode)) {
    warnings.push('bot.transport.mode: expected an octal string like "0600"; using "0600"');
    config.bot.transport.mode = '0600';
  }

  config.bot.rpc.timeoutMs = numberIn(config.bot.rpc.timeoutMs, 8000, 100, 120000, warnings, 'bot.rpc.timeoutMs');
  config.bot.rpc.maxPending = numberIn(config.bot.rpc.maxPending, 128, 1, 4096, warnings, 'bot.rpc.maxPending');

  config.bot.rate.privatePerSecond = numberIn(
    config.bot.rate.privatePerSecond, 1, 0, 100, warnings, 'bot.rate.privatePerSecond',
  );
  config.bot.rate.groupPerMinute = numberIn(
    config.bot.rate.groupPerMinute, 20, 0, 6000, warnings, 'bot.rate.groupPerMinute',
  );
  config.bot.rate.burst = numberIn(config.bot.rate.burst, 3, 1, 100, warnings, 'bot.rate.burst');

  config.bot.image.enabled = boolOr(config.bot.image.enabled, true, warnings, 'bot.image.enabled');
  const imageRoots = arrayOfStrings(config.bot.image.roots, [], warnings, 'bot.image.roots');
  const absoluteRoots = imageRoots.filter((root) => path.isAbsolute(root) && !root.includes('\0'));
  if (absoluteRoots.length !== imageRoots.length) {
    warnings.push('bot.image.roots: only absolute paths without NUL are used');
  }
  config.bot.image.roots = [...new Set(absoluteRoots.map((root) => path.normalize(root)))];
  if (config.bot.image.cacheDir !== null && config.bot.image.cacheDir !== undefined) {
    config.bot.image.cacheDir = stringOr(config.bot.image.cacheDir, null, warnings, 'bot.image.cacheDir');
    if (config.bot.image.cacheDir !== null && !path.isAbsolute(config.bot.image.cacheDir)) {
      warnings.push('bot.image.cacheDir: expected an absolute path; using <data root>/images');
      config.bot.image.cacheDir = null;
    }
  } else {
    config.bot.image.cacheDir = null;
  }
  config.bot.image.maxBytes = numberIn(
    config.bot.image.maxBytes, 16 * 1024 * 1024, 1024, 1024 * 1024 * 1024, warnings, 'bot.image.maxBytes',
  );
  config.bot.image.maxEntries = numberIn(
    config.bot.image.maxEntries, 128, 1, 4096, warnings, 'bot.image.maxEntries',
  );
  config.bot.image.maxTotalBytes = numberIn(
    config.bot.image.maxTotalBytes, 256 * 1024 * 1024, 0, 8 * 1024 * 1024 * 1024, warnings,
    'bot.image.maxTotalBytes',
  );
  if (config.bot.image.maxTotalBytes < config.bot.image.maxBytes) {
    warnings.push('bot.image.maxTotalBytes: raised to maxBytes (one image must fit)');
    config.bot.image.maxTotalBytes = config.bot.image.maxBytes;
  }
  config.bot.image.ttlMs = numberIn(
    config.bot.image.ttlMs, 24 * 60 * 60 * 1000, 0, 7 * 24 * 60 * 60 * 1000, warnings, 'bot.image.ttlMs',
  );

  config.bot.record.enabled = boolOr(config.bot.record.enabled, true, warnings, 'bot.record.enabled');
  const recordRoots = arrayOfStrings(config.bot.record.roots, [], warnings, 'bot.record.roots');
  const absoluteRecordRoots = recordRoots.filter((root) => path.isAbsolute(root) && !root.includes('\0'));
  if (absoluteRecordRoots.length !== recordRoots.length) {
    warnings.push('bot.record.roots: only absolute paths without NUL are used');
  }
  config.bot.record.roots = [...new Set(absoluteRecordRoots.map((root) => path.resolve(root)))];

  config.bot.ui.bounds = validateBounds(config.bot.ui.bounds, warnings, 'bot.ui.bounds')
    || validateBounds(config.test && config.test.windowBounds, [], 'test.windowBounds');
  config.bot.ui.queueTimeoutMs = numberIn(
    config.bot.ui.queueTimeoutMs, 5000, 0, 120000, warnings, 'bot.ui.queueTimeoutMs',
  );
  config.bot.ui.composerTimeoutMs = numberIn(
    config.bot.ui.composerTimeoutMs, 15000, 100, 120000, warnings, 'bot.ui.composerTimeoutMs',
  );
  config.bot.ui.queueMax = numberIn(
    config.bot.ui.queueMax, 16, 1, 1024, warnings, 'bot.ui.queueMax',
  );
  config.bot.ui.chatLookupMs = numberIn(
    config.bot.ui.chatLookupMs, 8000, 1000, 60000, warnings, 'bot.ui.chatLookupMs',
  );
  config.bot.ui.chatMissTtlMs = numberIn(
    config.bot.ui.chatMissTtlMs, 60000, 0, 3600000, warnings, 'bot.ui.chatMissTtlMs',
  );
  config.bot.ui.eval = Boolean(config.bot.ui.eval);

  config.bot.login.mode = stringOr(config.bot.login.mode, 'frames', warnings, 'bot.login.mode');
  if (!['frames', 'dom'].includes(config.bot.login.mode)) {
    warnings.push(`bot.login.mode: unknown ${JSON.stringify(config.bot.login.mode)}; using frames`);
    config.bot.login.mode = 'frames';
  }
  if (config.bot.login.mode !== 'frames') {
    warnings.push('bot.login.mode: bot mode only supports frames; using frames');
    config.bot.login.mode = 'frames';
  }

  config.bot.login.kickPolicy = stringOr(
    config.bot.login.kickPolicy, 'stay', warnings, 'bot.login.kickPolicy',
  );
  if (!['stay', 'relogin'].includes(config.bot.login.kickPolicy)) {
    warnings.push(`bot.login.kickPolicy: unknown ${JSON.stringify(config.bot.login.kickPolicy)}; using "stay"`);
    config.bot.login.kickPolicy = 'stay';
  }
  config.bot.login.reloginDelaySec = numberIn(
    config.bot.login.reloginDelaySec, 0, 0, 86400, warnings, 'bot.login.reloginDelaySec',
  );
  config.bot.login.reloginWindowSec = numberIn(
    config.bot.login.reloginWindowSec, 600, 0, 604800, warnings, 'bot.login.reloginWindowSec',
  );
  config.bot.login.autoLoginOnStart = boolOr(
    config.bot.login.autoLoginOnStart, true, warnings, 'bot.login.autoLoginOnStart',
  );
  config.bot.login.replayKick = boolOr(
    config.bot.login.replayKick, false, warnings, 'bot.login.replayKick',
  );
  config.bot.login.probeTimeoutMs = numberIn(
    config.bot.login.probeTimeoutMs, 4000, 1, 30000, warnings, 'bot.login.probeTimeoutMs',
  );
  // A failed boot probe is "no evidence", not "no kick". `login` keeps the old
  // behaviour (log in, frames are the evidence source); `hold` refuses to log
  // in, because the only reason to distrust a silent probe is a second PC that
  // would be kicked off by a wrong quick login.
  config.bot.login.deferPolicy = stringOr(
    config.bot.login.deferPolicy, 'login', warnings, 'bot.login.deferPolicy',
  );
  if (!['login', 'hold'].includes(config.bot.login.deferPolicy)) {
    warnings.push(`bot.login.deferPolicy: unknown ${JSON.stringify(config.bot.login.deferPolicy)}; using "login"`);
    config.bot.login.deferPolicy = 'login';
  }

  const sender = config.bot.sender;
  if (!(sender === 'main' || sender === 'login' || Number.isInteger(sender))) {
    warnings.push(`bot.sender: expected "main", "login" or a webContents id; using "main"`);
    config.bot.sender = 'main';
  }

  // Mode invariants. A bot has no panel and must see frames; if the file says
  // otherwise, the mode wins and the conflict is reported.
  if (mode === 'bot') {
    if (config.ui.enabled) {
      warnings.push('bot mode: ui.enabled forced to false (no renderer delivery in bot mode)');
      config.ui.enabled = false;
    }
    if (!config.kernel.hooks) {
      warnings.push('bot mode: kernel.hooks forced to true (frames are the only API surface)');
      config.kernel.hooks = true;
    }
    if (config.bot.login.mode !== 'frames') config.bot.login.mode = 'frames';
    const test = config.test || {};
    const dirty = Object.keys(test).filter((key) => test[key] && test[key] !== '' && test[key] !== null);
    if (dirty.length > 0) {
      warnings.push(`bot mode: test automation ignored (${dirty.join(', ')})`);
      for (const key of Object.keys(test)) {
        test[key] = key === 'sendSelf' ? '' : key === 'kernelProbe' ? null : false;
      }
    }
  }

  config.__warnings = warnings;
  return config;
}

function loadConfig(file) {
  let raw = null;
  let readError = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code !== 'ENOENT') readError = error;
  }
  const config = normalize(raw || {});
  if (readError) {
    config.__warnings.unshift(`config: cannot read ${file}: ${readError.message}; using defaults`);
  }
  return { config, warnings: config.__warnings };
}

module.exports = {
  DEFAULT_CONFIG,
  MODE_PRESETS,
  MODES,
  LOG_LEVELS,
  merge,
  normalize,
  loadConfig,
};
