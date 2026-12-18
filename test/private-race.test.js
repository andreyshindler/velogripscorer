'use strict';

// A private race is hidden — page, results, live view, its points in the
// league table — from everyone but its organizers, until it is made public
// again: "nobody sees it until the results are checked". Timing goes on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-private-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');

seedAdmin();

const start = new Date(Date.now() - 3600_000);
const future = new Date(Date.now() + 86400_000).toISOString();
const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const get = (url, session) => {
  const r = request(app).get(url);
  if (session) r.set(auth(session));
  return r;
};
const pad = (s) => String(s).padStart(24, '0');

let admin, other, league, race;

test('setup: a league race with a finisher', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  other = (await request(app).post('/api/auth/register')
    .send({ email: 'pv-other@test.co', password: 'password123', name: 'Other' })).body;
  race = (await request(app).post('/api/contests').set(auth(admin))
    .send({ kind: 'race', title: 'Checked later', sport: 'Running', start_at: start.toISOString(), end_at: future })).body;
  league = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'Open league' })).body.league;
  await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: race.id });
  await request(app).post(`/api/contests/${race.id}/tags/bulk`).set(auth(admin))
    .send({ racers: [{ bib: '5', participant: 'Fast Runner', epc: pad('5005'), wave: 'Main' }] });
  const { waves } = (await get(`/api/contests/${race.id}/waves`, admin)).body;
  await request(app).post(`/api/contests/${race.id}/waves/${waves[0].id}/start`).set(auth(admin))
    .send({ at: start.toISOString() });
  const reader = (await request(app).post(`/api/contests/${race.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('5005'), read_at: new Date(start.getTime() + 20 * 60_000).toISOString() }] });

  const rr = await get(`/api/contests/${race.id}/race-results`, null);
  assert.equal(rr.status, 200);
  assert.ok(JSON.stringify(rr.body).includes('Fast Runner'), 'public before it is made private');
});

const leagueNames = async (session) => JSON.stringify((await get(`/api/leagues/${league.id}/standings`, session)).body.individual || []);

test('made private, only the organizer sees the race and its league points', async () => {
  const r = await request(app).patch(`/api/contests/${race.id}`).set(auth(admin)).send({ visibility: 'private' });
  assert.equal(r.status, 200);
  assert.equal(r.body.visibility, 'private');

  for (const [who, s] of [['anon', null], ['other user', other]]) {
    assert.equal((await get(`/api/contests/${race.id}`, s)).status, 403, `${who}: race page`);
    assert.equal((await get(`/api/contests/${race.id}/race-results`, s)).status, 403, `${who}: results`);
    assert.equal((await get(`/api/contests/${race.id}/race-results?format=csv`, s)).status, 403, `${who}: csv`);
    assert.equal((await get(`/api/contests/${race.id}/stream`, s)).status, 403, `${who}: live stream`);
    const listed = ((await get('/api/contests', s)).body.contests || []).map((c) => c.id);
    assert.ok(!listed.includes(race.id), `${who}: not listed`);
    assert.ok(!(await leagueNames(s)).includes('Fast Runner'), `${who}: no league points from it`);
  }
  // the league itself stays visible — only this race's points are held back,
  // and its row says so (no link, no PDF for those it is hidden from)
  const pub = await get(`/api/leagues/${league.id}/standings`, null);
  assert.equal(pub.status, 200);
  const row = pub.body.races.find((r) => r.contest_id === race.id);
  assert.equal(row.private, true);
  assert.equal(row.hidden, true);
  const own = (await get(`/api/leagues/${league.id}/standings`, admin)).body.races.find((r) => r.contest_id === race.id);
  assert.equal(own.private, true);
  assert.equal(own.hidden, false, 'the organizer is not shut out');

  assert.equal((await get(`/api/contests/${race.id}/race-results`, admin)).status, 200);
  assert.ok((await leagueNames(admin)).includes('Fast Runner'), 'the organizer still sees the points');
});

test('made public again, everyone sees it; a stranger cannot flip it', async () => {
  const denied = await request(app).patch(`/api/contests/${race.id}`).set(auth(other)).send({ visibility: 'public' });
  assert.equal(denied.status, 403);

  const r = await request(app).patch(`/api/contests/${race.id}`).set(auth(admin)).send({ visibility: 'public' });
  assert.equal(r.body.visibility, 'public');
  assert.equal((await get(`/api/contests/${race.id}/race-results`, null)).status, 200);
  assert.ok((await leagueNames(null)).includes('Fast Runner'));
  // a PATCH that does not mention it leaves it alone
  await request(app).patch(`/api/contests/${race.id}`).set(auth(admin)).send({ title: 'Checked later!' });
  assert.equal((await get(`/api/contests/${race.id}`, null)).status, 200);
});
