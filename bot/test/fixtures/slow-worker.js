'use strict';
// Test fixture: answer slowly so the pool's concurrency and queue limits can
// be observed without a real codec.

const { parentPort } = require('node:worker_threads');

parentPort.on('message', (job) => {
  setTimeout(() => {
    parentPort.postMessage({ id: job.id, ok: true, pcm: new Uint8Array(960) });
  }, 200);
});
