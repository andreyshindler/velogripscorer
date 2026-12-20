'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-pdf-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');

seedAdmin();

const past = new Date(Date.now() - 3600_000).toISOString();
const future = new Date(Date.now() + 86400_000).toISOString();
const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const isPdf = (res) => res.headers['content-type'] === 'application/pdf' &&
  res.body.subarray(0, 5).toString('latin1') === '%PDF-';

let org, other, contest, league;

test('setup: a public race with a Hebrew entrant + a league', async () => {
  org = (await request(app).post('/api/auth/register')
    .send({ email: 'pdf-org@test.co', password: 'password123', name: 'Org' })).body;
  other = (await request(app).post('/api/auth/register')
    .send({ email: 'pdf-other@test.co', password: 'password123', name: 'Nobody' })).body;

  contest = (await request(app).post('/api/contests').set(auth(org))
    .send({ kind: 'race', title: 'מרוץ הנגב', visibility: 'public', start_at: past, end_at: future })).body;
  const wave = (await request(app).post(`/api/contests/${contest.id}/waves`).set(auth(org)).send({ name: 'wave1' })).body;
  await request(app).post(`/api/contests/${contest.id}/tags`).set(auth(org))
    .send({ epc: 'AAAA0109', bib: '109', participant: 'נדב מויאל', team: 'מפעלי ים המלח', distance: '5k', category: 'עד 44', gender: 'male', wave_id: wave.id });

  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  league = (await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'ליגת הנגב', season: '2026' })).body.league;
  await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: contest.id });
});

test('race-results?format=pdf returns a PDF to the organizer', async () => {
  const res = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf`)
    .set(auth(org)).buffer(true).parse((r, cb) => {
      const chunks = []; r.on('data', (c) => chunks.push(Buffer.from(c))); r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  assert.equal(res.status, 200);
  assert.ok(isPdf(res), 'application/pdf beginning with %PDF-');
  assert.ok(res.body.length > 1000, 'non-trivial PDF size');
  assert.match(res.headers['content-disposition'], new RegExp(`race-results-${contest.id}\\.pdf`));
});

test('the results PDF is for the racers: anyone who can see the race downloads it', async () => {
  const nobody = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf`).set(auth(other));
  assert.equal(nobody.status, 200);
  const anon = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf`)
    .buffer(true).parse((r, cb) => { const c = []; r.on('data', (d) => c.push(Buffer.from(d))); r.on('end', () => cb(null, Buffer.concat(c))); });
  assert.equal(anon.status, 200);
  assert.ok(isPdf(anon));
  // the raw exports stay with the organizer
  assert.equal((await request(app).get(`/api/contests/${contest.id}/race-results?format=csv`)).status, 403);
  assert.equal((await request(app).get(`/api/contests/${contest.id}/taps`).set(auth(other))).status, 403);
  // and a private race keeps its PDF to its organizers too
  await request(app).patch(`/api/contests/${contest.id}`).set(auth(org)).send({ visibility: 'private' });
  assert.equal((await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf`)).status, 403);
  assert.equal((await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf`).set(auth(org))).status, 200);
  await request(app).patch(`/api/contests/${contest.id}`).set(auth(org)).send({ visibility: 'public' });
});

test('league standings?format=pdf returns a PDF for team and individual', async () => {
  for (const table of ['team', 'individual']) {
    const res = await request(app).get(`/api/leagues/${league.id}/standings?format=pdf&table=${table}`)
      .buffer(true).parse((r, cb) => {
        const chunks = []; r.on('data', (c) => chunks.push(Buffer.from(c))); r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    assert.equal(res.status, 200);
    assert.ok(isPdf(res), `${table}: application/pdf beginning with %PDF-`);
    assert.match(res.headers['content-disposition'], new RegExp(`league-${league.id}-${table}\\.pdf`));
  }
});

const getPdf = (url, session) => {
  const r = request(app).get(url);
  if (session) r.set(auth(session));
  return r.buffer(true).parse((res, cb) => {
    const chunks = []; res.on('data', (c) => chunks.push(Buffer.from(c))); res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
};

test('per-race standings PDFs (doc=individual|team) return PDFs to the organizer', async () => {
  const ind = await getPdf(`/api/contests/${contest.id}/race-results?format=pdf&doc=individual`, org);
  assert.equal(ind.status, 200);
  assert.ok(isPdf(ind), 'individual: application/pdf beginning with %PDF-');
  assert.match(ind.headers['content-disposition'], new RegExp(`individual-standings-${contest.id}\\.pdf`));

  const team = await getPdf(`/api/contests/${contest.id}/race-results?format=pdf&doc=team`, org);
  assert.equal(team.status, 200);
  assert.ok(isPdf(team), 'team: application/pdf beginning with %PDF-');
  assert.match(team.headers['content-disposition'], new RegExp(`team-standings-${contest.id}\\.pdf`));
});

test('per-race team points PDF (doc=teampoints) returns a PDF to the organizer', async () => {
  const tp = await getPdf(`/api/contests/${contest.id}/race-results?format=pdf&doc=teampoints`, org);
  assert.equal(tp.status, 200);
  assert.ok(isPdf(tp), 'teampoints: application/pdf beginning with %PDF-');
  assert.match(tp.headers['content-disposition'], new RegExp(`team-points-${contest.id}\\.pdf`));
});

test('per-race team points PDF is public: anyone who can see the race', async () => {
  const anon = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf&doc=teampoints`)
    .buffer(true).parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
  assert.equal(anon.status, 200);
  assert.ok(isPdf(anon), 'teampoints: a PDF without signing in');
});

