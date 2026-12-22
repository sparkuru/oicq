'use strict';
// Harness for runtime/config.js — schema, mode presets, validation.
//
//   node tests/config_test.js

const assert = require('assert');
const path = require('path');

const { DEFAULT_CONFIG, MODES, normalize } = require(path.join(__dirname, '..', 'runtime', 'config.js'));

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

check('empty config is common mode with historical defaults', () => {
  const config = normalize({});
  assert.strictEqual(config.mode, 'common');
  assert.strictEqual(config.ui.enabled, true);
  assert.strictEqual(config.kernel.hooks, false);
  assert.strictEqual(config.capture.enabled, true);
  assert.strictEqual(config.bot.transport.type, 'unix');
  assert.strictEqual(config.bot.rate.privatePerSecond, 1);
  assert.strictEqual(config.bot.rate.groupPerMinute, 20);
  assert.strictEqual(config.bot.rpc.timeoutMs, 8000);
  assert.deepStrictEqual(config.__warnings, []);
});

check('existing config.json without mode keeps working', () => {
  const config = normalize({
    log: { level: 'debug' },
    kernel: { hooks: true },
    test: { autoLogin: true },
  });
  assert.strictEqual(config.mode, 'common');
  assert.strictEqual(config.log.level, 'debug');
  assert.strictEqual(config.kernel.hooks, true);
  assert.strictEqual(config.test.autoLogin, true);
  assert.strictEqual(config.ui.enabled, true);
});

check('bot mode applies the preset', () => {
  const config = normalize({ mode: 'bot' });
  assert.strictEqual(config.mode, 'bot');
  assert.strictEqual(config.ui.enabled, false);
  assert.strictEqual(config.kernel.hooks, true);
  assert.strictEqual(config.capture.enabled, false);
  assert.deepStrictEqual(config.bot.builtins, ['no-update', 'kernel-capture', 'bot-bridge']);
  assert.strictEqual(config.bot.login.mode, 'frames');
  // Yielding to another device is the default: a kick never logs back in.
  assert.strictEqual(config.bot.login.kickPolicy, 'stay');
  assert.strictEqual(config.bot.login.reloginDelaySec, 0);
  assert.strictEqual(config.bot.login.reloginWindowSec, 600);
  assert.strictEqual(config.bot.login.autoLoginOnStart, true);
});

check('login kick policy is validated like any other bot value', () => {
  const defaults = normalize({});
  assert.strictEqual(defaults.bot.login.kickPolicy, 'stay');

  const relogin = normalize({
    mode: 'bot',
    bot: { login: { kickPolicy: 'relogin', reloginDelaySec: 120, reloginWindowSec: 60, autoLoginOnStart: false } },
  });
  assert.strictEqual(relogin.bot.login.kickPolicy, 'relogin');
  assert.strictEqual(relogin.bot.login.reloginDelaySec, 120);
  assert.strictEqual(relogin.bot.login.reloginWindowSec, 60);
  assert.strictEqual(relogin.bot.login.autoLoginOnStart, false);

  const probe = normalize({ bot: { login: { probeTimeoutMs: 1 } } });
  assert.strictEqual(probe.bot.login.probeTimeoutMs, 1);
  assert.strictEqual(normalize({}).bot.login.probeTimeoutMs, 4000);

  const bad = normalize({
    bot: { login: { kickPolicy: 'fight', reloginDelaySec: -1, reloginWindowSec: 1e9, autoLoginOnStart: 'yes' } },
  });
  assert.strictEqual(bad.bot.login.kickPolicy, 'stay');
  assert.strictEqual(bad.bot.login.reloginDelaySec, 0);
  assert.strictEqual(bad.bot.login.reloginWindowSec, 600);
  assert.strictEqual(bad.bot.login.autoLoginOnStart, true);
  assert.ok(bad.__warnings.some((line) => line.includes('bot.login.kickPolicy')));
  assert.ok(bad.__warnings.some((line) => line.includes('bot.login.reloginDelaySec')));
  assert.ok(bad.__warnings.some((line) => line.includes('bot.login.autoLoginOnStart')));
});

check('deferPolicy is login by default and hold when asked', () => {
  // The default must keep the historical boot: an unreadable kick flag does
  // not stop `autoLoginOnStart`.
  assert.strictEqual(normalize({}).bot.login.deferPolicy, 'login');
  assert.strictEqual(normalize({ mode: 'bot' }).bot.login.deferPolicy, 'login');

  const hold = normalize({ mode: 'bot', bot: { login: { deferPolicy: 'hold' } } });
  assert.strictEqual(hold.bot.login.deferPolicy, 'hold');
  assert.deepStrictEqual(hold.__warnings.filter((line) => line.includes('deferPolicy')), []);

  const bad = normalize({ mode: 'bot', bot: { login: { deferPolicy: 'HOLD' } } });
  assert.strictEqual(bad.bot.login.deferPolicy, 'login');
  assert.ok(bad.__warnings.some((line) => line.includes('bot.login.deferPolicy')));

  const notString = normalize({ mode: 'bot', bot: { login: { deferPolicy: true } } });
  assert.strictEqual(notString.bot.login.deferPolicy, 'login');
  assert.ok(notString.__warnings.some((line) => line.includes('bot.login.deferPolicy')));
});

