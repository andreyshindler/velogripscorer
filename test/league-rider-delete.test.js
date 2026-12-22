'use strict';

// A league rider shown DNS in a finished round only because another round's
// start list has them (a stale entry: bib 400 fixed to 468 in round 2, still
// 400 in round 3's copied list). The organizer removes that entry from the
// round where they see it; a round where the rider has crossings keeps it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-lgdel-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
let admin, r1, r2, r3;

const resultsOf = async (c) => (await request(app).get(`/api/contests/${c.id}/race-results`).set(auth(admin))).body.results;
const bibsOf = async (c) => (await request(app).get(`/api/contests/${c.id}/tags`).set(auth(admin))).body.tags.map((x) => x.bib);

test('setup: three league rounds, a stale 400 in round 3 and in round 1 with a crossing', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const mk = async (title, h) => (await request(app).post('/api/contests').set(auth(admin))
    .send({ kind: 'race', title, sport: 'Running', start_at: at(h), end_at: at(h + 2) })).body;
  r1 = await mk('Round 1', -48); r2 = await mk('Round 2', -3); r3 = await mk('Round 3', 48);
  const put = (c, racers) => request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin)).send({ racers });
  await put(r2, [{ bib: '1', participant: 'A', distance: '10K', epc: pad('0001') }, { bib: '468', participant: 'Tzahi', distance: '5K', epc: pad('0468') }]);
  await put(r3, [{ bib: '1', participant: 'A', distance: '10K', epc: pad('0001') }, { bib: '400', participant: 'Tzahi', distance: '10K', epc: pad('0400') }]);
  await put(r1, [{ bib: '1', participant: 'A', distance: '10K', epc: pad('0001') }, { bib: '400', participant: 'Tzahi', distance: '10K', epc: pad('0400') }]);
  const reader = (await request(app).post(`/api/contests/${r1.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('0400'), read_at: at(-47.5) }] });
  const league = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'L', season: '2027' })).body.league;
  for (const c of [r1, r2, r3]) await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: c.id });
  await request(app).patch(`/api/contests/${r2.id}/status`).set(auth(admin)).send({ status: 'finished' });
  const ghost = (await resultsOf(r2)).find((r) => r.bib === '400');
  assert.ok(ghost && ghost.league_no_show, 'round 2 shows the stale 400 as a league DNS');
});

test('the lookup names where the entry comes from; deleting removes it there only', async () => {
  const info = await request(app).get(`/api/contests/${r2.id}/league-rider/400`).set(auth(admin));
  assert.equal(info.status, 200);
  assert.equal(info.body.participant, 'Tzahi');
  assert.deepEqual(info.body.races.map((r) => [r.title, r.has_reads]), [['Round 1', true], ['Round 3', false]]);

  const del = await request(app).delete(`/api/contests/${r2.id}/league-rider/400`).set(auth(admin));
  assert.equal(del.status, 200);
  assert.deepEqual(del.body.removed.map((r) => r.title), ['Round 3']);
  assert.deepEqual(del.body.kept.map((r) => r.title), ['Round 1'], 'a round with crossings keeps the rider');
  assert.deepEqual(await bibsOf(r3), ['1']);
  assert.ok((await bibsOf(r1)).includes('400'));
});

test('a rider on this race\'s own list is not a league entry to delete; strangers are refused', async () => {
  assert.equal((await request(app).delete(`/api/contests/${r2.id}/league-rider/468`).set(auth(admin))).status, 409);
  assert.equal((await request(app).get(`/api/contests/${r2.id}/league-rider/468`).set(auth(admin))).status, 409);
  assert.equal((await request(app).delete(`/api/contests/${r2.id}/league-rider/400`)).status, 401);
  assert.deepEqual((await request(app).get(`/api/contests/${r2.id}/league-rider/999`).set(auth(admin))).body.races, []);
});
