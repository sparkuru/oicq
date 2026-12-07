'use strict';
// Frame-level RPC on top of the kernel bridge.
//
// A renderer → main frame is a four-tuple:
//   ipcMain.emit(`RM_IPCFROM_RENDERER<id>`, event,
//                {type, eventName, peerId, callbackId},
//                {cmdName, cmdType, payload: [arg, ...]})
// The host answers through event.sender.send(`IPC_DOWN_<id>`,
//   {callbackId, promiseStatue, type, eventName, peerId}, body)
//
// call() builds the first shape with a fresh callbackId and resolves on the
// matching down frame. Frames without a callbackId stay on the event path and
// never resolve anything (see T1.3 in archive/bot/todo.md).
//
// The sender is resolved lazily: the login window exists first, the main window
// later, so a call made before the main window is ready falls back to the
// window that exists. `getSender` is supplied by the host (main.js) because
// only it owns Electron's BrowserWindow list.

const { randomUUID } = require('node:crypto');

// Diagnosis marker for the event/frame/command this module builds. The kernel
// bridge dumps frame shape for the sendMsg family; a real renderer frame never
// carries this symbol, so a dump can label itself without guessing from the
// payload. Non-enumerable: it must not appear in Object.keys or JSON.
const FORGED = Symbol.for('oicq.rpc.forged');

function markForged(value) {
  try {
    Object.defineProperty(value, FORGED, { value: true, enumerable: false });
  } catch {
    /* frozen object: the dump then reads forged=false and says so */
  }
  return value;
}


