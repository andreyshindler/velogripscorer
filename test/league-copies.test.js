'use strict';

// A racer's details fixed in one league race (name, team, a bib typed wrong)
// can be applied to the league's other races where the same bib is entered:
// the results editor lists those races and copies the change to the ones the
// organizer picks.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-lgcopy-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
let admin, r1, r2, r3, other;

const racer = async (c, bib) => (await request(app).get(`/api/contests/${c.id}/tags`).set(auth(admin))).body.tags.find((x) => x.bib === bib);

test('setup: three league races and one outside the league', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const mk = async (title, h) => (await request(app).post('/api/contests').set(auth(admin))
    .send({ kind: 'race', title, sport: 'Running', start_at: at(h), end_at: at(h + 2) })).body;
  r1 = await mk('Round 1', -48); r2 = await mk('Round 2', -3); r3 = await mk('Round 3', 48);
  other = await mk('Elsewhere', 24);
  const put = (c, racers) => request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin)).send({ racers });
  const base = [
    { bib: '400', participant: 'Tzahi Z', team: 'Old', distance: '10K', epc: pad('0400') },
    { bib: '1', participant: 'A', distance: '10K', epc: pad('0001') },
  ];
  await put(r1, base);
  await put(r2, [...base, { bib: '468', participant: 'Someone', distance: '5K', epc: pad('0468') }]);
  await put(r3, base);
  await put(other, base);
  const reader = (await request(app).post(`/api/contests/${r1.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('0400'), read_at: at(-47.5) }] });
  db.prepare('INSERT INTO result_overrides (contest_id, bib, elapsed_ms, status) VALUES (?, ?, ?, ?)').run(r3.id, '400', 3000000, '');
  const league = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'L', season: '2027' })).body.league;
  for (const c of [r1, r2, r3]) await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: c.id });
});

test('lists the other league races with the same bib, not races outside the league', async () => {
  const res = await request(app).get(`/api/contests/${r1.id}/league-copies/400`).set(auth(admin));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.races.map((r) => r.title), ['Round 2', 'Round 3']);
  assert.equal(res.body.races[0].racer.participant, 'Tzahi Z');
  const fromR2 = await request(app).get(`/api/contests/${r2.id}/league-copies/400`).set(auth(admin));
  assert.deepEqual(fromR2.body.races.map((r) => [r.title, r.has_reads]), [['Round 1', true], ['Round 3', true]], 'crossings or a corrected result both count');
  assert.equal((await request(app).get(`/api/contests/${r1.id}/league-copies/999`).set(auth(admin))).body.races.length, 0);
  assert.equal((await request(app).get(`/api/contests/${r1.id}/league-copies/400`)).status, 401);
});

test('a name and team change goes only to the races picked', async () => {
  const res = await request(app).post(`/api/contests/${r1.id}/league-copies/400`).set(auth(admin))
    .send({ changes: { participant: 'Tzahi Tzofi', team: 'New' }, contest_ids: [r2.id] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.updated.map((r) => r.title), ['Round 2']);
  const two = await racer(r2, '400');
  assert.equal(two.participant, 'Tzahi Tzofi');
  assert.equal(two.team, 'New');
  assert.equal(two.distance, '10K', 'fields not changed stay');
  assert.equal((await racer(r3, '400')).participant, 'Tzahi Z', 'a race not picked is untouched');
  assert.equal((await racer(other, '400')).participant, 'Tzahi Z', 'a race outside the league is untouched');
});

test('a bib change skips a race where the new number is taken and moves corrections', async () => {
  const res = await request(app).post(`/api/contests/${r1.id}/league-copies/400`).set(auth(admin))
    .send({ changes: { bib: '468', distance: '5K' }, contest_ids: [r2.id, r3.id, other.id] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.updated.map((r) => r.title), ['Round 3']);
  assert.deepEqual(res.body.skipped.map((r) => [r.title, r.reason]), [['Round 2', 'bib_taken']]);
  assert.equal(await racer(r3, '400'), undefined);
  assert.equal((await racer(r3, '468')).distance, '5K');
  assert.ok(await racer(r2, '400'), 'round 2 keeps 400: 468 is someone else there');
  const ov = db.prepare('SELECT bib FROM result_overrides WHERE contest_id = ?').all(r3.id).map((x) => x.bib);
  assert.deepEqual(ov, ['468']);
  assert.ok(await racer(other, '400'));
});

test('nothing to change is refused', async () => {
  const res = await request(app).post(`/api/contests/${r1.id}/league-copies/400`).set(auth(admin))
    .send({ changes: {}, contest_ids: [r2.id] });
  assert.equal(res.status, 400);
});
