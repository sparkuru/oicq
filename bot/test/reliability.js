'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IdTable, OneBot } = require('../src/onebot');
const { BridgeClient } = require('../src/bridge');

const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const first = '8000000000000000001';
const self = { uid: 'u_SELF', user_id: 10000 };
function setup(options = {}) {
  const rows = new Map();
  const bridge = new BridgeClient();
  bridge.connected = true;
  const bot = new OneBot({ bridge, exclusiveWriter: true, observeMs: 15, ...options });
  bot.self = self;
  const calls = [];
  const inbound = [];
  bridge.on('event', event => inbound.push(...bot.toOneBotEvents(event)));
  const arrive = (message, origin = 1, source = 'onAddSendMsg', at) => {
    rows.set(message.msgId, message);
    bridge.emit('event', { kind: 'message', message, origin, source, at });
  };
  bridge.request = async (method, args) => {
    if (method === 'peer.resolve') return { ok: true, chatType: 2, peerUid: args.groupId, displayName: args.groupId };
    if (method === 'image.proof') return { ok: true, pixels: options.pixel?.(args) };
    if (method === 'msg.get') return { pixels: args.verifyImages ? options.output : null, ok: rows.has(args.msgId), message: rows.get(args.msgId) };
    if (method === 'state') return { album: !!options.album, multiline: !!options.multiline, multilineImage: !!options.multilineImage };
    assert.equal(method, options.album ? 'send.album' : options.multiline ? 'send.multiline' : 'send.rich');
    calls.push(args);
    const boundary = { seq: calls.length * 10, at: Date.now() };
    const message = {
      msgId: String(BigInt(first) + BigInt(calls.length - 1)), peerUid: args.chat, chatType: 2,
      senderUid: self.uid, senderUin: String(self.user_id), elems: args.steps,
      time: Math.floor(boundary.at / 1000),
    };
    if (options.dispatch) await options.dispatch({ message, arrive, boundary, rows, bridge, calls });
    else arrive(message, boundary.seq + 1);
    return { ok: true, boundary };
  };
  const send = (message = 'same', group_id = 30001) => bot.action('send_msg', { group_id, message });
  return { bot, calls, send, arrive, rows, inbound };
}

function unknown(response) {
  assert.equal(response.status, 'ok');
  assert.equal(response.data.confirmation, 'unconfirmed');
  assert.equal(response.data.message_id, 0);
  assert.equal(response.data.real_id, null);
}

