'use strict';
// builtin: no-update — make the client believe the running build is the newest.
//
// QQNT checks for updates along three separate paths, so one hook is not
// enough:
//
//   1. QQMC / UnitedConfig. `updateConfigService.fetchUpdateQQMCConfig` pulls
//      the `HOTUPDATE_*` switch through
//      `nodeIKernelUnitedConfigService.loadUnitedConfig`, then `judgeNeedUpdate`
//      compares `curVersion` with `releaseVersion` / `lowestVersion` /
//      `forceUpdateVersion`. The comparison is the only thing that decides
//      between DONT_NEED_UPDATE, NEED_UPDATE and FORCE_UPDATE. `wrapper.node`
//      is loaded *after* this runtime is injected (the inject anchor is the
//      `require(` in `app_launcher/index.js`), so `Module._load` can hand the
//      kernel a wrapped service whose config replies carry the running build as
//      `releaseVersion`. The comparison then answers "already newest" and the
//      updater never reaches `startUpdate`.
//   2. The config push. `nodeIKernelUnitedConfigListener/onUnitedConfigUpdate`
//      re-delivers the same switches to the renderer; cancelling the frame
//      keeps a stale config from arriving after the gate above.
//   3. The dialog. A renderer snippet neutralises the remaining client-side
//      fetch of `qqpatch.gtimg.cn/hotUpdate_new` and closes a "found a new
//      version" prompt if one still appears.
//
// The downloader is never touched: with no version above the running build it
// is never asked to start.

const ZERO_VERSION = '0.0.0';

// Keys the update decision reads. Only values are rewritten; structure and
// every other switch in the same payload are left alone.
const VERSION_KEYS = new Set([
  'releaseversion',
  'lowestversion',
  'lowestdotnoticeversion',
  'forceupdateversion',
]);

// Services/methods on `wrapper.node` that carry UnitedConfig payloads.
const UNITED_CONFIG_METHOD = /UnitedConfig/i;
const JSON_START = /^[[{]/;

function readJson(file, fs) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// The build the client itself reports, so the forged config never claims a
// version the running binary cannot satisfy. `versions/config.json` wins when
// present: after a hot update `curVersion` is ahead of the installed package.
function detectVersion(host) {
  const fs = host.require('node:fs');
  const path = host.require('node:path');
  const os = host.require('node:os');

  const roots = [];
  try {
    const electron = host.electron;
    if (electron && electron.app && typeof electron.app.getAppPath === 'function') {
      roots.push(electron.app.getAppPath());
    }
  } catch {
    /* no electron in the harness */
  }
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'app'));
  // `__dirname` is absent inside vm.compileFunction, which is how builtins run.
  if (typeof __dirname === 'string' && __dirname) {
    roots.push(path.resolve(__dirname, '..', '..'));
  }

  for (const root of roots) {
    const meta = readJson(path.join(root, 'application.json'), fs);
    if (meta && typeof meta.version === 'string' && meta.version) return meta.version;
  }

  const home = os.homedir();
  const stores = [
    process.env.XDG_CONFIG_HOME && path.join(process.env.XDG_CONFIG_HOME, 'QQ'),
    path.join(home, '.config', 'QQ'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'QQ'),
    path.join(home, 'Library', 'Application Support', 'QQ'),
  ].filter(Boolean);
  for (const store of stores) {
    const state = readJson(path.join(store, 'versions', 'config.json'), fs);
    if (state && typeof state.curVersion === 'string' && state.curVersion) return state.curVersion;
  }
  return '';
}

