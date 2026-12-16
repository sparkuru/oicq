'use strict';
// Records OneBot events from the forward websocket for a bounded window.
//
//   node scripts/qq-check-listen.js ws://127.0.0.1:6700/ out.jsonl 15
//
// Purpose: the upgrade check and the soak both need "did an event actually
// arrive", not "the process is alive". The bot's own counters can say a message
// was mapped, but only a subscriber sees the event the way a user of the API
// does. One file per run, one JSON object per line, then a summary on stdout.
//
// `ws` is the only dependency and it is resolved from OICQ_WS_MODULE (the bot's
// node_modules) so this script works on a host with no install of its own.

const fs = require('node:fs');

function loadWs() {
  const candidates = [];
  if (process.env.OICQ_WS_MODULE) candidates.push(process.env.OICQ_WS_MODULE);
  candidates.push('ws');
  for (const candidate of candidates) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const mod = require(candidate);
      return mod.WebSocket || mod;
    } catch {
      /* try the next candidate */
    }
  }
  throw new Error('ws is not installed (set OICQ_WS_MODULE=<path to the ws package>)');
}

function main(argv) {
  const [url, out, seconds] = argv;
  if (!url || !out) {
    process.stderr.write('usage: qq-check-listen.js <ws-url> <out.jsonl> [seconds]\n');
    return 2;
  }
  const budget = Math.max(1, Number(seconds) || 15) * 1000;
  const WebSocket = loadWs();
  const stream = fs.createWriteStream(out, { flags: 'a', mode: 0o600 });
  const counts = Object.create(null);
  let total = 0;
  let finished = false;

  const finish = (code) => {
    if (finished) return;
    finished = true;
    const summary = { events: total, by_post_type: counts, url };
    stream.write(`${JSON.stringify({ __summary: summary })}\n`);
    stream.end(() => {
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      process.exit(code);
    });
  };

  const socket = new WebSocket(url);
  const timer = setTimeout(() => {
    try {
      socket.close();
    } catch {
      /* already gone */
    }
    finish(0);
  }, budget);

  socket.on('open', () => {
    process.stderr.write(`listening ${url} for ${budget / 1000}s\n`);
  });
  socket.on('message', (data) => {
    const line = String(data);
    total += 1;
    try {
      const event = JSON.parse(line);
      const key = event.post_type === 'meta_event'
        ? `meta_event.${event.meta_event_type}`
        : event.post_type === 'notice'
          ? `notice.${event.notice_type}`
          : String(event.post_type);
      counts[key] = (counts[key] || 0) + 1;
    } catch {
      counts.unparsable = (counts.unparsable || 0) + 1;
    }
    stream.write(`${line}\n`);
  });
  socket.on('error', (error) => {
    process.stderr.write(`ws error: ${error && error.message}\n`);
  });
  socket.on('close', () => {
    clearTimeout(timer);
    finish(0);
  });
  return null;
}

process.exitCode = main(process.argv.slice(2)) || 0;
