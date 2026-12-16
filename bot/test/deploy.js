'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

for (const label of ['', 'sample']) {
  test('isolated install and upgrade ' + (label || 'single'), t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oicq-install-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const root = path.join(home, 'lab');
    const dir = path.join(home, '.config/oicq');
    const config = path.join(root, label ? 'bot/config.sample.json' : 'bot/config.json');
    const envFile = path.join(dir, label ? label + '.env' : 'env');
    fs.mkdirSync(path.join(root, 'bot'), { recursive: true });
    fs.writeFileSync(path.join(home, 'systemctl'), '#!/bin/sh\necho "$*" >>"$HOME/units"\n', { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'curl'), '#!/bin/sh\necho "$*" >>"$HOME/probes"\ncat "$HOME/health"\n',
      { mode: 0o700 });
    const install = (...args) => execFileSync('bash', [
      path.resolve(__dirname, '../deploy/install.sh'), '--root', root, '--skip-npm',
      ...(label ? ['--instance', label] : []), ...args,
    ], { stdio: 'pipe', env: { HOME: home, PATH: home + ':' + process.env.PATH } });
    if (label) assert.throws(() => install('--instance', 'example', '--force'), /conflicts with config.example.json/);
    install('--port', '7123', '--no-start');
    assert.ok(fs.statSync(path.join(root, 'run')).isDirectory());
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(envFile, 'utf8').includes('OICQ_BOT_DIR=' + root + '/bot\n'));
    const settings = JSON.parse(fs.readFileSync(config, 'utf8'));
    assert.equal(settings.onebot.http.port, 7123);
    fs.writeFileSync(settings.onebot.statePath, 'preserve');
    fs.appendFileSync(envFile, 'CUSTOM=keep\n');
    const saved = fs.readFileSync(envFile);
    settings.onebot.accessToken = 'keep';
    fs.writeFileSync(path.join(home, 'health'), JSON.stringify({
      ok: false, bridge: { connected: false }, uptime_s: 0, login_state: 'unknown', self_id: 'private',
    }));
    for (const enabled of [true, false]) {
      settings.onebot.http.enabled = enabled;
      const original = JSON.stringify(settings);
      fs.writeFileSync(config, original);
      assert.doesNotMatch(install().toString(), /private/);
      assert.equal(fs.readFileSync(config, 'utf8'), original);
      assert.deepEqual(fs.readFileSync(envFile), saved);
      assert.equal(fs.readFileSync(settings.onebot.statePath, 'utf8'), 'preserve');
    }
    assert.equal(fs.readFileSync(path.join(home, 'probes'), 'utf8').trim().split('\n').length, 1);
    assert.match(fs.readFileSync(path.join(home, 'units'), 'utf8'), /is-active --quiet oicq-onebot/);
    assert.match(fs.readFileSync(path.join(home, 'probes'), 'utf8'), /127\.0\.0\.1:7123\/healthz/);
    fs.writeFileSync(path.join(home, 'health'), '{}');
    settings.onebot.http.enabled = true;
    fs.writeFileSync(config, JSON.stringify(settings));
    assert.throws(() => install('--wait', '1'), /no valid OneBot/);
  });
}
