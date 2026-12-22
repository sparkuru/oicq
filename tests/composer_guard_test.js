'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../runtime/main.js'), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const code = section('  function hasLineBreak(', '  // Backwards-compatible entry point')
  + section('  async function sendMessageViaUi(', '\n  }\n') + '\n  }';

async function exercise(auto, fault, requested = 1) {
  let count = fault === 'draft' ? 1 : 0;
  let media = 0;
  let chip = fault === 'stale';
  const actions = [];
  const ck = fault !== 'unknown editor';
  const preview = ck ? '' : 'quoted';
  const document = { querySelectorAll: () => chip ? [{ innerText: preview, getClientRects: () => [1] }] : [] };
  const quote = {
    name: 'msg-reply',
    getAttribute: key => key === 'data' && JSON.stringify({
      reply: { msgId: fault === 'wrong id' ? '654321' : '123456' },
    }),
  };
  const paragraph = {
    name: 'paragraph',
    get childCount() { return count + media + Number(count > 0); },
    get maxOffset() { return this.childCount; },
    getChild(index) {
      if (index < count) return { name: 'msg-at', getAttribute: () => JSON.stringify({ uin: '10002' }) };
      if (count && index === count) return { data: fault === 'extra text' ? 'draft' : ' ' };
      return index < this.childCount ? { name: 'image' } : null;
    },
  };
  const modelRoot = {
    get childCount() { return chip ? 2 : 1; },
    getChild: index => (chip ? [quote, paragraph] : [paragraph])[index],
  };
  const model = {
    document: { getRoot: () => modelRoot },
    change: callback => callback({
      createRangeIn: node => node,
      remove(node) {
        assert.equal(node, paragraph);
        if (fault === 'stuck') return;
        count = 0;
        if (fault === 'quote lost') chip = false;
        actions.push('remove');
      },
      setSelection(node, offset) {
        assert.equal(node, paragraph);
        assert.equal(offset, 0);
      },
    }),
  };
  const editor = {
    ckeditorInstance: ck ? { model } : undefined,
    classList: { contains: name => ck && name === 'ck-content' },
    querySelectorAll: () => ({ length: count }),
  };
  const contents = {
    executeJavaScript: script => vm.runInNewContext(script, { visibleEditor: editor, document }),
  };
  const context = vm.createContext({
    EDITOR_ROOT_JS: 'visibleEditor', REPLY_CHIP: '.reply', AT_NODE_SELECTOR: 'msg-at',
    focusComposer: () => ({ ok: true }),
    clearComposer() {
      if (fault === 'draft' || (chip && fault === 'stuck')) return { cleared: false };
      count = 0;
      if (fault === 'quote lost') chip = false;
      return { cleared: true };
    },
    enterReplyState() {
      chip = true;
      count = auto;
      return { ok: true, preview };
    },
    editorContentSize: () => count + media,
    typeMention(_, step) {
      actions.push(step.qq);
      count += fault === 'late' ? 2 : 1;
      return { ok: true };
    },
    pasteImage() { media++; actions.push('image'); return { ok: true }; },
    pressKey() { actions.push('return'); },
    waitComposerEmpty: () => true,
  });
  vm.runInContext(code, context);
  const result = await context.submitPlan(contents, {
    group: true, replyTo: fault === 'stale' ? null : '123456',
    steps: [{ type: 'image' }, ...Array.from({ length: requested }, (_, i) => ({ type: 'at', qq: String(10001 + i) }))],
    observeCommit() { actions.push('commit'); },
  });
  if (fault) {
    assert.equal(result.code, 'reply-composer-mismatch');
    assert.ok(!actions.includes('commit') && !actions.includes('return'));
  } else {
    assert.equal(result.ok, true);
    assert.deepEqual(actions, [...(auto ? ['remove'] : []), 'image', ...['10001', '10002'].slice(0, requested), 'commit', 'return']);
  }
}

