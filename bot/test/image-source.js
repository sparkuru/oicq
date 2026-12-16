'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { resolveImage } = require('../src/image-source');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const bytes = Buffer.from(png, 'base64');

test('file URI and bare mappings stay inside the selected mirror', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-mirror-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mirror = path.join(root, 'cards');
  fs.mkdirSync(mirror);
  fs.writeFileSync(path.join(mirror, '月 1.png'), bytes);
  fs.symlinkSync('月 1.png', path.join(mirror, 'alias'));
  fs.symlinkSync('.', path.join(mirror, 'sub'));
  fs.writeFileSync(path.join(mirror, 'large'), bytes);
  fs.truncateSync(path.join(mirror, 'large'), 8388609);
  const config = { imagePathMap: { '/app': root, '/app/tarot': mirror } };
  assert.equal(await resolveImage('file:///app/tarot/%E6%9C%88%201.png', config), 'base64://' + png);
  assert.equal(await resolveImage('/app/tarot/月 1.png', config), 'base64://' + png);
  for (const file of ['/app/tarot/alias', '/app/tarot/sub/月 1.png', '/app/tarot/large',
    '/app/tarot/../../outside', 'file:///app/tarot/%2e%2e/outside', 'file://other/app/tarot/file']) {
    await assert.rejects(resolveImage(file, config));
  }
  for (const value of ['base64://legacy', 'relative.img', '/apps/file.png']) {
    assert.equal(await resolveImage(value, config), value);
  }
  assert.equal(await resolveImage('file:///other/a%20b.png', config), '/other/a b.png');
});

test('HTTPS requires an explicit exact origin and a bounded image response', async t => {
  const url = 'https://assets.invalid/card';
  const config = { imageOrigins: ['https://assets.invalid'] };
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  let calls = 0;
  let response;
  global.fetch = async (target, options) => {
    calls++;
    assert.equal(target.href, url);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    return response;
  };
  await assert.rejects(resolveImage(url));
  for (const denied of ['http://assets.invalid/card', 'https://assets.invalid.evil/card',
    'https://assets.invalid:8080/card', 'https://user@assets.invalid/card']) {
    await assert.rejects(resolveImage(denied, config));
  }
  assert.equal(calls, 0);
  const headers = { 'content-type': 'image/png' };
  response = new Response(bytes, { headers });
  assert.equal(await resolveImage(url, config), 'base64://' + png);
  for (response of [new Response(bytes), new Response('<html>', { headers }),
    new Response(bytes, { headers: { ...headers, 'content-length': '8388609' } }),
    new Response(Buffer.alloc(8388609), { headers }), new Response(bytes, { headers, status: 302 })]) {
    await assert.rejects(resolveImage(url, config));
  }
});