module.exports = function createKernelRpc({
  ipcMain,
  bridge,
  log,
  getSender,
  defaultTimeout = 8000,
  maxPending = 128,
}) {
  const pending = new Map();
  // Recently issued callbackIds, so a late answer can be told apart from the
  // host's own traffic (which also carries callbackIds and must be ignored).
  const issued = new Map();
  const ISSUED_LIMIT = 512;
  const stats = { calls: 0, resolved: 0, timedOut: 0, rejected: 0, late: 0 };

  if (bridge && typeof bridge.onFrame === 'function') {
    bridge.onFrame('send', (context) => {
      const id = context.callbackId;
      if (id === null || id === undefined) return;
      const key = String(id);
      const entry = pending.get(key);
      if (!entry) {
        if (issued.has(key)) {
          stats.late += 1;
          issued.delete(key);
        }
        return;
      }
      pending.delete(key);
      issued.delete(key);
      stats.resolved += 1;
      clearTimeout(entry.timer);
      entry.resolve({
        trace: entry.traced || null,
        method: entry.method,
        callbackId: String(id),
        channel: context.channel || null,
        eventName: context.eventName || null,
        promiseStatue: context.promiseStatue || null,
        elapsedMs: Date.now() - entry.startedAt,
        body: context.payload,
      });
    });
  }

  function sender(kind) {
    try {
      return typeof getSender === 'function' ? getSender(kind) : null;
    } catch {
      return null;
    }
  }

  function senderInfo(contents) {
    if (!contents) return null;
    let url = null;
    try {
      url = contents.getURL ? contents.getURL() : null;
    } catch {
      /* destroyed */
    }
    return { id: contents.id, url };
  }

  function call(method, args, options) {
    const opts = options || {};
    if (!ipcMain || typeof ipcMain.emit !== 'function') {
      return Promise.reject(new Error('ipcMain unavailable'));
    }
    if (typeof method !== 'string' || method.length === 0) {
      return Promise.reject(new Error('kernel call needs a method name'));
    }
    const contents = sender(opts.sender);
    if (!contents || typeof contents.send !== 'function') {
      return Promise.reject(new Error('no renderer webContents to bind the frame to'));
    }
    if (pending.size >= maxPending) {
      return Promise.reject(new Error(`too many pending kernel calls (${pending.size})`));
    }
    const payload = Array.isArray(args) ? args : args === undefined ? [] : [args];
    const callbackId = opts.callbackId || randomUUID();
    const channel = opts.channel || `RM_IPCFROM_RENDERER${contents.id}`;
    let frameId = contents.id;
    let mainFrame = null;
    try {
      mainFrame = contents.mainFrame || null;
      if (mainFrame && typeof mainFrame.routingId === 'number') frameId = mainFrame.routingId;
    } catch {
      /* renderer gone */
    }
    const frame = {
      // 'request' is the type the host answers: every real frame with
      // type=request and a callbackId received a matching IPC_DOWN frame,
      // while type=invoke frames did not. See archive/bot/kernel-api.md.
      type: opts.type || 'request',
      eventName: opts.eventName || 'ntApi',
      peerId: opts.peerId === undefined ? contents.id : opts.peerId,
      callbackId,
    };
    // Electron's ipcMain listeners receive an IpcMainEvent. QQNT's dispatcher
    // reads sender/senderFrame; the rest is here so a handler that touches the
    // usual fields does not throw on undefined.
    const event = {
      sender: contents,
      senderFrame: mainFrame,
      frameId,
      processId: typeof contents.getProcessId === 'function' ? contents.getProcessId() : undefined,
      reply: (channel, ...replyArgs) => contents.send(channel, ...replyArgs),
    };
    const command = {
      cmdName: method,
      cmdType: opts.cmdType || 'invoke',
      payload,
    };
    markForged(event);
    markForged(frame);
    markForged(command);
    const timeout = opts.timeout === undefined ? defaultTimeout : opts.timeout;
    const startedAt = Date.now();
    stats.calls += 1;
    issued.set(callbackId, startedAt);
    if (issued.size > ISSUED_LIMIT) {
      const oldest = issued.keys().next();
      if (!oldest.done) issued.delete(oldest.value);
    }

    // Property traces for the forged arguments: a native listener that ignores
    // the frame shape shows up as an empty read list.
    const traced = opts.trace ? { event: [], frame: [], command: [] } : null;
    const wrap = (value, bucket) => {
      if (!traced) return value;
      return new Proxy(value, {
        get(target, prop, receiver) {
          try {
            traced[bucket].push(String(prop));
          } catch {
            /* trace only */
          }
          return Reflect.get(target, prop, receiver);
        },
        has(target, prop) {
          try {
            traced[bucket].push(`has:${String(prop)}`);
          } catch {
            /* trace only */
          }
          return Reflect.has(target, prop);
        },
      });
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = pending.get(callbackId);
        if (!entry) return;
        pending.delete(callbackId);
        stats.timedOut += 1;
        const error = new Error(
          `kernel call timeout after ${timeout}ms: ${method}`
          + (entry.spy ? ` (own listener fired: ${entry.spy.fired})` : ''),
        );
        error.code = 'ETIMEDOUT';
        error.method = method;
        error.callbackId = callbackId;
        error.listenerFired = entry.spy ? entry.spy.fired : null;
        if (traced) error.trace = traced;
        reject(error);
      }, timeout);
      if (timer && typeof timer.unref === 'function') timer.unref();

      // Diagnostic: prove the frame reaches EventEmitter listeners on this
      // channel at all. A host that handles frames through ipcMain.handle
      // (invoke) instead of ipcMain.on shows fired=0 and never answers.
      const spy = opts.spy ? { fired: 0 } : null;
      if (spy && typeof ipcMain.on === 'function') {
        const handler = () => {
          spy.fired += 1;
        };
        ipcMain.on(channel, handler);
        spy.detach = () => ipcMain.removeListener(channel, handler);
      }
      pending.set(callbackId, { method, resolve, reject, timer, startedAt, spy, traced });
      let delivered = false;
      try {
        delivered = ipcMain.emit(
          channel,
          wrap(event, 'event'),
          wrap(frame, 'frame'),
          wrap(command, 'command'),
        );
      } catch (error) {
        if (spy && spy.detach) spy.detach();
        pending.delete(callbackId);
        clearTimeout(timer);
        stats.rejected += 1;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (spy && spy.detach) {
        // remove immediately after the synchronous emit returns
        spy.detach();
      }
      if (delivered === false) {
        pending.delete(callbackId);
        clearTimeout(timer);
        stats.rejected += 1;
        const error = new Error(`no ipcMain listener for ${channel} (${method})`);
        error.code = 'ENOLISTENER';
        error.method = method;
        error.listenerFired = spy ? spy.fired : null;
        if (traced) error.trace = traced;
        reject(error);
      } else if (log) {
        log('debug', 'kernel call', method, channel, `callback=${callbackId}`);
      }
    });
  }

  function summary() {
    return {
      pending: pending.size,
      stats: { ...stats },
      sender: senderInfo(sender()),
    };
  }

  return { call, sender, senderInfo, summary, pendingCount: () => pending.size };
};
