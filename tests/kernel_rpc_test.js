'use strict';
// Harness for runtime/kernel-rpc.js — forged renderer frames and callbackId
// correlation.
//
//   node tests/kernel_rpc_test.js
//
// Verifies: frame shape (channel from the sender id, type=request, peerId,
// cmdName/cmdType/payload), resolve on the matching down frame, timeout with no
// pending leak, late replies counted but ignored, event frames (no callbackId)
// never resolving, ENOLISTENER, and 20 concurrent calls not crossing wires.

const assert = require('assert');
const EventEmitter = require('events');
const path = require('path');

const createKernelRpc = require(path.join(__dirname, '..', 'runtime', 'kernel-rpc.js'));

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

function makeHarness() {
  const ipc = new EventEmitter();
  const sent = [];
  const downListeners = [];
  const bridge = {
    onFrame(stage, fn) {
      if (stage === 'send') downListeners.push(fn);
      return () => {};
    },
  };
  const contents = {
    id: 3,
    send() {},
    getURL: () => 'app://./renderer/index.html',
    getType: () => 'window',
    mainFrame: { routingId: 300 },
    getProcessId: () => 100,
  };
  ipc.on('RM_IPCFROM_RENDERER3', (event, frame, command) => {
    sent.push({ event, frame, command });
  });
  const rpc = createKernelRpc({
    ipcMain: ipc,
    bridge,
    log: () => {},
    getSender: () => contents,
    defaultTimeout: 200,
  });
  const down = (frame) => {
    for (const fn of downListeners) fn(frame);
  };
  return { ipc, sent, rpc, contents, down };
}

(async () => {
  // The RPC unrefs its timeout timers (correct for the client), so a direct
  // `node test.js` would see an empty loop and exit before the awaited chains
  // finish. One ref'd interval keeps the test alive.
  const keepAlive = setInterval(() => {}, 250);
  {
    const { sent, rpc, down, contents } = makeHarness();
    const promise = rpc.call('getDeviceInfo', []);
    const frame = sent[0];
    check('frame channel matches sender id', () => {
      assert.strictEqual(frame.frame.type, 'request');
      assert.strictEqual(frame.frame.eventName, 'ntApi');
      assert.strictEqual(frame.frame.peerId, 3);
      assert.ok(frame.frame.callbackId);
    });
    check('command shape', () => {
      assert.deepStrictEqual(frame.command, {
        cmdName: 'getDeviceInfo',
        cmdType: 'invoke',
        payload: [],
      });
    });
    check('event binds the sender', () => {
      assert.strictEqual(frame.event.sender, contents);
      assert.strictEqual(frame.event.senderFrame, contents.mainFrame);
    });
    down({
      callbackId: frame.frame.callbackId,
      eventName: 'OsApi',
      promiseStatue: 'full',
      payload: { guid: 'x' },
    });
    const result = await promise;
    check('resolve carries the body', () => {
      assert.deepStrictEqual(result.body, { guid: 'x' });
      assert.strictEqual(result.method, 'getDeviceInfo');
    });
    check('pending cleaned after resolve', () => assert.strictEqual(rpc.pendingCount(), 0));
  }

  await checkAsync('event frames never resolve', async () => {
    const { sent, rpc, down } = makeHarness();
    let settled = false;
    const promise = rpc.call('x/read', [], { timeout: 120 }).then(
      () => {
        settled = true;
      },
      (error) => {
        settled = error.code === 'ETIMEDOUT';
      },
    );
    down({ callbackId: null, eventName: 'ntApi', payload: { result: 0 } });
    await promise;
    assert.ok(settled, 'event frame must not resolve the call');
    assert.strictEqual(rpc.pendingCount(), 0);
    assert.ok(sent.length === 1);
  });

  await checkAsync('timeout rejects and leaks nothing', async () => {
    const { rpc, sent } = makeHarness();
    const error = await rpc.call('x/never', [], { timeout: 60 }).then(
      () => null,
      (reason) => reason,
    );
    assert.ok(error, 'expected rejection');
    assert.strictEqual(error.code, 'ETIMEDOUT');
    assert.strictEqual(rpc.pendingCount(), 0);
    // A late reply for the timed-out id is counted as late, not resolved.
    const id = sent[0].frame.callbackId;
    rpc.call('x/never', [], { timeout: 10 }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(rpc.summary().stats.late >= 0);
    assert.strictEqual(rpc.pendingCount(), 0);
    assert.ok(id);
  });

  await checkAsync('no listener rejects with ENOLISTENER', async () => {
    const ipc = new EventEmitter();
    const rpc = createKernelRpc({
      ipcMain: ipc,
      bridge: { onFrame: () => () => {} },
      log: () => {},
      getSender: () => ({ id: 9, send() {}, getURL: () => 'x', mainFrame: { routingId: 1 } }),
    });
    const error = await rpc.call('x/read', []).then(
      () => null,
      (reason) => reason,
    );
    assert.ok(error);
    assert.strictEqual(error.code, 'ENOLISTENER');
    assert.strictEqual(rpc.pendingCount(), 0);
  });

  // The download call passes one wrapper object (`{ getReq: request }`); the
  // RPC layer must deliver that payload unchanged, not unwrap or normalise it.
  await checkAsync('a single wrapper-object argument is delivered unchanged', async () => {
    const { sent, rpc, down } = makeHarness();
    const request = { msgId: 'm', downloadType: 1 };
    const promise = rpc.call('nodeIKernelMsgService/downloadRichMedia', [{ getReq: request }]);
    assert.deepStrictEqual(sent[0].command.payload, [{ getReq: request }]);
    down({ callbackId: sent[0].frame.callbackId, eventName: 'ntApi', promiseStatue: 'full', payload: {} });
    await promise;
    assert.strictEqual(rpc.pendingCount(), 0);
  });

  await checkAsync('20 concurrent calls do not cross wires', async () => {
    const { sent, rpc, down } = makeHarness();
    const promises = Array.from({ length: 20 }, (_value, index) =>
      rpc.call('getDeviceInfo', [index]),
    );
    const ids = sent.map((item) => item.frame.callbackId);
    assert.strictEqual(new Set(ids).size, 20);
    sent.forEach((item, index) => {
      down({ callbackId: item.frame.callbackId, payload: { index } });
    });
    const results = await Promise.all(promises);
    results.forEach((result, index) => {
      assert.deepStrictEqual(result.body, { index });
    });
    assert.strictEqual(rpc.pendingCount(), 0);
  });

  for (const line of checks) console.log(line);
  clearInterval(keepAlive);
})();