check('bot mode wins over conflicting user values and reports it', () => {
  const config = normalize({
    mode: 'bot',
    ui: { enabled: true },
    kernel: { hooks: false },
    test: { autoLogin: true, sendSelf: 'x' },
  });
  assert.strictEqual(config.ui.enabled, false);
  assert.strictEqual(config.kernel.hooks, true);
  assert.strictEqual(config.test.autoLogin, false);
  assert.strictEqual(config.test.sendSelf, '');
  assert.ok(config.__warnings.some((line) => line.includes('ui.enabled forced')));
  assert.ok(config.__warnings.some((line) => line.includes('kernel.hooks forced')));
  assert.ok(config.__warnings.some((line) => line.includes('test automation ignored')));
});

check('bot values are ordinary config, user values win', () => {
  const config = normalize({
    mode: 'bot',
    bot: {
      builtins: ['kernel-capture'],
      transport: { type: 'unix', path: '/run/oicq/bot.sock', mode: '0640' },
      rate: { privatePerSecond: 2, groupPerMinute: 30, burst: 5 },
      rpc: { timeoutMs: 3000, maxPending: 64 },
      sender: 'login',
    },
  });
  assert.deepStrictEqual(config.bot.builtins, ['kernel-capture']);
  assert.strictEqual(config.bot.transport.path, '/run/oicq/bot.sock');
  assert.strictEqual(config.bot.transport.mode, '0640');
  assert.strictEqual(config.bot.rate.privatePerSecond, 2);
  assert.strictEqual(config.bot.rate.groupPerMinute, 30);
  assert.strictEqual(config.bot.rate.burst, 5);
  assert.strictEqual(config.bot.rpc.timeoutMs, 3000);
  assert.strictEqual(config.bot.rpc.maxPending, 64);
  assert.strictEqual(config.bot.sender, 'login');
});

check('unknown mode falls back to common', () => {
  const config = normalize({ mode: 'BOT', ui: { enabled: true } });
  // case-insensitive on purpose
  assert.strictEqual(config.mode, 'bot');
  const fallback = normalize({ mode: 'wat' });
  assert.strictEqual(fallback.mode, 'common');
  assert.ok(fallback.__warnings.some((line) => line.includes('unknown mode')));
});

check('invalid values fall back with warnings', () => {
  const config = normalize({
    log: { level: 'loud' },
    capture: { maxBytes: 10, rotateBytes: 5 },
    bot: {
      transport: { type: 'carrier-pigeon', mode: 'rw' },
      rpc: { timeoutMs: -1, maxPending: 0 },
      rate: { privatePerSecond: -5, groupPerMinute: 99999, burst: 0 },
      sender: {},
    },
    plugins: { disabled: 'nope' },
  });
  assert.strictEqual(config.log.level, 'info');
  assert.strictEqual(config.capture.maxBytes, DEFAULT_CONFIG.capture.maxBytes);
  assert.strictEqual(config.bot.transport.type, 'unix');
  assert.strictEqual(config.bot.transport.mode, '0600');
  assert.strictEqual(config.bot.rpc.timeoutMs, 8000);
  assert.strictEqual(config.bot.rpc.maxPending, 128);
  assert.strictEqual(config.bot.rate.privatePerSecond, 1);
  assert.strictEqual(config.bot.rate.groupPerMinute, 20);
  assert.strictEqual(config.bot.rate.burst, 3);
  assert.strictEqual(config.bot.sender, 'main');
  assert.deepStrictEqual(config.plugins.disabled, []);
  assert.ok(config.__warnings.length >= 5);
});

check('unknown keys are reported but kept out of behavior', () => {
  const config = normalize({ kernel: { hook: true }, bot: { rate: { privatePerSecond: 2 } } });
  assert.ok(config.__warnings.some((line) => line.includes('unknown keys: kernel.hook')));
  assert.strictEqual(config.bot.rate.privatePerSecond, 2);
});

check('0 means unlimited for rate limits', () => {
  const config = normalize({ bot: { rate: { privatePerSecond: 0, groupPerMinute: 0 } } });
  assert.strictEqual(config.bot.rate.privatePerSecond, 0);
  assert.strictEqual(config.bot.rate.groupPerMinute, 0);
});

