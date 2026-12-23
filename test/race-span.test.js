'use strict';

// When a race timed here really ran (server/race-span.js): each wave's gun as
// the results measure from it (the tablet's clock corrected), and when the
// last finisher crossed — on the race's cards and in its info panel.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-span-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');
const { writeXlsx } = require('../server/xlsx');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
const gun = Date.parse('2026-12-18T05:10:40.000Z');
const at = (min) => new Date(gun + min * 60e3).toISOString();
let admin, c, reader;

const detail = async () => (await request(app).get(`/api/contests/${c.id}`)).body;
const listed = async () => (await request(app).get('/api/contests')).body.contests.find((x) => x.id === c.id);

test('setup: a 5K and a 10K wave, the 10K gun 3.4 s later, the tablet 300 ms behind', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  c = (await request(app).post('/api/contests').set(auth(admin)).send({
    kind: 'race', title: 'Amfi', sport: 'Running', start_at: '2026-12-18T05:00:00.000Z', end_at: at(180),
  })).body;
  await request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin)).send({ racers: [
    { bib: '101', participant: 'Fast five', distance: '5K', wave: 'wave2', epc: pad('0101') },
    { bib: '702', participant: 'Last five', distance: '5K', wave: 'wave2', epc: pad('0702') },
    { bib: '351', participant: 'Fast ten', distance: '10K', wave: 'wave1', epc: pad('0351') },
    { bib: '403', participant: 'Last ten', distance: '10K', wave: 'wave1', epc: pad('0403') },
    // a 5K runner left in the 10K wave, who never finished
    { bib: '468', participant: 'Stray five', distance: '5K', wave: 'wave1', epc: pad('0468') },
  ] });
  const { waves } = (await request(app).get(`/api/contests/${c.id}/waves`).set(auth(admin))).body;
  const w = Object.fromEntries(waves.map((x) => [x.name, x.id]));
  await request(app).post(`/api/contests/${c.id}/waves/${w.wave2}/start`).set(auth(admin)).send({ at: at(0) });
  await request(app).post(`/api/contests/${c.id}/waves/${w.wave1}/start`).set(auth(admin)).send({ at: new Date(gun + 3400).toISOString() });
  db.prepare('UPDATE waves SET gun_offset_ms = 300 WHERE contest_id = ?').run(c.id);
  reader = (await request(app).post(`/api/contests/${c.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token).send({ reads: [
    { epc: pad('0101'), read_at: at(19.8) }, { epc: pad('0702'), read_at: at(51.6) },
    { epc: pad('0351'), read_at: at(40.4) }, { epc: pad('0403'), read_at: at(81.1) },
  ] });
});

test('while it runs: the guns, no finish yet', async () => {
  const sp = (await detail()).race_span;
  assert.deepEqual(sp.guns.map((g) => [g.at, g.distances]), [
    ['2026-12-18T05:10:40.300Z', ['5K']],
    ['2026-12-18T05:10:43.700Z', ['10K']],
  ]);
  assert.equal(sp.first_gun_at, '2026-12-18T05:10:40.300Z');
  assert.equal(sp.last_finish_at, null);
  assert.equal((await listed()).last_finish_at, null);
});

test('once finished: the last finisher, on the race and in the list', async () => {
  await request(app).patch(`/api/contests/${c.id}/status`).set(auth(admin)).send({ status: 'finished' });
  const sp = (await detail()).race_span;
  assert.deepEqual(sp.guns.map((g) => g.distances), [['5K'], ['10K']], 'the stray 5K DNF does not label the 10K wave');
  // the last finisher's crossing, on the same clock the results measure with
  assert.equal(sp.last_finish_at, new Date(gun + 81.1 * 60e3).toISOString());
  const row = await listed();
  assert.equal(row.first_gun_at, '2026-12-18T05:10:40.300Z');
  assert.equal(row.last_finish_at, sp.last_finish_at);
});

test('editing the last crossing moves the finish (nothing stale kept)', async () => {
  const { reads } = (await request(app).get(`/api/contests/${c.id}/reads?limit=50`).set(auth(admin))).body;
  const last = reads.find((r) => r.bib === '403');
  await request(app).patch(`/api/contests/${c.id}/reads/${last.id}`).set(auth(admin)).send({ at: new Date(gun + 3400 + 80 * 60e3).toISOString() });
  const sp = (await detail()).race_span;
  // an edited crossing is typed in server time (no clock offset on it), so the
  // finish is exactly the time typed
  assert.equal(sp.last_finish_at, new Date(gun + 3400 + 80 * 60e3).toISOString(), 'now 403 at 80:00 after the 10K gun');
});

test('a race with external results, or no gun yet, has none', async () => {
  const ext = (await request(app).post('/api/contests').set(auth(admin)).send({
    kind: 'race', title: 'From a file', sport: 'Running', start_at: at(0), end_at: at(180),
  })).body;
  await request(app).post(`/api/contests/${ext.id}/tags/bulk`).set(auth(admin)).send({ racers: [{ bib: '1', participant: 'A', distance: '5K', wave: 'wave1', epc: pad('0001') }] });
  const { waves } = (await request(app).get(`/api/contests/${ext.id}/waves`).set(auth(admin))).body;
  await request(app).post(`/api/contests/${ext.id}/waves/${waves[0].id}/start`).set(auth(admin)).send({ at: at(0) });
  const sheet = writeXlsx([['Bib', 'Final result'], [1, '20:00']]);
  await request(app).post(`/api/contests/${ext.id}/results-corrections`).set(auth(admin)).attach('file', sheet, 'f.xlsx');
  assert.equal((await request(app).get(`/api/contests/${ext.id}`)).body.race_span, null);
  const none = (await request(app).post('/api/contests').set(auth(admin)).send({
    kind: 'race', title: 'Not yet', sport: 'Running', start_at: at(0), end_at: at(180),
  })).body;
  assert.equal((await request(app).get(`/api/contests/${none.id}`)).body.race_span, null);
});
