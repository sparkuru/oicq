'use strict';
// Streaming action support for WebSocket transports.
//
// A streaming action (NapCat's download_file_stream) answers with a sequence
// of frames instead of one response. The transport owns the envelope and the
// flow control; the action only produces data:
//
//   {status:'ok', retcode:0, echo:<same>, data:{type:'stream', …}}
//   {status:'ok', retcode:0, echo:<same>, data:{type:'response', …}}
//
// Every send waits for the ws callback, so at most one frame per stream is
// buffered in this process. A closed socket resolves the wait with false
// instead of hanging it, which is what lets the action stop reading.

function frameSender(socket) {
  return (text) => new Promise((resolve) => {
    if (socket.readyState !== 1) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (typeof socket.removeListener === 'function') socket.removeListener('close', onClose);
      resolve(ok);
    };
    const onClose = () => finish(false);
    if (typeof socket.once === 'function') socket.once('close', onClose);
    try {
      socket.send(text, (error) => finish(!error));
    } catch {
      finish(false);
    }
  });
}

function wsStream(socket, echo) {
  const send = frameSender(socket);
  const envelope = (data) => JSON.stringify({
    status: 'ok',
    retcode: 0,
    data,
    ...(echo === undefined ? {} : { echo }),
  });
  return {
    aborted: () => socket.readyState !== 1,
    stream: (data) => send(envelope(data)),
  };
}

module.exports = { wsStream };
