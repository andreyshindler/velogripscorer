'use strict';

// The site as a phone app (PWA, phase 1a). The service worker keeps a list of
// the files needed to open with no signal; a name in it that does not exist
// is skipped at install and quietly breaks offline opening, so check it here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-pwa-'));
process.env.DISABLE_RATE_LIMIT = '1';

const request = require('supertest');
const { app } = require('../server/index');

const PUB = path.join(__dirname, '..', 'public');
const sw = fs.readFileSync(path.join(PUB, 'sw.js'), 'utf8');

test('every file the service worker keeps for offline use exists', () => {
  const list = [...sw.match(/const SHELL_FILES = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(list.length > 10);
  for (const f of list.filter((x) => x !== './')) {
    assert.ok(fs.existsSync(path.join(PUB, f)), `${f} is listed in sw.js but missing from public/`);
  }
  // Every script the page loads is in the list, or a new one would not open offline.
  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  for (const [, src] of html.matchAll(/<script src="([^"]+)"/g)) assert.ok(list.includes(src), `${src} not kept by sw.js`);
});

test('sw.js is served fresh every time, so an update is picked up', async () => {
  const res = await request(app).get('/sw.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /javascript/);
  assert.equal(res.headers['cache-control'], 'no-cache');
});

test('the manifest makes the site installable on its own prefix', async () => {
  const res = await request(app).get('/manifest.webmanifest');
  const m = JSON.parse(res.text);
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, '.');
  assert.equal(m.scope, './');
  assert.ok(m.icons.some((i) => i.sizes === '512x512'));
});
