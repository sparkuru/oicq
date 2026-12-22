'use strict';
// Test fixture: crash on the first decode job, as a broken codec would.

const { parentPort } = require('node:worker_threads');

parentPort.on('message', () => {
  throw new Error('fixture crash');
});
