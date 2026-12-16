#!/usr/bin/env node
'use strict';
// A stand-in for the in-process bridge (`runtime/builtin/bot-bridge.js`), used
// to prove that two OneBot instances are independent without owning a second QQ
// account. Same protocol, same file layout, different socket/token/account:
//
//   node test/fake-bridge.js --socket /tmp/x/fake.sock --token-file /tmp/x/fake.token \
//        --uin 2000000001 [--state online|kicked] [--event-every 0]
//
// It speaks exactly what `src/bridge.js` expects (hello → cursor, event frames
// on a monotonic cursor, one rpc reply per request) and nothing else: no QQ, no
// kernel, no DOM. Deliberately dependency-free so it can run anywhere node is.
//
// The instance name in the logs is `fake:<uin>`, which is what makes two
// instances distinguishable in `journalctl` during the multi-account test.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

function parseArgs(argv) {
  const out = { socket: null, tokenFile: null, uin: '2000000001', state: 'online', eventEvery: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${key} needs a value`);
      return argv[i];
    };
    if (key === '--socket') out.socket = value();
    else if (key === '--token-file') out.tokenFile = value();
    else if (key === '--uin') out.uin = value();
    else if (key === '--state') out.state = value();
    else if (key === '--interop') out.interop = true;
    else if (key === '--event-every') out.eventEvery = Number(value()) || 0;
    else if (key === '--help' || key === '-h') {
      process.stdout.write('usage: fake-bridge.js --socket PATH --token-file PATH [--uin N] [--state online|kicked] [--event-every MS]\n');
      process.exit(0);
    } else throw new Error(`unknown argument: ${key}`);
  }
  if (!out.socket || !out.tokenFile) throw new Error('--socket and --token-file are required');
  return out;
}

const args = parseArgs(process.argv.slice(2));
const selfUid = 'u_FAKE_SELF';
const peerUid = 'u_FAKE_PEER';
const nickName = '假机器人';
const peerName = '假对端';

function log(...parts) {
  process.stdout.write(`${new Date().toISOString().replace('T', ' ').slice(0, 19)} fake:${args.uin} ${parts.join(' ')}\n`);
}

function ensureToken() {
  try {
    const existing = fs.readFileSync(args.tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const token = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.dirname(args.tokenFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(args.tokenFile, `${token}\n`, { mode: 0o600 });
  return token;
}

const token = ensureToken();

function holdRecord() {
  return {
    reason: 'kicked',
    since: Date.now(),
    until: null,
    permanent: true,
    kickedType: 0,
    sameDevice: false,
  };
}

function messageEvent(cursor) {
  const now = Math.floor(Date.now() / 1000);
  return {
    type: 'event',
    kind: 'message',
    cursor,
    message: {
      msgId: `9${String(Date.now()).slice(-18)}`,
      chatType: 1,
      peerUid,
      senderUid: peerUid,
      senderUin: '10001',
      msgType: 2,
      time: now,
      seq: String(now),
      text: 'fake-bridge message',
      elems: [{ type: 'text', text: 'fake-bridge message' }],
    },
  };
}

// One reply per method name this front-end actually calls. Anything else is an
// error rather than a silent empty answer, so a missed method shows up.
const RPC = {
  'login.state': () => ({ ok: true, state: args.state, hold: args.state === 'kicked' ? holdRecord() : null }),
  'peer.self': () => ({ ok: true, self: { uid: selfUid, uin: args.uin, nickName } }),
  'msg.recent': () => ({ ok: true, messages: [] }),
  'msg.get': () => ({ ok: false, code: 'not-found' }),
  'peer.resolve': () => ({
    ok: true, chatType: 1, peerUid, uin: '10001', displayName: peerName, confidence: 1,
  }),
  'send.rich': (params) => ({
    ok: true,
    code: 'ok',
    chat: params.chat,
    len: String(params.text || '').length,
    ats: 0,
    media: 0,
    replyTo: params.replyTo || null,
    instance: `fake:${args.uin}`,
  }),
  'group.list': () => ({ ok: true, groups: [] }),
  'friend.list': () => ({ ok: true, friends: [] }),
};

const records = new Map();
let commandIndex = 0;
if (args.interop) {
  RPC['group.list'] = () => ({ ok: true, groups: [{
    groupId: '30001', name: 'Interop', ownerUid: peerUid, memberCount: 2, maxMember: 500,
  }] });
  RPC['group.members'] = () => ({ ok: true, groupId: '30001', complete: true, members: [
    { uid: peerUid, uin: '10001', nick: peerName }, { uid: selfUid, uin: args.uin, nick: nickName },
  ] });
  RPC['peer.resolve'] = ({ groupId }) => ({
    ok: true, chatType: groupId ? 2 : 1, peerUid: groupId || peerUid, displayName: groupId || peerName,
  });
  RPC['send.rich'] = ({ steps, replyTo, kind, chat }) => {
    const boundary = { seq: cursor, at: Date.now() };
    const elems = [];
    if (replyTo) elems.push({ type: 'reply', sourceMsgId: replyTo });
    for (const step of steps) {
      if (step.type === 'image') {
        if (!fs.statSync(step.path).size) return { ok: false, code: 'empty-image' };
        const md5 = crypto.createHash('md5').update(fs.readFileSync(step.path)).digest('hex');
        elems.push({ type: 'image', fileId: 'fixture', md5 });
      } else elems.push(step);
    }
    const msgId = String(8000000000000000000n + BigInt(records.size));
    records.set(msgId, {
      msgId, elems, time: Math.floor(Date.now() / 1000), senderUid: selfUid, senderUin: args.uin,
      chatType: kind, peerUid: kind === 2 ? chat : peerUid,
    });
    for (const socket of sockets) {
      push(socket, { kind: 'message', origin: cursor + 1, source: 'onAddSendMsg', message: records.get(msgId) });
    }
    return { ok: true, boundary };
  };
  RPC['msg.recent'] = ({ peer }) => ({
    ok: true, messages: [...records.values()].filter((m) => m.peerUid === peer),
  });
  RPC['msg.get'] = ({ msgId }) => ({ ok: records.has(msgId), message: records.get(msgId) });
}

let cursor = 0;
const sockets = new Set();

function write(socket, value) {
  try {
    socket.write(`${JSON.stringify(value)}\n`);
  } catch (error) {
    log('write failed:', error.message);
  }
}

function push(socket, event) {
  cursor += 1;
  const frame = { ...event, cursor };
  if (!frame.type) frame.type = 'event';
  write(socket, frame);
}

function handleLine(socket, state, line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log('bad json line');
    return;
  }
  if (message.type === 'hello') {
    if (message.token !== token) {
      write(socket, { type: 'hello', ok: false, error: 'bad token' });
      socket.destroy();
      return;
    }
    state.authed = true;
    sockets.add(socket);
    write(socket, { type: 'hello', ok: true, cursor, pid: process.pid });
    log(`client hello since=${message.since === undefined ? 'none' : message.since} cursor=${cursor}`);
    // A state frame plus one message frame: enough for `get_status`, a lifecycle
    // event and a `message.private` on the consuming side.
    push(socket, { kind: 'state', state: args.state, hold: args.state === 'kicked' ? holdRecord() : null });
    push(socket, messageEvent(cursor + 1));
    return;
  }
  if (!state.authed) {
    socket.destroy();
    return;
  }
  if (message.type === 'rpc') {
    const handler = RPC[message.method];
    if (!handler) {
      write(socket, {
        type: 'rpc', id: message.id, ok: false, error: { code: 'method-not-allowed', message: `no ${message.method}` },
      });
      return;
    }
    write(socket, { type: 'rpc', id: message.id, ok: true, result: handler(message.params || {}) });
    return;
  }
  log('ignoring frame', String(message.type));
}

function start() {
  try {
    fs.unlinkSync(args.socket);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(path.dirname(args.socket), { recursive: true, mode: 0o700 });
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    const state = { authed: false };
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (line) handleLine(socket, state, line);
      }
    });
    socket.on('close', () => {
      sockets.delete(socket);
      log('client disconnected');
    });
    socket.on('error', () => {});
  });
  server.listen(args.socket, () => {
    fs.chmodSync(args.socket, 0o600);
    log(`listening socket=${args.socket} state=${args.state} token_file=${args.tokenFile}`);
  });
  if (args.eventEvery > 0) {
    const timer = setInterval(() => {
      for (const socket of sockets) {
        const event = messageEvent(cursor + 1);
        if (args.interop) {
          const cmd = ['/ping', '/ping', '/echo P11', '/probe'][commandIndex++ % 4];
          const m = event.message;
          m.text = cmd;
          m.elems[0].text = cmd;
          if (cmd === '/probe') {
            Object.assign(m, { chatType: 2, peerUid: '30001' });
            m.elems.unshift({ type: 'at', uin: args.uin, uid: selfUid });
            // A separate historical message was recalled by a moderator.
            const revoke = { origMsgSenderUid: peerUid, operatorUid: selfUid };
            push(socket, { kind: 'recall', message: { ...m, msgId: m.msgId + '1', msgType: 5,
              elems: [{ type: 'grayTip', revoke }] } });
          }
          records.set(m.msgId, m);
          push(socket, event); // duplicate delivery with a different transport cursor
        }
        push(socket, event);
      }
    }, args.eventEvery);
    if (timer.unref) timer.unref();
  }
  const stop = () => {
    for (const socket of sockets) socket.destroy();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

start();
