'use strict';

// "External results": a race whose results came in from someone else's timing
// (a results file, or a corrected-results sheet) with no timing of our own,
// shown as "📄 תוצאות חיצוניות". Hand edits do not change that either way.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-ext-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');
const { writeXlsx } = require('../server/xlsx');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
let admin, league;
const gun = Date.now() - 3 * 3600e3;
const at = (min) => new Date(gun + min * 60e3).toISOString();

async function race(title) {
  const c = (await request(app).post('/api/contests').set(auth(admin)).send({
    kind: 'race', title, sport: 'Running', start_at: at(0), end_at: at(180),
  })).body;
  await request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin)).send({ racers: [
    { bib: '1', participant: 'One', distance: '5K', wave: 'wave1', epc: pad('0001') },
    { bib: '2', participant: 'Two', distance: '5K', wave: 'wave1', epc: pad('0002') },
  ] });
  const { waves } = (await request(app).get(`/api/contests/${c.id}/waves`).set(auth(admin))).body;
  await request(app).post(`/api/contests/${c.id}/waves/${waves[0].id}/start`).set(auth(admin)).send({ at: at(0) });
  await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: c.id });
  return c;
}
const reader = (c) => db.prepare('INSERT INTO readers (contest_id, name, token, location) VALUES (?,?,?,?)')
  .run(c.id, 'Import', 'vgr_' + Math.random().toString(16).slice(2), 'finish').lastInsertRowid;
const importRead = (c, manual) => db.prepare(
  "INSERT INTO tag_reads (reader_id, contest_id, epc, read_at, manual, source) VALUES (?,?,?,?,?,'import')"
).run(reader(c), c.id, pad('0001'), at(20), manual ? 1 : 0);
const external = async (c) => (await request(app).get(`/api/contests/${c.id}`)).body.external_results;

test('setup', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  league = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'L', season: '2027' })).body.league;
});

test('a race from the organizer\'s results file is external, everywhere it is listed', async () => {
  const c = await race('From a file');
  importRead(c, true);
  assert.equal(await external(c), true);
  const list = (await request(app).get('/api/contests')).body.contests;
  assert.ok(list.find((x) => x.id === c.id).external_results);
  const st = (await request(app).get(`/api/leagues/${league.id}/standings`)).body;
  assert.equal(st.races.find((r) => r.contest_id === c.id).external_results, true);
  const me = (await request(app).get(`/api/leagues/${league.id}/riders/1`)).body;
  assert.equal(me.races.find((r) => r.contest_id === c.id).external_results, true);
});

test('fixing a time by hand keeps it external', async () => {
  const c = await race('File, then a hand fix');
  importRead(c, true);
  await request(app).post(`/api/contests/${c.id}/manual-read`).set(auth(admin)).send({ bib: '2', at: at(22) });
  assert.equal(await external(c), true);
});

test('a corrected-results sheet with nothing timed here is external', async () => {
  const c = await race('Sheet only');
  const sheet = writeXlsx([['Bib', 'Final result'], [1, '20:00'], [2, '21:00']]);
  const r = await request(app).post(`/api/contests/${c.id}/results-corrections`).set(auth(admin)).attach('file', sheet, 'f.xlsx');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await external(c), true);
});

test('chip timing is ours, even with results corrected from a sheet afterwards', async () => {
  const c = await race('Chips');
  const rd = (await request(app).post(`/api/contests/${c.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', rd.token).send({ reads: [{ epc: pad('0001'), read_at: at(20) }] });
  assert.equal(await external(c), false);
  const sheet = writeXlsx([['Bib', 'Final result'], [1, '20:00'], [2, '21:00']]);
  await request(app).post(`/api/contests/${c.id}/results-corrections`).set(auth(admin)).attach('file', sheet, 'f.xlsx');
  assert.equal(await external(c), false);
});

test('a reader\'s own log imported afterwards is our timing; a race with nothing yet is not external', async () => {
  const c = await race('Reader log');
  importRead(c, false);
  assert.equal(await external(c), false);
  const empty = await race('Nothing yet');
  assert.equal(await external(empty), false);
});

// The race lists sort by the day a race was really run: its first gun, else
// its date. Not by when it was marked finished — an old race whose results
// were imported weeks later sat above newer ones.
test('the race list carries each race\'s first gun', async () => {
  const c = await race('Gun');
  const list = (await request(app).get('/api/contests')).body.contests;
  assert.equal(list.find((x) => x.id === c.id).first_gun_at, new Date(at(0)).toISOString());
  const created = (await request(app).post('/api/contests').set(auth(admin)).send({
    kind: 'race', title: 'No gun', sport: 'Running', start_at: at(0), end_at: at(180),
  })).body;
  const list2 = (await request(app).get('/api/contests')).body.contests;
  assert.equal(list2.find((x) => x.id === created.id).first_gun_at, null);
});