function createScrubber(currentVersion) {
  const changed = { count: 0 };

  function scrubText(text) {
    if (typeof text !== 'string' || text.length < 2) return text;
    if (!JSON_START.test(text.trim())) return text;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    if (!rewrite(parsed, 0)) return text;
    changed.count += 1;
    return JSON.stringify(parsed);
  }

  function rewrite(node, depth) {
    if (!node || typeof node !== 'object' || depth > 16) return false;
    let touched = false;
    for (const key of Object.keys(node)) {
      const name = String(key).toLowerCase().replace(/[_-]/g, '');
      const value = node[key];
      if (typeof value === 'string') {
        if (VERSION_KEYS.has(name)) {
          const next = name === 'releaseversion' ? currentVersion || value : ZERO_VERSION;
          if (value !== next) {
            node[key] = next;
            touched = true;
          }
          continue;
        }
        const nested = scrubText(value);
        if (nested !== value) {
          node[key] = nested;
          touched = true;
        }
        continue;
      }
      if (value && typeof value === 'object' && rewrite(value, depth + 1)) touched = true;
    }
    return touched;
  }

  // Some bindings hand back a parsed object instead of the raw JSON text.
  function scrubValue(value) {
    if (typeof value === 'string') return scrubText(value);
    if (value && typeof value === 'object') {
      if (rewrite(value, 0)) changed.count += 1;
    }
    return value;
  }

  // Kernel replies are `{result, errMsg, configData}`; some wrappers nest the
  // payload under `content`/`data`. Every payload that is found is scrubbed in
  // place so the client's own promise cache stays consistent too.
  function scrubReply(reply) {
    if (!reply || typeof reply !== 'object') return reply;
    for (const key of ['configData', 'content', 'data', 'config', 'value']) {
      const value = reply[key];
      if (value === undefined) continue;
      const next = scrubValue(value);
      if (next !== value) reply[key] = next;
    }
    return reply;
  }

  return { scrubText, scrubReply, stats: changed };
}

// A request object is only inspected for the word "update"; anything that
// cannot be serialised simply counts as "not an update request".
function looksLikeUpdateRequest(request) {
  if (!request) return false;
  try {
    return /hot.?update|update.?config|platform.?update/i.test(JSON.stringify(request));
  } catch {
    return false;
  }
}

