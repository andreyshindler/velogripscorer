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

test("the footer's version: the deploy's number and its day in Israel, or none", () => {
  const { readBuild } = require('../server/site-version');
  const file = path.join(process.env.DATA_DIR, 'build.json');
  const from = (text) => { fs.writeFileSync(file, text); return readBuild(file); };
  assert.equal(from('{"number":731,"date":"2026-12-27T07:05:00+00:00"}'), '3.731 · 27.12.2026');
  assert.equal(from('{"number":731,"date":"2026-12-31T23:05:00+00:00"}'), '3.731 · 1.1.2027');
  assert.equal(from('{"number":,"date":""}'), '');
  assert.equal(from('{"number":"<b>","date":"2026-12-27"}'), '');
  assert.equal(readBuild(file + '.none'), '');
  // Both deploys write it, before the image is built.
  for (const f of ['deploy.yml', 'deploy-staging.yml']) {
    const yml = fs.readFileSync(path.join(__dirname, '../.github/workflows', f), 'utf8');
    const at = yml.indexOf('> server/build.json');
    assert.ok(yml.indexOf('git reset --hard') < at && at < yml.search(/docker compose .*up -d --build/), f);
  }
});

test('an open page is told when a newer version of the site is up', async () => {
  const { VERSION, FILES } = require('../server/site-version');
  for (const url of ['/', '/index.html', '/some/page']) {
    const res = await request(app).get(url);
    assert.equal(res.headers['cache-control'], 'no-cache');
    assert.match(res.text, new RegExp(`<meta name="vgs-version" content="${VERSION}">`));
  }
  assert.equal((await request(app).get('/api/health')).headers['x-vgs-version'], VERSION);
  assert.equal((await request(app).get('/api/leagues/999/standings')).headers['x-vgs-version'], VERSION); // errors too
  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  for (const [, src] of html.matchAll(/<script src="(?!vendor)([^"]+)"/g)) assert.ok(FILES.includes(src), `${src} is not part of the version`);

  const src = fs.readFileSync(path.join(PUB, 'app.js'), 'utf8');
  const code = src.slice(src.indexOf("let updateSkipped"), src.indexOf('let updateAskedAt'));
  const bar = { hidden: true }, loc = { n: 0, reload() { this.n++; } };
  const ctx = require('vm').createContext({ t: (k) => k, location: loc, document: { getElementById: () => bar, querySelector: () => ({ content: 'mine' }) } });
  require('vm').runInContext(code + ';globalThis.note = updateNote;', ctx);
  const said = (h) => { ctx.note(new Map(Object.entries(h))); return !bar.hidden; };
  const tap = (what) => bar.onclick({ target: { closest: (sel) => sel === what } });
  assert.equal(said({ 'X-VGS-Version': 'mine' }), false);
  assert.equal(said({}), false);
  assert.equal(said({ 'X-VGS-Version': 'older', 'X-VGS-Saved-At': 'x' }), false); // an answer saved for offline
  assert.equal(said({ 'X-VGS-Version': 'new' }), true);
  tap('[data-update]');
  assert.equal(loc.n, 1);
  tap('[data-skip]');
  assert.equal(said({ 'X-VGS-Version': 'new' }), false); // put away
  assert.equal(said({ 'X-VGS-Version': 'newer' }), true); // until the next one
});
