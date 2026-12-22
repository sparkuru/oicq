'use strict';
// Test fixture: accept a decode job and never answer, so the parent's timeout
// and worker termination are what end it.

const { parentPort } = require('node:worker_threads');

parentPort.on('message', () => { /* deliberately stuck */ });
setInterval(() => {}, 1000);
