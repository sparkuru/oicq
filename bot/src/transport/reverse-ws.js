'use strict';
// Reverse WebSocket: the front-end dials out to one or more OneBot clients
// (NoneBot2 / AstrBot configured as "reverse ws" servers), which is the usual
// deployment when the bot runs behind NAT.

const { wsStream } = require('./stream.js');

let WebSocket;
try {
  // eslint-disable-next-line global-require
  WebSocket = require('ws');
} catch {
  WebSocket = null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createReverseClients({ urls, accessToken, onebot, log }) {
  if (!Array.isArray(urls) || urls.length === 0) return { close: async () => {}, clients: () => 0 };
  if (!WebSocket) {
    log('warn', 'ws is not installed: reverse websocket disabled (npm install)');
    return { close: async () => {}, clients: () => 0 };
  }
  const entries = urls.map((url) => ({ url, socket: null, closed: false, backoff: 1000 }));

  function dial(entry) {
    if (entry.closed) return;
    if (!onebot.self.user_id) {
      // In reverse-only mode this may be the only handle while QQ starts.
      setTimeout(() => dial(entry), 500);
      return;
    }
    const headers = { 'X-Self-ID': String(onebot.self.user_id), 'X-Client-Role': 'Universal' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const socket = new WebSocket(entry.url, { headers, handshakeTimeout: 10000 });
    entry.socket = socket;
    socket.on('open', () => {
      entry.backoff = 1000;
      log('info', 'ws reverse connected');
      socket.send(JSON.stringify(onebot.metaLifecycle('connect')));
    });
    socket.on('message', async (raw) => {
      let payload;
      try {
        payload = JSON.parse(String(raw));
      } catch {
        payload = null;
      }
      // A reverse connection carries both directions: actions in, events out.
      if (!payload || typeof payload.action !== 'string') {
        if (socket.readyState === 1) socket.send(JSON.stringify(onebot.fail(1400, 'invalid action frame', payload?.echo)));
        return;
      }
      const result = await onebot.action(payload.action, payload.params || payload, wsStream(socket, payload.echo));
      if (result && result.__streamed) return;
      if (payload.echo !== undefined) result.echo = payload.echo;
      if (socket.readyState === 1) socket.send(JSON.stringify(result));
    });
    socket.on('close', async () => {
      if (entry.closed) return;
      const delay = entry.backoff;
      entry.backoff = Math.min(entry.backoff * 2, 30000);
      await sleep(delay);
      dial(entry);
    });
    socket.on('error', (error) => log('warn', 'ws reverse:', error && error.message));
  }

  for (const entry of entries) dial(entry);

  return {
    broadcast(event) {
      const line = JSON.stringify(event);
      for (const entry of entries) {
        const socket = entry.socket;
        if (socket && socket.readyState === 1) {
          try {
            socket.send(line);
          } catch {
            /* one socket, ignore */
          }
        }
      }
    },
    clients: () => entries.filter((entry) => entry.socket && entry.socket.readyState === 1).length,
    close: async () => {
      for (const entry of entries) {
        entry.closed = true;
        if (entry.socket) entry.socket.close();
      }
    },
  };
}

module.exports = { createReverseClients };
