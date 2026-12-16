'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { BridgeClient } = require('../src/bridge');
const { OneBot } = require('../src/onebot');

test('PNG paste uses a shared private path and cleans only owned files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-test-'));
  const prior = process.env.TMPDIR;
  const priorBotDir = process.env.OICQ_BOT_DIR;
  t.after(() => {
    if (priorBotDir === undefined) delete process.env.OICQ_BOT_DIR;
    else process.env.OICQ_BOT_DIR = priorBotDir;
    if (prior === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  });
  delete process.env.TMPDIR;
  process.env.OICQ_BOT_DIR = path.join(root, 'bot');
  const run = path.join(root, 'run');
  fs.mkdirSync(run);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const bridge = new BridgeClient({ socketPath: path.join(root, 'bridge.sock') });
  bridge.connected = true;
  const bot = new OneBot({ bridge });
  const send = file => bot.submit({ chatType: 1, chat: 'test', peerUid: 'u_test' },
    [{ type: 'image', data: { file } }]);
  let seen;
  let detail = 'nativeImage empty';
  bridge.request = async (_, { steps }) => {
    const file = steps[0].path;
    seen = { file, bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777,
      dirMode: fs.statSync(path.dirname(file)).mode & 0o777 };
    return detail ? { ok: false, code: 'empty-image', detail } : { ok: true };
  };
  assert.equal((await send('base64://' + 'A'.repeat(4 * Math.ceil(8388609 / 3)))).retcode, 1400);
  assert.equal(seen, undefined);
  assert.deepEqual(fs.readdirSync(run), []);
  assert.equal((await send('base64://' + png)).wording, 'empty-image: nativeImage empty');
  assert.equal(path.dirname(path.dirname(seen.file)), run);
  assert.equal(seen.bytes.toString('base64'), png);
  assert.equal(seen.mode, 0o600);
  assert.equal(seen.dirMode, 0o700);
  assert.deepEqual(fs.readdirSync(run), []);
  process.env.TMPDIR = path.join(root, 'shared');
  fs.mkdirSync(process.env.TMPDIR);
  detail = null;
  await send('base64://' + png);
  assert.equal(path.dirname(path.dirname(seen.file)), process.env.TMPDIR);
  assert.deepEqual(fs.readdirSync(process.env.TMPDIR), []);
  detail = 'clipboard: sensitive path';
  assert.equal((await send('file://' + __filename)).wording, 'empty-image');
  assert.equal(seen.file, __filename);
  assert.ok(fs.existsSync(__filename));
});
