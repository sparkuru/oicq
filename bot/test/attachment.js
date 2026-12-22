'use strict';
// P17: native file/video sending. No QQ, no runtime: a fake bridge speaks the
// send.attachment contract and the tests check the front-end's own policy
// (roots, snapshot, byte evidence) independently of the runtime's checks.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OneBot } = require('../src/onebot');

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const self = { uid: 'u_SELF', user_id: 10000 };
const md5 = (bytes) => crypto.createHash('md5').update(bytes).digest('hex');

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-attachment-'));
  const root = path.join(dir, 'root');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(root);
  fs.mkdirSync(tmp);
  const rows = new Map();
  const calls = [];
  let sent = 0;

  const bridge = {
    connected: true,
    on() {},
    emit() {},
    async request(method, params) {
      if (method === 'peer.resolve') {
        return { ok: true, chatType: 2, peerUid: '30001', displayName: '30001' };
      }
      if (method === 'state') {
        if (options.state === 'old') throw Object.assign(new Error('unknown'), { code: 'unknown-method' });
        if (options.state === 'error') throw Object.assign(new Error('timeout'), { code: 'rpc-timeout' });
        if (options.state === false) return { ok: true };
        return options.state || { ok: true, attachment: true };
      }
      if (method === 'msg.get') {
        return { ok: rows.has(params.msgId), message: rows.get(params.msgId) };
      }
      assert.equal(method, 'send.attachment');
      calls.push(params);
      const boundary = { seq: calls.length * 10, at: Date.now() };
      if (options.dispatch) {
        await options.dispatch({ params, boundary, rows, arrive, calls });
      } else if (!options.noEvent) {
        sent += 1;
        const step = params.steps[0];
        arrive({
          msgId: String(8000000000000000000n + BigInt(sent)),
          chatType: params.kind,
          peerUid: '30001',
          senderUid: self.uid,
          senderUin: String(self.user_id),
          elems: [{ type: step.type, md5: step.md5, size: step.size, fileName: step.name }],
          time: Math.floor(boundary.at / 1000),
        }, boundary.seq + 1);
      }
      const result = typeof options.result === 'function'
        ? options.result({ params, boundary, calls })
        : options.result;
      return result || { ok: true, boundary };
    },
  };

  const bot = new OneBot({
    bridge,
    exclusiveWriter: options.exclusiveWriter !== false,
    observeMs: 8,
    attachmentRoots: options.roots === undefined ? [root] : options.roots,
    attachmentTmpDir: tmp,
    attachmentRetentionMs: options.retentionMs ?? 20,
    attachmentMaxBytes: options.maxBytes,
  });
  bot.self = self;

  function arrive(message, origin = 1, source = 'onAddSendMsg', at) {
    rows.set(message.msgId, message);
    bot.toOneBotEvents({ kind: 'message', message, origin, source, at });
  }

  const send = (message) => bot.action('send_msg', { group_id: 30001, message });
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { bot, bridge, root, tmp, dir, calls, rows, arrive, send, cleanup };
}

function source(ctx, name, bytes) {
  const file = path.join(ctx.root, name);
  fs.writeFileSync(file, bytes);
  return file;
}

