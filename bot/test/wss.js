'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const WebSocket = require('ws');
const { createWssListener, attachForwardWebSocket } = require('../src/transport/http-ws');

test('WSS is separate, source restricted, authenticated and supports reconnect', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebot-wss-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  { stdio: 'ignore' });
  const ca = fs.readFileSync(cert);
  const accessToken = 'test-token';
  assert.throws(() => createWssListener({}, accessToken), /allowFrom/);
  assert.throws(() => createWssListener({}, ''), /token/);
  const listen = async allowFrom => {
    const server = createWssListener({ cert, key, allowFrom }, accessToken);
    const onebot = { metaLifecycle: () => ({ connected: true }), action: async () => ({ retcode: 0 }) };
    const ws = attachForwardWebSocket({ server, onebot, accessToken, bearerOnly: true, log() {} });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); return ws.close(); });
    return '127.0.0.1:' + server.address().port;
  };
  const headers = { Authorization: 'Bearer ' + accessToken };
  const blocked = await listen(['127.0.0.2']);
  await assert.rejects(once(new WebSocket('wss://' + blocked, { ca, headers }), 'open'));
  const address = await listen(['127.0.0.1']);
  const url = 'wss://' + address;
  await assert.rejects(once(new WebSocket(url + '/?access_token=test-token', { ca }), 'open'), /401/);
  await assert.rejects(once(new WebSocket(url, { headers }), 'open'), /self.signed/i);
  const response = await new Promise((resolve, reject) => {
    require('node:https').get('https://' + address + '/healthz', { ca }, resolve).on('error', reject);
  });
  response.resume();
  assert.equal(response.statusCode, 404);
  for (let i = 1; i <= 2; i++) {
    const client = new WebSocket(url, { ca, headers });
    assert.equal(JSON.parse((await once(client, 'message'))[0]).connected, true);
    client.send(JSON.stringify({ action: 'get_status', echo: i }));
    assert.deepEqual(JSON.parse((await once(client, 'message'))[0]), { retcode: 0, echo: i });
    client.close();
    await once(client, 'close');
  }
});
