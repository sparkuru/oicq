'use strict';
// Worker entry for SILK decoding. Untrusted media is decoded here, never on the
// main thread: a malformed frame can throw, allocate or spin without taking the
// bridge down. The parent enforces the time, output and concurrency limits and
// terminates this worker when they are exceeded.

const { parentPort } = require('node:worker_threads');

let codec = null;

parentPort.on('message', async (job) => {
  if (!job || typeof job !== 'object' || typeof job.id !== 'number') return;
  try {
    if (!codec) codec = require('silk-wasm');
    const input = new Uint8Array(job.silk);
    const result = await codec.decode(input, job.sampleRate);
    let pcm = result.data instanceof Uint8Array ? result.data : new Uint8Array(result.data);
    if (pcm.byteOffset !== 0 || pcm.byteLength !== pcm.buffer.byteLength) {
      pcm = pcm.slice();
    }
    parentPort.postMessage({ id: job.id, ok: true, pcm }, [pcm.buffer]);
  } catch {
    parentPort.postMessage({ id: job.id, ok: false, code: 'decode-failed' });
  }
});
