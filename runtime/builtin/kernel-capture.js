'use strict';
// builtin: kernel-capture — writes every frame the kernel bridge observes to
// <data root>/capture/<stamp>-<pid>.jsonl.
//
// Why a builtin: api.kernel hooks are synchronous, and a builtin runs in the
// host realm with `host.require`, so it can own a file descriptor and a queue
// without an external plugin sandbox. The hook itself does no I/O: it only
// serialises a record and appends it to an in-memory queue; a setImmediate
// drain writes the batch. Anything that turns the queue into bytes on disk
// happens outside the intercepted IPC path.
//
// Record shape (one JSON object per line):
//   { dir: 'up'|'down', ts, seq, channel, senderId|targetId,
//     cmdName, cmdType, eventName, callbackId, payloadBytes,
//     durUs, gapMs, payload }
// `dir: 'up'` is renderer → main (ipcMain.emit), `dir: 'down'` is main →
// renderer (webContents.send). `durUs` is the capture cost inside the hook,
// `gapMs` the time since the previous frame in the same direction.
//
// Credential-shaped keys are redacted before anything is serialised, so a
// token/pskey/ticket never reaches the JSONL or the blob files. The filter is
// key-based on purpose: it cannot miss a value it was not told about, and a
// false positive only costs one field in a local debug sample.
const SENSITIVE_KEY = /(token|ticket|cookie|passw|secret|credential|pskey|skey|gtk)/i;

// A record whose serialised form exceeds `capture.maxBytes` (default 64 KiB)
// keeps a 2 KiB preview and writes the full payload to
// <capture dir>/blobs/<stamp>-<dir>-<seq>.json. Nothing here interprets the
// payload; login-related frames are captured like any other and stay in the
// local data root, never in the repository.
//
// Config (all optional):
//   capture: { enabled: true, dir: "<data root>/capture", maxBytes: 65536 }

