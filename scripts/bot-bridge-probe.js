#!/usr/bin/env node
'use strict';
// Minimal bot-bridge client (T6.2 evidence tool).
//
//   node scripts/bot-bridge-probe.js --socket <path> --token-file <path> \
//        [--wait 5000] [--send-chat <name> --send-text <text>] [--recent <peer>] \
//        [--rpc <method> --params '<json>']
//
// Connects, authenticates, optionally replays from `--since`, prints every
// event it sees for `--wait` ms, then issues the requested RPCs and exits.
// Nothing here is OneBot; this only proves the process boundary.

const fs = require('fs');
const net = require('net');

const args = {};
for (let i = 2; i < process.argv.length; i += 1) {
  const key = process.argv[i];
  if (!key.startsWith('--')) continue;
  const value = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : 'true';
  args[key.slice(2)] = value;
}

const socketPath = args.socket;
if (!socketPath) {
  console.error('usage: bot-bridge-probe.js --socket <path> --token-file <path>');
  process.exit(2);
}
const token = args['token-file'] ? fs.readFileSync(args['token-file'], 'utf8').trim() : args.token || '';
const waitMs = Number(args.wait || 5000);

const socket = net.createConnection(socketPath);
socket.setEncoding('utf8');
let buffer = '';
let hello = null;
const events = [];
let rpcId = 0;
const pending = new Map();

function send(value) {
  socket.write(`${JSON.stringify(value)}\n`);
}

function rpc(method, params) {
  rpcId += 1;
  const id = String(rpcId);
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ type: 'rpc', id, method, params });
  });
}

socket.on('connect', () => {
  send({ type: 'hello', token, since: args.since === undefined ? undefined : Number(args.since) });
});

socket.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf('\n');
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.type === 'hello') {
      hello = message;
      if (!message.ok) {
        console.log(JSON.stringify({ hello: message }));
        socket.destroy();
        return;
      }
      setTimeout(run, 50);
      continue;
    }
    if (message.type === 'event') {
      events.push(message);
      if (events.length <= 5) console.log(JSON.stringify({ event: message }));
      continue;
    }
    if (message.type === 'gap') {
      console.log(JSON.stringify({ gap: message }));
      continue;
    }
    if (message.type === 'ping') continue;
    if (message.type === 'rpc') {
      const resolve = pending.get(String(message.id));
      if (resolve) {
        pending.delete(String(message.id));
        resolve(message);
      }
    }
  }
});

async function run() {
  setTimeout(async () => {
    const report = { hello, events: events.length, kinds: {} };
    for (const event of events) report.kinds[event.kind] = (report.kinds[event.kind] || 0) + 1;
    if (args['send-chat'] && args['send-text']) {
      report.send = await rpc('send.text', { chat: args['send-chat'], text: args['send-text'] });
    }
    if (args.recent) {
      report.recent = await rpc('msg.recent', { peer: args.recent, count: 3 });
    }
    if (args.rpc) {
      let params = {};
      if (args.params) {
        try {
          params = JSON.parse(args.params);
        } catch (error) {
          report.rpcError = `bad --params json: ${error.message}`;
        }
      }
      report.rpc = await rpc(args.rpc, params);
    }
    report.state = await rpc('state', {});
    console.log(JSON.stringify(report, null, 1));
    send({ type: 'bye' });
    socket.end();
    setTimeout(() => process.exit(0), 50);
  }, waitMs);
}

socket.on('error', (error) => {
  console.log(JSON.stringify({ error: error.message }));
  process.exit(1);
});
