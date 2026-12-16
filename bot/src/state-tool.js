'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { lockState } = require('./index');
const { IdTable } = require('./onebot');

// Publish exactly the validated bytes. link fails if any destination already
// exists, including a dangling symlink. The backup is independent of the source.
function backup(source, target) {
  const dir = fs.mkdtempSync(path.join(path.dirname(target), '.backup-'));
  const file = path.join(dir, 'state');
  try {
    fs.writeFileSync(file, fs.readFileSync(source), { flag: 'wx', mode: 0o600 });
    fs.linkSync(file, target);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function run(args) {
  const [action, source, target] = args;
  if (!source || !(action === 'check' ? args.length === 2
    : ['backup', 'migrate'].includes(action) && target && args.length === 3)) {
    throw Error('usage: state-tool.js check STATE | backup STATE NEW_BACKUP | migrate STATE NEW_BACKUP');
  }
  if (process.platform !== 'linux') throw Error('Linux flock required');
  if (!fs.lstatSync(source).isFile()) throw Error('regular state file required');
  const lock = lockState(source);
  try {
    let table = new IdTable({ statePath: source });
    if (!table.loadedVersion) throw Error('missing state');
    if (action === 'migrate' && table.loadedVersion === 3) throw Error('already v3');
    if (target) backup(source, target);
    if (action === 'migrate') {
      // Only upgrade the locked current state. Importing an older snapshot
      // could reissue short IDs and forget unresolved sends.
      const dir = fs.mkdtempSync(path.join(path.dirname(source), '.upgrade-'));
      try {
        table.statePath = path.join(dir, 'state');
        table.save();
        table = new IdTable({ statePath: table.statePath });
        if (table.loadedVersion !== 3) throw Error('upgrade check failed');
        fs.renameSync(table.statePath, source);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    return { ok: true, action, version: table.loadedVersion, mappings: table.byLong.size,
      seen: table.seen.size, uncertain: table.uncertainStats() };
  } finally {
    fs.closeSync(lock);
  }
}

try {
  console.log(JSON.stringify(run(process.argv.slice(2))));
} catch (error) {
  // JSON parse errors and filesystem messages can contain state or paths.
  const reason = error.message.startsWith('usage:') ? error.message
    : error.code === 'EEXIST' ? 'destination exists'
    : error.message === 'already v3' ? error.message
    : 'state operation failed; verify Linux flock, stopped writer, paths and state integrity';
  console.error(JSON.stringify({ ok: false, reason }));
  process.exitCode = 1;
}
