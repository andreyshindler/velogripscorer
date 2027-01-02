'use strict';

// The logs, readable from outside with a key (server/ops-log.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-ops-'));
process.env.LOG_DIR = LOG_DIR;
process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-opsdata-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';
process.env.ADMIN_EMAIL = 'ops-admin@test.local';
process.env.ADMIN_PASSWORD = 'admin-secret-1';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const { app, seedAdmin } = require('../server/index');
const { JWT_SECRET } = require('../server/auth');
const ops = require('../server/ops-log');
seedAdmin();

const logs = (key, qs = '') => { const r = request(app).get(`/api/ops/logs${qs}`); return key ? r.set('X-Log-Key', key) : r; };
let admin, key;
const as = (r) => r.set('Authorization', `Bearer ${admin}`);

test('closed until an admin opens it; the key reads the logs and nothing else', async () => {
  admin = (await request(app).post('/api/auth/login').send({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })).body.token;
  assert.equal((await logs()).status, 401);
  // Signed right, but reading is off here.
  assert.equal((await logs(jwt.sign({}, JWT_SECRET, { audience: 'logs' }))).status, 401);
  for (const r of [request(app).get('/api/admin/log-access'), request(app).post('/api/admin/log-access/key'), request(app).patch('/api/admin/log-access').send({ enabled: true })]) assert.equal((await r).status, 401);

  key = (await as(request(app).post('/api/admin/log-access/key'))).body.key;
  const ok = await logs(key);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.ok(ok.body.activity.some((l) => /POST \/api\/auth\/login/.test(l)));
  // A sign-in is not a log key, and a log key is not a sign-in.
  assert.equal((await logs(admin)).status, 401);
  for (const u of ['/api/users/me', '/api/admin/stats', '/api/admin/log-access']) assert.equal((await request(app).get(u).set('Authorization', `Bearer ${key}`).set('X-Log-Key', key)).status, 401);
  const a = (await as(request(app).get('/api/admin/log-access'))).body;
  assert.equal(a.enabled, true);
  assert.ok(a.last_used_at);
  assert.equal(a.key, undefined); // never shown again
});

test('errors are kept: the page, the tablet and the server, masked on the way out', async () => {
  await request(app).post('/api/client-error').set('User-Agent', 'iPhone').send({ message: 'x is not a function', stack: 'at draw (app.js:1)', page: '#/live', version: 'abc' });
  await request(app).post('/api/client-error').send({});
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', 'nope').send({ reads: [] });
  ops.logError('server', `mail to dana.levi@example.com 054-1234567 failed ${jwt.sign({ a: 1 }, 'x')} 123456789:${'A'.repeat(35)}`);
  const { errors } = (await logs(key)).body;
  assert.deepEqual(errors.map((e) => e.source), ['browser', 'tablet', 'server']);
  assert.match(errors[0].text, /x is not a function\nat draw/);
  assert.equal(errors[0].page, '#/live');
  assert.match(errors[1].text, /^POST \/api\/ingest\/reads 4\d\d$/);
  assert.equal(errors[2].text, 'mail to d***@example.com <phone> failed <token> <token>');
  assert.doesNotMatch(JSON.stringify((await logs(key)).body), /ops-admin@/);
  // A chip number is not a phone.
  assert.equal(ops.mask('000000000000000000009866 tap st:5'), '000000000000000000009866 tap st:5');

  assert.equal((await logs(key, '?q=draw')).body.errors.length, 1);
  assert.equal((await logs(key, '?q=dana.levi')).body.errors.length, 0); // what is hidden cannot be searched for
  assert.equal((await logs(key, '?lines=1')).body.errors.length, 1);
  assert.deepEqual((await logs(key, '?day=2020-01-01')).body.errors, []);
  assert.equal((await logs(key, '?day=../../etc/passwd')).body.day, new Date().toISOString().slice(0, 10));
});

test('switched off it is closed; a new key ends the one before', async () => {
  await as(request(app).patch('/api/admin/log-access').send({ enabled: false }));
  assert.equal((await logs(key)).status, 401);
  await as(request(app).patch('/api/admin/log-access').send({ enabled: true }));
  assert.equal((await logs(key)).status, 200);
  await new Promise((r) => setTimeout(r, 1100)); // a key is as old as its second
  const next = (await as(request(app).post('/api/admin/log-access/key'))).body.key;
  assert.equal((await logs(key)).status, 401);
  assert.equal((await logs(next)).status, 200);
});

test('a month of errors is kept, and a storm of them is cut short', () => {
  fs.writeFileSync(path.join(LOG_DIR, 'errors-2020-01-01.log'), 'x');
  fs.writeFileSync(path.join(LOG_DIR, '2020-01-01.log'), 'x');
  ops.purge();
  assert.ok(!fs.existsSync(path.join(LOG_DIR, 'errors-2020-01-01.log')));
  assert.ok(fs.existsSync(path.join(LOG_DIR, '2020-01-01.log'))); // the activity log is not ours to delete
  for (let i = 0; i < 500; i++) ops.logError('server', 'again');
  assert.ok(fs.readFileSync(ops.errorFile(), 'utf8').split('\n').length < 260);
});
