'use strict';
// Harness for the P17 attachment send path in runtime/main.js.
//
//   node tests/attachment_send_test.js
//
// The runtime is an injected IIFE, so the attachment section is sliced out of
// the source and run in a vm context with stubs for the composer, window and
// bridge. Three layers are asserted separately:
//   * validateAttachmentSteps: every declared field against the real file;
//   * attachmentVerdict:      what counts as a positively identified chip;
//   * sendAttachmentViaUi:    boundary/uncertain/refund and one commit gesture.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../runtime/main.js'), 'utf8');
const start = '  // --------------------------------------------------------- attachment send';
const end = '  // Test-only: dump the message container structure';
const section = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
assert.ok(section.includes('async function sendAttachmentViaUi('), 'attachment section not found');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-attach-'));
const file = path.join(base, 'note.txt');
const body = Buffer.from('hello attachment\n');
fs.writeFileSync(file, body);
const md5 = crypto.createHash('md5').update(body).digest('hex');
const step = { type: 'file', path: file, name: 'note.txt', size: body.length, md5 };

function createContext() {
  const context = vm.createContext({
    fs,
    path,
    require,
    Buffer,
    setTimeout,
    clearTimeout,
    log: () => {},
    config: { mode: 'bot', bot: { ui: {} } },
    botEventSeq: 7,
    EDITOR_ROOT_JS: 'globalThis.__editor__',
  });
  vm.runInContext(section, context, { filename: 'attachment-section.js' });
  return context;
}

const context = createContext();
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

function withStep(patch) {
  return [{ ...step, ...patch }];
}

// ------------------------------------------------------------ fake DOM probe
function fakeElement(tagName, className, text, children = []) {
  const node = {
    tagName,
    className,
    children,
    childNodes: children,
    textContent: text,
    events: [],
    getBoundingClientRect: () => ({ width: 200, height: 100 }),
    getAttribute: () => null,
    dispatchEvent(event) {
      node.events.push(event);
      return true;
    },
    contains(other) {
      return other === node
        || children.some((child) => child === other || Boolean(child.contains && child.contains(other)));
    },
    querySelector(selector) {
      return node.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (list) => {
        for (const child of list) {
          if (child.nodeType !== 3) out.push(child);
          walk(child.children || []);
        }
      };
      walk(children);
      if (selector === 'video') return out.filter((el) => el.tagName === 'VIDEO');
      if (selector === 'img') return out.filter((el) => el.tagName === 'IMG');
      if (/^\.[a-z0-9_-]+$/i.test(selector)) {
        const want = selector.slice(1);
        return out.filter((el) => String(el.className || '').split(/\s+/).includes(want));
      }
      if (/button|btn/i.test(String(selector))) {
        return out.filter((el) => el.tagName === 'BUTTON'
          || /btn|button/i.test(String(el.className || '')));
      }
      return out;
    },
  };
  return node;
}

