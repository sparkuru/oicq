'use strict';
// Optional kernel-IPC bridge. Design and boundaries: docs/14-plugin-framework.md.
//
// Two surfaces are wrapped, both synchronously:
//   ipcMain.emit(channel, event, ...rest)  — renderer → kernel calls
//   webContents.send(channel, ...args)     — kernel → renderer events
//
// Only builtin plugins receive hooks (api.kernel), and the bridge installs only
// when OICQ_KERNEL_HOOKS=1. Frames pass through unchanged unless a hook cancels
// the context, rewrites ctx.args, or replaces ctx.payload. Asynchronous hooks
// are rejected at registration: these paths cannot wait for a promise.

const WRAPPED = Symbol.for('oicq.kernel.send');
// Set by kernel-rpc.js on the event/frame/command it builds. Diagnosis only:
// a real renderer frame never carries it, so a dump can tell the two apart
// without inferring anything from the payload or the callbackId.
const FORGED = Symbol.for('oicq.rpc.forged');

// QQNT frames: ipcMain.emit(channel, event, {eventName, callbackId}, [method, ...args])
// The same emitter carries internal traffic, so every field is discovered
// defensively and anything missing simply means "do not match".
// QQNT 3.2.x frame shapes, verified on the Linux client:
//
//   renderer → main: ipcMain.emit(channel, event,
//                       {type, eventName, peerId, callbackId?},
//                       {cmdName, cmdType, payload: [arg, ...]})
//   main → renderer: contents.send(channel,
//                       {callbackId, promiseStatue, type, eventName, peerId},
//                       body)
//
// Older builds (and ref's 0.5.10) used `[method, ...args]` as the last
// argument, so both shapes are parsed; the command object wins when present.
function describeReceive(rest) {
  const meta = rest.find(
    (value) => value && typeof value === 'object' && !Array.isArray(value)
      && ('eventName' in value || 'callbackId' in value),
  ) || {};
  const cmd = rest.find(
    (value) => value && typeof value === 'object' && !Array.isArray(value)
      && typeof value.cmdName === 'string',
  );
  if (cmd) {
    return {
      method: cmd.cmdName,
      args: Array.isArray(cmd.payload) ? cmd.payload : [],
      eventName: meta.eventName || null,
      callbackId: meta.callbackId === undefined ? null : meta.callbackId,
      cmd,
      meta,
      legacy: false,
    };
  }
  const list = rest.find((value) => Array.isArray(value)) || [];
  const method = typeof list[0] === 'string' ? list[0] : null;
  return {
    method,
    args: method === null ? list.slice() : list.slice(1),
    eventName: meta.eventName || null,
    callbackId: meta.callbackId === undefined ? null : meta.callbackId,
    cmd: null,
    meta,
    legacy: true,
  };
}

function hasForgedMark(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    return Object.getOwnPropertySymbols(value).includes(FORGED);
  } catch {
    return false;
  }
}

function protoInfo(value) {
  const empty = { name: null, keys: [] };
  if (!value || typeof value !== 'object') return empty;
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return empty;
  }
  if (!proto) return empty;
  let name = null;
  try {
    name = proto.constructor ? proto.constructor.name : null;
  } catch {
    /* exotic prototype */
  }
  let keys = [];
  try {
    keys = Object.getOwnPropertyNames(proto);
  } catch {
    /* exotic prototype */
  }
  return { name, keys };
}

// T2.1 diagnosis: compare a real renderer frame against a forged one on shape,
// not on payload. The record holds property names, prototypes and primitive
// type tags only; no field value, no message text, no uid.
function describeFrameShape(channel, event, meta) {
  const frame = meta.meta || {};
  const command = meta.cmd || {};
  const frameProto = protoInfo(frame);
  const commandProto = protoInfo(command);
  let sameFrame = null;
  let peerIdEqSender = null;
  try {
    sameFrame = Boolean(event.senderFrame && event.senderFrame === event.sender.mainFrame);
  } catch {
    /* detached frame */
  }
  try {
    peerIdEqSender = frame.peerId === event.sender.id;
  } catch {
    /* sender gone */
  }
  return {
    at: new Date().toISOString(),
    channel,
    cmdName: meta.method,
    forged: {
      event: hasForgedMark(event),
      frame: hasForgedMark(frame),
      command: hasForgedMark(command),
    },
    eventKeys: Object.keys(event),
    frameKeys: Object.keys(frame),
    frameProto: frameProto.name,
    frameProtoKeys: frameProto.keys,
    frameToJSON: typeof frame.toJSON,
    frameCmdName: frame.cmdName === undefined ? '<undefined>' : String(frame.cmdName),
    frameCmdNameType: typeof frame.cmdName,
    commandKeys: Object.keys(command),
    commandProto: commandProto.name,
    commandProtoKeys: commandProto.keys,
    sameFrame,
    frameId: event.frameId === undefined ? null : event.frameId,
    processId: event.processId === undefined ? null : event.processId,
    peerIdEqSender,
  };
}

