'use strict';
// HTTP + forward-WebSocket transport (OneBot 11).
//
//   POST /                       {"action":"send_msg","params":{…},"echo":1}
//   GET  /<action>?<params>      same, for a browser or curl
//   WS   /                       frames of the same JSON, plus pushed events
//
// Auth: `access_token` in the query string, or `Authorization: Bearer …`.
// A wrong token is 401 (HTTP) / close 1008 (WS) — never a silent pass.

const http = require('node:http');
const { wsStream } = require('./stream.js');

function tokenFromRequest(request, url) {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  return url.searchParams.get('access_token') || '';
}

function authorized(expected, presented) {
  if (!expected) return true;
  return expected === presented;
}

function sendJson(response, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function readBody(request, limitBytes = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('body too large'), { code: 'too-large' }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function createHttpServer({ onebot, accessToken, log, version }) {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://localhost');
    // Health is unauthenticated on purpose: a supervisor has the process, not
    // the token. It exposes booleans and counters only.
    if (request.method === 'GET' && url.pathname === '/healthz') {
      const health = onebot.health();
      sendJson(response, health.ok ? 200 : 503, health);
      return;
    }
    if (!authorized(accessToken, tokenFromRequest(request, url))) {
      sendJson(response, 401, { status: 'failed', retcode: 1401, message: 'access token rejected' });
      return;
    }
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '')) {
      sendJson(response, 200, { status: 'ok', retcode: 0, data: { name: 'oicq-onebot', version } });
      return;
    }
    try {
      let action;
      let params = {};
      let echo;
      if (request.method === 'POST') {
        const raw = await readBody(request);
        let body;
        try {
          body = request.headers['content-type']?.startsWith('application/x-www-form-urlencoded')
            ? Object.fromEntries(new URLSearchParams(raw)) : (raw ? JSON.parse(raw) : {});
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid body');
        } catch {
          sendJson(response, 400, { status: 'failed', retcode: 1400, message: 'invalid json' });
          return;
        }
        action = decodeURIComponent(url.pathname.slice(1)) || body.action;
        params = body.params || body;
        echo = body.echo;
      } else {
        action = decodeURIComponent(url.pathname.replace(/^\//, ''));
        params = Object.fromEntries(url.searchParams.entries());
        for (const key of ['user_id', 'group_id', 'message_id', 'duration']) {
          if (params[key] !== undefined && params[key] !== '' && /^-?\d+$/.test(params[key])) {
            params[key] = Number(params[key]);
          }
        }
        echo = url.searchParams.get('echo') || undefined;
      }
      if (!action) {
        sendJson(response, 400, { status: 'failed', retcode: 1400, message: 'action is required' });
        return;
      }
      const result = await onebot.action(action, params);
      if (echo !== undefined) result.echo = echo;
      sendJson(response, 200, result);
    } catch (error) {
      log('warn', 'http:', error && error.message);
      sendJson(response, 500, { status: 'failed', retcode: 1500, message: String(error && error.message) });
    }
  });
  return server;
}

// Do not expose the action API or unauthenticated health on the TLS port.
function createWssListener(tls, accessToken) {
  const fs = require('node:fs');
  const { isIP } = require('node:net');
  if (typeof accessToken !== 'string' || !accessToken.trim()) throw new Error('WSS requires a token');
  if (!Array.isArray(tls?.allowFrom) || !tls.allowFrom.length
      || !tls.allowFrom.every(ip => typeof ip === 'string' && isIP(ip))) {
    throw new Error('WSS requires an explicit allowFrom IP list');
  }
  const server = require('node:https').createServer({
    cert: fs.readFileSync(tls.cert), key: fs.readFileSync(tls.key), minVersion: 'TLSv1.2',
  }, (_, response) => { response.writeHead(404); response.end(); });
  server.prependListener('connection', socket => {
    if (!tls.allowFrom.includes(socket.remoteAddress)) socket.destroy();
  });
  return server;
}

// ws is an optional dependency: HTTP keeps working without it, and the process
// says so instead of dying at require time.
function attachForwardWebSocket(options) {
  let WebSocketServer;
  try {
    // eslint-disable-next-line global-require
    ({ WebSocketServer } = require('ws'));
  } catch {
    options.log('warn', 'ws is not installed: forward websocket disabled (npm install)');
    return null;
  }
  const { server, onebot, accessToken, path = '/', log } = options;
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url || '/', 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== path) {
      socket.destroy();
      return;
    }
    if ((options.bearerOnly && !/^Bearer /i.test(request.headers.authorization || ''))
        || !authorized(accessToken, tokenFromRequest(request, url))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  });

  const clients = new Set();
  wss.on('connection', (ws) => {
    clients.add(ws);
    log('info', 'ws forward client connected');
    ws.send(JSON.stringify(onebot.metaLifecycle('connect')));
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
    ws.on('message', async (raw) => {
      let payload;
      try {
        payload = JSON.parse(String(raw));
        if (!payload || typeof payload.action !== 'string') throw new Error('invalid action');
      } catch {
        ws.send(JSON.stringify(onebot.fail(1400, 'invalid action frame', payload?.echo)));
        return;
      }
      // A streaming action writes its own frames (echo, backpressure) and
      // returns STREAMED, so no second response is appended here.
      const result = await onebot.action(payload.action, payload.params || payload, wsStream(ws, payload.echo));
      if (result && result.__streamed) return;
      if (payload.echo !== undefined) result.echo = payload.echo;
      try {
        ws.send(JSON.stringify(result));
      } catch {
        /* client vanished mid-send */
      }
    });
  });

  return {
    broadcast(event) {
      const line = JSON.stringify(event);
      for (const ws of clients) {
        if (ws.readyState === 1) {
          try {
            ws.send(line);
          } catch {
            /* ignore one bad socket */
          }
        }
      }
    },
    clients: () => clients.size,
    close: () => new Promise((resolve) => wss.close(resolve)),
  };
}

module.exports = { createWssListener, createHttpServer, attachForwardWebSocket, authorized, tokenFromRequest };
