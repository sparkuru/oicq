'use strict';
// Bounded SILK decode pool.
//
// Every decode runs in its own worker thread with resource limits. The pool
// caps concurrency, queue length and wall time; a worker that exceeds the time
// limit is terminated and replaced, so a malformed or hostile frame can never
// block the main thread or pile up unbounded work.

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const { SAMPLE_RATE } = require('./record.js');

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_QUEUE = 8;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

class DecodeError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'DecodeError';
    this.code = code;
  }
}

function boundedInt(value, min, max, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : fallback;
}

class SilkDecoder {
  constructor(options = {}) {
    this.workerPath = options.workerPath
      ? String(options.workerPath) : path.join(__dirname, 'silk-worker.js');
    this.concurrency = boundedInt(options.concurrency, 1, 4, DEFAULT_CONCURRENCY);
    this.timeoutMs = boundedInt(options.timeoutMs, 100, 120000, DEFAULT_TIMEOUT_MS);
    this.maxQueue = boundedInt(options.maxQueue, 1, 64, DEFAULT_QUEUE);
    this.maxOutputBytes = boundedInt(options.maxOutputBytes, 1, 64 * 1024 * 1024,
      DEFAULT_MAX_OUTPUT_BYTES);
    this.workers = new Set();
    this.idle = [];
    this.queue = [];
    this.nextId = 1;
    this.closed = false;
  }

  decode(input) {
    if (this.closed) return Promise.reject(new DecodeError('closed'));
    if (!(input instanceof Uint8Array) || input.length === 0) {
      return Promise.reject(new DecodeError('invalid-input'));
    }
    return new Promise((resolve, reject) => {
      const job = { id: this.nextId++, silk: input, resolve, reject };
      const idle = this.idle.pop();
      if (idle) {
        this.dispatch(idle, job);
        return;
      }
      if (this.workers.size < this.concurrency) {
        let entry;
        try {
          entry = this.spawn();
        } catch {
          reject(new DecodeError('decode-failed'));
          return;
        }
        this.dispatch(entry, job);
        return;
      }
      if (this.queue.length >= this.maxQueue) {
        reject(new DecodeError('busy'));
        return;
      }
      this.queue.push(job);
    });
  }

  spawn() {
    const worker = new Worker(this.workerPath, {
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
        stackSizeMb: 4,
      },
    });
    const entry = { worker, job: null, timer: null, dead: false };
    // Idle workers must not keep the process alive; a running job is held by
    // its timeout timer and the request that awaits it.
    worker.unref();
    worker.on('message', (message) => this.onMessage(entry, message));
    worker.on('error', () => this.onFailure(entry));
    worker.on('exit', () => this.onExit(entry));
    this.workers.add(entry);
    return entry;
  }

  dispatch(entry, job) {
    if (entry.dead) {
      job.reject(new DecodeError('decode-failed'));
      return;
    }
    entry.job = job;
    entry.timer = setTimeout(() => this.onTimeout(entry), this.timeoutMs);
    const copy = new Uint8Array(job.silk.length);
    copy.set(job.silk);
    try {
      entry.worker.postMessage({ id: job.id, silk: copy.buffer, sampleRate: SAMPLE_RATE },
        [copy.buffer]);
    } catch {
      this.finish(entry, new DecodeError('decode-failed'));
      this.kill(entry);
      this.pump();
    }
  }

  finish(entry, error, value) {
    const job = entry.job;
    entry.job = null;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!job) return;
    if (error) job.reject(error);
    else job.resolve(value);
  }

  onMessage(entry, message) {
    if (!entry.job || !message || message.id !== entry.job.id) return;
    if (message.ok !== true) {
      this.finish(entry, new DecodeError(message.code === 'busy' ? 'busy' : 'decode-failed'));
      this.recycle(entry);
      return;
    }
    const pcm = message.pcm;
    if (!(pcm instanceof Uint8Array) || pcm.length === 0 || pcm.length > this.maxOutputBytes) {
      this.finish(entry, new DecodeError('too-large'));
      this.recycle(entry);
      return;
    }
    this.finish(entry, null, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    this.recycle(entry);
  }

  onTimeout(entry) {
    if (entry.dead || !entry.job) return;
    this.finish(entry, new DecodeError('timeout'));
    this.kill(entry);
    this.pump();
  }

  onFailure(entry) {
    if (entry.dead) return;
    this.finish(entry, new DecodeError('decode-failed'));
    this.kill(entry);
    this.pump();
  }

  onExit(entry) {
    if (entry.dead) return;
    this.finish(entry, new DecodeError('decode-failed'));
    this.remove(entry);
    this.pump();
  }

  recycle(entry) {
    if (entry.dead) return;
    this.idle.push(entry);
    this.pump();
  }

  remove(entry) {
    entry.dead = true;
    this.workers.delete(entry);
    const index = this.idle.indexOf(entry);
    if (index !== -1) this.idle.splice(index, 1);
  }

  kill(entry) {
    if (entry.dead) return;
    this.remove(entry);
    entry.worker.terminate().catch(() => {});
  }

  pump() {
    while (!this.closed && this.queue.length) {
      const idle = this.idle.pop();
      if (idle) {
        this.dispatch(idle, this.queue.shift());
        continue;
      }
      if (this.workers.size >= this.concurrency) return;
      let entry;
      try {
        entry = this.spawn();
      } catch {
        this.queue.shift().reject(new DecodeError('decode-failed'));
        continue;
      }
      this.dispatch(entry, this.queue.shift());
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(new DecodeError('closed'));
    for (const entry of [...this.workers]) {
      this.finish(entry, new DecodeError('closed'));
      this.remove(entry);
      entry.worker.terminate().catch(() => {});
    }
    this.idle.length = 0;
  }
}

module.exports = { DecodeError, SilkDecoder };
