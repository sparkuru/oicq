#!/usr/bin/env node
'use strict';
// Replay recorded frames through the bot store (T3.2 evidence tool).
//
//   node scripts/bot-store-replay.js <capture-dir-or-file> [more...]
//
// Each capture line is inspected for message records (objects with msgId +
// elements), whatever envelope they arrived in. The tool feeds every record
// twice — the second pass stands in for a re-read / reconnect — and reports:
//
//   * added vs duplicates per pass (the zero-duplicate criterion),
//   * store size after eviction (capacity 2000),
//   * per-peer gaps,
//   * whether every reply element's sourceSeq resolves through bySeq().
//
// Nothing is written; the store lives in memory only.

const fs = require('node:fs');
const path = require('node:path');
const { createBotStore } = require(path.join(__dirname, '..', 'runtime', 'bot-store.js'));

function collect(target, out) {
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) {
      if (name.endsWith('.jsonl')) collect(path.join(target, name), out);
    }
    return;
  }
  for (const line of fs.readFileSync(target, 'utf8').split('\n')) {
    if (!line.includes('elements')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    walk(row.payload, out);
  }
}

function walk(value, out) {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value.elements) && value.msgId !== undefined) out.push(value);
  for (const item of Object.values(value)) walk(item, out);
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('usage: bot-store-replay.js <capture-dir-or-file> [...]');
  process.exit(2);
}
const records = [];
for (const target of targets) collect(target, records);

const store = createBotStore({ capacity: 2000, selfUid: process.env.OICQ_SELF_UID || null });
const first = store.ingest(records, 'aio');
const second = store.ingest(records, 'aio');

let replies = 0;
let resolved = 0;
for (const record of records) {
  const message = store.get(String(record.msgId));
  if (!message) continue;
  for (const element of message.elems) {
    if (element.type !== 'reply') continue;
    replies += 1;
    const target = element.sourceSeq ? store.bySeq(message.peerUid, element.sourceSeq) : null;
    if (target) resolved += 1;
  }
}

const report = {
  records: records.length,
  unique: new Set(records.map((record) => String(record.msgId))).size,
  firstPass: { added: first.added.length, duplicates: first.duplicates },
  secondPass: { added: second.added.length, duplicates: second.duplicates },
  store: store.summary(),
  gaps: store.gaps().slice(0, 10),
  reply: { elements: replies, resolvedBySeq: resolved },
};
console.log(JSON.stringify(report, null, 2));
process.exitCode = second.added.length === 0 ? 0 : 1;
