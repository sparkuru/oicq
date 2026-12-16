'use strict';
// Harness for runtime/builtin/no-update.js.
//
//   node tests/no_update_test.js
//
// Verifies the three halves of the plugin without a QQ process: the
// UnitedConfig reply scrubber (releaseVersion becomes the running build, every
// floor version collapses to 0.0.0, nested JSON strings are reached), the
// wrapper.node export proxy, the kernel hook registration, and the renderer
// snippet.

const assert = require('assert');
const path = require('path');

const noUpdate = require(path.join(__dirname, '..', 'runtime', 'builtin', 'no-update.js'));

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

const VERSION = '3.2.18-37012';
const scrubber = noUpdate.createScrubber(VERSION);

check('releaseVersion is replaced by the running build', () => {
  const out = JSON.parse(scrubber.scrubText(JSON.stringify({
    releaseVersion: '3.2.36-55173',
    lowestVersion: '3.2.20-40000',
    lowestDotNoticeVersion: '3.2.30-50000',
    forceUpdateVersion: '3.2.35-54395',
    updateMode: 'FORCE',
  })));
  assert.strictEqual(out.releaseVersion, VERSION);
  assert.strictEqual(out.lowestVersion, '0.0.0');
  assert.strictEqual(out.lowestDotNoticeVersion, '0.0.0');
  assert.strictEqual(out.forceUpdateVersion, '0.0.0');
  // An unrelated key is not touched.
  assert.strictEqual(out.updateMode, 'FORCE');
});

check('a payload without update keys is returned untouched', () => {
  const input = JSON.stringify({ enableHotUpdate: true, platform: 'linux' });
  assert.strictEqual(scrubber.scrubText(input), input);
  assert.strictEqual(scrubber.stats.count, 1, 'only the first payload counted');
});

check('nested JSON strings are scrubbed too', () => {
  const inner = JSON.stringify({ releaseVersion: '9.9.9' });
  const outer = JSON.stringify({ configData: inner });
  const parsed = JSON.parse(scrubber.scrubText(outer));
  assert.strictEqual(JSON.parse(parsed.configData).releaseVersion, VERSION);
});

check('the HOTUPDATE_LINUX switch shape is handled', () => {
  const payload = {
    HOTUPDATE_LINUX: {
      releaseVersion: '3.2.36-55173',
      lowestVersion: '3.2.20-40000',
      forceUpdateVersion: '3.2.35-54395',
      url: 'https://qqpatch.gtimg.cn/release/3.2.36.zip',
    },
  };
  const out = JSON.parse(scrubber.scrubText(JSON.stringify(payload)));
  assert.strictEqual(out.HOTUPDATE_LINUX.releaseVersion, VERSION);
  assert.strictEqual(out.HOTUPDATE_LINUX.forceUpdateVersion, '0.0.0');
  assert.strictEqual(out.HOTUPDATE_LINUX.url, payload.HOTUPDATE_LINUX.url);
});

check('non-JSON replies pass through untouched', () => {
  assert.strictEqual(scrubber.scrubText(''), '');
  assert.strictEqual(scrubber.scrubText('ok'), 'ok');
  assert.strictEqual(scrubber.scrubText('{broken'), '{broken');
});

check('snake_case keys and parsed-object payloads are handled', () => {
  const reply = {
    result: 0,
    configData: { platform_update_config_info: { release_version: '9.9.9', lowest_version: '8.0.0' } },
  };
  scrubber.scrubReply(reply);
  const info = reply.configData.platform_update_config_info;
  assert.strictEqual(info.release_version, VERSION);
  assert.strictEqual(info.lowest_version, '0.0.0');
});

check('a kernel reply is scrubbed in place', () => {
  const reply = { result: 0, errMsg: '', configData: JSON.stringify({ releaseVersion: '4.0.0' }) };
  scrubber.scrubReply(reply);
  assert.strictEqual(JSON.parse(reply.configData).releaseVersion, VERSION);
  assert.strictEqual(reply.result, 0);
});

// --------------------------------------------------------------- activation
const logs = [];
const hooks = { send: [] };
const api = {
  log: (...parts) => logs.push(parts.join(' ')),
  kernel: {
    available: true,
    send: (spec, fn) => {
      hooks.send.push({ spec, fn });
      return () => {
        const index = hooks.send.findIndex((entry) => entry.fn === fn);
        if (index >= 0) hooks.send.splice(index, 1);
      };
    },
  },
};
// Supply the fixture build even on CI hosts without QQ. Never read a
// developer's installed application or per-user update metadata.
const appPath = path.join(__dirname, 'fixture-app');
const host = {
  require: (name) => name === 'node:fs' ? {
    readFileSync(file) {
      if (file !== path.join(appPath, 'application.json')) throw Error('unexpected fixture path');
      return JSON.stringify({ version: VERSION });
    },
  } : require(name),
  electron: { app: { getAppPath: () => appPath } },
  paths: { root: process.cwd() },
};

const Module = require('module');
const previousLoad = Module._load;
const instance = noUpdate(api, host);

check('activates without the kernel bridge being the only path', () => {
  assert.ok(instance && typeof instance.dispose === 'function');
  assert.strictEqual(instance.internals.version, VERSION);
  assert.ok(instance.renderer.includes('qqpatch\\.gtimg\\.cn'));
});

check('wrapper.node loading is intercepted', () => {
  assert.notStrictEqual(Module._load, previousLoad, 'the module loader must be wrapped');
});