function describeSend(args) {
  const first = args[0];
  const hasMeta = args.length > 1
    && first && typeof first === 'object' && !Array.isArray(first)
    && ('callbackId' in first || 'eventName' in first);
  const body = hasMeta ? args[args.length - 1] : first;
  const cmd = (body && body.cmdName) || (hasMeta && first.cmdName);
  return {
    eventName: (hasMeta && first.eventName) || (body && body.eventName) || null,
    cmd: Array.isArray(cmd) ? cmd[0] : cmd || null,
    payload: body,
    meta: hasMeta ? first : null,
    hasMeta,
  };
}

module.exports = function createKernelBridge({ ipcMain, log, dispatch, dumpFrame }) {
  let installed = false;
  // Raw frame listeners. Plugin hooks (dispatch) are allowed to rewrite or
  // cancel a frame; these listeners only observe, which is what the RPC layer
  // and the capture path need. Kept separate so a plugin cannot starve them.
  const frameListeners = { receive: [], send: [] };

  function onFrame(stage, fn) {
    const chain = frameListeners[stage];
    if (!chain || typeof fn !== 'function') return () => {};
    chain.push(fn);
    return () => {
      const index = chain.indexOf(fn);
      if (index !== -1) chain.splice(index, 1);
    };
  }

  function notifyFrame(stage, context) {
    for (const fn of frameListeners[stage].slice()) {
      try {
        fn(context);
      } catch (error) {
        log('warn', `kernel ${stage} listener:`, error && error.message);
      }
    }
  }

  function reply(event, callbackId, payload) {
    if (callbackId === null || !event || !event.sender) return false;
    try {
      event.sender.send(`IPC_DOWN_${event.sender.id}`, {
        callbackId,
        promiseStatue: 'full',
        type: 'response',
        eventName: 'ns-ntApi-2',
      }, payload);
      return true;
    } catch (error) {
      log('warn', 'kernel reply failed:', error && error.message);
      return false;
    }
  }

  function install() {
    if (installed) return true;
    if (!ipcMain || typeof ipcMain.emit !== 'function') return false;
    installed = true;
    const originalEmit = ipcMain.emit;
    ipcMain.emit = function emitWithKernelHooks(channel, event, ...rest) {
      if (typeof channel !== 'string' || !event || !event.sender) {
        return originalEmit.call(this, channel, event, ...rest);
      }
      const meta = describeReceive(rest);
      const ctx = {
        stage: 'receive',
        channel,
        raw: rest,
        method: meta.method,
        args: meta.args,
        eventName: meta.eventName,
        callbackId: meta.callbackId,
        cmdType: meta.cmd ? meta.cmd.cmdType : null,
        meta: meta.meta,
        senderId: typeof event.sender.id === 'number' ? event.sender.id : null,
        senderType: typeof event.sender.getType === 'function' ? event.sender.getType() : null,
        cancel: false,
        reply: (payload) => reply(event, meta.callbackId, payload),
      };
      // Only the sendMsg family: rare, and the one path under investigation.
      // The callback is expected to queue its own IO; nothing blocks here.
      if (typeof dumpFrame === 'function'
          && typeof meta.method === 'string' && meta.method.endsWith('sendMsg')) {
        try {
          dumpFrame(describeFrameShape(channel, event, meta));
        } catch (error) {
          log('warn', 'kernel frame dump:', error && error.message);
        }
      }
      notifyFrame('receive', ctx);
      try {
        dispatch('receive', ctx);
      } catch (error) {
        log('warn', 'kernel receive dispatch:', error && error.message);
      }
      if (ctx.cancel) return true;
      if (meta.cmd) {
        meta.cmd.payload = ctx.args;
      } else {
        const list = rest.find((value) => Array.isArray(value));
        if (list) list.splice(1, list.length - 1, ...ctx.args);
      }
      return originalEmit.call(this, channel, event, ...rest);
    };
    return true;
  }

  function wrapContents(contents) {
    if (!installed || !contents || contents[WRAPPED]) return;
    const originalSend = contents.send;
    if (typeof originalSend !== 'function') return;
    contents[WRAPPED] = true;
    contents.send = function sendWithKernelHooks(channel, ...args) {
      if (typeof channel !== 'string') return originalSend.apply(this, arguments);
      const meta = describeSend(args);
      const ctx = {
        stage: 'send',
        channel,
        raw: args,
        eventName: meta.eventName,
        cmd: meta.cmd,
        payload: meta.payload,
        meta: meta.meta,
        callbackId: meta.meta && meta.meta.callbackId !== undefined ? meta.meta.callbackId : null,
        promiseStatue: meta.meta ? meta.meta.promiseStatue : null,
        targetId: typeof contents.id === 'number' ? contents.id : null,
        targetType: contents.getType ? contents.getType() : null,
        cancel: false,
      };
      notifyFrame('send', ctx);
      try {
        dispatch('send', ctx);
      } catch (error) {
        log('warn', 'kernel send dispatch:', error && error.message);
      }
      if (ctx.cancel) return undefined;
      let next = args;
      if (ctx.payload !== meta.payload) {
        next = meta.hasMeta
          ? [...args.slice(0, -1), ctx.payload]
          : [ctx.payload];
      }
      return originalSend.apply(this, [channel, ...next]);
    };
  }

  return { install, wrapContents, isInstalled: () => installed, onFrame };
};