module.exports = async function reliability(check) {
  await check('same peer concurrent identical and different sends serialize through readback', async () => {
    const { send, calls, bot, inbound } = setup();
    const jobs = [send(), send(), send('other')];
    await tick(2);
    assert.equal(calls.length, 1);
    const replies = await Promise.all(jobs);
    assert.equal(new Set(replies.map(r => r.data.message_id)).size, 3);
    for (const [index, reply] of replies.entries()) {
      const row = await bot.action('get_msg', reply.data);
      assert.equal(row.data.raw_message_id, String(BigInt(first) + BigInt(index)));
      assert.equal(row.data.raw_message, index === 2 ? 'other' : 'same');
    }
    assert.equal(inbound.length, 0);
  });
  await check('same content in different chats never shares an ID', async () => {
    const { send, bot } = setup();
    const responses = await Promise.all([send(), send('same', 30002)]);
    for (const [i, response] of responses.entries()) {
      assert.equal((await bot.action('get_msg', response.data)).data.group_id, 30001 + i);
    }
  });
  await check('pre-commit, wrong peer, wrong sender and duplicate frames cannot displace a delayed event', async () => {
    const { send } = setup({ dispatch: ({ message, arrive }) => {
      arrive({ ...message, msgId: '21' }, 10);
      arrive({ ...message, msgId: '22', senderUid: 'u_OTHER', senderUin: '10001' }, 11);
      arrive({ ...message, msgId: '23', peerUid: '30002' }, 12);
      setTimeout(() => { arrive(message, 14); arrive(message, 13); }, 3);
    } });
    assert.equal((await send()).data.real_id, first);
  });
  await check('only one extra picker separator is accepted after a real mention', async () => {
    for (const count of [1, 2, 3]) {
      const { send } = setup({ dispatch: ({ message, arrive }) => {
        arrive({ ...message, elems: [{ type: 'at', uin: '10001', atType: 2 },
          { type: 'text', text: ' '.repeat(count) + 'test' }] }, 11);
      } });
      const r = await send([{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: ' test' } }]);
      if (count === 3) unknown(r);
      else assert.equal(r.data.real_id, first);
    }
  });
  await check('live QQ second skew requires a post-commit runtime timestamp', async () => {
    const { send } = setup({ dispatch: ({ message, arrive, boundary }) =>
      arrive({ ...message, time: message.time - 1 }, 11, 'onAddSendMsg', boundary.at + 7) });
    assert.equal((await send()).data.real_id, first);
  });
  for (const [name, dispatch] of Object.entries({
    oldStamp: ({ message, arrive, boundary }) => arrive(message, 11, 'onAddSendMsg', boundary.at - 1),
    oldTime: ({ message, arrive, boundary }) =>
      arrive({ ...message, time: message.time - 2 }, 11, 'onAddSendMsg', boundary.at + 7),
    history: ({ message, arrive }) => arrive(message, 11, 'recv'),
    stale: ({ message, arrive }) => arrive({ ...message, time: message.time - 1 }, 11),
    manual: ({ message, arrive }) => {
      arrive(message, 11);
      setTimeout(() => arrive({ ...message, msgId: '8000000000000000022' }, 12), 3);
    },
    whitespace: ({ message, arrive }) => arrive({ ...message, elems: [{ type: 'text', text: ' same' }] }, 11),
    extraMention: ({ message, arrive }) => arrive({ ...message, elems: [...message.elems, { type: 'at', uin: '10002' }] }, 11),
    changedStore: ({ message, arrive, rows }) => {
      arrive(message, 11);
      rows.set(message.msgId, { ...message, peerUid: '30002' });
    },
    gap: ({ message, arrive, bridge }) => { arrive(message, 11); bridge.emit('gap'); },
    missing: () => {},
  })) {
    await check(`uncertain ${name} returns zero and never retries`, async () => {
      const { send, calls } = setup({ dispatch });
      unknown(await send());
      assert.equal(calls.length, 1);
    });
  }
  await check('line breaks cannot send a partial message before commit', async () => {
    const { send, calls } = setup();
    for (const separator of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      assert.equal((await send('first' + separator + 'second')).retcode, 1403);
      assert.equal((await send([{ type: 'at', data: { qq: '10001' } },
        { type: 'text', data: { text: separator } }])).retcode, 1403);
    }
    assert.equal(calls.length, 0);
  });
  await check('LF-only text uses the dedicated RPC and exact readback', async () => {
    const { send, calls } = setup({ multiline: true });
    const text = 'first\n\nthird';
    assert.ok((await send(text)).data.message_id > 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].steps[0].text, text);
  });
  await check('multiline with one trailing image requires an upgraded bridge and exact digest', async () => {
    const text = { type: 'text', data: { text: 'card\nmeaning' } };
    const image = { type: 'image', data: { file: 'base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } };
    const old = setup({ multiline: true });
    assert.equal((await old.send([text, image])).retcode, 1403);
    assert.equal(old.calls.length, 0);
    const { send, calls } = setup({ multiline: true, multilineImage: true });
    assert.equal((await send([image, text])).retcode, 1403);
    unknown(await send([text, image]));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].steps.map(step => step.type), ['text', 'image']);
    assert.ok(!fs.existsSync(calls[0].steps[1].path));
  });
  await check('albums use one ordered RPC, clean up all images and fail closed', async () => {
    const { send, calls } = setup({ album: true });
    const text = { type: 'text', data: { text: 'one\ntwo' } };
    const pic = { type: 'image', data: { file: 'base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } };
    for (const msg of [[pic, text, pic], Array(8).fill(pic)]) {
      assert.equal((await send(msg)).retcode, 1403);
    }
    assert.notEqual((await send([pic, { type: 'image', data: { file: 'https://invalid.example/img' } }])).retcode, 0);
    assert.equal(calls.length, 0);
    unknown(await send([text, pic, pic, pic]));
    unknown(await send([pic, pic]));
    unknown(await send([text, ...Array(7).fill(pic)]));
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].steps.map(s => s.type), ['text', 'image', 'image', 'image']);
    const files = calls.flatMap(c => c.steps.filter(s => s.type === 'image').map(s => s.path));
    assert.equal(new Set(files).size, 12);
    assert.ok(files.every(file => !fs.existsSync(file)));
  });
  await check('self event before a composer error overrides the negative result', async () => {
    const { bot, send, calls } = setup();
    const original = bot.bridge.request;
    bot.bridge.request = async (method, params) => {
      const result = await original(method, params);
      return method === 'send.rich' ? { ok: false, code: 'composer-empty' } : result;
    };
    unknown(await send());
    assert.equal(calls.length, 1);
  });
  await check('shared writer declines even one identical self event', async () => {
    unknown(await setup({ exclusiveWriter: false }).send());
  });
  await check('RPC timeout and late same-content event survive restart without stealing the next ID', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-'));
    try {
      const statePath = path.join(dir, 'ids');
      const a = setup({ statePath, dispatch: () => { throw Error('rpc-timeout'); } });
      unknown(await a.send());
      assert.equal(a.calls.length, 1);
      const b = setup({ statePath });
      const stats = a.bot.health().uncertain;
      assert.ok(stats.oldest_at > 0);
      assert.deepEqual(stats, { count: 1, capacity: 20000, oldest_at: stats.oldest_at,
        latest_at: stats.oldest_at, reasons: { 'dispatch-or-readback-unknown': 1 } });
      assert.deepEqual(b.bot.health().uncertain, stats);
      unknown(await b.send());
      assert.deepEqual(b.bot.health().uncertain, stats);
      assert.equal((await b.send('different')).data.confirmation, 'confirmed');
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  await check('wrong-chat reply and unsafe numeric id cannot dispatch or recall', async () => {
    const { bot, rows, calls, send } = setup();
    rows.set(first, { msgId: first, chatType: 2, peerUid: '30002' });
    const id = bot.ids.shortFor(first);
    const r = await send([{ type: 'reply', data: { id } }, { type: 'text', data: { text: 'no' } }]);
    assert.equal(r.retcode, 1404);
    assert.equal(calls.length, 0);
    for (const value of [0, 2 ** 60]) assert.equal((await bot.action('delete_msg', { message_id: value })).retcode, 1404);
  });
  await check('replayed event, restart, independent instance, int32 surrogate and exact native ID', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-'));
    try {
      const statePath = path.join(dir, 'a');
      const a = setup({ statePath });
      const m = { msgId: first, time: 1700000000, peerUid: '30001', chatType: 2,
        senderUid: 'u_OTHER', senderUin: '10001', elems: [{ type: 'text', text: '/ping' }] };
      a.arrive(m); a.arrive(m);
      assert.equal(a.inbound.length, 1);
      const e = a.inbound[0];
      assert.deepEqual([e.user_id, e.group_id, e.self_id, e.time], [10001, 30001, 10000, m.time]);
      const b = setup({ statePath });
      b.arrive(m);
      assert.equal(b.inbound.length, 0);
      const r = await b.bot.action('get_msg', e);
      assert.deepEqual(r.data.message, e.message);
      assert.equal(r.data.real_id, e.message_id);
      assert.equal(r.data.raw_message_id, first);
      assert.ok(Number.isInteger(r.data.real_id) && r.data.real_id <= 2147483647);
      const c = setup({ statePath: path.join(dir, 'b') });
      assert.equal((await c.bot.action('get_msg', e)).retcode, 1404);
      assert.equal(c.bot.ids.shortFor('8000000000000000002'), e.message_id);
      assert.equal(b.bot.ids.longFor(e.message_id), first);
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  if (process.platform === 'linux') await check('CLI lock excludes another process until exit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'));
    try {
      const probe = "require('./src/index').lockState(process.argv[1])";
      const holder = probe + `;
        const child = require('node:child_process').spawnSync(process.execPath,
          ['-e', ${JSON.stringify(probe)}, process.argv[1]], {encoding:'utf8'});
        require('node:assert/strict').match(child.stderr, /cannot lock OneBot state/);`;
      for (const script of [holder, probe]) {
        require('node:child_process').execFileSync(process.execPath,
          ['-e', script, path.join(dir, 'ids')], { cwd: path.resolve(__dirname, '..') });
      }
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  await check('malformed and corrupted state fails closed, legacy IDs survive upgrade', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
    try {
      const statePath = path.join(dir, 'ids');
      const write = doc => fs.writeFileSync(statePath, JSON.stringify(doc));
      const legacy = { version: 1, next: 1001, ids: [[first, 1000]] };
      for (const invalid of [{ ...legacy, ids: [[first]] }, { ...legacy, next: 1000 },
        { ...legacy, version: 2, seen: [], uncertain: 'broken' }, { ...legacy, version: 4 }]) {
        write(invalid);
        assert.throws(() => new IdTable({ statePath }));
      }
      write(legacy);
      const table = new IdTable({ statePath });
      assert.equal(table.longFor(1000), first);
      table.save();
      const state = JSON.parse(fs.readFileSync(statePath));
      assert.equal(state.version, 3);
      const restored = new IdTable({ statePath });
      assert.equal(restored.shortFor(first), 1000);
      assert.equal(restored.longFor(1000), first);
      assert.equal(restored.shortFor('8000000000000000002'), 1001);
      state.ids[0][0] = '8000000000000000099';
      write(state);
      assert.throws(() => new IdTable({ statePath }), /checksum/);
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  await check('write-ahead survives abrupt exit before RPC completion and a partial temp file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-'));
    try {
      const statePath = path.join(dir, 'ids');
      const { spawnSync } = require('node:child_process');
      const child = spawnSync(process.execPath, ['-e', `
        const { OneBot } = require('./src/onebot');
        const bridge = { request: async method => {
          if (method === 'peer.resolve') return {ok:true, chatType:2, peerUid:'30001', displayName:'30001'};
          if (method === 'send.rich') process.exit(77);
        }};
        new OneBot({bridge, exclusiveWriter:true, statePath:process.argv[1]}).action('send_group_msg',
          {group_id:30001, message:'same'});
      `, statePath], { cwd: path.resolve(__dirname, '..') });
      assert.equal(child.status, 77);
      fs.writeFileSync(statePath + '.123.tmp', '{"ids":');
      const b = setup({ statePath });
      assert.equal((await b.send()).data.reason, 'previous-unconfirmed');
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  await check('unresolved limit rejects new signatures before dispatch', async () => {
    const { bot, send, calls } = setup();
    for (let i = 0; i < 20000; i++) bot.ids.uncertain.add(i.toString(16).padStart(64, '0'));
    assert.equal((await send()).retcode, 1406);
    assert.equal(calls.length, 0);
  });
  await check('two independent node processes recover adjacent native IDs without rounding', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-'));
    try {
      const state = path.join(dir, 'ids');
      const { execFileSync } = require('node:child_process');
      const run = body => execFileSync(process.execPath, ['-e',
        "const { IdTable } = require('./src/onebot'); const ids = new IdTable({ statePath: process.argv[1] }); " + body,
        state], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }).trim();
      const short = run("console.log(ids.shortFor('8000000000000000001'))");
      const restored = run(`console.log(ids.longFor(${short}), ids.shortFor('8000000000000000002'))`);
      assert.equal(restored, first + ' ' + (Number(short) + 1));
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  await check('re-encoded albums require all exact pixel digests in order and a unique event', async () => {
    const a = 'a'.repeat(64), b = 'b'.repeat(64);
    const image = file => ({ type: 'image', data: { file } });
    const pics = [image(__filename), image(require.resolve('./run.js'))];
    for (const [output, fault] of [[[a, b]], [[b, a]], [[a]], [[a, null]], [[a, b], 'duplicate'], [[a, b], 'changed']]) {
      const { send, bot } = setup({ album: true, pixel: arg => arg.path === __filename ? a : b, output,
        dispatch({ message, arrive, boundary, rows }) {
          message.elems = [1, 2].map(n => ({ type: 'image', md5: String(n).repeat(32) }));
          arrive(message, boundary.seq + 1);
          if (fault === 'duplicate') arrive({ ...message, msgId: '99001' }, boundary.seq + 2);
          if (fault === 'changed') rows.set(message.msgId, { ...message, elems: message.elems.slice().reverse() });
        } });
      const result = await send(pics);
      if (!fault && output[0] === a && output[1] === b) {
        assert.ok(result.data.message_id > 0);
        assert.equal(bot.ids.uncertain.size, 0);
      } else unknown(result);
    }
  });
  await check('an unconfirmed image blocks late claims under different file encodings', async () => {
    const digest = 'd'.repeat(64);
    const { send, bot } = setup({ pixel: () => digest, output: [digest],
      dispatch({ message, arrive, boundary, calls }) {
        if (calls.length > 1) arrive({ ...message, elems: [{ type: 'image', md5: 'a'.repeat(32) }] }, boundary.seq + 1);
      } });
    for (const file of [__filename, require.resolve('./run.js')]) {
      unknown(await send([{ type: 'image', data: { file } }]));
    }
    assert.equal(bot.ids.uncertain.size, 3);
  });
  await check('a different image hash cannot confirm even with the same caption', async () => {
    const { send } = setup({ dispatch: ({ message, arrive }) => {
      arrive({ ...message, elems: [{ type: 'text', text: 'caption' }, { type: 'image', md5: '0'.repeat(32) }] }, 11);
    } });
    unknown(await send([{ type: 'text', data: { text: 'caption' } }, { type: 'image', data: { file: __filename } }]));
  });
  await check('commit exception and disconnect after dispatch stay unknown, never retried', async () => {
    for (const reason of ['uncertain', 'disconnect']) {
      const { bot, calls, send } = setup({ dispatch: ({ message, arrive, bridge: transport }) => {
        arrive(message, 11);
        if (reason === 'disconnect') transport.emit('disconnect');
      } });
      if (reason === 'uncertain') {
        const original = bot.bridge.request;
        bot.bridge.request = async (method, params) => {
          const value = await original(method, params);
          return method === 'send.rich' ? { ...value, ok: false, uncertain: true } : value;
        };
      }
      unknown(await send());
      assert.equal(calls.length, 1);
    }
  });
  await check('hello head never skips an interrupted replay; repeated cursor is ignored', () => {
    const bridge = new BridgeClient({ cursor: 3 });
    const processed = [];
    bridge.on('event', e => processed.push(e.cursor));
    const hello = { type: 'hello', ok: true, cursor: 6, pid: 123 };
    bridge.handle(hello);
    bridge.handle({ type: 'event', cursor: 4 });
    assert.equal(bridge.cursor, 4);
    bridge.handle(hello);
    for (const cursor of [4, 5, 6]) bridge.handle({ type: 'event', cursor });
    assert.deepEqual(processed, [4, 5, 6]);
  });
};
