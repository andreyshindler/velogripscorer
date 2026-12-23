'use strict';

// Results notifications for "My number" (server/push.js): subscribing, the
// numbers followed, and the sweep that announces a league race once its
// results are finished and public — once, to this site's followers only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-push-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');
const push = require('../server/push');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
const EP = 'https://fcm.googleapis.com/fcm/send/abc123';
const sub = (endpoint = EP) => ({ endpoint, keys: { p256dh: 'BPk-test-key', auth: 'auth-secret' } });
let admin, league, r1, r2;
const sent = [];
const fakeSender = async (to, msg) => { sent.push({ to: to.endpoint, lang: to.lang, ...msg }); return true; };

test('setup: a league of two races with results', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const mk = async (title, h) => (await request(app).post('/api/contests').set(auth(admin))
    .send({ kind: 'race', title, sport: 'Running', start_at: at(h), end_at: at(h + 1) })).body;
  r1 = await mk('Round 1', -5); r2 = await mk('Round 2', -2);
  const racers = ['1', '2', '3', '4', '5', '6'].map((b) => ({ bib: b, participant: 'Runner ' + b, distance: '10K', gender: 'Male', category: 'A', epc: pad(b) }));
  for (const c of [r1, r2]) {
    await request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin)).send({ racers });
    racers.forEach((r, i) => db.prepare('INSERT INTO result_overrides (contest_id, bib, elapsed_ms, status) VALUES (?, ?, ?, ?)')
      .run(c.id, r.bib, 2400000 + (c === r2 && r.bib === '4' ? -100000 : i * 10000), ''));
  }
  league = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'L', season: '2027' })).body.league;
  for (const c of [r1, r2]) await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: c.id });
});

test('the public key, and only real push services as endpoints', async () => {
  const k = await request(app).get('/api/push/key');
  assert.equal(k.status, 200);
  assert.equal(k.body.key, push.publicKey);
  const bad = await request(app).post('/api/push/subscribe').send({ subscription: sub('https://evil.example/hook'), follows: [] });
  assert.equal(bad.status, 400);
  assert.equal(push.validEndpoint('https://web.push.apple.com/QX'), true);
  assert.equal(push.validEndpoint('http://fcm.googleapis.com/x'), false);
});

test('subscribe with the numbers followed; follows can change', async () => {
  const r = await request(app).post('/api/push/subscribe')
    .send({ subscription: sub(), follows: [{ league_id: league.id, bib: '4', name: 'Runner 4' }], lang: 'he' });
  assert.equal(r.status, 200);
  assert.equal(r.body.follows, 1);
  const f = await request(app).post('/api/push/follows')
    .send({ endpoint: EP, follows: [{ league_id: league.id, bib: '4' }, { league_id: league.id, bib: '9' }] });
  assert.equal(f.body.follows, 2);
  assert.equal((await request(app).post('/api/push/follows').send({ endpoint: 'https://fcm.googleapis.com/none', follows: [] })).status, 404);
  // A follower on another site (staging's copy of production's database).
  db.prepare(`INSERT INTO push_subs (endpoint, p256dh, auth, base) VALUES ('https://fcm.googleapis.com/other', 'k', 'a', '/elsewhere')`).run();
  db.prepare('INSERT INTO push_follows (endpoint, league_id, bib) VALUES (?, ?, ?)').run('https://fcm.googleapis.com/other', league.id, '4');
});

test('a finished, public league race is announced once, after a short wait', async () => {
  await request(app).patch(`/api/contests/${r1.id}/status`).set(auth(admin)).send({ status: 'finished' });
  assert.equal(await push.sweep(fakeSender), 0, 'not in the first two minutes');
  db.prepare(`UPDATE contests SET finished_at = datetime('now', '-5 minutes') WHERE id = ?`).run(r1.id);
  assert.equal(await push.sweep(fakeSender), 1, 'bib 4 only: bib 9 is on no start list, and the other site is not ours');
  const m = sent[0];
  assert.equal(m.to, EP);
  assert.equal(m.title, '🏁 Round 1');
  // A running race: the overall podium is three, so 4th gets no medal.
  assert.match(m.body, /^#4 Runner 4: מקום 4 בקטגוריה · 40:30\.0 · \+14 נק׳ · מקום 4 בליגה$/);
  assert.equal(m.url, `/#/me/${league.id}/4/${r1.id}`);
  assert.equal(await push.sweep(fakeSender), 0, 'never twice');
});

test('a private race waits until it is published', async () => {
  await request(app).patch(`/api/contests/${r2.id}`).set(auth(admin)).send({ visibility: 'private' });
  await request(app).patch(`/api/contests/${r2.id}/status`).set(auth(admin)).send({ status: 'finished' });
  db.prepare(`UPDATE contests SET finished_at = datetime('now', '-5 minutes') WHERE id = ?`).run(r2.id);
  assert.equal(await push.sweep(fakeSender), 0);
  await request(app).patch(`/api/contests/${r2.id}`).set(auth(admin)).send({ visibility: 'public' });
  assert.equal(await push.sweep(fakeSender), 1);
  // Bib 4 won round 2: up the league table.
  assert.match(sent[1].body, /מקום 1 בקטגוריה/);
  assert.match(sent[1].body, /🏅 מקום 1 כללי/);
  assert.match(sent[1].body, /\+20 נק׳/);
  assert.match(sent[1].body, /▲$/);
});

test('unsubscribing forgets the device', async () => {
  await request(app).post('/api/push/unsubscribe').send({ endpoint: EP });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_follows WHERE endpoint = ?').get(EP).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subs WHERE endpoint = ?').get(EP).n, 0);
});

test('a real subscription key: the payload is encrypted and signed for its push service', () => {
  const crypto = require('crypto');
  const webpush = require('web-push');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const req = webpush.generateRequestDetails(
    { endpoint: 'https://fcm.googleapis.com/fcm/send/real', keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } },
    JSON.stringify({ title: 't', body: 'b' }));
  assert.equal(req.method, 'POST');
  assert.equal(req.headers['Content-Encoding'], 'aes128gcm');
  assert.match(req.headers.Authorization, /^vapid t=.+, k=/);
});

test('the overall podium is five deep in cycling, three in running', () => {
  const report = (podium) => ({
    league: { id: 1 }, rider: { bib: '7', name: 'R' },
    races: [{ contest_id: 9, title: 'X', result: { status: 'finished', category_place: 2, elapsed: '1:00:00.0', distance_place: 4, overall_podium: podium } }],
  });
  assert.match(push.messageFor(report(5), 9, 'he').body, /🏅 מקום 4 כללי/);
  assert.doesNotMatch(push.messageFor(report(3), 9, 'he').body, /כללי/);
});