check('send queue and chat lookup knobs keep sane bounds', () => {
  const out = normalize({ mode: 'bot', bot: { ui: { queueMax: 0, chatLookupMs: 10, chatMissTtlMs: -5 } } });
  assert.equal(out.bot.ui.queueMax, 16);
  assert.equal(out.bot.ui.chatLookupMs, 8000);
  assert.equal(out.bot.ui.chatMissTtlMs, 60000);
  const tuned = normalize({ mode: 'bot', bot: { ui: { queueMax: 4, chatLookupMs: 3000, chatMissTtlMs: 0 } } });
  assert.equal(tuned.bot.ui.queueMax, 4);
  assert.equal(tuned.bot.ui.chatLookupMs, 3000);
  assert.equal(tuned.bot.ui.chatMissTtlMs, 0);
});

check('inbound image registry is opt-in by roots and every limit is bounded', () => {
  const defaults = normalize({});
  assert.deepStrictEqual(defaults.bot.image.roots, []);
  assert.strictEqual(defaults.bot.image.cacheDir, null);
  assert.strictEqual(defaults.bot.image.maxEntries, 128);
  assert.strictEqual(defaults.bot.image.ttlMs, 24 * 60 * 60 * 1000);

  const tuned = normalize({
    mode: 'bot',
    bot: {
      image: {
        roots: ['/srv/qq/Pic', 'relative', '/srv/qq/Pic'],
        cacheDir: '/shared/oicq/images',
        maxBytes: 1024 * 1024,
        maxEntries: 4,
        maxTotalBytes: 2 * 1024 * 1024,
        ttlMs: 0,
      },
    },
  });
  assert.deepStrictEqual(tuned.bot.image.roots, ['/srv/qq/Pic']);
  assert.strictEqual(tuned.bot.image.cacheDir, '/shared/oicq/images');
  assert.strictEqual(tuned.bot.image.maxBytes, 1024 * 1024);
  assert.strictEqual(tuned.bot.image.maxEntries, 4);
  assert.strictEqual(tuned.bot.image.maxTotalBytes, 2 * 1024 * 1024);
  assert.strictEqual(tuned.bot.image.ttlMs, 0, '0 means no time expiry');
  assert.ok(tuned.__warnings.some((line) => line.includes('bot.image.roots')));

  const bad = normalize({
    bot: { image: { roots: [42], cacheDir: 'relative', maxEntries: 0, ttlMs: -1 } },
  });
  assert.deepStrictEqual(bad.bot.image.roots, []);
  assert.strictEqual(bad.bot.image.cacheDir, null);
  assert.strictEqual(bad.bot.image.maxEntries, 128);
  assert.strictEqual(bad.bot.image.ttlMs, 24 * 60 * 60 * 1000);
  assert.ok(bad.__warnings.some((line) => line.includes('bot.image.cacheDir')));
  assert.ok(bad.__warnings.some((line) => line.includes('bot.image.maxEntries')));
  assert.ok(bad.__warnings.some((line) => line.includes('bot.image.ttlMs')));

  const clamped = normalize({ bot: { image: { maxBytes: 2048, maxTotalBytes: 1 } } });
  assert.strictEqual(clamped.bot.image.maxTotalBytes, 2048);
  assert.ok(clamped.__warnings.some((line) => line.includes('bot.image.maxTotalBytes')));
});

check('inbound voice roots are opt-in and only absolute paths are kept', () => {
  const defaults = normalize({});
  assert.deepStrictEqual(defaults.bot.record.roots, []);
  assert.strictEqual(defaults.bot.record.enabled, true);
  assert.deepStrictEqual(normalize({ mode: 'bot' }).bot.record.roots, []);

  const tuned = normalize({
    bot: { record: { roots: ['/srv/qq/nt_data/Ptt', 'relative', '/srv/qq/nt_data/Ptt/'] } },
  });
  assert.deepStrictEqual(tuned.bot.record.roots, ['/srv/qq/nt_data/Ptt']);
  assert.ok(tuned.__warnings.some((line) => line.includes('bot.record.roots')));

  const bad = normalize({ bot: { record: { roots: [42], enabled: 'yes' } } });
  assert.deepStrictEqual(bad.bot.record.roots, []);
  assert.strictEqual(bad.bot.record.enabled, true);
  assert.ok(bad.__warnings.some((line) => line.includes('bot.record.enabled')));

  assert.strictEqual(normalize({ bot: { record: { enabled: false } } }).bot.record.enabled, false);
});

check('modes are exactly common and bot', () => {
  assert.deepStrictEqual(MODES, ['common', 'bot']);
});

check('normalize does not mutate the input', () => {
  const input = { mode: 'bot', bot: { rate: { burst: 9 } }, test: { autoLogin: true } };
  const snapshot = JSON.stringify(input);
  const config = normalize(input);
  assert.strictEqual(JSON.stringify(input), snapshot);
  assert.strictEqual(config.bot.rate.burst, 9);
});

for (const line of checks) console.log(line);