test('per-race league PDFs are public, like the results sheet', async () => {
  for (const doc of ['individual', 'team']) {
    const anon = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf&doc=${doc}`);
    assert.equal(anon.status, 200, `${doc}: anyone may download it`);
    const nobody = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf&doc=${doc}`).set(auth(other));
    assert.equal(nobody.status, 200, `${doc}: another user too`);
  }
  const sheet = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf`).set(auth(other));
  assert.equal(sheet.status, 200, 'results sheet: for the racers too');
});

test('per-race standings PDFs 400 when the race is not in a league', async () => {
  const solo = (await request(app).post('/api/contests').set(auth(org))
    .send({ kind: 'race', title: 'מרוץ בודד', visibility: 'public', start_at: past, end_at: future })).body;
  for (const doc of ['individual', 'team', 'teampoints']) {
    const res = await request(app).get(`/api/contests/${solo.id}/race-results?format=pdf&doc=${doc}`).set(auth(org));
    assert.equal(res.status, 400, `${doc}: not in a league`);
  }
});

test('the arrival-order PDF (bib + result) is for the organizer only', async () => {
  const url = `/api/contests/${contest.id}/race-results?format=pdf&doc=arrivals`;
  assert.equal((await request(app).get(url)).status, 403);
  assert.equal((await request(app).get(url).set(auth(other))).status, 403);
  const res = await request(app).get(url).set(auth(org)).buffer(true)
    .parse((r, cb) => { const c = []; r.on('data', (d) => c.push(Buffer.from(d))); r.on('end', () => cb(null, Buffer.concat(c))); });
  assert.equal(res.status, 200);
  assert.ok(isPdf(res));
  assert.match(res.headers['content-disposition'], /arrival-order-/);
});

test('downloads are named for people: race, what, and the race day', async () => {
  const res = await request(app).get(`/api/contests/${contest.id}/race-results?format=pdf`).set(auth(org));
  const { nameFromDisposition } = require('../server/filenames');
  assert.match(nameFromDisposition(res.headers['content-disposition']), /^מרוץ הנגב - תוצאות - \d{2}\.\d{2}\.\d{4}\.pdf$/);
  const csv = await request(app).get(`/api/contests/${contest.id}/race-results?format=csv`).set(auth(org));
  assert.match(nameFromDisposition(csv.headers['content-disposition']), /^מרוץ הנגב - תוצאות - .*\.csv$/);
  const taps = await request(app).get(`/api/contests/${contest.id}/taps`).set(auth(org));
  assert.match(nameFromDisposition(taps.headers['content-disposition']), /^מרוץ הנגב - יומן חציות - .*\.csv$/);
  const lg = await request(app).get(`/api/leagues/${league.id}/standings?format=pdf&table=team`);
  assert.match(nameFromDisposition(lg.headers['content-disposition']), /^ליגת הנגב 2026 - דירוג קבוצתי - .*\.pdf$/);
});
