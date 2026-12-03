'use strict';
// builtin: kernel-probe — runs a configured list of read-only kernel calls and
// records the request/response pair. This is the harness behind T1.1 (does a
// forged up-frame get a real answer?) and T1.4 (what do the read-only methods
// actually take and return?). Off by default; enable with
//   test.kernelProbe: [{ method, args, timeoutMs? }, ...]
//
// Output: <data root>/kernel-probe.json — one entry per call with the exact
// frame arguments, elapsed time, and either the response body or the error.
// Frames are forged on the main window (renderer/index.html) when it exists;
// the login window is used only while the main window is still loading.

module.exports = function activate(api, host) {
  const config = (host.config && host.config()) || {};
  const spec = config.test && config.test.kernelProbe;
  if (!spec) {
    return { status: 'unavailable', reason: 'test.kernelProbe is off' };
  }
  if (!api.kernel.available) {
    return { status: 'unavailable', reason: 'kernel hooks are off (OICQ_KERNEL_HOOKS=1)' };
  }
  if (typeof api.kernel.call !== 'function') {
    return { status: 'unavailable', reason: 'kernel rpc is unavailable' };
  }

  const fs = host.require('node:fs');
  const path = host.require('node:path');
  const specOptions = !Array.isArray(spec) && spec && typeof spec === 'object' ? spec.options || {} : {};
  const rawList = Array.isArray(spec) ? spec : spec && Array.isArray(spec.calls) ? spec.calls : [spec];
  const list = rawList.filter((item) => item && typeof item.method === 'string');
  const options = {
    waitForMainWindow: true,
    senderTimeoutMs: 60000,
    startDelayMs: 2000,
    intervalMs: 120,
    ...(config.test.kernelProbeOptions || {}),
    ...specOptions,
  };
  const outFile = path.join(host.paths.root, 'kernel-probe.json');
  const state = {
    startedAt: new Date().toISOString(),
    sender: null,
    calls: [],
    finishedAt: null,
  };
  let done = false;

  // ipcMain internals: whether the host answers through EventEmitter listeners
  // (on) or through invoke handlers, and which channels exist right now.
  const dumpIpcMain = () => {
    const ipcMain = host.electron && host.electron.ipcMain;
    if (!ipcMain) return { error: 'electron.ipcMain unavailable' };
    const names = typeof ipcMain.eventNames === 'function'
      ? ipcMain.eventNames().map(String)
      : [];
    const invokes = ipcMain._invokeHandlers instanceof Map
      ? [...ipcMain._invokeHandlers.keys()].map(String)
      : null;
    return {
      constructor: ipcMain.constructor ? ipcMain.constructor.name : null,
      ownKeys: Object.getOwnPropertyNames(ipcMain),
      hasInvokeHandlers: Boolean(invokes),
      invokeCount: invokes ? invokes.length : null,
      invokeKeys: invokes ? invokes.slice(0, 40) : null,
      events: names.filter((name) => /IPCFROM|IPC_DOWN|IPC_UP/i.test(name)).slice(0, 40),
      eventCount: names.length,
    };
  };

  const flush = () => {
    try {
      fs.writeFileSync(outFile, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      api.debug('probe write failed', error && error.message);
    }
  };

  const describeSender = (contents) => {
    if (!contents) return null;
    let url = null;
    try {
      url = contents.getURL ? contents.getURL() : null;
    } catch {
      /* destroyed */
    }
    return { id: contents.id, url };
  };

  // A call is bound to the renderer that would normally send it: the login
  // window before login, the main window afterwards, or an explicit id. A
  // frame forged on the wrong window is not wrong per se — the host decides —
  // but it is a different test, so the probe refuses to silently fall back.
  const ready = (item) => {
    const kind = item && item.sender !== undefined ? item.sender : 'main';
    const contents = api.kernel.sender(kind);
    if (!contents) return null;
    const info = describeSender(contents);
    const url = String((info && info.url) || '');
    if (kind === 'main' && !url.includes('renderer/index.html')) return null;
    if (kind === 'login' && !url.includes('renderer/login.html')) return null;
    return contents;
  };

  const finish = () => {
    done = true;
    state.finishedAt = new Date().toISOString();
    try {
      state.rpc = api.kernel.stats ? api.kernel.stats() : null;
    } catch {
      /* diagnostics only */
    }
    flush();
    const ok = state.calls.filter((entry) => entry.ok).length;
    api.log(`probe done ${ok}/${state.calls.length} ok -> ${outFile}`);
  };

  const runNext = (index) => {
    if (done) return;
    if (index >= list.length) {
      finish();
      return;
    }
    const item = list[index];
    const args = item.args === undefined ? [] : item.args;
    const timeout = item.timeoutMs === undefined ? 5000 : item.timeoutMs;
    const repeat = item.repeat === undefined ? 1 : Math.max(1, Number(item.repeat) || 1);
    const startedAt = Date.now();
    // Snapshot the channel right before the call: channels are per-webContents
    // and only exist while that renderer is alive.
    let channel = null;
    let listenerCount = null;
    let diagListeners = null;
    try {
      const contents = api.kernel.sender(item.sender === undefined ? 'main' : item.sender);
      if (contents) {
        channel = `RM_IPCFROM_RENDERER${contents.id}`;
        const ipcMain = host.electron && host.electron.ipcMain;
        if (ipcMain && typeof ipcMain.listenerCount === 'function') {
          listenerCount = ipcMain.listenerCount(channel);
        }
        if (ipcMain && typeof ipcMain.rawListeners === 'function' && options.dumpListeners) {
          diagListeners = ipcMain.rawListeners(channel).map((fn) => ({
            name: fn.name || null,
            length: fn.length,
            source: String(fn).slice(0, 1200),
          }));
        }
      }
    } catch {
      /* diagnostics only */
    }
    const diag = { channel, listenerCount, listeners: diagListeners, at: new Date().toISOString() };
    // repeat > 1 fires the calls concurrently: T1.2 checks that 20 in-flight
    // calls each get their own callbackId and none cross-wire.
    const single = (n) =>
      api.kernel
        .call(item.method, args, {
          timeout,
          sender: item.sender,
          eventName: item.eventName,
          type: item.type,
          peerId: item.peerId,
          cmdType: item.cmdType,
          spy: index === 0 && n === 0 && options.spy !== false,
          trace: index === 0 && n === 0 && options.trace === true,
        })
        .then((result) => ({
          ok: true,
          elapsedMs: Date.now() - startedAt,
          callbackId: result.callbackId,
          promiseStatue: result.promiseStatue,
          response: result.body,
        }))
        .catch((error) => ({
          ok: false,
          elapsedMs: Date.now() - startedAt,
          code: error && error.code ? error.code : null,
          listenerFired: error && error.listenerFired !== undefined ? error.listenerFired : null,
          trace: error && error.trace ? error.trace : null,
          error: String(error && error.message ? error.message : error),
        }));

    Promise.all(Array.from({ length: repeat }, (_value, n) => single(n)))
      .then((results) => {
        const entry = {
          method: item.method,
          args,
          sender: item.sender === undefined ? 'main' : item.sender,
          diag,
          repeat,
          ok: results.every((result) => result.ok),
          elapsedMs: Date.now() - startedAt,
          pendingAfter: api.kernel.pending ? api.kernel.pending() : null,
        };
        if (repeat === 1) {
          Object.assign(entry, results[0]);
        } else {
          const ids = results.map((result) => result.callbackId).filter(Boolean);
          entry.uniqueCallbackIds = new Set(ids).size;
          entry.resolved = results.filter((result) => result.ok).length;
          entry.samples = results.slice(0, 3).map((result) => ({
            ok: result.ok,
            callbackId: result.callbackId,
            preservesBody: Boolean(result.response),
          }));
        }
        state.calls.push(entry);
        if (entry.ok) api.log(`probe ok ${item.method} x${repeat} ${Date.now() - startedAt}ms`);
        else api.log(`probe fail ${item.method} x${repeat}: ${results.map((r) => r.error).filter(Boolean)[0] || ''}`);
      })
      .then(() => {
        flush();
        setTimeout(() => runNext(index + 1), options.intervalMs);
      });
  };

  let waited = 0;
  let waitingFor = null;
  const waitForFirstSender = () => {
    if (done) return;
    if (list.length === 0) {
      finish();
      return;
    }
    const first = list[0];
    const kind = first.sender === undefined ? 'main' : first.sender;
    if (waitingFor !== kind) {
      waitingFor = kind;
      waited = 0;
    }
    const contents = ready(first);
    if (contents) {
      state.sender = describeSender(contents);
      try {
        state.ipcMain = dumpIpcMain();
        state.ipcMain.channel = `RM_IPCFROM_RENDERER${contents.id}`;
        const ipcMain = host.electron && host.electron.ipcMain;
        if (ipcMain && typeof ipcMain.listenerCount === 'function') {
          state.ipcMain.listenerCount = ipcMain.listenerCount(state.ipcMain.channel);
        }
      } catch (error) {
        state.ipcMain = { error: String(error && error.message) };
      }
      flush();
      api.log(`probe sender webContents ${state.sender.id} ${state.sender.url || ''}`);
      setTimeout(() => runNext(0), options.startDelayMs);
      return;
    }
    if (waited >= options.senderTimeoutMs) {
      done = true;
      state.error = `no usable renderer webContents (${String(kind)})`;
      state.finishedAt = new Date().toISOString();
      flush();
      api.log('probe aborted: no sender');
      return;
    }
    waited += 500;
    setTimeout(waitForFirstSender, 500);
  };
  waitForFirstSender();

  return {
    dispose() {
      done = true;
      flush();
    },
    file: outFile,
  };
};