function activate(api, host) {
  const currentVersion = detectVersion(host);
  const scrubber = createScrubber(currentVersion);
  const disposers = [];
  const state = { version: currentVersion, scrubbed: 0, gated: null, blind: false };

  // ------------------------------------------------- 1. UnitedConfig replies
  // `wrapper.node` is required lazily by `major.node`'s node-loader bundle. The
  // inject anchor runs before that, so this hook sees the module *before* the
  // kernel caches its exports.
  let loadHook = null;
  const wrappedServices = new WeakMap();
  const wrappedModules = new WeakMap();

  const wrapService = (service) => {
    if (!service || (typeof service !== 'object' && typeof service !== 'function')) return service;
    const cached = wrappedServices.get(service);
    if (cached) return cached;
    // Bound non-target methods are cached: a fresh bound function per access
    // would break `obj.fn === obj.fn` and churn allocations on hot paths.
    const bound = new Map();
    const proxy = new Proxy(service, {
      get(target, prop) {
        // Read accessors against the real target so their `this` is never the
        // proxy: napi objects are checked against the C++ side's own handle.
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        const name = String(prop);
        if (!UNITED_CONFIG_METHOD.test(name)) {
          let method = bound.get(name);
          if (!method) {
            method = value.bind(target);
            bound.set(name, method);
          }
          return method;
        }
        return function patched(...args) {
          const last = args.length - 1;
          const callback = last >= 0 ? args[last] : null;
          if (typeof callback === 'function') {
            const request = last > 0 ? args[0] : null;
            args[last] = function (reply) {
              try {
                const before = reply && reply.configData;
                const after = scrubber.scrubReply(reply);
                if (after && after.configData !== before) {
                  state.scrubbed += 1;
                  if (state.scrubbed === 1) {
                    api.log('info', 'no-update: rewrote the update switch to', currentVersion);
                  } else {
                    api.log('debug', 'no-update: rewrote', name, 'configData');
                  }
                } else if (!state.blind && looksLikeUpdateRequest(request)
                  && typeof before === 'string' && before && !JSON_START.test(before.trim())) {
                  // The switch arrived in a format this gate cannot rewrite
                  // (encrypted, protobuf, ...). Detection keeps working as if
                  // the plugin were off; say so once instead of failing quietly.
                  state.blind = true;
                  api.log('warn', 'no-update: update config is not plain JSON; the gate cannot rewrite it');
                }
              } catch (error) {
                api.log('warn', 'no-update: scrub failed:', error && error.message);
              }
              return callback(reply);
            };
          }
          return value.apply(target, args);
        };
      },
    });
    wrappedServices.set(service, proxy);
    return proxy;
  };

  // A native addon may export an object (properties) or a register function
  // (the object appears only after the caller invokes it), so both shapes are
  // proxied and `apply` is forwarded untouched.
  const wrapModule = (exportsObject) => {
    const kind = typeof exportsObject;
    if (!exportsObject || (kind !== 'object' && kind !== 'function')) return exportsObject;
    const cached = wrappedModules.get(exportsObject);
    if (cached) return cached;
    const proxy = new Proxy(exportsObject, {
      apply(target, thisArg, args) {
        return Reflect.apply(target, thisArg, args);
      },
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof prop === 'string' && UNITED_CONFIG_METHOD.test(prop)
          && value && (typeof value === 'object' || typeof value === 'function')) {
          if (!state.gated) {
            state.gated = prop;
            api.log('info', 'no-update: gating', prop, 'on wrapper.node');
          }
          return wrapService(value);
        }
        return value;
      },
    });
    wrappedModules.set(exportsObject, proxy);
    return proxy;
  };

  try {
    const Module = host.require('node:module');
    if (Module && typeof Module._load === 'function') {
      const previous = Module._load;
      loadHook = function loadWithUnitedConfigGate(request, parent, isMain) {
        const exported = previous.apply(this, arguments);
        if (typeof request !== 'string' || !/wrapper\.node$/.test(request)) return exported;
        try {
          return wrapModule(exported);
        } catch (error) {
          api.log('warn', 'no-update: wrapper gate failed:', error && error.message);
          return exported;
        }
      };
      Module._load = loadHook;
      disposers.push(() => {
        if (Module._load === loadHook) Module._load = previous;
      });

      // If something already pulled the addon in before this plugin loaded,
      // replace the cached exports too: a later `require` then gets the gated
      // object even though `_load` never ran for it again.
      try {
        for (const file of Object.keys(Module._cache || {})) {
          if (!/wrapper\.node$/.test(file)) continue;
          const entry = Module._cache[file];
          if (!entry || !entry.exports) continue;
          entry.exports = wrapModule(entry.exports);
          api.log('info', 'no-update: gated the already-loaded', file);
        }
      } catch (error) {
        api.log('warn', 'no-update: cached addon patch failed:', error && error.message);
      }
      api.log('info', 'no-update: UnitedConfig gate armed for', currentVersion || '(unknown build)');
    }
  } catch (error) {
    api.log('warn', 'no-update: cannot arm the UnitedConfig gate:', error && error.message);
  }

  // ----------------------------------------------------- 2. config push
  if (api.kernel.available) {
    disposers.push(api.kernel.send(
      { event: 'nodeIKernelUnitedConfigListener/onUnitedConfigUpdate' },
      (ctx) => {
        ctx.cancel = true;
      },
    ));
    // The kernel also forwards hot-update progress/result frames; dropping them
    // keeps a prompt from appearing if a stale config ever survives layer 1.
    disposers.push(api.kernel.send(
      { event: /Listener\/on(UpdateProgress|HotUpdatePush|NewVersionDetected|CheckUpdateResult)$/ },
      (ctx) => {
        ctx.cancel = true;
      },
    ));
  } else {
    api.log('warn', 'no-update: kernel hooks off, only the config gate and the UI half are active');
  }

  // --------------------------------------------------------- 3. renderer
  const renderer = rendererSnippet();

  return {
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch (error) {
          api.log('warn', 'no-update: dispose failed:', error && error.message);
        }
      }
    },
    renderer,
    // Exposed for tests and the panel: the pure helpers plus what the gate did.
    internals: {
      version: currentVersion,
      scrubText: scrubber.scrubText,
      scrubReply: scrubber.scrubReply,
      wrapModule,
      stats: () => ({
        version: state.version,
        gated: state.gated,
        blind: state.blind,
        scrubbed: state.scrubbed,
        rewrites: scrubber.stats.count,
      }),
    },
  };
}

