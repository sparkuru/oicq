'use strict';
// NDJSON client for the in-process bridge (runtime/builtin/bot-bridge.js).
//
//   client → bridge   {"type":"hello","token":"…","since":123}
//   bridge → client   {"type":"hello","ok":true,"cursor":128}
//   bridge → client   {"type":"event","kind":"message","cursor":129,…}
//   bridge → client   {"type":"gap","from":40,"to":127}
//   client → bridge   {"type":"rpc","id":"1","method":"send.text","params":{…}}
//   bridge → client   {"type":"rpc","id":"1","ok":true,"result":{…}}
//
// Reconnect is the whole reason this class exists: the QQ process restarts
// independently (upgrade, crash, re-login), and the cursor in the handshake is
// how the front-end resumes without replaying what it already saw.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const HELLO_TIMEOUT_MS = 8000;
const MAX_LINE_BYTES = 1 << 22;

class BridgeClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.socketPath = String(options.socketPath || '');
    this.tokenFile = options.tokenFile ? String(options.tokenFile) : null;
    this.timeoutMs = Math.max(1000, Number(options.timeoutMs) || 10000);
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.cursor = Number.isFinite(Number(options.cursor)) ? Number(options.cursor) : null;
    this.socket = null;
    this.connected = false;
    this.closed = false;
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    this.backoff = 1000;
    this.token = null;
  }

  readToken() {
    if (this.token) return this.token;
    if (!this.tokenFile) throw new Error('bridge: no token file configured');
    const token = fs.readFileSync(this.tokenFile, 'utf8').trim();
    if (!token) throw new Error(`bridge: empty token file ${this.tokenFile}`);
    this.token = token;
    return token;
  }

  start() {
    this.closed = false;
    this.connectLoop();
    return this;
  }

  stop() {
    this.closed = true;
    if (this.socket) this.socket.destroy();
  }

  connectLoop() {
    if (this.closed) return;
    const socket = net.createConnection(this.socketPath);
    this.socket = socket;
    socket.setEncoding('utf8');
    let helloTimer = setTimeout(() => {
      if (!this.connected) socket.destroy(new Error('bridge: hello timeout'));
    }, HELLO_TIMEOUT_MS);
    if (helloTimer.unref) helloTimer.unref();

    socket.on('connect', () => {
      let token;
      try {
        token = this.readToken();
      } catch (error) {
        this.log('error', error.message);
        socket.destroy();
        return;
      }
      const hello = { type: 'hello', token };
      if (this.cursor !== null) hello.since = this.cursor;
      socket.write(`${JSON.stringify(hello)}\n`);
    });

    socket.on('data', (chunk) => {
      this.buffer += chunk;
      if (this.buffer.length > MAX_LINE_BYTES) {
        this.log('warn', 'bridge: line too long, dropping connection');
        socket.destroy();
        return;
      }
      let index = this.buffer.indexOf('\n');
      while (index !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        index = this.buffer.indexOf('\n');
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          this.log('warn', 'bridge: bad json line');
          continue;
        }
        this.handle(message);
      }
    });

    socket.on('error', (error) => {
      this.log('warn', 'bridge socket:', error && error.message);
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      helloTimer = null;
      const wasConnected = this.connected;
      this.connected = false;
      this.failPending('bridge-disconnected');
      this.emit('disconnect');
      if (wasConnected) this.backoff = 1000;
      if (this.closed) return;
      const delay = this.backoff;
      this.backoff = Math.min(this.backoff * 2, 15000);
      const timer = setTimeout(() => this.connectLoop(), delay);
      if (timer.unref) timer.unref();
    });
  }

  failPending(reason) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(reason), { code: reason }));
    }
    this.pending.clear();
  }

  handle(message) {
    if (message.type === 'hello') {
      if (message.ok !== true) {
        this.log('error', 'bridge: authentication rejected');
        this.closed = true;
        if (this.socket) this.socket.destroy();
        return;
      }
      this.connected = true;
      const head = Number(message.cursor);
      // hello advertises the end of the backlog, not our consumed offset.
      if (Number.isSafeInteger(head) && (this.cursor === null || head < this.cursor || (this.pid && this.pid !== message.pid))) {
        this.cursor = head;
      }
      this.pid = message.pid;
      this.backoff = 1000;
      this.emit('connect', message);
      return;
    }
    if (message.type === 'event') {
      const cursor = Number(message.cursor);
      if (Number.isSafeInteger(cursor)) {
        if (this.cursor !== null && cursor <= this.cursor) return;
        if (this.cursor !== null && cursor > this.cursor + 1) {
          this.emit('gap', { from: this.cursor + 1, to: cursor - 1 });
        }
        this.cursor = cursor;
      }
      this.emit('event', message);
      return;
    }
    if (message.type === 'gap') {
      if (Number.isSafeInteger(message.to)) this.cursor = Math.max(this.cursor || 0, message.to);
      this.emit('gap', message);
      return;
    }
    if (message.type === 'rpc') {
      const entry = this.pending.get(String(message.id));
      if (!entry) return;
      this.pending.delete(String(message.id));
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(Object.assign(new Error(message.error && message.error.message || 'rpc failed'), {
        code: (message.error && message.error.code) || 'failed',
      }));
      return;
    }
    if (message.type === 'ping') {
      this.emit('ping', message);
      return;
    }
    if (message.type === 'error') {
      this.log('warn', 'bridge error:', message.code);
    }
  }

  request(method, params = {}, timeoutMs) {
    if (!this.connected) {
      return Promise.reject(Object.assign(new Error('bridge not connected'), { code: 'bridge-disconnected' }));
    }
    const id = String(this.nextId++);
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`rpc timeout: ${method}`), { code: 'rpc-timeout' }));
      }, Math.max(1000, Number(timeoutMs) || this.timeoutMs));
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        socket.write(`${JSON.stringify({ type: 'rpc', id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(Object.assign(error, { code: 'bridge-write-failed' }));
      }
    });
  }
}

function defaultPaths(homeDir) {
  const root = path.join(homeDir, '.oicq');
  return { socketPath: path.join(root, 'bot.sock'), tokenFile: path.join(root, 'bot.token') };
}

module.exports = { BridgeClient, defaultPaths };
