'use strict';
// builtin: send-msg — the T2.1 harness for the outbound path.
//
// It sends exactly one message through the kernel frame bridge and then reads
// the same chat back to prove the message exists with a real msgId:
//
//   test.sendMsg: { peerUid, chatType, guildId?, text, chatTypeDefault? }
//
// The request shape is not guessed: it is the payload recorded from a real
// client send (archive/bot/kernel-api.md §sendMsg):
//
//   [ { msgId: '0',
//       peer: { chatType, peerUid, guildId },
//       msgElements: [{ elementType: 1, elementId: '',
//                       textElement: { content, atType: 0, atUid: '',
//                                      atTinyId: '', atNtUid: '' } }],
//       msgAttributeInfos: {} },
//     null ]
//
// Pacing goes through api.bot.rate (token bucket from bot.rate) before the
// frame is forged, so a caller cannot bypass the configured limits.
//
// Off unless test.sendMsg is set; in bot mode the test preset clears it, so a
// resident deployment never sends on its own.

module.exports = function activate(api, host) {
  const config = (host.config && host.config()) || {};
  const spec = config.test && config.test.sendMsg;
  if (!spec) {
    return { status: 'unavailable', reason: 'test.sendMsg is off' };
  }
  if (!api.kernel.available) {
    return { status: 'unavailable', reason: 'kernel hooks are off' };
  }
  if (typeof api.kernel.call !== 'function') {
    return { status: 'unavailable', reason: 'kernel rpc is unavailable' };
  }

  const peerUid = String((spec && spec.peerUid) || '');
  const chatType = Number((spec && spec.chatType) || 1);
  const guildId = String((spec && spec.guildId) || '');
  const text = String((spec && spec.text) || '');
  if (!peerUid || !text) {
    return { status: 'unavailable', reason: 'test.sendMsg needs peerUid and text' };
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const kind = chatType === 2 ? 'group' : 'private';

  const textElement = {
    elementType: 1,
    elementId: '',
    textElement: {
      content: text,
      atType: 0,
      atUid: '',
      atTinyId: '',
      atNtUid: '',
    },
  };
  const message = {
    msgId: '0',
    peer: { chatType, peerUid, guildId },
    msgElements: [textElement],
    msgAttributeInfos: {},
  };

  async function run() {
    // The frame is bound to the main window's webContents; before login there
    // is only the login window, which answers login methods but not this one.
    let sender = null;
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const candidate = api.kernel.sender('main');
      let url = '';
      try {
        url = candidate ? String(candidate.getURL() || '') : '';
      } catch {
        url = '';
      }
      // `sender('main')` falls back to whatever window exists, and before login
      // that is the login page: its kernel answers sendMsg with promiseStatue
      // fail in 0 ms, which looks like a send error. Wait for the real UI.
      if (candidate && url.includes('renderer/index.html')) {
        sender = candidate;
        break;
      }
      if (attempt % 20 === 0) api.debug('send-msg: waiting for main window', url || '(none)');
      await sleep(500);
    }
    if (!sender) {
      api.log('send-msg: no main window, giving up');
      return;
    }
    api.log('send-msg: sender', sender.id, `peer=${chatType}:${peerUid}`, `bytes=${text.length}`);

    // Sending needs the renderer's kernel client fully initialised; a frame
    // that arrives while the main window is still wiring up is answered with
    // promiseStatue=fail and an empty body in under a millisecond.
    const delayMs = Number((spec && spec.delayMs) || 5000);
    if (delayMs > 0) {
      api.log('send-msg: waiting for session', `delayMs=${delayMs}`);
      await sleep(delayMs);
    }

    // Optional gate: wait for a trigger file before sending, so an operator can
    // put the client in an exact state (chat open, editor focused) first.
    const trigger = (spec && spec.triggerFile) || null;
    if (trigger) {
      const fs = host.require('node:fs');
      api.log('send-msg: waiting for trigger', trigger);
      for (let attempt = 0; attempt < 600; attempt += 1) {
        try {
          if (fs.existsSync(trigger)) break;
        } catch {
          /* ignore */
        }
        await sleep(500);
      }
      api.log('send-msg: trigger seen');
    }

    const ticket = api.bot.rate(kind);
    if (!ticket.ok) {
      api.log('send-msg: rate limited', `kind=${kind}`, `waitMs=${ticket.waitMs}`);
      return;
    }

    // Activate the chat first. The UI always has the target conversation open
    // before it sends; a frame for a peer the kernel has not loaded comes back
    // promiseStatue=fail with an empty body.
    // Bind every frame to the window validated above. `sender('main')` picks
    // whichever renderer answers first, and this client keeps a second blank
    // window with the same URL: a frame forged on that one is answered with
    // promiseStatue=fail and an empty body.
    const options = { timeout: 8000, sender: sender.id };
    const open = () => api.kernel.call(
      'nodeIKernelMsgService/getAioFirstViewLatestMsgsAndAddActiveChat',
      [{ peer: { peerUid, chatType, guildId }, cnt: 5 }, null],
      options,
    );
    try {
      const view = await open();
      api.log('send-msg: chat opened', `messages=${((view.body && view.body.msgList) || []).length}`);
    } catch (error) {
      api.log('send-msg: open failed', error && error.message);
    }
    // Enter the AIO context the way the UI does before typing. The real frame
    // is cmdType `send` and fire-and-forget: it often has no down frame, so a
    // timeout here is expected and not an error.
    try {
      await api.kernel.call(
        'nodeIKernelMsgService/enterOrExitAio',
        [{ info_list: [{ peer: { chatType, peerUid, guildId }, option: 1 }] }, { send: true }],
        { sender: sender.id, cmdType: 'send', timeout: 1200 },
      );
      api.log('send-msg: aio entered');
    } catch (error) {
      api.log('send-msg: aio enter (no reply, expected)', error && error.code ? error.code : String(error && error.message));
    }
    await sleep(600);

    // trace: record which fields of the forged event/frame/command the host
    // actually reads. A read-only call and sendMsg touch different fields, and
    // the trace says which one is missing from the forgery.
    const response = await api.kernel.call('nodeIKernelMsgService/sendMsg', [message, null], {
      ...options,
      trace: true,
    });
    if (response && response.trace) {
      api.log('send-msg: trace', JSON.stringify(response.trace).slice(0, 600));
    }
    const body = response && response.body;
    const code = body && typeof body.result === 'number' ? body.result : null;
    api.log('send-msg: response', `promiseStatue=${response.promiseStatue}`,
        `result=${code}`,
        `errMsg=${(body && body.errMsg) || ''}`,
        `body=${JSON.stringify(body).slice(0, 200)}`,
        `elapsedMs=${response.elapsedMs}`,
        `callbackId=${response.callbackId}`);

    // Read the chat back: the response carries result/errMsg only, so the
    // message identity has to come from the message list.
    await sleep(800);
    try {
      const view = await open();
      const list = (view && view.body && view.body.msgList) || [];
      const hit = [...list].reverse().find(
        (item) => (item.elements || []).some(
          (element) => element.textElement && element.textElement.content === text,
        ),
      );
      api.log('send-msg: readback', `messages=${list.length}`,
          hit ? `msgId=${hit.msgId} msgTime=${hit.msgTime} senderUid=${hit.senderUid}` : 'not found');
    } catch (error) {
      api.log('send-msg: readback failed', error && error.message);
    }
  }

  run().catch((error) => api.log('send-msg: failed', error && error.message));
  return { status: 'ok' };
};
