'use strict';

// Corrected results: download "results for correction", change the Final
// result column, upload it back — matched by bib, kept apart from the reads,
// and cleared to give the chip results back.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-corr-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { parseXlsxSheets, writeXlsx } = require('../server/xlsx');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
const binary = (res, cb) => { const c = []; res.on('data', (d) => c.push(Buffer.from(d))); res.on('end', () => cb(null, Buffer.concat(c))); };
let admin, race, gun;

const results = async () => (await request(app).get(`/api/contests/${race.id}/race-results`).set(auth(admin))).body.results;
const row = async (bib) => (await results()).find((r) => r.bib === bib);
const upload = (buf, name) => request(app).post(`/api/contests/${race.id}/results-corrections`).set(auth(admin)).attach('file', buf, name);

test('setup: a 10K whose last two laps were never read', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  gun = Date.now() - 2 * 3600e3;
  race = (await request(app).post('/api/contests').set(auth(admin)).send({
    kind: 'race', title: 'Corrections race', sport: 'Running',
    start_at: new Date(gun).toISOString(), end_at: new Date(gun + 4 * 3600e3).toISOString(),
  })).body;
  await request(app).post(`/api/contests/${race.id}/tags/bulk`).set(auth(admin)).send({ racers: [
    { bib: '351', participant: 'Ten Fast', distance: '10K', wave: 'wave1', epc: pad('7614') },
    { bib: '359', participant: 'Ten Second', distance: '10K', wave: 'wave1', epc: pad('7622') },
    { bib: '400', participant: 'Ten Blank', distance: '10K', wave: 'wave1', epc: pad('7624') },
    { bib: '101', participant: 'Five Fast', distance: '5K', wave: 'wave1', epc: pad('7702') },
    { bib: '102', participant: 'Five Out', distance: '5K', wave: 'wave1', epc: pad('7703') },
  ] });
  await request(app).patch(`/api/contests/${race.id}/lap-targets`).set(auth(admin)).send({ lap_targets: { '5K': 2, '10K': 4 } });
  const { waves } = (await request(app).get(`/api/contests/${race.id}/waves`).set(auth(admin))).body;
  await request(app).post(`/api/contests/${race.id}/waves/${waves[0].id}/start`).set(auth(admin)).send({ at: new Date(gun).toISOString() });
  const reader = (await request(app).post(`/api/contests/${race.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  const at = (min) => new Date(gun + min * 60e3).toISOString();
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token).send({ reads: [
    { epc: pad('7614'), read_at: at(10) }, { epc: pad('7614'), read_at: at(20) },
    { epc: pad('7622'), read_at: at(10.2) }, { epc: pad('7622'), read_at: at(20.3) },
    { epc: pad('7624'), read_at: at(13) }, { epc: pad('7624'), read_at: at(26) },
    { epc: pad('7702'), read_at: at(10) }, { epc: pad('7702'), read_at: at(19.795) },
    { epc: pad('7703'), read_at: at(11) }, { epc: pad('7703'), read_at: at(22.6) },
  ] });
  assert.equal((await row('351')).elapsed, '20:00.0', 'the chips stop at lap 2');
});

test('the sheet for correction: one row per racer, chip time and a filled-in Final result', async () => {
  const res = await request(app).get(`/api/contests/${race.id}/results-correction.xlsx`).set(auth(admin)).buffer(true).parse(binary);
  assert.equal(res.status, 200);
  const rows = parseXlsxSheets(res.body)[0].rows;
  assert.deepEqual(rows[0].slice(0, 11), ['Bib', 'Chip ID', 'Name', 'Distance', 'Category', 'Team name', 'Gender', 'Wave', 'Laps', 'Chip time', 'Final result (תוצאה סופית)']);
  // a lap race (10K = 4 laps) adds the split columns at the end
  assert.deepEqual(rows[0].slice(11), ['מצטבר 1', 'מצטבר 2', 'מצטבר 3', 'מצטבר 4', 'הקפות משוערות']);
  const r351 = rows.find((r) => String(r[0]) === '351');
  assert.equal(String(r351[1]), '7614', 'the chip as written on the band');
  assert.equal(r351[3], '10K');
  assert.equal(r351[9], '20:00.0');
  assert.equal(r351[10], '20:00.0');
  assert.equal(rows.length, 6, 'header + five racers, once each');
  assert.equal((await request(app).get(`/api/contests/${race.id}/results-correction.xlsx`)).status, 401);
});

test('uploading the edited sheet corrects times and statuses, matched by bib', async () => {
  const sheet = writeXlsx([
    ['Bib', 'Chip ID', 'Name', 'Distance', 'Category', 'Team name', 'Gender', 'Wave', 'Laps', 'Chip time', 'Final result (תוצאה סופית)'],
    [351, 7614, 'Ten Fast', '10K', '', '', '', 'wave1', 2, '20:00.0', '40:17.2'],
    [359, 7622, 'Ten Second', '10K', '', '', '', 'wave1', 2, '20:18.0', '40:42.5'],
    [400, 7624, 'Ten Blank', '10K', '', '', '', 'wave1', 2, '26:00.0', ''],
    [101, 7702, 'Five Fast', '5K', '', '', '', 'wave1', 2, '19:47.7', '19:47.7'],
    [102, 7703, 'Five Out', '5K', '', '', '', 'wave1', 2, '22:36.0', 'DNF'],
    [999, '', 'Nobody', '5K', '', '', '', '', 0, '', '30:00'],
  ]);
  const r = await upload(sheet, 'fixed.xlsx');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.corrected, 2);
  assert.equal(r.body.statuses, 1);
  assert.equal(r.body.unchanged, 1, '101 already right');
  assert.deepEqual(r.body.empty, ['400']);
  assert.deepEqual(r.body.unknown, ['999']);

  const a = await row('351');
  assert.equal(a.status, 'finished');
  assert.equal(a.elapsed, '40:17.2');
  assert.equal(a.laps, 4, 'the full distance');
  assert.equal(a.corrected, true);
  assert.equal(a.chip_elapsed, '20:00.0');
  assert.deepEqual(a.lap_splits, ['10:00.0', '20:00.0', '40:17.2'], 'chip laps kept as splits');
  assert.equal((await row('102')).status, 'DNF');
  assert.equal((await row('400')).elapsed, '26:00.0', 'no final result: the chip time stays');
  // ranked on the corrected time, within the race
  const order = (await results()).filter((x) => x.distance === '10K' && x.status === 'finished').map((x) => x.bib);
  assert.deepEqual(order, ['400', '351', '359'], '26:00 (chips), 40:17.2, 40:42.5');
  assert.equal((await request(app).get(`/api/contests/${race.id}/results-corrections`).set(auth(admin))).body.count, 3);
});

test('a passings log with a "תוצאה סופית" column works too; a racer on two rows takes their own distance', async () => {
  const csv = [
    'Bib,Chip ID,Name,Tap,Time tap,Bib tap,Distance,Category,Team name,Gender,Reader,Antenna,Peak Signal,Time tap (time of day),תוצאה סופית',
    '351,7614,Ten Fast,Lap 1,10:00.0,,10K,,,,Timing app,2,-68,7:20:45,40:17.2',
    '359,7622,Ten Second,Lap 1,10:12.0,,10K,,,,Timing app,2,-72,7:20:53,40:42.5',
    '400,7624,Ten Blank,Lap 1,13:00.0,,10K,,,,Timing app,4,-69,7:23:54,',
    '101,7702,Five Fast,Finish,19:47.7,,5K,,,,Timing app,,,7:30:28,19:47.7',
    '359,7622,Ten Second,,19:59.1,,5K,,,,,,,,20:27.9',
    '102,7703,Five Out,Lap 1,11:00.0,,5K,,,,Timing app,3,-72,7:33:17,22:36.9',
    '102,7703,Five Out,Finish,22:36.0,,5K,,,,Timing app,3,-72,7:33:17,22:36.9',
  ].join('\n');
  const r = await upload(Buffer.from('\ufeff' + csv), 'taps-40.csv');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.conflicts.length, 1);
  assert.equal(r.body.conflicts[0].bib, '359');
  assert.equal(r.body.conflicts[0].chosen, '40:42.5');
  assert.match(r.body.conflicts[0].others[0], /20:27\.9 \(5K\)/);
  assert.equal((await row('359')).elapsed, '40:42.5');
  assert.equal((await row('102')).elapsed, '22:36.9', 'the same value on two rows is no conflict');
  // the upload replaced the previous one: 102 is no longer DNF
  assert.equal((await row('102')).status, 'finished');
});

test('Excel may hand a typed time back as a fraction of a day', async () => {
  const frac = (40 * 60 + 17.2) / 86400;
  const sheet = writeXlsx([['Bib', 'Final result'], [351, frac]]);
  const r = await upload(sheet, 'excel.xlsx');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await row('351')).elapsed, '40:17.2');
});

test('clearing the corrections brings the chip results back; strangers are refused', async () => {
  const other = (await request(app).post('/api/auth/register')
    .send({ email: 'corr-other@test.co', password: 'password123', name: 'Other' })).body;
  assert.equal((await request(app).delete(`/api/contests/${race.id}/results-corrections`).set(auth(other))).status, 403);
  assert.equal((await request(app).post(`/api/contests/${race.id}/results-corrections`).set(auth(other))
    .attach('file', Buffer.from('Bib,Final result\n351,1:00'), 'x.csv')).status, 403);
  const r = await request(app).delete(`/api/contests/${race.id}/results-corrections`).set(auth(admin));
  assert.equal(r.status, 200);
  const a = await row('351');
  assert.equal(a.elapsed, '20:00.0');
  assert.ok(!a.corrected);
  assert.equal((await upload(Buffer.from('Name,Time\nX,1:00'), 'bad.csv')).status, 400, 'no bib / final column');
});

test('lap splits ride along: cumulative columns, estimates marked, the last lap is the finish', async () => {
  const H = ['מקום', 'חזה', 'שם', 'מרחק', 'קטגוריה', 'קבוצה', 'מין', 'זמן סופי',
    'הקפה 1', 'הקפה 2', 'הקפה 3', 'הקפה 4', 'מצטבר 1', 'מצטבר 2', 'מצטבר 3', 'מצטבר 4', 'הקפות משוערות'];
  const sheet = writeXlsx([H,
    [1, 351, 'Ten Fast', '10K', '', '', '', '40:17.2', '10:00.0', '10:00.0', '10:08.6', '10:08.6', '10:00.0', '20:00.0', '30:08.6', '40:17.2', '3, 4'],
    [2, 359, 'Ten Second', '10K', '', '', '', '40:42.5', '', '', '', '', '10:12.0', '20:18.0', '50:00.0', '40:42.5', ''],
    [1, 101, 'Five Fast', '5K', '', '', '', '19:47.7', '10:00.0', '9:47.7', '', '', '10:00.0', '', '', '', '—'],
    [2, 102, 'Five Out', '5K', '', '', '', 'DNF', '', '', '', '', '', '', '', '', ''],
  ]);
  const r = await upload(sheet, 'laps.xlsx');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.with_laps, 2, '351 and 101');
  assert.match(r.body.errors.join(' '), /359: laps out of order/, 'a bad row loses its laps, keeps its final');

  const a = await row('351');
  assert.deepEqual(a.lap_splits, ['10:00.0', '20:00.0', '30:08.6', '40:17.2']);
  assert.equal(a.laps, 4);
  assert.deepEqual(a.lap_estimated, [3, 4]);
  const b = await row('101');
  assert.deepEqual(b.lap_splits, ['10:00.0', '19:47.7'], 'one split given + the finish');
  assert.ok(!b.lap_estimated);
  assert.equal((await row('359')).elapsed, '40:42.5');
  assert.equal((await row('102')).status, 'DNF');

  // the CSV marks the estimated laps
  const csv = (await request(app).get(`/api/contests/${race.id}/race-results?format=csv`).set(auth(admin))).text;
  const line351 = csv.split('\n').find((l) => l.includes(',351,'));
  assert.match(line351, /10:00\.0,10:00\.0,≈10:08\.6,≈10:08\.6/);

  // downloaded again, the splits come back with it
  const res = await request(app).get(`/api/contests/${race.id}/results-correction.xlsx`).set(auth(admin)).buffer(true).parse(binary);
  const rows = parseXlsxSheets(res.body)[0].rows;
  const back = rows.find((x) => String(x[0]) === '351');
  assert.deepEqual(back.slice(11), ['10:00.0', '20:00.0', '30:08.6', '40:17.2', '3, 4']);
});

test('per-lap durations work as well as cumulative splits', async () => {
  const sheet = writeXlsx([['Bib', 'Final result', 'Lap 1', 'Lap 2', 'Lap 3', 'Lap 4'],
    [351, '40:17.2', '10:01.3', '10:08.5', '10:03.7', '10:03.7']]);
  const r = await upload(sheet, 'dur.xlsx');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await row('351')).lap_splits, ['10:01.3', '20:09.8', '30:13.5', '40:17.2']);
  await request(app).delete(`/api/contests/${race.id}/results-corrections`).set(auth(admin));
});

test('a DNF closes its own sections of the results CSV, status in the Time column', async () => {
  await upload(writeXlsx([['Bib', 'Final result'], [102, 'DNF'], [351, '40:17.2']]), 'dnf.xlsx');
  const csv = (await request(app).get(`/api/contests/${race.id}/race-results?format=csv`).set(auth(admin))).text;
  const sections = csv.replace(/^\ufeff/, "").split(/\n(?=,,)/);
  const five = sections.find((x) => x.startsWith(',,5K - Overall'));
  assert.ok(five, '5K overall section');
  const lines = five.trim().split('\n');
  const dnf = lines.find((l) => l.includes(',102,'));
  assert.ok(dnf, '102 is in the 5K section');
  assert.match(dnf, /^,102,Five Out,.*,DNF,/);
  assert.equal(lines[lines.length - 1], dnf, 'after the finishers');
  const ten = sections.find((x) => x.startsWith(',,10K - Overall'));
  assert.ok(!ten.includes(',102,'), 'not in another distance');
  await request(app).delete(`/api/contests/${race.id}/results-corrections`).set(auth(admin));
});
