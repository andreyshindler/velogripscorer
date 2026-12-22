'use strict';

// A racer's corrected result (the uploaded sheet) gives way to the organizer's
// own later change to that racer: a status set in the results editor, the bot
// or Manage, or a crossing edited in the results editor. Before this, the
// sheet's time kept winning, and a racer marked DNF still showed a time.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-corr-replace-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { writeXlsx } = require('../server/xlsx');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
const HEAD = ['Bib', 'Chip ID', 'Name', 'Distance', 'Category', 'Team name', 'Gender', 'Wave', 'Laps', 'Chip time', 'Final result (תוצאה סופית)'];
let admin, race, gun;

const row = async (bib) => (await request(app).get(`/api/contests/${race.id}/race-results`).set(auth(admin)))
  .body.results.find((r) => r.bib === bib);
const readsOf = async (bib) => (await request(app).get(`/api/contests/${race.id}/reads?limit=2000`).set(auth(admin)))
  .body.reads.filter((x) => x.bib === bib).sort((a, b) => Date.parse(a.read_at) - Date.parse(b.read_at));
const at = (min) => new Date(gun + min * 60e3).toISOString();
// Every racer gets a corrected time; each test then changes one of them.
const correctAll = async () => {
  const sheet = writeXlsx([HEAD,
    [703, 9703, 'Status Web', '5K', '', '', '', 'wave1', 1, '20:00.0', '33:34.4'],
    [704, 9704, 'Status Bot', '5K', '', '', '', 'wave1', 1, '21:00.0', '30:00.0'],
    [705, 9705, 'Crossing', '5K', '', '', '', 'wave1', 1, '22:00.0', '31:00.0'],
    [706, 9706, 'Untouched', '5K', '', '', '', 'wave1', 1, '23:00.0', '32:00.0'],
  ]);
  const r = await request(app).post(`/api/contests/${race.id}/results-corrections`).set(auth(admin)).attach('file', sheet, 'fixed.xlsx');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.corrected, 4);
};

test('setup: a 5K, every racer read once, every result corrected', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  gun = Date.now() - 2 * 3600e3;
  race = (await request(app).post('/api/contests').set(auth(admin)).send({
    kind: 'race', title: 'Replace race', sport: 'Running',
    start_at: new Date(gun).toISOString(), end_at: new Date(gun + 4 * 3600e3).toISOString(),
  })).body;
  await request(app).post(`/api/contests/${race.id}/tags/bulk`).set(auth(admin)).send({ racers: [
    { bib: '703', participant: 'Status Web', distance: '5K', wave: 'wave1', epc: pad('9703') },
    { bib: '704', participant: 'Status Bot', distance: '5K', wave: 'wave1', epc: pad('9704') },
    { bib: '705', participant: 'Crossing', distance: '5K', wave: 'wave1', epc: pad('9705') },
    { bib: '706', participant: 'Untouched', distance: '5K', wave: 'wave1', epc: pad('9706') },
  ] });
  const { waves } = (await request(app).get(`/api/contests/${race.id}/waves`).set(auth(admin))).body;
  await request(app).post(`/api/contests/${race.id}/waves/${waves[0].id}/start`).set(auth(admin)).send({ at: at(0) });
  const reader = (await request(app).post(`/api/contests/${race.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token).send({ reads: [
    { epc: pad('9703'), read_at: at(20) }, { epc: pad('9704'), read_at: at(21) },
    { epc: pad('9705'), read_at: at(22) }, { epc: pad('9706'), read_at: at(23) },
  ] });
  await correctAll();
  const r = await row('703');
  assert.equal(r.elapsed, '33:34.4');
  assert.equal(r.corrected, true);
});

test('DNF set in the results editor wins over the corrected time', async () => {
  const res = await request(app).patch(`/api/contests/${race.id}/racer-status`).set(auth(admin))
    .send({ bib: '703', status: 'DNF' });
  assert.equal(res.status, 200);
  assert.equal(res.body.correction_dropped, true);
  const r = await row('703');
  assert.equal(r.status, 'DNF');
  assert.ok(!r.corrected, 'the correction for 703 is gone');
  assert.equal((await row('706')).elapsed, '32:00.0', 'the other corrections stay');
});

test('repeating the stored status still drops a correction uploaded after it', async () => {
  // 703 is DNF already; the sheet (uploaded again) puts the time back...
  await correctAll();
  assert.equal((await row('703')).elapsed, '33:34.4', 'the newer sheet wins over the older DNF');
  // ...and choosing DNF again in the editor makes DNF the latest change.
  await request(app).patch(`/api/contests/${race.id}/racer-status`).set(auth(admin)).send({ bib: '703', status: 'DNF' });
  assert.equal((await row('703')).status, 'DNF');
});

test('a status changed by re-saving the racer (bot, Manage) drops it; a name fix does not', async () => {
  const save = (extra) => request(app).post(`/api/contests/${race.id}/tags`).set(auth(admin))
    .send({ epc: pad('9704'), bib: '704', participant: 'Status Bot', distance: '5K', ...extra });
  assert.equal((await save({ participant: 'Status Bot Renamed' })).status, 201);
  assert.equal((await row('704')).elapsed, '30:00.0', 'same status: the correction stays');
  assert.equal((await save({ racer_status: 'DSQ' })).status, 201);
  const r = await row('704');
  assert.equal(r.status, 'DSQ');
  assert.ok(!r.corrected);
});

test('a crossing edited in the results editor drops it; the tablet and the video page do not', async () => {
  // A plain manual read (tablet tap, video page) leaves the correction.
  await request(app).post(`/api/contests/${race.id}/manual-read`).set(auth(admin))
    .send({ bib: '705', at: at(10), source: 'video' });
  assert.equal((await row('705')).elapsed, '31:00.0');
  const [first] = await readsOf('705');
  // An edit without the editor's flag leaves it too.
  await request(app).patch(`/api/contests/${race.id}/reads/${first.id}`).set(auth(admin)).send({ at: at(11) });
  assert.equal((await row('705')).elapsed, '31:00.0');
  // The editor's own edit replaces it: the chips decide again.
  await request(app).delete(`/api/contests/${race.id}/reads/${first.id}?replace_correction=1`).set(auth(admin));
  const r = await row('705');
  assert.ok(!r.corrected);
  assert.equal(r.elapsed, '22:00.0');
});

test('"remove this correction" drops one racer\'s correction only', async () => {
  await correctAll();
  const res = await request(app).delete(`/api/contests/${race.id}/results-corrections/706`).set(auth(admin));
  assert.equal(res.status, 200);
  assert.equal((await row('706')).elapsed, '23:00.0');
  assert.equal((await row('705')).elapsed, '31:00.0', 'the rest of the sheet stays');
  assert.equal((await request(app).delete(`/api/contests/${race.id}/results-corrections/706`).set(auth(admin))).status, 404);
  assert.equal((await request(app).delete(`/api/contests/${race.id}/results-corrections/705`)).status, 401);
});
