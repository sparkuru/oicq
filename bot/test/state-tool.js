'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IdTable } = require('../src/onebot');
const { lockState } = require('../src/index');

module.exports = async function stateTool(check) {
  if (process.platform !== 'linux') return;
  await check('offline state maintenance validates, locks, redacts and never rolls IDs back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-tool-'));
    const source = path.join(dir, 'state');
    const target = path.join(dir, 'backup');
    const id = '8000000000000000001';
    const digest = 'f'.repeat(64);
    const invoke = (status, action, ...args) => {
      const result = spawnSync(process.execPath, [path.resolve(__dirname, '../src/state-tool.js'),
        action, source, ...args], { encoding: 'utf8' });
      assert.equal(result.status, status, result.stderr);
      const output = result.stdout + result.stderr;
      for (const secret of [id, digest, dir]) assert.ok(!output.includes(secret));
      return JSON.parse(output);
    };
    try {
      invoke(1, 'check');
      const raw = JSON.stringify({ version: 2, next: 1010, ids: [[id, 1000]],
        uncertain: [digest], seen: ['message:' + id] });
      fs.writeFileSync(source, raw);
      const lock = lockState(source);
      try { invoke(1, 'migrate', target); } finally { fs.closeSync(lock); }
      assert.equal(invoke(0, 'check').uncertain.reasons.legacy, 1);
      invoke(0, 'backup', target);
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      invoke(1, 'migrate', target);
      assert.equal(fs.readFileSync(source, 'utf8'), raw);
      assert.equal(invoke(0, 'migrate', target + '2').version, 3);
      assert.equal(fs.readFileSync(target + '2', 'utf8'), raw);
      const upgraded = new IdTable({ statePath: source });
      assert.equal(upgraded.longFor(1000), id);
      assert.ok(upgraded.uncertain.has(digest));
      assert.ok(upgraded.seen.has('message:' + id));
      assert.equal(upgraded.shortFor('8000000000000000002'), 1010);
      invoke(1, 'restore', target);
      invoke(1, 'migrate', target + '3');
      assert.equal(new IdTable({ statePath: source }).next, 1011);
      fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace(id, '42'));
      invoke(1, 'backup', target + '4');
      assert.ok(!fs.existsSync(target + '4'));
      fs.writeFileSync(source, '{' + id);
      invoke(1, 'check');
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
};