module.exports = function activate(api, host) {
  const config = (host.config && host.config()) || {};
  const options = Object.assign(
    {
      enabled: true,
      dir: null,
      maxBytes: 64 * 1024,
      previewBytes: 2 * 1024,
      rotateBytes: 128 * 1024 * 1024,
    },
    config.capture && typeof config.capture === 'object' ? config.capture : {},
  );
  if (!options.enabled) {
    return { status: 'unavailable', reason: 'capture.enabled is false' };
  }
  if (process.env.OICQ_FRAME_CAPTURE === '0') {
    return { status: 'unavailable', reason: 'OICQ_FRAME_CAPTURE=0' };
  }
  if (!api.kernel.available) {
    return { status: 'unavailable', reason: 'kernel hooks are off (OICQ_KERNEL_HOOKS=1)' };
  }

  const fs = host.require('node:fs');
  const path = host.require('node:path');
  const os = host.require('node:os');

  const pad = (value, width) => String(value).padStart(width, '0');
  const stamp = (date) => {
    const d = date || new Date();
    return `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}`
      + `-${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}`;
  };

  const dir = options.dir || path.join(host.paths.root, 'capture');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { status: 'unavailable', reason: `capture dir: ${error && error.message}` };
  }
  const blobDir = path.join(dir, 'blobs');
  try {
    fs.mkdirSync(blobDir, { recursive: true, mode: 0o700 });
  } catch {
    /* blobs degrade to previews */
  }

  const prefix = `${stamp()}-${process.pid}`;
  const file = path.join(dir, `${prefix}.jsonl`);
  let stream = null;
  let written = 0;
  const queue = [];
  const counters = { up: 0, down: 0 };
  let lastAt = 0;

  function openStream(name) {
    const target = path.join(dir, name);
    const next = fs.createWriteStream(target, { flags: 'a', mode: 0o600 });
    next.on('error', (error) => {
      api.debug('capture write failed', target, error && error.message);
    });
    return next;
  }
  stream = openStream(`${prefix}.jsonl`);

  function blobName(seq, dirName) {
    return `${prefix}-${dirName}-${pad(seq, 6)}.json`;
  }

  function safeStringify(value) {
    const seen = new WeakSet();
    try {
      return JSON.stringify(value, (key, item) => {
        if (typeof key === 'string' && key && SENSITIVE_KEY.test(key)) return '<redacted>';
        if (typeof item === 'bigint') return String(item);
        if (typeof item === 'function') return `[function ${item.name || 'anonymous'}]`;
        if (typeof item === 'object' && item !== null) {
          if (seen.has(item)) return '[circular]';
          seen.add(item);
        }
        return item;
      });
    } catch (error) {
      const fallback = { unserializable: String(error && error.message) };
      return JSON.stringify(fallback);
    }
  }

  function push(line) {
    queue.push(line);
    if (!scheduled) {
      scheduled = true;
      setImmediate(drain);
    }
  }

  let scheduled = false;
  function drain() {
    scheduled = false;
    if (queue.length === 0) return;
    const chunk = queue.join('');
    queue.length = 0;
    written += Buffer.byteLength(chunk);
    if (!stream.write(chunk)) {
      stream.once('drain', () => {
        if (queue.length && !scheduled) {
          scheduled = true;
          setImmediate(drain);
        }
      });
    }
    if (written > options.rotateBytes) rotate();
  }

  function rotate() {
    const part = Math.floor(written / options.rotateBytes) + 1;
    written = 0;
    const old = stream;
    stream = openStream(`${prefix}-${pad(part, 3)}.jsonl`);
    try {
      old.end();
    } catch {
      /* already closed */
    }
  }

  function record(dirName, context, value, extra) {
    const startedAt = process.hrtime.bigint();
    const now = Date.now();
    const rec = Object.assign(
      {
        dir: dirName,
        ts: now,
        seq: (counters[dirName] += 1),
        channel: context.channel || null,
        senderId: dirName === 'up' ? context.senderId || null : null,
        targetId: dirName === 'down' ? context.targetId || null : null,
        cmdName: dirName === 'up' ? context.method || null : context.cmd || null,
        cmdType: dirName === 'up' ? context.cmdType || null : null,
        eventName: context.eventName || null,
        callbackId: context.callbackId === undefined ? null : context.callbackId,
        promiseStatue: context.promiseStatue || null,
        peerId: context.meta && context.meta.peerId ? context.meta.peerId : null,
        frameType: context.meta && context.meta.type ? context.meta.type : null,
        payloadBytes: 0,
        durUs: 0,
        gapMs: lastAt ? now - lastAt : 0,
      },
      extra || {},
    );
    lastAt = now;

    let full = safeStringify(value);
    if (typeof full !== 'string') full = 'null';
    rec.payloadBytes = Buffer.byteLength(full);
    if (rec.payloadBytes > options.maxBytes) {
      const name = blobName(rec.seq, dirName);
      rec.payload = {
        truncated: true,
        bytes: rec.payloadBytes,
        blob: path.join('blobs', name),
        preview: full.slice(0, options.previewBytes),
      };
      try {
        fs.writeFile(path.join(blobDir, name), full, () => {});
      } catch {
        /* preview still recorded */
      }
    } else {
      try {
        rec.payload = JSON.parse(full);
      } catch {
        rec.payload = { unserializable: true, preview: full.slice(0, options.previewBytes) };
      }
    }
    rec.durUs = Number(process.hrtime.bigint() - startedAt) / 1000;
    push(`${safeStringify(rec)}\n`);
  }

  const offReceive = api.kernel.receive({}, (context) => {
    record('up', context, context.args);
    // Diagnostic: keep the outbound envelope visible while T2.1 is being
    // pinned. It carries only {type, callbackId, eventName, peerId}, so the
    // recorded fields are complete; a forged frame with the same four is still
    // answered promiseStatue=fail, which is why the extra line stays.
    if (context.method === 'nodeIKernelMsgService/sendMsg' && context.meta) {
      const keys = Object.keys(context.meta);
      api.debug('capture sendMsg meta', JSON.stringify(keys),
          JSON.stringify(context.meta).slice(0, 300));
    }
  });
  const offSend = api.kernel.send({}, (context) => {
    record('down', context, context.payload, { cmd: context.cmd || null });
  });

  push(`${JSON.stringify({
    type: 'meta',
    startedAt: new Date().toISOString(),
    pid: process.pid,
    host: os.hostname(),
    version: host.version || null,
    maxBytes: options.maxBytes,
  })}\n`);
  api.log(`capture -> ${file}`);

  const flushOnExit = () => {
    if (queue.length === 0) return;
    try {
      fs.appendFileSync(file, queue.join(''));
      queue.length = 0;
    } catch {
      /* process is exiting */
    }
  };
  process.on('exit', flushOnExit);

  return (() => {
    const dispose = () => {
      if (typeof offReceive === 'function') offReceive();
      if (typeof offSend === 'function') offSend();
      process.removeListener('exit', flushOnExit);
      if (queue.length) {
        try {
          stream.write(queue.join(''));
          queue.length = 0;
        } catch {
          /* ignore */
        }
      }
      try {
        stream.end();
      } catch {
        /* ignore */
      }
    };
    return { dispose, file, dir };
  })();
};
