'use strict';

// A file that has no column for something says nothing about it: merging it
// over the start list keeps what was there. A sheet of bibs and times used to
// blank everyone's distance, category and team, and to give a racer with a real
// chip a second, made-up one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-impcol-'));
process.env.DISABLE_RATE_LIMIT = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');
const { computeRaceResults } = require('../server/race-results');

seedAdmin();
const pad = (s) => String(s).padStart(24, '0');
let auth, race;

const send = (route, lines, fields = {}) => {
  const r = request(app).post(`/api/contests/${race.id}/${route}`).set(auth);
  for (const [k, v] of Object.entries(fields)) r.field(k, v);
  return r.attach('file', Buffer.from(lines.join('\n')), 'file.csv');
};
const list = () => db.prepare(`SELECT a.*, w.name AS wave FROM tag_assignments a LEFT JOIN waves w ON w.id = a.wave_id
  WHERE a.contest_id = ? ORDER BY a.bib, a.epc`).all(race.id);
const row = (bib) => list().filter((r) => r.bib === bib).map((r) => [r.participant, r.distance, r.category, r.team, r.gender, r.wave, r.epc.replace(/^0+/, '')].join('|'));
const LIST = [
  'bib,name,distance,category,team,gender,wave,chip id,chip id2,email',
  `1,Alpha,5K,M40,Team A,Male,wave1,${pad(7001)},${pad(7101)},a@example.com`,
  `2,Bravo,10K,F,Team B,Female,wave2,${pad(7002)},,`,
  `3,Charlie,5K,M40,Team A,Male,wave1,${pad(7003)},,`,
];

test.beforeEach(async () => {
  const login = (await request(app).post('/api/auth/login').send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  auth = { Authorization: `Bearer ${login.token}` };
  race = (await request(app).post('/api/contests').set(auth).send({ kind: 'race', title: 'R', sport: 'Running',
    start_at: '2026-11-13T07:00:00.000Z', end_at: '2026-11-13T12:00:00.000Z' })).body;
  assert.equal((await send('startlist-file', LIST)).body.imported, 3);
});

test('results of bib and time only: the start list stays whole, the times count', async () => {
  const before = JSON.stringify(list().map(({ racer_status, ...r }) => r));
  const r = await send('results-file', ['bib,time,status', '1,19:14,', '2,,DNF']);
  assert.deepEqual([r.body.finishers, r.body.statuses, r.body.errors], [1, 1, []]);
  assert.equal(JSON.stringify(list().map(({ racer_status, ...x }) => x)), before);
  const by = Object.fromEntries(computeRaceResults(db.prepare('SELECT * FROM contests WHERE id = ?').get(race.id)).map((x) => [x.bib, x]));
  assert.deepEqual([by['1'].elapsed_ms, by['1'].distance, by['1'].category], [1154_000, '5K', 'M40']);
  assert.deepEqual([by['2'].status, by['2'].distance, by['3'].status], ['DNF', '10K', 'DNS']);
});

test('a column that is there is taken, an empty cell in it included', async () => {
  await send('results-file', ['bib,name,distance,team,time', '1,Alpha,8K,,19:14']);
  assert.deepEqual(row('1'), ['Alpha|8K|M40||Male|wave1|7001', 'Alpha|8K|M40||Male|wave1|7101']); // both chips
});

test('a start list merged without some columns keeps them, and adds the new', async () => {
  await send('startlist-file', ['bib,name,team', '3,Charles,Team C', '4,Delta,Team C']);
  assert.deepEqual(row('3'), ['Charles|5K|M40|Team C|Male|wave1|7003']);
  assert.deepEqual(row('4'), ['Delta|||Team C|||AA0004']);
  assert.equal(list().length, 5);
});

test('a new chip for a known bib keeps the rest too', async () => {
  await send('startlist-file', ['bib,name,chip id', `2,Bravo,${pad(8002)}`]);
  assert.ok(row('2').includes('Bravo|10K|F|Team B|Female|wave2|8002'));
});

test('someone new in the results, with no wave: the shared one', async () => {
  await send('results-file', ['bib,name,time', '1,Alpha,19:14', '9,New,20:00']);
  assert.deepEqual(row('9'), ['New|||||Results|AA0009']);
  assert.match(row('1')[0], /\|wave1\|/);
});

test('"replace" is still exactly the file', async () => {
  await send('startlist-file', ['bib,name', '1,Alpha'], { replace: 'true' });
  assert.deepEqual(list().map((r) => [r.bib, r.distance, r.team]), [['1', '', '']]);
});
