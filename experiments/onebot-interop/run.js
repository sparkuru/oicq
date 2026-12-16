'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');

const dir = fs.mkdtempSync('/tmp/nb11-');
const bot = path.resolve(__dirname, '../../bot');
const children = new Set();
const token = randomUUID();
const lab = process.argv[2] === '--lab';
const shared = process.argv[2] === '--shared';
function start(program, args, env = {}, input = 'ignore') {
  const child = spawn(program, args, {
    cwd: dir, env: { ...process.env, TMPDIR: dir, ...env }, stdio: [input, 'pipe', 'pipe'],
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  child.stderr.resume();
  return child;
}
async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, 'exit');
  child.kill();
  await done;
}
async function main() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  const socket = lab ? '~/.local/share/oicq-lab/home/.oicq/bot.sock' : dir + '/bridge';
  const file = lab ? '~/.local/share/oicq-lab/home/.oicq/bot.token' : dir + '/token';

  fs.writeFileSync(dir + '/config.json', JSON.stringify({
    bridge: { socket, token: file },
    onebot: { exclusiveWriter: !lab && !shared, heartbeatMs: 1000, accessToken: token, statePath: lab ? '' : dir + '/ids',
      http: { enabled: false }, wsForward: { enabled: false },
      wsReverse: { urls: [`ws://127.0.0.1:${port}/onebot/v11/ws`] } },
  }));
  if (lab) {
    // Use existing lab dependencies and credentials in place. Never start QQ.
    const remote = [
      'set -eu', 'umask 077', 'work=$(mktemp -d)', 'cd "$work"',
      'trap \'rm -rf -- "$work"\' EXIT', 'tar -xf -',
      'export NODE_PATH="$HOME/.local/share/oicq-lab/bot/node_modules"',
      'timeout 45 node src/index.js config.json',
    ].join('; ');
    const link = start('ssh', ['-F', process.env.HOME + '/.ssh/config', '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${port}:127.0.0.1:${port}`,
      'lab-aio', remote], {}, 'pipe');
    link.stdout.resume();
    start('tar', ['-cf', '-', '-C', bot, 'src', 'package.json', '-C', dir, 'config.json'])
      .stdout.pipe(link.stdin);
  } else {
    start('node', [bot + '/src/index.js', dir + '/config.json']).stdout.resume();
    // Exercise cold startup without an HTTP listener or a live bridge.
    await new Promise(resolve => setTimeout(resolve, 450));
    start('node', [bot + '/test/fake-bridge.js', '--socket', socket, '--token-file', file,
    '--interop', '--event-every', '650']).stdout.resume();
  }
  for (const round of (shared ? [1] : [1, 2])) {
    const app = start('python', [__dirname + '/app.py'], {
      PROBE_PORT: String(port), PROBE_TOKEN: token, PROBE_MODE: lab ? 'read-only' : shared ? 'shared-fake' : 'fake',
    });
    const pending = new Set(['lifecycle', 'heartbeat', 'login', 'status', 'version', 'capabilities']);
    if (shared) pending.add('shared-zero');
    else if (!lab) for (const item of ['ping', 'echo', 'mention', 'repeat', 'recall', 'directory']) pending.add(item);
    const timer = setTimeout(() => app.kill(), 25000);
    for await (const line of createInterface({ input: app.stdout })) {
      if (line.includes('Missing X-Self-ID')) console.log('Adapter rejected missing X-Self-ID');
      if (line.startsWith('PASS ') && pending.delete(line.slice(5))) console.log(round, line);
      if (!pending.size) break;
    }
    clearTimeout(timer);
    await stop(app);
    if (pending.size) throw Error('Unconfirmed: ' + [...pending].join(', '));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => {
  await Promise.all([...children].map(stop));
  fs.rmSync(dir, { recursive: true, force: true });
});