(async () => {
  // A friend's name can be the last message in another chat. Only the
  // dedicated title is allowed to select a row, and the header must agree.
  const row = (title, preview, x) => ({
    contains: el => el === x, textContent: title + preview, querySelector: () => ({ textContent: title }),
    getBoundingClientRect: () => ({ left: x, top: 0, width: 10, height: 10 }),
  });
  const rows = [row('Group', 'Alice', 0), row('Alice', 'Hi', 10), row('Alice', 'Hi', 20)];
  const clicks = [];
  const ui = {
    isDestroyed: () => false,
    executeJavaScript: script => vm.runInNewContext(script, { document: { querySelectorAll: () => rows, elementFromPoint: () => 20 } }),
    sendInputEvent: e => clicks.push(e.x),
  };
  const chat = vm.createContext({
    config: { mode: 'bot' }, log() {}, setTimeout,
    chatOpenState: () => ({ width: 100, header: '', contact: 'Alice' }),
  });
  vm.runInContext(section('  async function openChatByName(', '  // Client-owned modals')
    + section('  async function waitChatOpen(', '  // The DOM sequence'), chat);
  assert.equal((await chat.openChatByName(ui, 'Alice')).ok, true);
  assert.deepEqual(clicks, [25, 25]);
  rows.push(row('Alice', 'different', 40));
  assert.equal((await chat.openChatByName(ui, 'Alice')).code, 'chat-ambiguous');
  assert.equal(await chat.waitChatOpen(ui, 'Ali', 1, true), false);
  assert.deepEqual(clicks, [25, 25]);
  const header = vm.createContext({ log() {}, setTimeout });
  vm.runInContext(section('  async function chatOpenState(', '  // The DOM sequence'), header);
  const contact = {
    textContent: 'Group(3)', getBoundingClientRect: () => ({ width: 99 }),
    querySelector: selector => selector === '.text-ellipsis' ? { textContent: 'Group' } : null,
  };
  const headerUi = { executeJavaScript: script => vm.runInNewContext(script, {
    document: { querySelector: () => contact, querySelectorAll: () => [contact] },
  }) };
  assert.equal(await header.waitChatOpen(headerUi, 'Group', 1, true, true), true);
  assert.equal(await header.waitChatOpen(headerUi, 'Gro', 1, true, true), false);
  assert.equal(await header.waitChatOpen(headerUi, 'Group', 1, true, false), false);
  contact.querySelector = () => null;
  assert.equal(await header.waitChatOpen(headerUi, 'Group', 1, true, true), false);
  const context = vm.createContext({ config: { mode: 'bot' } });
  vm.runInContext(code, context);
  for (const sep of ['\r', '\n', '\u2028', '\u2029']) {
    const text = 'a' + sep + 'b';
    for (const spec of [{ text }, { steps: [{ type: 'text', text }] }, { ats: [{ name: text }] }]) {
      assert.equal((await context.sendMessageViaUi(spec)).code, 'multiline-unsupported');
    }
  }
  // A changed draft, lost focus or an unfamiliar node must veto Return.
  context.EDITOR_ROOT_JS = 'visibleEditor';
  const nodes = [];
  const paragraph = { name: 'paragraph', get childCount() { return nodes.length; }, getChildren: () => nodes };
  const model = {
    document: { getRoot: () => ({ childCount: 1, getChild: () => paragraph }) },
    schema: { checkChild: () => true },
    change: fn => fn({
      appendText: data => nodes.push({ data, is: name => name === '$text' }),
      appendElement: name => nodes.push({ name }), setSelection() {},
    }),
  };
  const editor = { ckeditorInstance: { model }, contains: el => el === editor };
  const page = { visibleEditor: editor, document: { activeElement: editor } };
  const contents = { executeJavaScript: js => vm.runInNewContext(js, page) };
  const body = 'one\n\nthree';
  assert.equal(await context.multilineModel(contents, body, true), true);
  assert.equal(await context.multilineModel(contents, body, false), true);
  nodes[0].data = 'edit';
  assert.equal(await context.multilineModel(contents, body, false), false);
  nodes[0].data = 'one';
  nodes.push({ name: 'image', is: () => false });
  assert.equal(await context.multilineModel(contents, body, false), false);
  nodes.pop();
  const img = { complete: false, naturalWidth: 948 };
  const wrapper = { matches: () => false, querySelector: () => img };
  editor.contains = el => el === editor || el === img;
  editor.ckeditorInstance.editing = {
    view: { domConverter: { mapViewToDom: () => wrapper } },
    mapper: { toViewElement: n => n },
  };
  nodes.push({ name: 'msg-img', is: () => false });
  assert.equal(await context.multilineModel(contents, body, false, 1, true), false);
  img.complete = true;
  assert.equal(await context.multilineModel(contents, body, false, 1, true), true);
  assert.equal(await context.multilineModel(contents, body, false), false);
  nodes.push({ name: 'msg-img', is: () => false });
  assert.equal(await context.multilineModel(contents, body, false, 2, true), true);
  assert.equal(await context.multilineModel(contents, body, false, 2), true);
  nodes.push(nodes.splice(-2, 1)[0]);
  assert.equal(await context.multilineModel(contents, body, false, 2), false);
  assert.equal(await context.multilineModel(contents, body, false, 1, true), false);
  nodes.pop();
  nodes.unshift(nodes.pop());
  assert.equal(await context.multilineModel(contents, body, false, 1, true), false);
  nodes.shift();
  page.document.activeElement = null;
  assert.equal(await context.multilineModel(contents, body, false), false);
  await exercise(0);
  await exercise(1);
  await exercise(1, null, 0);
  await exercise(1, null, 2);
  await exercise(2, 'ambiguous');
  for (const fault of ['stuck', 'quote lost', 'late', 'draft', 'stale', 'wrong id', 'unknown editor', 'extra text']) await exercise(1, fault);
  console.log('composer guard passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