check('unrelated requires are passed through', () => {
  assert.strictEqual(Module._load('node:path', module, false), path);
});

check('two kernel hooks are registered', () => {
  const events = hooks.send.map((entry) => String(entry.spec.event));
  assert.ok(events.includes('nodeIKernelUnitedConfigListener/onUnitedConfigUpdate'), events.join(','));
  assert.ok(events.some((event) => event.includes('NewVersionDetected')), events.join(','));
  const update = hooks.send.find((entry) => String(entry.spec.event).includes('onUnitedConfigUpdate'));
  const ctx = { cancel: false };
  update.fn(ctx);
  assert.strictEqual(ctx.cancel, true);
});

// ------------------------------------------------------- wrapper proxy shape
check('a UnitedConfig service reply is rewritten before the kernel sees it', () => {
  let seen = null;
  const service = {
    configCache: 'kept',
    loadUnitedConfig(req, callback) {
      callback({ result: 0, configData: JSON.stringify({ releaseVersion: '3.2.36-55173' }) });
    },
    otherMethod(value) {
      return value;
    },
  };
  const exportsObject = { nodeIKernelUnitedConfigService: service, version: 1 };
  const wrapped = instance.internals.wrapModule(exportsObject);
  assert.strictEqual(wrapped.version, 1);
  wrapped.nodeIKernelUnitedConfigService.loadUnitedConfig({}, (reply) => {
    seen = JSON.parse(reply.configData).releaseVersion;
  });
  assert.strictEqual(seen, VERSION);
  // Non-update methods are still callable and keep their return value.
  assert.strictEqual(wrapped.nodeIKernelUnitedConfigService.otherMethod(7), 7);
  assert.strictEqual(wrapped.nodeIKernelUnitedConfigService.configCache, 'kept');
});

check('a register-function export is proxied and still callable', () => {
  let called = 0;
  const register = () => {
    called += 1;
    return { ok: true };
  };
  const wrapped = instance.internals.wrapModule(register);
  assert.strictEqual(typeof wrapped, 'function');
  assert.deepStrictEqual(wrapped(), { ok: true });
  assert.strictEqual(called, 1);
});

check('an already-loaded wrapper.node in the module cache is replaced', () => {
  const Module = require('module');
  const fakeFile = path.join(process.cwd(), 'wrapper.node');
  Module._cache[fakeFile] = {
    id: fakeFile,
    filename: fakeFile,
    loaded: true,
    exports: {
      nodeIKernelUnitedConfigService: {
        loadUnitedConfig(req, callback) {
          callback({ result: 0, configData: JSON.stringify({ releaseVersion: '5.5.5' }) });
        },
      },
    },
  };
  const second = noUpdate(api, host);
  try {
    let seen = null;
    require.cache[fakeFile].exports.nodeIKernelUnitedConfigService.loadUnitedConfig({}, (reply) => {
      seen = JSON.parse(reply.configData).releaseVersion;
    });
    assert.strictEqual(seen, second.internals.version);
  } finally {
    second.dispose();
    delete Module._cache[fakeFile];
  }
});

check('an unparseable update config is reported once, not silently ignored', () => {
  const logs2 = [];
  const api2 = {
    log: (...parts) => logs2.push(parts.join(' ')),
    kernel: { available: false, send: () => () => {} },
  };
  const instance2 = noUpdate(api2, host);
  const service = {
    loadUnitedConfig(req, callback) {
      // Encrypted / protobuf payload: JSON.parse must not be attempted.
      callback({ result: 0, configData: '\u0001\u0002\u0003binary' });
    },
  };
  const wrapped = instance2.internals.wrapModule({ nodeIKernelUnitedConfigService: service });
  const run = () => wrapped.nodeIKernelUnitedConfigService.loadUnitedConfig(
    { configName: 'HOTUPDATE_LINUX' },
    () => {},
  );
  run();
  run();
  const warnings = logs2.filter((line) => line.includes('not plain JSON'));
  assert.strictEqual(warnings.length, 1, warnings.join('\n'));
  assert.strictEqual(instance2.internals.stats().blind, true);
  instance2.dispose();
});

check('wrapping is idempotent per module object', () => {
  const exportsObject = { nodeIKernelUnitedConfigService: { loadUnitedConfig() {} } };
  const once = instance.internals.wrapModule(exportsObject);
  const twice = instance.internals.wrapModule(exportsObject);
  assert.notStrictEqual(once, exportsObject);
  assert.strictEqual(twice, once, 'the same module object maps to one proxy');
});

// -------------------------------------------------------------- renderer half
check('the renderer half is silent: no toast, no version banner', () => {
  const source = noUpdate.rendererSnippet();
  assert.ok(source.includes('XMLHttpRequest'));
  assert.ok(!source.includes('oicq.toast'), 'must not announce itself');
  assert.ok(!source.includes('当前已是最新版本'), 'must not show a version banner');
  // eslint-disable-next-line no-new-func
  assert.doesNotThrow(() => new Function('oicq', source));
});

check('dispose restores the module loader and drops the hooks', () => {
  instance.dispose();
  assert.strictEqual(Module._load, previousLoad);
  assert.strictEqual(hooks.send.length, 0);
});

check('the gate logs what it armed', () => {
  assert.ok(logs.some((line) => line.includes('UnitedConfig gate armed')), logs.join('\n'));
});

console.log(checks.join('\n'));