// The page half. Runs in the renderer's main world through the host's snippet
// installer (`new Function('oicq', source)`), so `window` and `document` are
// the real ones and the client's own scripts see the patched `fetch`.
function rendererSnippet() {
  return `(function () {
  'use strict';
  var UPDATE_URL = /(?:qqpatch\\.gtimg\\.cn\\/(?:hotUpdate_new|dynamic_module)|\\/api\\/getVersionList)/i;
  var EMPTY = '{"retcode":0,"result":0,"data":{},"updateInfo":null,"hasUpdate":false}';

  function isUpdate(url) {
    return UPDATE_URL.test(String(url || ''));
  }

  // --- fetch: answer the hot-update config with "nothing newer" ------------
  try {
    var realFetch = window.fetch;
    if (typeof realFetch === 'function') {
      window.fetch = function (input, init) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        if (isUpdate(url)) {
          return Promise.resolve(new Response(EMPTY, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }));
        }
        return realFetch.apply(this, arguments);
      };
    }
  } catch (error) { /* frozen window: layer 1 still decides */ }

  // --- XHR: same answer for clients that did not move to fetch ------------
  try {
    var XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      var open = XHR.prototype.open;
      var send = XHR.prototype.send;
      XHR.prototype.open = function (method, url) {
        this.__oicqNoUpdate = isUpdate(url);
        return open.apply(this, arguments);
      };
      XHR.prototype.send = function () {
        if (!this.__oicqNoUpdate) return send.apply(this, arguments);
        var xhr = this;
        var define = function (name, value) {
          try {
            Object.defineProperty(xhr, name, { configurable: true, get: function () { return value; } });
          } catch (error) { /* non-configurable */ }
        };
        define('readyState', 4);
        define('status', 200);
        define('statusText', 'OK');
        define('responseText', EMPTY);
        define('response', EMPTY);
        setTimeout(function () {
          try {
            xhr.dispatchEvent(new Event('readystatechange'));
            xhr.dispatchEvent(new Event('load'));
            xhr.dispatchEvent(new Event('loadend'));
          } catch (error) { /* detached */ }
        }, 0);
        return undefined;
      };
    }
  } catch (error) { /* frozen window */ }

  // --- "a new version is available" prompt: close it, silently -----------
  // Nothing is announced: no toast, no banner, no replacement dialog. The
  // update check should leave no trace the user can see.
  var NEWER = /(发现|检测到|有)\\s*新版本|新版本.{0,8}(发布|可用)|立即更新|马上更新/;
  var DISMISS = /稍后|下次再说|以后再说|忽略(此|该)?版本|Later|Not now|Skip/i;

  function closeUpdatePrompt() {
    var nodes = document.querySelectorAll('[class*="dialog"], [class*="Dialog"], .q-dialog, .q-window');
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      var text = node.textContent || '';
      if (!NEWER.test(text)) continue;
      var buttons = node.querySelectorAll('button, [class*="button"], [class*="btn"]');
      for (var j = 0; j < buttons.length; j += 1) {
        if (!DISMISS.test(buttons[j].textContent || '')) continue;
        buttons[j].click();
        return true;
      }
    }
    return false;
  }

  function watch() {
    try {
      var observer = new MutationObserver(function () { closeUpdatePrompt(); });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      closeUpdatePrompt();
    } catch (error) { /* no document */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watch, { once: true });
  } else {
    watch();
  }
})();`;
}

module.exports = function noUpdate(api, host) {
  return activate(api, host);
};

// Kept reachable for the unit test without going through the plugin loader.
module.exports.createScrubber = createScrubber;
module.exports.rendererSnippet = rendererSnippet;
module.exports.detectVersion = detectVersion;
