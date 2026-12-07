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

  // Records hide inside whatever envelope the frame used; the same walker is
  // used by the replay tool, so capture and runtime agree on what a message is.
  function collectRecords(value, out) {
    if (Array.isArray(value)) {
      for (const item of value) collectRecords(item, out);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.elements) && value.msgId !== undefined) out.push(value);
    for (const item of Object.values(value)) collectRecords(item, out);
  }

  function botIngestPayload(payload, source) {
    if (!botStore && !botIdentity) return;
    if (!payload || typeof payload !== 'object') return;
    const records = [];
    collectRecords(payload, records);
    if (botIdentity && Array.isArray(payload.changedList)) {
      botIdentity.observeRecent(payload, source);
    }
    if (botIdentity && Array.isArray(payload.changedRecentContactLists)) {
      botIdentity.observeRecent(payload, source);
    }
    if (!botStore || records.length === 0) return;
    const result = botStore.ingest(records, source);
    for (const msgId of result.added) {
      const message = botStore.get(msgId);
      // The socket gets a lean copy: `raw` stays in the store. A real msgList
      // item is several KB of nested nulls and would dominate the ring buffer
      // and the client's read budget.
      if (message) botEmit({ kind: 'message', message: leanMessage(message), source });
    }
    if (result.aliases) log('debug', 'bot store aliases', result.aliases);
  }

  function leanMessage(message) {
    const elems = (message.elems || []).map((element) => {
      const { raw, ...rest } = element;
      return rest;
    });
    const { raw, ...rest } = message;
    return { ...rest, elems };
  }

  async function startBotDataPlane() {
    try {
      const { createBotStore } = require(path.join(__dirname, 'bot-store.js'));
      const { createIdentityDirectory } = require(path.join(__dirname, 'identity.js'));
      botStore = createBotStore({
        persistPath: path.join(paths.data, 'bot-store.json'),
        log,
      });
      botIdentity = createIdentityDirectory({
        persistPath: path.join(paths.data, 'identity.json'),
        log,
      });
      const loaded = await botStore.load();
      const known = await botIdentity.load();
      log('info', 'bot data plane', `store=${botStore.size}`, `identity=${botIdentity.summary().people}`,
          `restored=${loaded.restored}/${known.restored}`);
      if (kernelBridge && typeof kernelBridge.onFrame === 'function') {
        kernelBridge.onFrame('send', (context) => {
          try {
            botIngestPayload(context && context.payload, 'recv');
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
          onEvent: (fn) => onBotEvent(fn),
          // D11 sends: same functions the runtime surface uses.
          sendText: (spec) => sendTextViaUi(spec),
          sendImage: (spec) => sendImageViaUi(spec),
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

  // Image path (T2.2). D11 does not allow a forged frame here either, so the
  // image goes in the way a person does it: clipboard + paste + Return.
  // The two failure stages are reported separately:
  //   paste-not-landed  clipboard had the image, the composer stayed empty
  //   send-not-triggered  the composer holds an image but Return produced no frame
  // The second one is detected by the caller (no sendMsg within the window), so
  // this function only reports what it can see locally.
  async function sendImageViaUi(spec) {
    const chat = String((spec && spec.chat) || '');
    const imagePath = String((spec && spec.image) || '');
    const kind = (spec && spec.kind) === 'group' ? 'group' : 'private';
    const fail = (code, extra) => ({ ok: false, code, chat, len: 0, cost: 'ui-image', ...(extra || {}) });
    if (!chat) return fail('chat-not-found', { detail: 'chat name required' });
    if (!imagePath) return fail('empty-image');
    const fsLocal = require('node:fs');
    if (!fsLocal.existsSync(imagePath)) return fail('empty-image', { detail: 'file missing' });

    const uiConfig = config.bot && config.bot.ui ? config.bot.ui : {};
    const queueTimeoutMs = Number((spec && spec.queueTimeoutMs) || uiConfig.queueTimeoutMs) || 0;
    return withUiSendLock(queueTimeoutMs, async () => {
      const ticket = botRate.take(kind);
      if (!ticket.ok) return fail('rate-limited', { waitMs: ticket.waitMs });
      let refund = true;
      try {
        const contents = await mainUiContents();
        if (!contents) return fail('no-window', { detail: 'no #/main window yet' });
        try {
          const win = electron.BrowserWindow.fromWebContents(contents);
          if (win && !win.isDestroyed()) {
            const bounds = (uiConfig.bounds || (config.test && config.test.windowBounds)) || null;
            if (Array.isArray(bounds) && bounds.length >= 4) {
              win.setBounds({ x: Number(bounds[0]), y: Number(bounds[1]), width: Number(bounds[2]), height: Number(bounds[3]) });
            }
            win.show();
            win.focus();
            win.moveTop();
            try { win.setAlwaysOnTop(true); win.setAlwaysOnTop(false); } catch { /* no always-on-top */ }
          }
        } catch (error) {
          log('debug', 'send-image window raise failed:', error && error.message);
        }
        const opened = await openChatByName(contents, chat);
        if (!opened.ok) return fail(opened.code, { detail: opened.detail });
        await new Promise((resolve) => setTimeout(resolve, 900));

        let focused = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          focused = await contents.executeJavaScript(`(() => {
            const el = [...document.querySelectorAll('.ck-content, [contenteditable="true"]')]
              .map((node) => ({ node, r: node.getBoundingClientRect() }))
              .filter((item) => item.r.width > 100 && item.r.height > 10)[0];
            if (!el) return { ok: false };
            el.node.focus();
            const range = document.createRange();
            range.selectNodeContents(el.node);
            range.collapse(false);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return { ok: true };
          })()`);
        } catch (error) {
          log('debug', 'send-image focus failed:', error && error.message);
        }
        if (focused && focused.ok) break;
        await nudgeWindow(contents);
        await new Promise((resolve) => setTimeout(resolve, 600));
        }
        if (!focused || !focused.ok) return fail('composer-empty', { detail: 'editor-zero-size' });

        try {
          const image = electron.nativeImage.createFromPath(imagePath);
          if (!image || image.isEmpty()) return fail('empty-image', { detail: 'nativeImage empty' });
          electron.clipboard.writeImage(image);
        } catch (error) {
          return fail('empty-image', { detail: `clipboard: ${error && error.message}` });
        }
        contents.paste();
        await new Promise((resolve) => setTimeout(resolve, 1200));
        let pasted = null;
        try {
          pasted = await contents.executeJavaScript(`(() => {
            const root = document.querySelector('.ck-content');
            if (!root) return { ok: false };
            const media = root.querySelectorAll('img, [class*="image"], [class*="file"], [class*="pic"]');
            return {
              ok: media.length > 0,
              media: media.length,
              len: String(root.innerText || '').length,
            };
          })()`);
        } catch (error) {
          log('debug', 'send-image composer probe failed:', error && error.message);
        }
        if (!pasted || !pasted.ok) return fail('composer-empty', { detail: 'paste-not-landed' });

        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        contents.sendInputEvent({ type: 'char', keyCode: '\r' });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
        refund = false;
        log('info', 'send-image', 'submitted', `media=${pasted.media}`, `chat=${chat}`);
        return { ok: true, code: 'ok', chat, media: pasted.media, windowId: contents.id, cost: 'ui-image' };
      } finally {
        if (refund) botRate.refund(kind);
      }
    });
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

  async function openChatByName(contents, chat, timeoutMs = 40000) {
    const name = String(chat || '');
    if (!name) return { ok: false, code: 'chat-not-found', detail: 'chat name required' };
    const deadline = Date.now() + timeoutMs;
    const locate = `(() => {
      const name = ${JSON.stringify(name)};
      const rows = [...document.querySelectorAll('.recent-contact-item')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const hits = rows
        .filter((el) => (el.textContent || '').includes(name))
        .map((el) => ({ el, text: String(el.textContent || '').trim() }));
      // One chat can paint two rows (pinned + list). Identical text is the same
      // chat; different texts are different chats and must not be guessed.
      const distinct = [...new Set(hits.map((hit) => hit.text))];
      if (distinct.length !== 1) return { ok: false, rows: rows.length, matches: distinct.length, hits: hits.length };
      const r = hits[0].el.getBoundingClientRect();
      return {
        ok: true,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        rows: rows.length,
        hits: hits.length,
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
        return { ok: true, x: found.x, y: found.y };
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

  async function submitComposer(contents, text, timeoutMs = 15000, onStall = null) {
    const deadline = Date.now() + timeoutMs;
    const startedAt = Date.now();
    let stalled = false;
    let prep = null;
    while (Date.now() < deadline) {
      // A window that is occluded by the client's own `#/blank` window stops
      // laying the composer out. One nudge (resize + raise) is usually enough;
      // more than that just burns the timeout.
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
          return { ok: true, via: String(el.className || '').slice(0, 40) };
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
    contents.insertText(String(text));
    await new Promise((resolve) => setTimeout(resolve, 250));
    let typed = 0;
    try {
      typed = Number(await contents.executeJavaScript(`(() => {
        const el = document.querySelector('.ck-content');
        return el ? String(el.innerText || el.value || '').length : 0;
      })()`));
    } catch {
      typed = 0;
    }
    // "insertText did not land" is its own failure: the composer stayed empty,
    // so nothing was submitted (T2.2 needs this distinction for paste).
    if (!typed) return { ok: false, code: 'composer-empty', detail: 'insertText dropped' };
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    contents.sendInputEvent({ type: 'char', keyCode: '\r' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    return { ok: true, via: prep.via, len: typed };
  }

  // One sendText at a time: the composer is a single shared resource, and two
  // overlapping calls would interleave keystrokes into the wrong chat.
  // A caller that has to wait is bounded by queueTimeoutMs; the caller that
  // finds the channel idle never waits, so a slow but legitimate send cannot
  // time itself out.
  const uiSendQueue = [];
  let uiSendRunning = false;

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

  // Public send for the bot surface. Returns a plain result; nothing throws for
  // an expected failure (rate limit, no window, chat not visible).
  async function sendTextViaUi(spec) {
    const chat = String((spec && spec.chat) || '');
    const text = String((spec && spec.text) || '');
    const kind = (spec && spec.kind) === 'group' ? 'group' : 'private';
    const fail = (code, extra) => ({ ok: false, code, chat, len: 0, cost: 'ui', ...(extra || {}) });
    if (!chat) return fail('chat-not-found', { detail: 'chat name required' });
    if (!text) return fail('empty-text');

    const uiConfig = config.bot && config.bot.ui ? config.bot.ui : {};
    // queueTimeoutMs / bounds can be overridden per call so a test can exercise
    // busy and composer-empty without editing the config and restarting.
    const queueTimeoutMs = Number((spec && spec.queueTimeoutMs) || uiConfig.queueTimeoutMs) || 0;
    const boundsOverride = spec && Array.isArray(spec.bounds) ? spec.bounds : null;
    const composerTimeoutMs = Number((spec && spec.composerTimeoutMs) || uiConfig.composerTimeoutMs)
      || 15000;
    const result = await withUiSendLock(queueTimeoutMs, async () => {
      // Pace first: a rate-limited call must not open a chat or touch the
      // composer. A failure below refunds the token (see the end of the task).
      const ticket = botRate.take(kind);
      if (!ticket.ok) return fail('rate-limited', { waitMs: ticket.waitMs });
      let refund = true;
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
            // Always show/focus: in bot mode nothing else ever presents the
            // window, and a never-presented window keeps the composer at 0x0.
            win.show();
            win.focus();
            win.moveTop();
            // The client keeps a same-size `#/blank` window that can sit on top
            // and freeze this window's layout (composer 0x0). A one-shot
            // always-on-top flip is the reliable way to get above it; it is
            // undone immediately so the bot does not fight the user's focus.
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
        const opened = await openChatByName(contents, chat);
        if (!opened.ok) return fail(opened.code, { detail: opened.detail });
        await new Promise((resolve) => setTimeout(resolve, 900));
        const submitted = await submitComposer(contents, text, composerTimeoutMs, () => nudgeWindow(contents));
        if (!submitted.ok) return fail(submitted.code, { detail: submitted.detail, windowId: contents.id });
        refund = false; // the message really left: the token is spent
        log('info', 'send-text', 'submitted', `len=${submitted.len}`, `chat=${chat}`, `wid=${contents.id}`);
        return { ok: true, code: 'ok', chat, len: submitted.len || 0, windowId: contents.id, cost: 'ui' };
      } finally {
        if (refund) botRate.refund(kind);
      }
    });
    if (!result.ok) log('info', 'send-text', `failed: ${result.code}`, result.detail || '', `chat=${chat}`);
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
