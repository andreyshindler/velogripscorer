'use strict';

// The home page's season numbers count the active leagues' races — all of
// them, run or not — the way the leagues page does; test leagues and races
// outside a league stay out. Also the podium a home card shows.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-home-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');

seedAdmin();
const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');

test('season numbers: the active leagues\' races, done or not; not test leagues or loose races', async () => {
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const at = (d) => new Date(Date.now() + d * 864e5).toISOString();
  const mk = async (title, d) => (await request(app).post('/api/contests').set(auth(admin))
    .send({ kind: 'race', title, sport: 'Running', start_at: at(d), end_at: at(d + 0.1) })).body;
  const put = (c, racers) => request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin)).send({ racers });
  const league = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'Real', season: '2027' })).body.league;
  const testLeague = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'Try', season: '2027', is_test: true })).body.league;
  const r1 = await mk('R1', -10), r2 = await mk('R2', 5), r3 = await mk('R3', 30);
  for (const c of [r1, r2, r3]) await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: c.id });
  await put(r1, [{ bib: '1', participant: 'Dana', distance: '10K', epc: pad('1') }, { bib: '2', participant: 'Avi', distance: '10K', epc: pad('2') },
    { bib: '3', participant: 'Moshe', distance: '10K', epc: pad('3') }]);
  await put(r2, [{ bib: '1', participant: 'Dana', distance: '10K', epc: pad('1') }, { bib: '4', participant: 'Noa', distance: '5K', epc: pad('4') }]);
  ['1', '2', '3'].forEach((b, i) => db.prepare('INSERT INTO result_overrides (contest_id, bib, elapsed_ms, status) VALUES (?, ?, ?, ?)').run(r1.id, b, 2400000 + i * 10000, ''));
  await request(app).patch(`/api/contests/${r1.id}/status`).set(auth(admin)).send({ status: 'finished' });
  // A practice race in a test league, and a race in no league, both finished.
  const tr = await mk('Practice', -3);
  await request(app).post(`/api/leagues/${testLeague.id}/races`).set(auth(admin)).send({ contest_id: tr.id });
  await put(tr, [{ bib: '9', participant: 'Tester', distance: '1K', epc: pad('9') }]);
  await request(app).patch(`/api/contests/${tr.id}/status`).set(auth(admin)).send({ status: 'finished' });
  const loose = await mk('Loose', -2);
  await request(app).patch(`/api/contests/${loose.id}/status`).set(auth(admin)).send({ status: 'finished' });

  const s = (await request(app).get('/api/home-summary')).body;
  const { by_sport: _split, ...totals } = s.stats;
  assert.deepEqual(totals, { races: 3, finished: 1, riders: 4, leagues: 1 });
  assert.equal(s.next.id, r2.id, 'the soonest race still to come');
  assert.deepEqual(s.next.distances, ['10K', '5K']);

  const p = (await request(app).get(`/api/contests/${r1.id}/podium`)).body;
  assert.equal(p.distance, '10K');
  assert.deepEqual(p.top.map((x) => x.participant), ['Dana', 'Avi', 'Moshe']);
  assert.equal(p.finishers, 3);
  assert.deepEqual(p.winners.map((w) => [w.distance, w.participant]), [['10K', 'Dana']], 'the first of each distance');
});

test('season numbers split by sport', async () => {
  const s = (await request(app).get('/api/home-summary')).body;
  assert.deepEqual(s.stats.by_sport.run, { races: 3, finished: 1, riders: 4, leagues: 1 });
  assert.deepEqual(s.stats.by_sport.ride, { races: 0, finished: 0, riders: 0, leagues: 0 });
});

test('a race card shows the places that get a medal: five in cycling, three in running', async () => {
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const at = (h) => new Date(Date.now() + h * 36e5).toISOString();
  for (const [sport, places] of [['MTB — Cross-country (XCO)', 5], ['Running', 3]]) {
    const c = (await request(app).post('/api/contests').set(auth(admin))
      .send({ kind: 'race', title: sport, sport, start_at: at(-5), end_at: at(-3) })).body;
    const bibs = ['1', '2', '3', '4', '5', '6', '7'];
    await request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin))
      .send({ racers: bibs.map((b) => ({ bib: b, participant: `P${b}`, epc: pad(`50${b}`) })) });
    bibs.forEach((b, i) => db.prepare('INSERT INTO result_overrides (contest_id, bib, elapsed_ms, status) VALUES (?, ?, ?, ?)').run(c.id, b, 2400000 + i * 10000, ''));
    await request(app).patch(`/api/contests/${c.id}/status`).set(auth(admin)).send({ status: 'finished' });
    const p = (await request(app).get(`/api/contests/${c.id}/podium`)).body;
    assert.deepEqual(p.top.map((x) => x.participant), bibs.slice(0, places).map((b) => `P${b}`), sport);
  }
});
