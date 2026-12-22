'use strict';
// Entry point: bridge client + OneBot semantics + transports.
//
//   node src/index.js [config.json]
//
// Everything is optional except the bridge socket: with no HTTP and no WS the
// process still consumes the event stream and logs it, which is what makes the
// reconnect/cursor behaviour testable on its own.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BridgeClient, defaultPaths } = require('./bridge.js');
const { OneBot } = require('./onebot.js');
const { createWssListener, createHttpServer, attachForwardWebSocket } = require('./transport/http-ws.js');
const { createReverseClients } = require('./transport/reverse-ws.js');

const VERSION = require('../package.json').version;

function timestamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function createLogger(level) {
  const order = { debug: 10, info: 20, warn: 30, error: 40 };
  const floor = order[level] || order.info;
  return (lvl, ...parts) => {
    if ((order[lvl] || order.info) < floor) return;
    const line = `${timestamp()} ${lvl.toUpperCase().padEnd(5)} ${parts.join(' ')}`;
    if (lvl === 'error' || lvl === 'warn') process.stderr.write(`[onebot] ${line}\n`);
    else process.stdout.write(`[onebot] ${line}\n`);
  };
}

function expandHome(value) {
  if (typeof value !== 'string') return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function loadConfig(file) {
  const defaults = {
    log: 'info',
    bridge: { socket: null, token: null, timeoutMs: 10000 },
    onebot: {
      accessToken: '',
      // Where the short-id ↔ real-id map lives. Empty disables persistence.
      statePath: path.join(__dirname, '..', '.state.json'),
      http: { enabled: true, host: '127.0.0.1', port: 6700 },
      wsForward: { enabled: true, host: '127.0.0.1', port: 6701, path: '/' },
      wsReverse: { urls: [] },
      heartbeatMs: 15000,
    },
  };
  if (!file) return defaults;
  const raw = JSON.parse(fs.readFileSync(expandHome(file), 'utf8'));
  const merged = {
    ...defaults,
    ...raw,
    bridge: { ...defaults.bridge, ...(raw.bridge || {}) },
    onebot: { ...defaults.onebot, ...(raw.onebot || {}) },
  };
  merged.bridge.socket = expandHome(merged.bridge.socket);
  merged.bridge.token = expandHome(merged.bridge.token);
  const defaultState = defaults.onebot.statePath;
  merged.onebot.statePath = merged.onebot.statePath === ''
    ? null
    : expandHome(merged.onebot.statePath || defaultState);
  return merged;
}

// rename replaces the state inode. Keep a separate lock inode open for
// the process lifetime, including shutdown and any outstanding sends.
function lockState(statePath) {
  if (!statePath) return;
  if (process.platform !== 'linux') {
    process.emitWarning('OneBot state locking is only supported on Linux');
    return;
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(statePath + '.lock', 'a', 0o600);
  const result = require('node:child_process').spawnSync('flock', ['-n', '3'], {
    stdio: ['ignore', 'ignore', 'pipe', fd],
  });
  if (result.status !== 0) {
    fs.closeSync(fd);
    throw result.error || Error('cannot lock OneBot state (another writer or flock failure)');
  }
  return fd;
}

async function main() {
  const configPath = process.argv[2] || process.env.OICQ_ONEBOT_CONFIG || null;
  const config = loadConfig(configPath);
  const log = createLogger(config.log);
  const fallback = defaultPaths(os.homedir());
  const socketPath = config.bridge.socket || fallback.socketPath;
  const tokenFile = config.bridge.token || fallback.tokenFile;

  lockState(config.onebot.statePath);
  const bridge = new BridgeClient({
    socketPath,
    tokenFile,
    timeoutMs: config.bridge.timeoutMs,
    log,
  });
  const onebot = new OneBot({ bridge, log, imageConfig: config.onebot, attachmentConfig: config.onebot, exclusiveWriter: config.onebot.exclusiveWriter, statePath: config.onebot.statePath });
  onebot.bridge = bridge;

  const sinks = [];
  // Ask the bridge for the login contract and adopt it. Returns the lifecycle
  // events the change produced (usually none).
  async function refreshLoginState() {
    try {
      const status = await bridge.request('login.state');
      if (!status) return [];
      onebot.loginHold = status.hold || null;
      return onebot.applyLoginState(status.state);
    } catch {
      return [];
    }
  }

  function broadcast(event) {
    for (const sink of sinks) {
      try {
        sink(event);
      } catch (error) {
        log('warn', 'broadcast:', error && error.message);
      }
    }
  }

  const waiting = [];
  function publish(event) {
    if (!onebot.self.user_id && ['message', 'recall'].includes(event.kind)) {
      if (waiting.length === 500) waiting.shift();
      waiting.push(event);
      return;
    }
    for (const mapped of onebot.toOneBotEvents(event)) broadcast(mapped);
  }
  function flushWaiting() {
    if (onebot.self.user_id) for (const event of waiting.splice(0)) publish(event);
  }
  bridge.on('connect', async (hello) => {
    log('info', `bridge connected pid=${hello.pid === undefined ? '?' : hello.pid} cursor=${hello.cursor}`);
    // The bridge only sends state on transitions; after a restart the current
    // state has to be asked for or `get_status` reports "unknown".
    await refreshLoginState();
    await onebot.refreshSelf();
    log('info', 'self resolved:', Boolean(onebot.self.user_id));
    // `connect` only when the client really is online; a bot that restarted
    // into a kick hold must come up `disable / kicked`, not pretend.
    const lifecycle = onebot.metaLifecycleFor(onebot.loginState);
    broadcast(lifecycle || onebot.metaLifecycle('connect'));
    flushWaiting();
  });
  // A ping is the stream's own liveness signal: it is the only thing that
  // arrives on an idle account, so it has to refresh the bridge frame clock.
  bridge.on('ping', () => {
    onebot.lastBridgeFrameAt = Date.now();
  });
  bridge.on('gap', (gap) => {
    // The ring only holds 500 events; a gap means the front-end was away too
    // long. Older messages are still in the store, so a client can recover them
    // with get_msg; nothing is silently invented here.
    log('warn', `event gap ${gap.from}..${gap.to} — older messages stay reachable through get_msg`);
    broadcast({ post_type: 'meta_event', meta_event_type: 'gap', from: gap.from, to: gap.to });
  });
  bridge.on('event', publish);

  let httpServer = null;
  let wsForward = null;
  let wssListener = null;
  if (config.onebot.http.enabled || config.onebot.wsForward.enabled) {
    httpServer = createHttpServer({
      onebot,
      accessToken: config.onebot.accessToken,
      log,
      version: VERSION,
    });
    const { host, port } = config.onebot.http;
    if (config.onebot.http.enabled) {
      const listenHost = host || config.onebot.wsForward.host || '127.0.0.1';
      const listenPort = Number(port) || 6700;
      httpServer.listen(listenPort, listenHost, () => {
        log('info', `http listening http://${listenHost}:${listenPort}`);
      });
    } else {
      // WS only: still need a server object to upgrade from.
      httpServer.listen(0, '127.0.0.1');
    }
    if (config.onebot.wsForward.enabled) {
      const forward = config.onebot.wsForward;
      if (forward.tls !== undefined) {
        if (!forward.host || !Number.isInteger(forward.port) || forward.port < 1 || forward.port > 65535) {
          throw new Error('WSS requires an explicit host and port');
        }
        wssListener = createWssListener(forward.tls, config.onebot.accessToken);
      }
      wsForward = attachForwardWebSocket({
        server: wssListener || httpServer,
        bearerOnly: Boolean(wssListener),
        onebot,
        accessToken: config.onebot.accessToken,
        path: config.onebot.wsForward.path || '/',
        log,
      });
      if (wsForward) {
        sinks.push((event) => wsForward.broadcast(event));
        if (wssListener) {
          wssListener.listen(forward.port, forward.host, () => {
            log('info', `wss forward on ${forward.host}:${forward.port}${forward.path || '/'}`);
          });
        } else log('info', 'ws forward attached to HTTP listener');
      }
    }
  }

  const reverse = createReverseClients({
    urls: config.onebot.wsReverse.urls || [],
    accessToken: config.onebot.accessToken,
    onebot,
    log,
  });
  if ((config.onebot.wsReverse.urls || []).length) sinks.push((event) => reverse.broadcast(event));

  // The bridge only pushes a state event on a transition. A front-end that
  // reconnects *after* the client went online would otherwise keep the last
  // state it heard about, and /healthz would answer `login: failed` for as long
  // as the process lives. Re-ask on every heartbeat: it is one cheap RPC and it
  // is the field a supervisor reads.
  const heartbeatMs = Math.max(1000, Number(config.onebot.heartbeatMs) || 15000);
  const heartbeat = setInterval(async () => {
    if (bridge.connected && !onebot.self.user_id) await onebot.refreshSelf();
    // A state learned by polling is broadcast like a pushed one: without this
    // a client that reconnects after the transition would never see
    // connect/disable and would believe the bot is still usable.
    for (const event of await refreshLoginState()) broadcast(event);
    flushWaiting();
    broadcast(onebot.metaHeartbeat(heartbeatMs));
  }, heartbeatMs);
  if (heartbeat.unref) heartbeat.unref();

  bridge.start();

  const shutdown = async (signal) => {
    log('info', `shutting down (${signal})`);
    // `systemd Restart=always` starts the replacement only after this process
    // is gone, and `wss.close()` waits for every client socket to go away — a
    // connected OneBot client therefore held the unit in `deactivating` until
    // TimeoutStopSec (observed: SIGTERM at 08:03:53, still running minutes
    // later). Closing is best effort with a deadline; the exit is not.
    const forced = setTimeout(() => process.exit(0), 1500);
    if (forced.unref) forced.unref();
    clearInterval(heartbeat);
    bridge.stop();
    const quiet = new Promise((resolve) => {
      const timer = setTimeout(resolve, 1200);
      if (timer.unref) timer.unref();
    });
    await Promise.race([
      (async () => {
        await reverse.close();
        if (wssListener) wssListener.close();
        if (wsForward) await wsForward.close();
        if (httpServer) httpServer.close();
      })().catch((error) => log('warn', 'shutdown close failed:', error && error.message)),
      quiet,
    ]);
    clearTimeout(forced);
    log('info', 'shutdown: exiting');
    process.exit(0);
  };
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('unhandledRejection', (error) => log('error', 'unhandled rejection:', error && error.message));
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[onebot] fatal: ${error && error.stack ? error.stack : error}\n`);
    process.exit(1);
  });
}

module.exports = { main, lockState, loadConfig, createLogger, expandHome };