(async () => {
  // ---------------------------------------------------------- file validation
  await check('a matching snapshot is accepted', async () => {
    const result = await context.validateAttachmentSteps([step]);
    assert.equal(result.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(result.step)), step);
  });

  await check('a video must be a real .mp4 container', async () => {
    const video = path.join(base, 'clip.mp4');
    const videoBody = Buffer.concat([
      Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.from([0, 0, 0, 0]),
    ]);
    fs.writeFileSync(video, videoBody);
    const videoStep = {
      type: 'video',
      path: video,
      name: 'clip.mp4',
      size: videoBody.length,
      md5: crypto.createHash('md5').update(videoBody).digest('hex'),
    };
    assert.equal((await context.validateAttachmentSteps([videoStep])).ok, true);
    const renamed = path.join(base, 'clip.bin');
    fs.copyFileSync(video, renamed);
    assert.equal((await context.validateAttachmentSteps([{
      ...videoStep, path: renamed, name: 'clip.bin',
    }])).code, 'not-mp4');
    const fake = path.join(base, 'fake.mp4');
    fs.writeFileSync(fake, body);
    assert.equal((await context.validateAttachmentSteps([{
      ...videoStep,
      path: fake,
      name: 'fake.mp4',
      size: body.length,
      md5: crypto.createHash('md5').update(body).digest('hex'),
    }])).code, 'not-mp4');
  });

  await check('the shape is one file/video step', async () => {
    assert.equal((await context.validateAttachmentSteps([])).code, 'one-attachment');
    assert.equal((await context.validateAttachmentSteps([step, step])).code, 'one-attachment');
    assert.equal((await context.validateAttachmentSteps(withStep({ type: 'image' }))).code, 'unsupported-type');
    assert.equal((await context.validateAttachmentSteps([null])).code, 'bad-step');
  });

  await check('path, name and basename are checked', async () => {
    assert.equal((await context.validateAttachmentSteps(withStep({ path: 'note.txt' }))).code, 'bad-path');
    assert.equal((await context.validateAttachmentSteps(withStep({ path: `${file}\n` }))).code, 'bad-path');
    assert.equal((await context.validateAttachmentSteps(withStep({ name: '../note.txt' }))).code, 'bad-name');
    assert.equal((await context.validateAttachmentSteps(withStep({ name: 'other.txt' }))).code, 'name-mismatch');
  });

  await check('size and md5 must match the bytes', async () => {
    assert.equal((await context.validateAttachmentSteps(withStep({ size: body.length + 1 }))).code, 'size-mismatch');
    assert.equal((await context.validateAttachmentSteps(withStep({ md5: '0'.repeat(32) }))).code, 'md5-mismatch');
    assert.equal((await context.validateAttachmentSteps(withStep({ md5: md5.toUpperCase() }))).code, 'bad-md5');
  });

  await check('symlinks, directories and missing files are refused', async () => {
    const link = path.join(base, 'link.txt');
    fs.symlinkSync(file, link);
    assert.equal((await context.validateAttachmentSteps(withStep({
      path: link, name: 'link.txt',
    }))).code, 'not-a-file');
    assert.equal((await context.validateAttachmentSteps(withStep({
      path: base, name: path.basename(base),
    }))).code, 'not-a-file');
    assert.equal((await context.validateAttachmentSteps(withStep({
      path: path.join(base, 'gone.txt'), name: 'gone.txt',
    }))).code, 'missing');
  });

  // ------------------------------------------------------------------ verdict
  await check('only a positively identified attachment is submitted', () => {
    assert.equal(context.attachmentVerdict(null, 'file').state, 'none');
    assert.equal(context.attachmentVerdict({}, 'file').state, 'none');
    assert.equal(context.attachmentVerdict({ dialogs: [{ named: true, sends: 1 }] }, 'file').state, 'dialog');
    assert.equal(context.attachmentVerdict({
      dialogs: [{ named: true, sends: 1 }, { named: false, sends: 0 }],
    }, 'file').state, 'dialog-ambiguous');
    assert.equal(context.attachmentVerdict({ dialogs: [{ named: true, sends: 0 }] }, 'file').state,
      'dialog-ambiguous');
    assert.equal(context.attachmentVerdict({ roots: 1, namedRoots: 1, images: 0 }, 'file').state, 'editor');
    assert.equal(context.attachmentVerdict({ roots: 2, namedRoots: 2 }, 'file').state, 'none');
    assert.equal(context.attachmentVerdict({ roots: 1, namedRoots: 1, strayText: true }, 'file').state, 'none');
    assert.equal(context.attachmentVerdict({ roots: 1, namedRoots: 1, images: 1 }, 'file').state, 'mixed');
    assert.equal(context.attachmentVerdict({
      roots: 1, namedRoots: 1, images: 1, strayImages: 0,
    }, 'file').state, 'editor');
    assert.equal(context.attachmentVerdict({ roots: 1, namedRoots: 1, images: 1 }, 'video').state, 'editor');
    assert.equal(context.attachmentVerdict({ named: 1, roots: 0 }, 'file').state, 'text');
    assert.equal(context.attachmentVerdict({ uriText: true }, 'file').state, 'text');
  });

  await check('video needs proved preview and mode; file must be in file mode', () => {
    assert.equal(context.videoDialogProof({
      named: true, videoTag: true, sendVideoTitle: true,
    }), true);
    assert.equal(context.videoDialogProof({
      named: true, videoTag: true, videoSwitchOn: true,
    }), true);
    assert.equal(context.videoDialogProof({ videoTag: true, sendVideoTitle: true }), false);
    assert.equal(context.videoDialogProof({
      named: true, videoTag: true, fileMode: true, sendVideoTitle: true,
    }), false);
    assert.equal(context.videoDialogProof({
      named: true, videoTag: true, checkboxChecked: true, sendVideoTitle: true,
    }), false);

    const ok = { named: true, sends: 1 };
    assert.equal(context.attachmentDialogAllowed({
      ...ok, videoTag: true, sendVideoTitle: true,
    }, 'video').ok, true);
    assert.equal(context.attachmentDialogAllowed({
      ...ok, videoTag: true, fileMode: true,
    }, 'video').code, 'video-unsupported');
    assert.equal(context.attachmentDialogAllowed({ ...ok, imageMode: true }, 'file').code,
      'file-unsupported');
    assert.equal(context.attachmentDialogAllowed({
      ...ok, imageMode: true, fileMode: true,
    }, 'file').ok, true);
    assert.equal(context.attachmentDialogAllowed({
      ...ok, named: false,
    }, 'file').code, 'attachment-dialog-ambiguous');

    assert.equal(context.attachmentEditorAllowed({
      videos: 1, classes: ['video-element'],
    }, 'video').ok, true);
    assert.equal(context.attachmentEditorAllowed({
      videos: 0, classes: ['file-element'],
    }, 'video').code, 'video-unsupported');
    assert.equal(context.attachmentEditorAllowed({ videos: 0 }, 'file').ok, true);
  });

  const picture = path.join(base, 'picture.png');
  fs.writeFileSync(picture, body);
  const pngStep = {
    type: 'file',
    path: picture,
    name: 'picture.png',
    size: body.length,
    md5: crypto.createHash('md5').update(body).digest('hex'),
  };

  await check('a common image is accepted as file for the picker branch', async () => {
    const result = await context.validateAttachmentSteps([pngStep]);
    assert.equal(result.ok, true);
    assert.equal(result.step.name, 'picture.png');
    assert.equal(result.step.type, 'file');
    assert.equal(context.imageFileStep(result.step), true);
    assert.equal(context.imageFileStep(step), false);
  });

  // -------------------------------------------------------------- DOM probe
  await check('the probe reports counts and classes, never the name', async () => {
    const inner = fakeElement('SPAN', 'file-name', 'note.txt');
    const chip = fakeElement('DIV', 'file-element', 'note.txt', [inner]);
    const editor = fakeElement('DIV', 'ck-content', 'note.txt', [chip]);
    const page = { __editor__: editor, document: { querySelectorAll: () => [] } };
    const contents = { executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, page)) };
    const probe = await context.attachmentProbe(contents, 'note.txt', file);
    assert.equal(probe.named, 2);
    assert.equal(probe.roots, 1);
    assert.equal(probe.namedRoots, 1);
    assert.equal(probe.strayText, false);
    assert.deepEqual([...probe.classes], ['file-element']);
    assert.equal(JSON.stringify(probe).includes('note.txt'), false);
    assert.equal(JSON.stringify(probe).includes(file), false);
    const strayEditor = fakeElement('DIV', 'ck-content', 'note.txt draft', [
      chip, { nodeType: 3, nodeValue: 'draft' },
    ]);
    const stray = await context.attachmentProbe({
      executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, {
        __editor__: strayEditor, document: { querySelectorAll: () => [] },
      })),
    }, 'note.txt', file);
    assert.equal(stray.strayText, true);
  });

  await check('the real file dialog matches on .file-name and merges nested wrappers', async () => {
    const send = fakeElement('BUTTON', 'q-button q-button--primary', '发送');
    const fileName = fakeElement('SPAN', 'file-name', 'note.txt');
    const fileInfo = fakeElement('SPAN', 'file-info', '900 B');
    const fileItem = fakeElement('DIV', 'file-item', 'note.txt900 B', [fileName, fileInfo]);
    const sendMsg = fakeElement('DIV', 'send-file-msg', 'note.txt900 B', [fileItem]);
    // textContent concatenates the name and the size: it must not be the key.
    const inner = fakeElement('DIV', 'q-dialog', 'note.txt900 B发送', [sendMsg, send]);
    const wrapper = fakeElement('DIV', 'q-dialog-modal', 'note.txt900 B发送', [inner]);
    const page = {
      __editor__: fakeElement('DIV', 'ck-content', '', []),
      document: {
        querySelectorAll: (selector) => (String(selector).includes('dialog') ? [wrapper, inner] : []),
      },
      getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
      PointerEvent: class {
        constructor(type, init) { this.type = type; Object.assign(this, init); }
      },
      MouseEvent: class {
        constructor(type, init) { this.type = type; Object.assign(this, init); }
      },
    };
    const contents = { executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, page)) };
    const probe = await context.attachmentProbe(contents, 'note.txt', '');
    assert.equal(probe.dialogs.length, 1);
    assert.equal(probe.dialogs[0].named, true);
    assert.equal(probe.dialogs[0].fileMode, true);
    assert.equal(probe.dialogs[0].sends, 1);
    assert.equal(context.attachmentDialogAllowed(probe.dialogs[0], 'file').ok, true);
    assert.equal(context.attachmentDialogAllowed(probe.dialogs[0], 'video').code,
      'video-unsupported');
    assert.equal(JSON.stringify(probe).includes('note.txt'), false);

    const clicked = await context.clickDialogSend(contents, 'note.txt');
    assert.equal(clicked.ok, true);
    assert.deepEqual(send.events.map((event) => event.type),
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);

    // A longer name in .file-name is not the target.
    const longerSend = fakeElement('BUTTON', 'q-button', '发送');
    const longerItem = fakeElement('DIV', 'file-item', 'note.txt.bak', [
      fakeElement('SPAN', 'file-name', 'note.txt.bak'),
    ]);
    const longer = fakeElement('DIV', 'q-dialog', 'note.txt.bak', [longerItem, longerSend]);
    const mismatch = await context.clickDialogSend({
      executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, {
        ...page,
        document: { querySelectorAll: () => [longer] },
      })),
    }, 'note.txt');
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'attachment-dialog-ambiguous');
    assert.equal(longerSend.events.length, 0);

    // title= is accepted when the visible text is truncated.
    const titledItem = fakeElement('DIV', 'file-item', 'note…', [
      Object.assign(fakeElement('SPAN', 'file-name', 'note…'), {
        getAttribute: (key) => (key === 'title' ? 'note.txt' : null),
      }),
    ]);
    const titled = await context.attachmentProbe({
      executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, {
        ...page,
        document: { querySelectorAll: () => [fakeElement('DIV', 'q-dialog', 'note…', [titledItem])] },
      })),
    }, 'note.txt', '');
    assert.equal(titled.dialogs[0].named, true);

    // Two independent dialogs stay two, so they still conflict.
    const other = fakeElement('DIV', 'q-dialog', 'note.txt', [
      fakeElement('BUTTON', 'q-button', '发送'),
    ]);
    const two = await context.attachmentProbe({
      executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, {
        ...page,
        document: { querySelectorAll: () => [wrapper, inner, other] },
      })),
    }, 'note.txt', '');
    assert.equal(two.dialogs.length, 2);
    assert.equal(context.attachmentVerdict(two, 'file').state, 'dialog-ambiguous');
  });

  // --------------------------------------------------------------- send flow
  const calls = { gestures: 0, clicks: 0, takes: 0, refunds: 0, clears: 0, dismiss: 0 };
  const page = {
    __editor__: { classList: { contains: (name) => name === 'ProseMirror' } },
    document: { querySelectorAll: () => [], querySelector: () => null },
  };
  const contents = {
    id: 42,
    executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, page)),
    sendInputEvent: () => {},
    isDestroyed: () => false,
    paste: () => {},
  };
  function resetStubs() {
    for (const key of Object.keys(calls)) calls[key] = 0;
    context.withUiSendLock = (ms, task) => task();
    context.botRate = {
      take: () => {
        calls.takes += 1;
        return { ok: true };
      },
      refund: () => {
        calls.refunds += 1;
      },
    };
    context.mainUiContents = async () => contents;
    context.electron = {
      BrowserWindow: {
        fromWebContents: () => ({
          isDestroyed: () => false,
          setBounds() {}, show() {}, focus() {}, moveTop() {}, setAlwaysOnTop() {},
        }),
      },
      clipboard: { clear() {}, writeBuffer() {} },
    };
    context.dismissClientDialogs = async () => {
      calls.dismiss += 1;
      return 0;
    };
    context.chatMissUntil = new Map();
    context.openChatByName = async () => ({ ok: true });
    context.focusComposer = async () => ({ ok: true });
    context.clearComposer = async () => {
      calls.clears += 1;
      return { cleared: true };
    };
    context.waitComposerEmpty = async () => true;
    context.pressKey = () => {
      calls.gestures += 1;
    };
    context.domPressEnter = async () => {
      calls.gestures += 1;
    };
    context.clickDialogSend = async () => {
      calls.clicks += 1;
      return { ok: true };
    };
    context.waitDialogGone = async () => true;
    context.dismissAttachmentDialog = async () => {
      calls.dismiss += 1;
    };
    context.insertAttachment = async () => ({ ok: true, target: 'editor', via: 'uri-list', diag: {} });
  }

  await check('a bad step is refused before any UI work', async () => {
    resetStubs();
    const result = await context.sendAttachmentViaUi({
      chat: 'File Helper', steps: withStep({ md5: '0'.repeat(32) }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'attachment-invalid');
    assert.equal(calls.takes, 0);
  });

  await check('rate limiting comes before the window', async () => {
    resetStubs();
    context.botRate.take = () => ({ ok: false, waitMs: 250 });
    let windowAsked = false;
    context.mainUiContents = async () => {
      windowAsked = true;
      return contents;
    };
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [step] });
    assert.equal(result.code, 'rate-limited');
    assert.equal(result.waitMs, 250);
    assert.equal(windowAsked, false);
  });

  await check('an editor commit marks the boundary and presses Enter once', async () => {
    resetStubs();
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [step] });
    assert.equal(result.ok, true);
    assert.equal(result.code, 'ok');
    assert.equal(result.submit, 'enter-dom');
    assert.equal(result.boundary.seq, 7);
    assert.equal(result.uncertain, undefined);
    assert.equal(calls.gestures, 1);
    assert.equal(calls.refunds, 0);
  });

  await check('an unconfirmed commit is uncertain and never retried', async () => {
    resetStubs();
    context.waitComposerEmpty = async () => false;
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [step] });
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, true);
    assert.ok(result.boundary);
    assert.equal(calls.gestures, 1);
    assert.equal(calls.refunds, 0);
  });

  await check('a failed insertion refunds the token and leaves no boundary', async () => {
    resetStubs();
    context.insertAttachment = async () => ({
      ok: false, code: 'attachment-insert-failed', diag: { roots: 0, named: 0 },
    });
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [step] });
    assert.equal(result.code, 'attachment-insert-failed');
    assert.deepEqual(result.diag, { roots: 0, named: 0 });
    assert.equal(result.boundary, undefined);
    assert.equal(result.uncertain, undefined);
    assert.equal(calls.gestures, 0);
    assert.equal(calls.refunds, 1);
    assert.ok(calls.clears >= 1);
  });

  await check('a dialog commit clicks its send button once', async () => {
    resetStubs();
    context.insertAttachment = async () => ({ ok: true, target: 'dialog', via: 'uri-list', diag: {} });
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [step] });
    assert.equal(result.ok, true);
    assert.equal(result.submit, 'dialog');
    assert.equal(calls.clicks, 1);
    assert.equal(calls.gestures, 0);
  });

  await check('an ambiguous dialog is dismissed, marked uncertain, not clicked twice', async () => {
    resetStubs();
    context.insertAttachment = async () => ({ ok: true, target: 'dialog', via: 'uri-list', diag: {} });
    context.clickDialogSend = async () => {
      calls.clicks += 1;
      return { ok: false, code: 'attachment-dialog-ambiguous' };
    };
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [step] });
    assert.equal(result.code, 'attachment-dialog-ambiguous');
    assert.equal(result.uncertain, true);
    assert.equal(calls.clicks, 1);
    assert.ok(calls.dismiss >= 1);
  });

  await check('one paste with no confirmation stops as uncertain', async () => {
    const fresh = createContext();
    fresh.log = () => {};
    fresh.resetComposer = async () => true;
    fresh.focusComposer = async () => ({ ok: true });
    let pasted = 0;
    fresh.pasteUriList = async () => {
      pasted += 1;
      return { ok: true };
    };
    fresh.waitAttachmentState = async () => ({
      probe: { roots: 0, named: 0, namedRoots: 0, dialogs: [], classes: [] },
      verdict: { state: 'none' },
    });
    const result = await fresh.insertAttachment({ id: 1 }, step, 5000);
    assert.equal(pasted, 1);
    assert.equal(result.code, 'attachment-insert-uncertain');
    assert.equal(result.uncertain, true);
  });

  // ------------------------------------------------------- native file picker
  function fakeDialogEnv() {
    const seen = { open: [], sync: [] };
    const dialogApi = {
      showOpenDialog: (...args) => {
        seen.open.push(args);
        return Promise.resolve({ canceled: true, filePaths: [] });
      },
      showOpenDialogSync: (...args) => {
        seen.sync.push(args);
        return undefined;
      },
    };
    const win = { webContents: { id: 42 }, isDestroyed: () => false };
    const foreign = { webContents: { id: 99 }, isDestroyed: () => false };
    context.electron = {
      dialog: dialogApi,
      BrowserWindow: { fromWebContents: () => win, getFocusedWindow: () => win },
    };
    return {
      dialogApi,
      seen,
      win,
      foreign,
      original: { open: dialogApi.showOpenDialog, sync: dialogApi.showOpenDialogSync },
    };
  }

  function dialogProbe(patch = {}) {
    return {
      probe: {
        roots: 0, named: 1, namedRoots: 0, images: 0, strayImages: 0, videos: 0,
        dialogs: [{ named: true, sends: 1, fileMode: true, imageMode: false, ...patch }],
        strayText: false, classes: [],
      },
      verdict: { state: 'dialog' },
    };
  }

  await check('the file button must be unique and visible', async () => {
    const button = fakeElement('DIV', 'chat-func-bar', '', []);
    button.getAttribute = (key) => (key === 'aria-label' ? '文件' : null);
    let clicks = 0;
    button.click = () => { clicks += 1; };
    const one = {
      executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, {
        document: { querySelectorAll: () => [button] },
      })),
    };
    assert.equal((await context.clickFilePicker(one)).ok, true);
    assert.equal(clicks, 1);
    const two = {
      executeJavaScript: (js) => Promise.resolve(vm.runInNewContext(js, {
        document: { querySelectorAll: () => [button, button] },
      })),
    };
    assert.equal((await context.clickFilePicker(two)).code, 'file-picker-ambiguous');
  });

  await check('the native chooser is served once and the functions restored', async () => {
    resetStubs();
    const env = fakeDialogEnv();
    let answer = null;
    const result = await context.withFileDialogCapture(contents, pngStep, 500, async () => {
      answer = await env.dialogApi.showOpenDialog(env.win, {
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: ['png'] }],
      });
      return { ok: true };
    });
    // The wrapper lives in the vm realm: compare values, not prototypes.
    assert.deepEqual(JSON.parse(JSON.stringify(answer)), { canceled: false, filePaths: [picture] });
    assert.equal(result.ok, true);
    assert.equal(result.diag.args, 'window+options');
    assert.equal(result.diag.window, true);
    assert.equal(result.diag.openFile, true);
    assert.equal(result.diag.multi, false);
    assert.equal(result.diag.filter, true);
    assert.equal(result.diag.served, true);
    assert.equal(result.diag.restored, true);
    assert.equal(env.dialogApi.showOpenDialog, env.original.open);
    assert.equal(env.dialogApi.showOpenDialogSync, env.original.sync);
  });

  await check('the sync chooser is answered with the one snapshot', async () => {
    resetStubs();
    const env = fakeDialogEnv();
    let answer = null;
    const result = await context.withFileDialogCapture(contents, pngStep, 500, async () => {
      answer = env.dialogApi.showOpenDialogSync(env.win, {
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: ['.png'] }],
      });
      return { ok: true };
    });
    assert.deepEqual([...answer], [picture]);
    assert.equal(result.ok, true);
    assert.equal(result.diag.served, true);
    assert.equal(env.dialogApi.showOpenDialogSync, env.original.sync);
  });

  await check('another window, a directory chooser or a wrong filter is never replaced', async () => {
    resetStubs();
    const env = fakeDialogEnv();
    const result = await context.withFileDialogCapture(contents, pngStep, 150, async () => {
      const foreign = await env.dialogApi.showOpenDialog(env.foreign, { properties: ['openFile'] });
      const directory = await env.dialogApi.showOpenDialog(env.win, { properties: ['openDirectory'] });
      const filtered = await env.dialogApi.showOpenDialog(env.win, {
        properties: ['openFile'],
        filters: [{ name: 'Text', extensions: ['txt'] }],
      });
      assert.equal(foreign.canceled, true);
      assert.equal(directory.canceled, true);
      assert.equal(filtered.canceled, true);
      // A multi-select chooser gets one file, never several.
      const multi = await env.dialogApi.showOpenDialog(env.win, {
        properties: ['openFile', 'multiSelections'],
      });
      assert.deepEqual(JSON.parse(JSON.stringify(multi)),
        { canceled: false, filePaths: [picture] });
      return { ok: true };
    });
    // Only the three foreign calls reached the real dialog.
    assert.equal(env.seen.open.length, 3);
    assert.equal(result.ok, true);
    assert.equal(result.diag.served, true);
    assert.equal(result.diag.multi, true);
    assert.equal(result.diag.restored, true);
    assert.equal(env.dialogApi.showOpenDialog, env.original.open);
  });

  await check('a failed click still restores the dialog functions', async () => {
    resetStubs();
    const env = fakeDialogEnv();
    const result = await context.withFileDialogCapture(contents, pngStep, 500,
      async () => ({ ok: false, code: 'file-picker-missing' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'file-picker-missing');
    assert.equal(result.diag.restored, true);
    assert.equal(env.dialogApi.showOpenDialog, env.original.open);
    assert.equal(env.dialogApi.showOpenDialogSync, env.original.sync);
  });

  await check('an image file goes through the chooser into the file dialog', async () => {
    resetStubs();
    const env = fakeDialogEnv();
    context.clickFilePicker = async () => {
      await env.dialogApi.showOpenDialog(env.win, { properties: ['openFile'] });
      return { ok: true };
    };
    context.waitAttachmentState = async () => dialogProbe();
    const result = await context.insertImageAsFile(contents, pngStep, 500);
    assert.equal(result.ok, true);
    assert.equal(result.target, 'dialog');
    assert.equal(result.via, 'file-picker');
    assert.equal(result.diag.capture.served, true);
    assert.equal(result.diag.capture.restored, true);
    assert.equal(env.dialogApi.showOpenDialog, env.original.open);
  });

  await check('an image-mode dialog is dismissed, never submitted', async () => {
    resetStubs();
    const env = fakeDialogEnv();
    context.clickFilePicker = async () => {
      await env.dialogApi.showOpenDialog(env.win, { properties: ['openFile'] });
      return { ok: true };
    };
    context.waitAttachmentState = async () => dialogProbe({ fileMode: false, imageMode: true });
    const result = await context.insertImageAsFile(contents, pngStep, 500);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'file-unsupported');
    assert.equal(calls.dismiss >= 1, true);
    assert.equal(env.dialogApi.showOpenDialog, env.original.open);
  });

  await check('an editor chip for an image file is cleared instead of sent', async () => {
    resetStubs();
    const env = fakeDialogEnv();
    context.clickFilePicker = async () => {
      await env.dialogApi.showOpenDialog(env.win, { properties: ['openFile'] });
      return { ok: true };
    };
    context.waitAttachmentState = async () => ({
      probe: {
        roots: 1, named: 1, namedRoots: 1, images: 1, strayImages: 0,
        videos: 0, dialogs: [], strayText: false, classes: ['image-element'],
      },
      verdict: { state: 'editor' },
    });
    const result = await context.insertImageAsFile(contents, pngStep, 500);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'attachment-insert-failed');
    assert.equal(calls.gestures, 0);
    assert.equal(calls.dismiss >= 1, true);
  });

  await check('the session check reads the open chat', async () => {
    context.chatOpenState = async () => ({ width: 500, header: 'File Helper', contact: 'File Helper' });
    assert.equal(await context.chatStillOpen(contents, 'File Helper', false), true);
    assert.equal(await context.chatStillOpen(contents, 'Other', false), false);
    context.chatOpenState = async () => ({ width: 0, header: '', contact: '' });
    assert.equal(await context.chatStillOpen(contents, 'File Helper', false), false);
  });

  await check('a changed session closes the dialog without a submit', async () => {
    resetStubs();
    context.insertAttachment = async () => ({ ok: true, target: 'dialog', via: 'file-picker', diag: {} });
    context.chatStillOpen = async () => false;
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [pngStep] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'chat-not-found');
    assert.equal(calls.clicks, 0);
    assert.equal(calls.dismiss >= 1, true);
    assert.equal(result.boundary, undefined);
  });

  await check('a matching session clicks the dialog send once', async () => {
    resetStubs();
    context.insertAttachment = async () => ({ ok: true, target: 'dialog', via: 'file-picker', diag: {} });
    context.chatStillOpen = async () => true;
    const result = await context.sendAttachmentViaUi({ chat: 'File Helper', steps: [pngStep] });
    assert.equal(result.ok, true);
    assert.equal(result.submit, 'dialog');
    assert.equal(calls.clicks, 1);
  });

  for (const line of checks) console.log(line);
  console.log(`attachment: ${checks.filter((line) => line.startsWith('ok')).length}/${checks.length} ok`);
  fs.rmSync(base, { recursive: true, force: true });
})();
