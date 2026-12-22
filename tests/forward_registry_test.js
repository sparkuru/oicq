'use strict';
// Harness for runtime/forward-registry.js (P18).
//
//   node tests/forward_registry_test.js
//
// Uses a fake kernel fetch and fake image/file registries: no QQ process, no
// filesystem source, no network. Asserts the token boundary, the renderer call
// shape, nested source identity, output sanitisation, bounds, TTL, concurrency
// and the non-sensitive debug line.

const assert = require('assert');
const path = require('path');

const {
  TOKEN_PATTERN,
  createForwardRegistry,
  registerMessageForwards,
} = require(path.join(__dirname, '..', 'runtime', 'forward-registry.js'));
const { normalizeMessage } = require(path.join(__dirname, '..', 'runtime', 'message.js'));

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

const CARD = Object.freeze({
  xmlContent: '<msg serviceID="35" brief="[聊天记录]" m_fileName="forward" m_resid="res"><item><title>history</title></item></msg>',
  resId: 'res',
  fileName: 'forward',
  records: [],
});

function card(overrides = {}) {
  return { ...CARD, ...overrides };
}

function source(overrides = {}) {
  return {
    card: card(),
    chatType: 1,
    peerUid: 'u_PEER',
    senderUid: 'u_SENDER',
    selfUid: 'u_SELF',
    msgId: '7000000000000000001',
    index: 0,
    ...overrides,
  };
}

function node(overrides = {}) {
  return {
    msgId: '7000000000000000100',
    chatType: 1,
    peerUid: 'u_PEER',
    senderUid: 'u_SENDER',
    senderUin: '10002',
    sendNickName: 'sender',
    msgTime: '1796282000',
    elements: [],
    ...overrides,
  };
}

function text(value) {
  return { elementType: 1, textElement: { content: value, atType: 0 } };
}

function image(sourcePath = '/private/qq/image.jpg', elementId = '12345') {
  return {
    elementType: 2,
    elementId,
    picElement: {
      sourcePath,
      fileUuid: 'uuid-image',
      fileName: 'private.jpg',
      fileSize: '64',
      picWidth: 10,
      picHeight: 20,
      md5HexStr: 'a'.repeat(32),
      elementId,
    },
  };
}

function file(elementId = '12346', overrides = {}) {
  return {
    elementType: 3,
    elementId,
    fileElement: {
      filePath: '',
      fileName: 'private.bin',
      fileSize: '5',
      fileUuid: 'uuid-file',
      fileMd5: 'b'.repeat(32),
      elementId,
      ...overrides,
    },
  };
}

function ptt(elementId = '12347', overrides = {}) {
  return {
    elementType: 4,
    elementId,
    pttElement: {
      filePath: '/private/qq/nt_data/Ptt/voice.amr',
      fileSize: '9',
      md5HexStr: 'c'.repeat(32),
      duration: 3,
      fileUuid: 'uuid-ptt',
      elementId,
      ...overrides,
    },
  };
}

// The nested real shape: resId may be empty, but m_fileName must agree with
// the direct fileName.
function nestedCard(fileName, resId = '') {
  return {
    xmlContent: `<?xml version="1.0" encoding="utf-8"?><msg serviceID="35" brief="[聊天记录]" m_fileName="${fileName}" m_resid="${resId}"><item><title>nested</title></item></msg>`,
    resId,
    fileName,
    records: [],
  };
}

function forward(index = 0) {
  return {
    elementType: 16,
    elementId: `77${index}`,
    multiForwardMsgElement: nestedCard(`nested-${index}`),
  };
}

function fakeRegistries() {
  const calls = { image: [], file: [] };
  const tokens = { image: [], file: [] };
  const entries = { image: new Map(), file: new Map() };
  let imageSeq = 0;
  let fileSeq = 0;
  return {
    calls,
    tokens,
    entries,
    image: {
      register(input) {
        calls.image.push(input);
        const key = `${input.msgId}\u0000${input.index}`;
        if (entries.image.has(key)) return entries.image.get(key);
        const token = `oicq-image-${(++imageSeq).toString(16).padStart(32, '0')}`;
        entries.image.set(key, token);
        tokens.image.push(token);
        return token;
      },
      get() {
        throw new Error('forward parsing must not read image data');
      },
    },
    file: {
      register(input) {
        calls.file.push(input);
        const element = input.fileElement || {};
        const size = Number(element.fileSize);
        const digest = element.fileMd5 || element.file10MMd5;
        if (!(size > 0) || !digest) return null;
        const key = `${input.msgId}\u0000${input.index}`;
        if (entries.file.has(key)) return entries.file.get(key);
        const token = `ofile_${(++fileSeq).toString(16).padStart(32, '0')}`;
        entries.file.set(key, token);
        tokens.file.push(token);
        return token;
      },
      get() {
        throw new Error('forward parsing must not read file data');
      },
    },
  };
}