module.exports = async function attachments(check) {
  await check('a file is snapshotted privately and confirmed by type + bytes', async () => {
    let seen;
    const ctx = setup({
      dispatch: ({ params, boundary, arrive }) => {
        const step = params.steps[0];
        seen = {
          mode: fs.statSync(step.path).mode & 0o777,
          dirMode: fs.statSync(path.dirname(step.path)).mode & 0o777,
        };
        arrive({
          msgId: '8000000000000000099', chatType: params.kind, peerUid: '30001',
          senderUid: self.uid, senderUin: '10000', time: Math.floor(boundary.at / 1000),
          elems: [{ type: step.type, md5: step.md5, size: step.size }],
        }, boundary.seq + 1);
      },
    });
    try {
      const body = Buffer.from('hello attachment');
      const file = source(ctx, 'report.pdf', body);
      const result = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(result.retcode, 0, JSON.stringify(result));
      assert.equal(result.data.confirmation, 'confirmed');
      assert.ok(result.data.message_id > 0);
      assert.equal(result.data.attachment.kind, 'file');
      assert.equal(ctx.calls.length, 1);
      const call = ctx.calls[0];
      assert.equal(call.kind, 2);
      assert.equal(call.chat, '30001');
      assert.equal(call.steps.length, 1);
      const step = call.steps[0];
      assert.equal(step.type, 'file');
      assert.equal(step.name, 'report.pdf');
      assert.equal(step.size, body.length);
      assert.equal(step.md5, md5(body));
      assert.match(step.md5, /^[0-9a-f]{32}$/);
      assert.ok(path.isAbsolute(step.path));
      assert.notEqual(step.path, file);
      assert.ok(step.path.startsWith(ctx.tmp + path.sep), 'snapshot lives in the private tmp dir');
      assert.ok(!step.path.startsWith(ctx.root + path.sep), 'the source root is never exposed');
      assert.equal(path.basename(step.path), step.name);
      assert.deepEqual(seen, { mode: 0o600, dirMode: 0o700 });
      // Confirmed still means "possibly uploaded": the composer may be empty
      // while the runtime is still reading the file. Cleanup is bounded, not
      // immediate.
      assert.ok(fs.existsSync(step.path), 'a confirmed send keeps the snapshot');
      await tick(80);
      assert.ok(!fs.existsSync(step.path), 'bounded cleanup removes it later');
    } finally {
      ctx.cleanup();
    }
  });

  await check('a video uses file:// and requires a real MP4', async () => {
    const ctx = setup();
    try {
      const body = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16, 1)]);
      const file = source(ctx, 'clip.mp4', body);
      const result = await ctx.send([{ type: 'video', data: { file: `file://${file}` } }]);
      assert.equal(result.retcode, 0, JSON.stringify(result));
      assert.equal(ctx.calls[0].steps[0].type, 'video');
      assert.equal(ctx.calls[0].steps[0].name, 'clip.mp4');
      assert.equal(ctx.calls[0].steps[0].md5, md5(body));
      const badMagic = source(ctx, 'fake.mp4', Buffer.from('not an mp4 at all'));
      const refused = await ctx.send([{ type: 'video', data: { file: `file://${badMagic}` } }]);
      assert.equal(refused.retcode, 1403);
      assert.match(refused.wording, /not-mp4/);
      const wrongExt = source(ctx, 'clip.mov', body);
      assert.equal((await ctx.send([{ type: 'video', data: { file: `file://${wrongExt}` } }])).retcode, 1403);
      assert.equal(ctx.calls.length, 1, 'only the valid video reached the bridge');
    } finally {
      ctx.cleanup();
    }
  });

  await check('a provided name renames the snapshot and stays its basename', async () => {
    const ctx = setup();
    try {
      const file = source(ctx, 'blob.bin', 'named');
      const result = await ctx.send([{ type: 'file', data: { file, name: 'quarterly.pdf' } }]);
      assert.equal(result.retcode, 0, JSON.stringify(result));
      const step = ctx.calls[0].steps[0];
      assert.equal(step.name, 'quarterly.pdf');
      assert.equal(path.basename(step.path), 'quarterly.pdf');
    } finally {
      ctx.cleanup();
    }
  });

  await check('file/video cannot be mixed with other segments', async () => {
    const ctx = setup();
    try {
      const file = source(ctx, 'a.txt', 'a');
      const cases = [
        [{ type: 'text', data: { text: 'caption' } }, { type: 'file', data: { file } }],
        [{ type: 'file', data: { file } }, { type: 'text', data: { text: 'caption' } }],
        [{ type: 'file', data: { file } }, { type: 'file', data: { file } }],
        [{ type: 'file', data: { file } }, { type: 'image', data: { file: '/tmp/x.png' } }],
        [{ type: 'file', data: { file } }, { type: 'at', data: { qq: '10001' } }],
      ];
      for (const message of cases) {
        const result = await ctx.send(message);
        assert.equal(result.retcode, 1403, JSON.stringify(result));
        assert.match(result.wording, /attachment-unsupported/);
      }
      assert.equal(ctx.calls.length, 0);
    } finally {
      ctx.cleanup();
    }
  });

  await check('paths outside the roots, links and non-local sources are refused', async () => {
    const ctx = setup();
    try {
      const outside = path.join(ctx.dir, 'outside.txt');
      fs.writeFileSync(outside, 'outside');
      const inside = source(ctx, 'inside.txt', 'inside');
      fs.symlinkSync(outside, path.join(ctx.root, 'escape.txt'));
      fs.symlinkSync(inside, path.join(ctx.root, 'inside-link.txt'));
      fs.mkdirSync(path.join(ctx.root, 'directory'));
      const cases = [
        [outside, 1403],
        ['relative.txt', 1400],
        [`${ctx.root}/sub/../inside.txt`, 1400],
        ['https://example.org/a.txt', 1403],
        ['base64://AAAA', 1403],
        [path.join(ctx.root, 'escape.txt'), 1403],
        [path.join(ctx.root, 'directory'), 1403],
        [path.join(ctx.root, 'missing.txt'), 1404],
        // URL parsing would collapse these before a post-parse check; the raw
        // form has to be refused first.
        [`file://${ctx.root}/sub/../inside.txt`, 1400],
        [`file://${ctx.root}/sub/%2e%2e/inside.txt`, 1400],
        [`file://${ctx.root}/sub/.%2E/inside.txt`, 1400],
        [`file://${ctx.root}/a%2F..%2Fb`, 1400],
        [`file://${inside}?download=1`, 1400],
        [`file://${inside}#fragment`, 1400],
        [`file://example.org${inside}`, 1403],
      ];
      for (const [file, retcode] of cases) {
        const result = await ctx.send([{ type: 'file', data: { file } }]);
        assert.equal(result.retcode, retcode, `${file}: ${JSON.stringify(result)}`);
      }
      assert.equal(ctx.calls.length, 0);
      // A link whose target is inside the root is still a link; the final
      // component is never followed.
      assert.equal((await ctx.send([{ type: 'file', data: { file: path.join(ctx.root, 'inside-link.txt') } }])).retcode, 1403);
    } finally {
      ctx.cleanup();
    }
  });

  await check('a staging failure returns a fixed error without a path', async () => {
    const ctx = setup();
    try {
      const blocker = path.join(ctx.dir, 'blocker');
      fs.writeFileSync(blocker, 'x');
      ctx.bot.attachmentTmpDir = blocker;
      const file = source(ctx, 'a.txt', 'a');
      const result = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(result.retcode, 1500);
      assert.equal(result.wording, 'attachment-internal: attachment staging failed');
      assert.ok(!result.wording.includes(ctx.dir));
      assert.equal(ctx.calls.length, 0);
    } finally {
      ctx.cleanup();
    }
  });

  await check('empty, oversized and dangerous-named files are refused before send', async () => {
    const ctx = setup({ maxBytes: 4 });
    try {
      const big = source(ctx, 'big.txt', '12345');
      const empty = source(ctx, 'empty.txt', '');
      const small = source(ctx, 'ok.txt', '1234');
      assert.equal((await ctx.send([{ type: 'file', data: { file: big } }])).retcode, 1403);
      assert.equal((await ctx.send([{ type: 'file', data: { file: empty } }])).retcode, 1400);
      for (const name of ['../x.txt', 'a/b.txt', '.hidden', 'ctrl\u0000.txt', 'CON', 'trail.', ' lead']) {
        const result = await ctx.send([{ type: 'file', data: { file: small, name } }]);
        assert.equal(result.retcode, 1400, `${JSON.stringify(name)}: ${JSON.stringify(result)}`);
        assert.match(result.wording, /invalid-name/);
      }
      assert.equal(ctx.calls.length, 0);
    } finally {
      ctx.cleanup();
    }
  });

  await check('attachment is disabled by default and old bridges fail closed', async () => {
    for (const options of [{ roots: [] }, { state: 'old' }, { state: false }, { roots: ['relative/root'] }]) {
      const ctx = setup(options);
      try {
        const file = source(ctx, 'a.txt', 'a');
        const result = await ctx.send([{ type: 'file', data: { file } }]);
        assert.equal(result.retcode, 1403, JSON.stringify(options) + JSON.stringify(result));
        assert.equal(ctx.calls.length, 0, 'nothing is sent without state.attachment');
      } finally {
        ctx.cleanup();
      }
    }
    const ctx = setup({ state: 'error' });
    try {
      const file = source(ctx, 'a.txt', 'a');
      assert.equal((await ctx.send([{ type: 'file', data: { file } }])).retcode, 1500);
      assert.equal(ctx.calls.length, 0);
    } finally {
      ctx.cleanup();
    }
  });

  await check('a boundary without a matching event stays unconfirmed', async () => {
    const ctx = setup({ noEvent: true });
    try {
      const file = source(ctx, 'a.txt', 'a');
      const result = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(result.status, 'ok');
      assert.equal(result.data.message_id, 0);
      assert.equal(result.data.real_id, null);
      assert.equal(result.data.confirmation, 'unconfirmed');
      assert.equal(result.data.reason, 'no-unique-match');
      assert.equal(ctx.calls.length, 1, 'never retried');
      const staged = ctx.calls[0].steps[0].path;
      assert.ok(fs.existsSync(staged), 'an unmatched submit keeps the snapshot');
      await tick(80);
      assert.ok(!fs.existsSync(staged), 'bounded cleanup removes it later');
    } finally {
      ctx.cleanup();
    }
  });

  await check('exclusive confirmation ignores the filename and needs matching bytes', async () => {
    const variants = {
      nameOnly: ({ params, boundary, arrive }) => arrive({
        msgId: '8000000000000000101', chatType: params.kind, peerUid: '30001',
        senderUid: self.uid, senderUin: '10000', time: Math.floor(boundary.at / 1000),
        elems: [{ type: 'file', md5: '0'.repeat(32), size: params.steps[0].size, fileName: params.steps[0].name }],
      }, boundary.seq + 1),
      wrongType: ({ params, boundary, arrive }) => arrive({
        msgId: '8000000000000000102', chatType: params.kind, peerUid: '30001',
        senderUid: self.uid, senderUin: '10000', time: Math.floor(boundary.at / 1000),
        elems: [{ type: 'text', md5: params.steps[0].md5, size: params.steps[0].size }],
      }, boundary.seq + 1),
      otherSender: ({ params, boundary, arrive }) => arrive({
        msgId: '8000000000000000103', chatType: params.kind, peerUid: '30001',
        senderUid: 'u_OTHER', senderUin: '10001', time: Math.floor(boundary.at / 1000),
        elems: [{ type: 'file', md5: params.steps[0].md5, size: params.steps[0].size }],
      }, boundary.seq + 1),
      storedChanged: ({ params, boundary, arrive, rows }) => {
        const message = {
          msgId: '8000000000000000104', chatType: params.kind, peerUid: '30001',
          senderUid: self.uid, senderUin: '10000', time: Math.floor(boundary.at / 1000),
          elems: [{ type: 'file', md5: params.steps[0].md5, size: params.steps[0].size }],
        };
        arrive(message, boundary.seq + 1);
        rows.set(message.msgId, { ...message, elems: [{ type: 'file', md5: 'f'.repeat(32), size: message.elems[0].size }] });
      },
    };
    for (const [label, dispatch] of Object.entries(variants)) {
      const ctx = setup({ dispatch });
      try {
        const file = source(ctx, 'a.txt', 'bytes');
        const result = await ctx.send([{ type: 'file', data: { file } }]);
        assert.equal(result.data.confirmation, 'unconfirmed', label);
        assert.equal(result.data.message_id, 0, label);
      } finally {
        ctx.cleanup();
      }
    }
  });

  await check('shared writer never confirms, even with a matching self event', async () => {
    const ctx = setup({ exclusiveWriter: false });
    try {
      const file = source(ctx, 'a.txt', 'a');
      const result = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(result.status, 'ok');
      assert.equal(result.data.message_id, 0);
      assert.equal(result.data.reason, 'shared-writer');
      assert.equal(ctx.bot.ids.uncertain.size, 0, 'shared mode registers no exclusive digest');
      const staged = ctx.calls[0].steps[0].path;
      assert.ok(fs.existsSync(staged), 'shared mode may still be uploading');
      await tick(80);
      assert.ok(!fs.existsSync(staged), 'bounded cleanup removes it later');
    } finally {
      ctx.cleanup();
    }
  });

  await check('an uncertain reply keeps the snapshot for a bounded delay', async () => {
    const ctx = setup({ retentionMs: 30, result: { ok: false, uncertain: true } });
    try {
      const file = source(ctx, 'a.txt', 'a');
      const result = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(result.data.confirmation, 'unconfirmed');
      assert.equal(result.data.reason, 'dispatch-unknown');
      assert.equal(ctx.bot.ids.uncertain.size, 1);
      const staged = ctx.calls[0].steps[0].path;
      assert.ok(fs.existsSync(staged), 'still there while the runtime could be uploading');
      await tick(80);
      assert.ok(!fs.existsSync(staged), 'bounded cleanup removes it later');
    } finally {
      ctx.cleanup();
    }
  });

  await ancheckDefiniteFailure(check);

  await check('bridge attachment refusals map to 1403/1400 and unknown wins after submit', async () => {
    for (const [code, retcode] of [['video-unsupported', 1403], ['file-unsupported', 1403],
      ['attachment-invalid', 1400]]) {
      const ctx = setup({ noEvent: true, result: { ok: false, code } });
      try {
        const file = source(ctx, 'a.txt', 'a');
        const result = await ctx.send([{ type: 'file', data: { file } }]);
        assert.equal(result.status, 'failed', code);
        assert.equal(result.retcode, retcode, code);
        assert.match(result.wording, new RegExp(code));
      } finally {
        ctx.cleanup();
      }
    }
    // A boundary means the submit may have happened: uncertainty outranks the
    // refusal code, so no failure is claimed.
    const ctx = setup({
      noEvent: true,
      result: { ok: false, code: 'video-unsupported', boundary: { seq: 1, at: Date.now() } },
    });
    try {
      const file = source(ctx, 'a.txt', 'a');
      const result = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(result.status, 'ok');
      assert.equal(result.data.confirmation, 'unconfirmed');
      assert.equal(result.data.message_id, 0);
    } finally {
      ctx.cleanup();
    }
  });

  await check('two sends of the same attachment serialize and the second sees the first uncertainty', async () => {
    let first = true;
    const ctx = setup({
      dispatch: ({ params, boundary, arrive }) => {
        if (first) {
          first = false;
          return; // no event: the first send stays unconfirmed
        }
        arrive({
          msgId: '8000000000000000201', chatType: params.kind, peerUid: '30001',
          senderUid: self.uid, senderUin: '10000', time: Math.floor(boundary.at / 1000),
          elems: [{ type: 'file', md5: params.steps[0].md5, size: params.steps[0].size }],
        }, boundary.seq + 1);
      },
    });
    try {
      const file = source(ctx, 'a.txt', 'same');
      const one = await ctx.send([{ type: 'file', data: { file } }]);
      const two = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(one.data.confirmation, 'unconfirmed');
      assert.equal(two.data.confirmation, 'unconfirmed');
      assert.equal(two.data.reason, 'previous-unconfirmed');
      assert.equal(ctx.calls.length, 2);
    } finally {
      ctx.cleanup();
    }
  });
};

async function ancheckDefiniteFailure(check) {
  await check('a definite bridge failure is reported and cleaned immediately', async () => {
    const ctx = setup({ noEvent: true, result: { ok: false, code: 'bad-params' } });
    try {
      const file = source(ctx, 'a.txt', 'a');
      const result = await ctx.send([{ type: 'file', data: { file } }]);
      assert.equal(result.status, 'failed');
      assert.equal(result.retcode, 1400);
      const staged = ctx.calls[0].steps[0].path;
      assert.ok(!fs.existsSync(staged));
      assert.equal(ctx.bot.ids.uncertain.size, 0);
    } finally {
      ctx.cleanup();
    }
  });
}