(async () => {
  await check('registration needs a real card, known non-self sender and valid conversation', () => {
    const registry = createForwardRegistry();
    assert.strictEqual(registry.registerCard(source({ senderUid: 'u_SELF' })), null);
    assert.strictEqual(registry.registerCard(source({ selfUid: null })), null);
    assert.strictEqual(registry.registerCard(source({ senderUid: null })), null);
    assert.strictEqual(registry.registerCard(source({ chatType: 3 })), null);
    assert.strictEqual(registry.registerCard(source({ peerUid: '' })), null);
    const noIds = { xmlContent: '<msg serviceID="35" brief="[聊天记录]"/>', records: [] };
    assert.strictEqual(registry.registerCard(source({ card: noIds })), null);
    assert.strictEqual(registry.registerCard(source({ card: card({ xmlContent: '' }) })), null);
    assert.strictEqual(registry.registerCard(source({ card: card({ xmlContent: 'not xml' }) })), null);
    const token = registry.registerCard(source());
    assert.match(token, TOKEN_PATTERN);
  });

  await check('nested cards may omit resId only with valid XML and a matching m_fileName', async () => {
    const top = nestedCard('top.bin');
    assert.strictEqual(createForwardRegistry().registerCard(source({ card: top })), null,
      'top level still needs a non-empty resId');

    const good = nestedCard('ok.bin');
    const normalized = normalizeMessage({
      msgId: '7000000000000000009',
      chatType: 1,
      peerUid: 'u_PEER',
      elements: [{ elementType: 16, multiForwardMsgElement: good }],
    });
    assert.strictEqual(normalized.elems[0].type, 'multiForward', 'missing resId must not filter the element');
    assert.strictEqual(normalized.elems[0].resId, null);

    const mismatch = { ...nestedCard('xml.bin'), fileName: 'direct.bin' };
    const badXml = { xmlContent: 'this is not xml', resId: '', fileName: 'x.bin', records: [] };
    const registry = createForwardRegistry({
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: {
          result: 0,
          msgList: [node({
            msgId: '7000000000000000200',
            elements: [
              { elementType: 16, multiForwardMsgElement: good },
              { elementType: 16, multiForwardMsgElement: mismatch },
              { elementType: 16, multiForwardMsgElement: badXml },
            ],
          })],
        },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    assert.strictEqual(answer.ok, true);
    assert.match(answer.messages[0].elems[0].forwardId, TOKEN_PATTERN);
    assert.strictEqual(answer.messages[0].elems[1].forwardId, undefined);
    assert.strictEqual(answer.messages[0].elems[2].forwardId, undefined);
  });

  await check('the same source reuses its token; a different element index does not', () => {
    const registry = createForwardRegistry();
    const first = registry.registerCard(source());
    const again = registry.registerCard(source());
    const second = registry.registerCard(source({ index: 1 }));
    assert.strictEqual(first, again);
    assert.notStrictEqual(first, second);
    assert.match(second, TOKEN_PATTERN);
  });

  await check('invalid and unknown tokens never reach the kernel', async () => {
    let calls = 0;
    const registry = createForwardRegistry({
      fetchMultiMsg: async () => {
        calls += 1;
        return { promiseStatue: 'full', body: { msgList: [] } };
      },
    });
    assert.deepStrictEqual(await registry.get('/etc/passwd'), { ok: false, code: 'invalid-token' });
    assert.deepStrictEqual(await registry.get(`ofwd_${'a'.repeat(32)}`), { ok: false, code: 'unknown' });
    assert.strictEqual(calls, 0);
  });

  await check('one call has the renderer shape and its reply is sanitised', async () => {
    const fakes = fakeRegistries();
    const calls = [];
    const registry = createForwardRegistry({
      imageRegistry: fakes.image,
      fileRegistry: fakes.file,
      fetchMultiMsg: async (request, options) => {
        calls.push({ request, options });
        return {
          promiseStatue: 'full',
          body: {
            result: 0,
            msgList: [node({
              elements: [
                text('hello'),
                { elementType: 1, textElement: { content: '@bot', atType: 2, atUid: '10001', atNtUid: 'u_BOT' } },
                { elementType: 6, faceElement: { faceIndex: 14, faceText: '[微笑]' } },
                image(),
                file(),
              ],
            })],
          },
        };
      },
    });
    const token = registry.registerCard(source());
    const answer = await registry.get(token);
    assert.strictEqual(answer.ok, true);
    assert.strictEqual(answer.messages.length, 1);
    const [message] = answer.messages;
    assert.strictEqual(message.senderUin, '10002');
    assert.strictEqual(message.nickname, 'sender');
    assert.strictEqual(message.time, 1796282000);
    assert.deepStrictEqual(message.elems.map((element) => element.type), ['text', 'at', 'face', 'image', 'file']);
    assert.deepStrictEqual(message.elems[0], { type: 'text', text: 'hello' });
    assert.deepStrictEqual(message.elems[1], { type: 'at', uin: '10001', name: 'bot', text: '@bot' });
    assert.deepStrictEqual(message.elems[2], { type: 'face', faceId: 14, text: '[微笑]' });
    assert.deepStrictEqual(message.elems[3], { type: 'image', imageId: fakes.tokens.image[0] });
    assert.deepStrictEqual(message.elems[4], {
      type: 'file', fileName: 'private.bin', size: 5, attachmentId: fakes.tokens.file[0],
    });

    const serialised = JSON.stringify(answer);
    for (const forbidden of [
      'sourcePath', '/private/qq/image.jpg', 'fileUuid', 'uuid-image', 'uuid-file',
      'filePath', 'elementId', 'msgId', 'peerUid', 'senderUid', 'raw',
    ]) {
      assert.ok(!serialised.includes(forbidden), `answer leaked ${forbidden}`);
    }
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].request, {
      peer: { chatType: 1, peerUid: 'u_PEER', guildId: '' },
      rootMsgId: '7000000000000000001',
      currentMsgId: '7000000000000000001',
    });
    assert.match(calls[0].options.callbackId, /^ofwd-call-/);
    assert.strictEqual(registry.isSuppressed(calls[0].options.callbackId), true);
    assert.strictEqual(fakes.calls.image.length, 1);
    assert.strictEqual(fakes.calls.file.length, 1);
  });

  await check('media uses outer root/peer/sender and node-scoped ordinals', async () => {
    const fakes = fakeRegistries();
    const registry = createForwardRegistry({
      imageRegistry: fakes.image,
      fileRegistry: fakes.file,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: {
          result: 0,
          msgList: [
            node({
              msgId: '7000000000000000201',
              chatType: 2,
              peerUid: 'u_EMBEDDED',
              senderUid: 'u_EMBEDDED',
              elements: [image('/private/one.jpg', '111'), file('211')],
            }),
            node({
              msgId: '7000000000000000202',
              chatType: 1,
              peerUid: 'u_OTHER',
              senderUid: 'u_OTHER',
              elements: [image('/private/two.jpg', '112'), file('212')],
            }),
          ],
        },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    assert.strictEqual(answer.ok, true);
    assert.strictEqual(answer.messages.length, 2);
    for (const call of fakes.calls.image) {
      assert.strictEqual(call.msgId, '7000000000000000001', 'download msgId is the source root');
      assert.strictEqual(call.chatType, 1, 'peer is the outermost conversation');
      assert.strictEqual(call.peerUid, 'u_PEER');
      assert.strictEqual(call.senderUid, 'u_SENDER', 'embedded author must not decide direction');
      assert.strictEqual(call.selfUid, 'u_SELF');
    }
    for (const call of fakes.calls.file) {
      assert.strictEqual(call.msgId, '7000000000000000001');
      assert.strictEqual(call.chatType, 1);
      assert.strictEqual(call.peerUid, 'u_PEER');
      assert.strictEqual(call.senderUid, 'u_SENDER');
      assert.strictEqual(call.selfUid, 'u_SELF');
    }
    assert.deepStrictEqual(fakes.calls.image.map((call) => call.elementId), ['111', '112']);
    assert.deepStrictEqual(fakes.calls.file.map((call) => call.elementId), ['211', '212']);
    assert.notStrictEqual(fakes.calls.image[0].index, fakes.calls.image[1].index);
    assert.notStrictEqual(fakes.calls.file[0].index, fakes.calls.file[1].index);
    assert.notStrictEqual(answer.messages[0].elems[0].imageId, answer.messages[1].elems[0].imageId);
    assert.notStrictEqual(answer.messages[0].elems[1].attachmentId, answer.messages[1].elems[1].attachmentId);
  });

  await check('forward voice uses the outer source and an opaque record token', async () => {
    const calls = [];
    const token = `orec_${'d'.repeat(32)}`;
    const recordRegistry = {
      register(input) {
        calls.push(input);
        const voice = input.pttElement || {};
        if (!voice.md5HexStr || !voice.filePath) return null;
        if (!input.senderUid || !input.selfUid || input.senderUid === input.selfUid) return null;
        return token;
      },
    };
    const registry = createForwardRegistry({
      recordRegistry,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: { result: 0, msgList: [node({ elements: [ptt()] })] },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    assert.strictEqual(answer.ok, true);
    assert.deepStrictEqual(answer.messages[0].elems[0], { type: 'audio', duration: 3, recordId: token });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].msgId, '7000000000000000001', 'source root, not the node id');
    assert.strictEqual(calls[0].chatType, 1);
    assert.strictEqual(calls[0].peerUid, 'u_PEER');
    assert.strictEqual(calls[0].senderUid, 'u_SENDER', 'outer sender decides direction');
    assert.strictEqual(calls[0].selfUid, 'u_SELF');
    assert.strictEqual(calls[0].elementId, '12347');
    assert.ok(!JSON.stringify(answer).includes('/private/qq/nt_data/Ptt'));
  });

  await check('forward voice stays a placeholder when its registry refuses', async () => {
    const registry = createForwardRegistry({
      recordRegistry: { register: () => null },
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: { result: 0, msgList: [node({ elements: [ptt()] })] },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    assert.deepStrictEqual(answer.messages[0].elems[0], { type: 'audio', duration: 3 });
  });

  await check('forward files keep a clean display name and positive size, never a path', async () => {
    const fakes = fakeRegistries();
    const registry = createForwardRegistry({
      imageRegistry: fakes.image,
      fileRegistry: fakes.file,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: {
          result: 0,
          msgList: [node({
            elements: [
              file('311', { fileName: '报告.pdf', fileSize: '0', fileMd5: undefined, file10MMd5: undefined }),
              file('312', { fileName: '/etc/passwd', fileSize: '7' }),
            ],
          })],
        },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    const [noProof, pathLike] = answer.messages[0].elems;
    assert.deepStrictEqual(noProof, { type: 'file', fileName: '报告.pdf' });
    assert.strictEqual(noProof.attachmentId, undefined, 'no digest/size means no token');
    assert.strictEqual(noProof.size, undefined, 'zero size is not a positive size');
    assert.strictEqual(pathLike.fileName, undefined, 'a path-like name is dropped');
    assert.strictEqual(pathLike.size, 7);
    assert.match(pathLike.attachmentId, /^ofile_/);
    const serialised = JSON.stringify(answer);
    for (const forbidden of ['/etc/passwd', 'filePath', 'fileUuid', 'elementId']) {
      assert.ok(!serialised.includes(forbidden), `file answer leaked ${forbidden}`);
    }
  });

  await check('renderer getMultiMsg is suppressed exactly, other RPCs are not', () => {
    let clock = 1000;
    const registry = createForwardRegistry({ now: () => clock, suppressionMs: 1000 });
    assert.strictEqual(registry.suppressRendererCall('nodeIKernelMsgService/getMultiMsg', 'cb-forward'), true);
    assert.strictEqual(registry.isSuppressed('cb-forward'), true);
    assert.strictEqual(registry.suppressRendererCall('nodeIKernelMsgService/getMsgsBySeqAndCount', 'cb-other'), false);
    assert.strictEqual(registry.isSuppressed('cb-other'), false);
    assert.strictEqual(registry.suppressRendererCall('nodeIKernelMsgService/getMultiMsg', null), false);
    assert.strictEqual(registry.suppressRendererCall('nodeIKernelMsgService/getMultiMsg', 42), true);
    assert.strictEqual(registry.isSuppressed('42'), true, 'a numeric callback id is normalised');
    assert.strictEqual(registry.isSuppressed(42), true);
    clock += 1001;
    assert.strictEqual(registry.isSuppressed('cb-forward'), false, 'suppression is bounded by TTL');
    assert.ok(registry.summary().limits.outputBytes < 4 * 1024 * 1024,
      'the answer leaves envelope room under the 4 MiB bridge line');
  });

  await check('a nested card keeps peer and root and changes only the current id', async () => {
    const calls = [];
    const registry = createForwardRegistry({
      fetchMultiMsg: async (request) => {
        calls.push(request);
        if (calls.length === 1) {
          return {
            promiseStatue: 'full',
            body: {
              result: 0,
              msgList: [node({
                msgId: '7000000000000000200',
                elements: [text('outer'), forward(0)],
              })],
            },
          };
        }
        return {
          promiseStatue: 'full',
          body: { result: 0, msgList: [node({ msgId: '7000000000000000300', elements: [text('inner')] })] },
        };
      },
    });
    const rootToken = registry.registerCard(source());
    const outer = await registry.get(rootToken);
    assert.strictEqual(outer.ok, true);
    const nested = outer.messages[0].elems[1];
    assert.strictEqual(nested.type, 'multiForward');
    assert.match(nested.forwardId, TOKEN_PATTERN);
    assert.notStrictEqual(nested.forwardId, rootToken);

    const inner = await registry.get(nested.forwardId);
    assert.strictEqual(inner.ok, true);
    assert.strictEqual(inner.messages[0].elems[0].text, 'inner');
    assert.deepStrictEqual(calls[0], {
      peer: { chatType: 1, peerUid: 'u_PEER', guildId: '' },
      rootMsgId: '7000000000000000001',
      currentMsgId: '7000000000000000001',
    });
    assert.deepStrictEqual(calls[1], {
      peer: { chatType: 1, peerUid: 'u_PEER', guildId: '' },
      rootMsgId: '7000000000000000001',
      currentMsgId: '7000000000000000200',
    });
  });

  await check('only a full, code-0 body.msgList is parsed', async () => {
    const replies = [
      { promiseStatue: 'fail', body: { msgList: [node()] } },
      { promiseStatue: 'full', body: { result: 1, msgList: [node()] } },
      { promiseStatue: 'full', body: { result: 0, msgList: 'nope' } },
      { promiseStatue: 'full', body: { result: 0 } },
    ];
    let index = 0;
    const registry = createForwardRegistry({
      fetchMultiMsg: async () => replies[index++],
    });
    const token = registry.registerCard(source());
    for (let i = 0; i < replies.length; i += 1) {
      assert.deepStrictEqual(await registry.get(token), { ok: false, code: 'kernel-failed' });
    }
  });

  await check('a kernel timeout is a short code, not an error string', async () => {
    const registry = createForwardRegistry({
      fetchMultiMsg: async () => {
        throw Object.assign(new Error('secret path /tmp/x'), { code: 'ETIMEDOUT' });
      },
    });
    const token = registry.registerCard(source());
    assert.deepStrictEqual(await registry.get(token), { ok: false, code: 'timeout' });
  });

  await check('message, element, node-byte, shape-depth and cycle limits are enforced', async () => {
    const tooMany = createForwardRegistry({
      maxMessages: 1,
      fetchMultiMsg: async () => ({ promiseStatue: 'full', body: { msgList: [node(), node()] } }),
    });
    assert.deepStrictEqual(await tooMany.get(tooMany.registerCard(source())), { ok: false, code: 'too-many' });

    const tooManyElements = createForwardRegistry({
      maxElements: 1,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: { msgList: [node({ elements: [text('a'), text('b')] })] },
      }),
    });
    assert.deepStrictEqual(
      await tooManyElements.get(tooManyElements.registerCard(source())),
      { ok: false, code: 'too-many' },
    );

    const tooLarge = createForwardRegistry({
      maxNodeBytes: 512,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: { msgList: [node({ elements: [text('x'.repeat(4096))] })] },
      }),
    });
    assert.deepStrictEqual(await tooLarge.get(tooLarge.registerCard(source())), { ok: false, code: 'too-large' });

    const deep = {};
    let cursor = deep;
    for (let i = 0; i < 20; i += 1) {
      cursor.next = {};
      cursor = cursor.next;
    }
    const tooDeep = createForwardRegistry({
      maxShapeDepth: 3,
      fetchMultiMsg: async () => ({ promiseStatue: 'full', body: { msgList: [node({ extra: deep })] } }),
    });
    assert.deepStrictEqual(await tooDeep.get(tooDeep.registerCard(source())), { ok: false, code: 'too-large' });

    const cyclic = node();
    cyclic.self = cyclic;
    const cycle = createForwardRegistry({
      fetchMultiMsg: async () => ({ promiseStatue: 'full', body: { msgList: [cyclic] } }),
    });
    assert.deepStrictEqual(await cycle.get(cycle.registerCard(source())), { ok: false, code: 'too-large' });
  });

  await check('depth stops nested registration and a cycle is never registered', async () => {
    const registry = createForwardRegistry({
      maxDepth: 0,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: { msgList: [node({ msgId: '7000000000000000200', elements: [forward(0)] })] },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    assert.strictEqual(answer.messages[0].elems[0].type, 'multiForward');
    assert.strictEqual(answer.messages[0].elems[0].forwardId, undefined);

    const root = '7000000000000000001';
    const cycle = createForwardRegistry({
      maxDepth: 4,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: { msgList: [node({ msgId: root, elements: [forward(0)] })] },
      }),
    });
    const cycled = await cycle.get(cycle.registerCard(source()));
    assert.strictEqual(cycled.messages[0].elems[0].forwardId, undefined);
  });

  await check('one token shares an in-flight call and the concurrency cap is global', async () => {
    const pending = [];
    const registry = createForwardRegistry({
      maxConcurrent: 1,
      fetchMultiMsg: () => new Promise((resolve) => {
        pending.push(resolve);
      }),
    });
    const first = registry.registerCard(source());
    const second = registry.registerCard(source({ index: 1 }));
    const one = registry.get(first);
    const merged = registry.get(first);
    assert.strictEqual(merged, one, 'same token must share the promise');
    assert.deepStrictEqual(await registry.get(second), { ok: false, code: 'busy' });
    pending[0]({ promiseStatue: 'full', body: { msgList: [] } });
    assert.strictEqual((await one).ok, true);
    assert.strictEqual(pending.length, 1);
  });

  await check('TTL expires the source and the cached answer', async () => {
    let clock = 1000;
    let calls = 0;
    const registry = createForwardRegistry({
      now: () => clock,
      ttlMs: 100,
      fetchMultiMsg: async () => {
        calls += 1;
        return { promiseStatue: 'full', body: { result: 0, msgList: [node()] } };
      },
    });
    const token = registry.registerCard(source());
    const first = await registry.get(token);
    const second = await registry.get(token);
    assert.strictEqual(first, second, 'within TTL the cached object is stable');
    assert.strictEqual(calls, 1);
    clock += 101;
    assert.deepStrictEqual(await registry.get(token), { ok: false, code: 'expired' });
    assert.strictEqual(calls, 1);
  });

  const debugLogs = [];
  await check('the debug line reports status and booleans, never an id, path or text', async () => {
    const registry = createForwardRegistry({
      log: (...parts) => debugLogs.push(parts.join(' ')),
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: {
          result: 0,
          msgList: [node({
            msgId: '9876543210123456789',
            peerUid: 'u_PEER',
            elements: [image('/private/qq/very-secret.jpg'), text('SECRET_TEXT')],
          })],
        },
      }),
    });
    const token = registry.registerCard(source({ msgId: '8876543210123456789' }));
    const answer = await registry.get(token);
    assert.strictEqual(answer.ok, true);
    const joined = debugLogs.join('\n');
    for (const expected of [
      'promiseStatue=full', 'resultCode=0', 'msgList=1', 'imageChatType=1',
      'sourcePathEmpty=false', 'peerSameRoot=true', 'msgIdValid=true', 'elementIdValid=true',
    ]) {
      assert.ok(joined.includes(expected), `missing ${expected}: ${joined}`);
    }
    for (const forbidden of [
      '9876543210123456789', '8876543210123456789', 'u_PEER', '/private/qq/very-secret.jpg',
      'SECRET_TEXT', token,
    ]) {
      assert.ok(!joined.includes(forbidden), `log leaked ${forbidden}: ${joined}`);
    }
  });

  await check('registerMessageForwards overwrites an injected token and ignores records', () => {
    const registry = createForwardRegistry();
    const old = `ofwd_${'f'.repeat(32)}`;
    const message = {
      msgId: '7000000000000000001',
      chatType: 1,
      peerUid: 'u_PEER',
      senderUid: 'u_SENDER',
      elems: [{ type: 'multiForward', forwardId: old }],
    };
    const elements = [{
      elementType: 16,
      elementId: '',
      multiForwardMsgElement: card({ records: [] }),
    }];
    assert.strictEqual(registerMessageForwards(registry, message, elements, 'u_SELF'), 1);
    assert.match(message.elems[0].forwardId, TOKEN_PATTERN);
    assert.notStrictEqual(message.elems[0].forwardId, old);
    const issued = message.elems[0].forwardId;
    assert.strictEqual(registerMessageForwards(registry, message, elements, 'u_SELF'), 1);
    assert.strictEqual(message.elems[0].forwardId, issued, 'a duplicate delivery keeps the server-issued token');

    const invalid = {
      msgId: '7000000000000000002',
      chatType: 1,
      peerUid: 'u_PEER',
      senderUid: 'u_SENDER',
      elems: [{ type: 'multiForward', forwardId: old }],
    };
    assert.strictEqual(registerMessageForwards(registry, invalid, [{
      elementType: 16,
      multiForwardMsgElement: { xmlContent: '<msg/>' },
    }], 'u_SELF'), 0);
    assert.strictEqual(invalid.elems[0].forwardId, undefined, 'an invalid card must not keep an injected token');
  });

  await check('nested ark passes only the validated original JSON string', async () => {
    const valid = '{"app":"com.tencent.miniapp_01","prompt":"[QQ小程序]示例",'
      + '"meta":{"detail_1":{"title":"示例标题","desc":"示例描述"}}}';
    const bigInt = '{ "n" : 9007199254740993 }';
    const oversized = `{"app":"x","pad":"${'a'.repeat(65536)}"}`;
    const registry = createForwardRegistry({
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: {
          result: 0,
          msgList: [node({
            elements: [
              { elementType: 10, arkElement: { bytesData: valid } },
              { elementType: 10, arkElement: { bytesData: bigInt } },
              { elementType: 10, arkElement: { bytesData: '[]' } },
              { elementType: 10, arkElement: { bytesData: '{' } },
              { elementType: 10, arkElement: { bytesData: oversized } },
            ],
          })],
        },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    assert.strictEqual(answer.ok, true);
    const elems = answer.messages[0].elems;
    assert.deepStrictEqual(elems[0], { type: 'ark', jsonData: valid });
    assert.deepStrictEqual(elems[1], { type: 'ark', jsonData: bigInt });
    for (const element of elems.slice(2)) assert.deepStrictEqual(element, { type: 'ark' });
    assert.ok(!JSON.stringify(answer).includes('"bytesData"'), 'the kernel field is not forwarded');
  });

  await check('a forward node applies the same cumulative card budget', async () => {
    const card60k = `{"app":"x","pad":"${'a'.repeat(60 * 1024)}"}`;
    const registry = createForwardRegistry({
      maxNodeBytes: 512 * 1024,
      fetchMultiMsg: async () => ({
        promiseStatue: 'full',
        body: {
          result: 0,
          msgList: [node({
            elements: Array.from({ length: 5 }, () => ({ elementType: 10, arkElement: { bytesData: card60k } })),
          })],
        },
      }),
    });
    const answer = await registry.get(registry.registerCard(source()));
    assert.strictEqual(answer.ok, true);
    const elems = answer.messages[0].elems;
    assert.strictEqual(elems.filter((element) => typeof element.jsonData === 'string').length, 4);
    assert.deepStrictEqual(elems[4], { type: 'ark' });
  });

  for (const line of checks) console.log(line);
  console.log(`forward: ${checks.filter((line) => line.startsWith('ok')).length}/${checks.length} ok`);
})();
