'use strict';

// Importing a start list over an existing one: the organizer is shown what
// "replace" and "add and update" would each do before choosing. The preview is
// the import itself, rolled back.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-imppre-'));
process.env.DISABLE_RATE_LIMIT = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');

seedAdmin();

const pad = (s) => String(s).padStart(24, '0');
let auth, race;

const send = (csv, fields = {}) => {
  const r = request(app).post(`/api/contests/${race.id}/startlist-file`).set(auth);
  for (const [k, v] of Object.entries(fields)) r.field(k, v);
  return r.attach('file', Buffer.from(csv), 'list.csv');
};
const dump = () => JSON.stringify([
  db.prepare('SELECT * FROM tag_assignments WHERE contest_id = ? ORDER BY epc').all(race.id),
  db.prepare('SELECT * FROM waves WHERE contest_id = ? ORDER BY id').all(race.id),
]);

const FILE = [
  'bib,name,wave,chip id,chip id2',
  `10,Avi,wave1,${pad(7750)},`,            // unchanged
  `11,Yariv,wave1,${pad(9999)},${pad(7752)}`, // one of two chips changed
  `20,New One,wave2,${pad(7800)},`,        // new, in a wave that does not exist yet
  '30,,wave1,,',                           // no name: not importable
].join('\n');

test('setup: a race with four racers, one marked DNS', async () => {
  const login = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  auth = { Authorization: `Bearer ${login.token}` };
  const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  race = (await request(app).post('/api/contests').set(auth)
    .send({ kind: 'race', title: 'Roster', sport: 'MTB', start_at: at(24), end_at: at(26) })).body;
  const r = await request(app).post(`/api/contests/${race.id}/tags/bulk`).set(auth).send({ racers: [
    { bib: '10', participant: 'Avi', wave: 'wave1', epc: pad(7750) },
    { bib: '11', participant: 'Yariv', wave: 'wave1', epc: pad(2654), epc2: pad(7752) },
    { bib: '12', participant: 'Gone A', wave: 'wave1', epc: pad(7753) },
    { bib: '13', participant: 'Gone B', wave: 'wave1', epc: pad(7754) },
  ] });
  assert.equal(r.body.imported, 4);
  db.prepare("UPDATE tag_assignments SET racer_status = 'DNS' WHERE contest_id = ? AND bib = '10'").run(race.id);
});

test('the preview says what each way would do, and changes nothing', async () => {
  const before = dump();
  const audits = db.prepare('SELECT COUNT(*) n FROM audit_log').get().n;
  const p = (await send(FILE, { preview: 'true' })).body;
  assert.equal(p.existing, 4, 'two chips are one racer');
  assert.equal(p.file, 3);
  assert.equal(p.added, 1);
  assert.equal(p.skipped, 1);
  assert.deepEqual(p.missing, [{ bib: '12', participant: 'Gone A' }, { bib: '13', participant: 'Gone B' }]);
  assert.equal(p.merged_total, 5);
  assert.equal(p.statuses, 1);
  assert.deepEqual(p.old_chip_kept, [{ bib: '11', participant: 'Yariv' }]);
  assert.equal(dump(), before, 'neither racers nor waves were touched');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM audit_log').get().n, audits, 'nor logged');
});

test('each import then does what its preview said', async () => {
  const roster = async () => (await request(app).get(`/api/contests/${race.id}/tags`).set(auth)).body.tags;
  assert.equal((await send(FILE)).body.replaced, false);
  let list = await roster();
  assert.deepEqual(list.map((r) => r.bib), ['10', '11', '12', '13', '20']);
  assert.equal(list.find((r) => r.bib === '11').epcs.length, 3, 'the old chip stayed on');

  assert.equal((await send(FILE, { replace: 'true' })).body.replaced, true);
  list = await roster();
  assert.deepEqual(list.map((r) => r.bib), ['10', '11', '20']);
  assert.deepEqual(list.find((r) => r.bib === '11').epcs.sort(), [pad(7752), pad(9999)]);
  assert.equal(list[0].racer_status, '');
});

test('a file with no racers is refused, and only the organizer may preview', async () => {
  assert.equal((await send('bib,name\n', { preview: 'true' })).status, 400);
  const r = await request(app).post(`/api/contests/${race.id}/startlist-file`).field('preview', 'true')
    .attach('file', Buffer.from(FILE), 'list.csv');
  assert.equal(r.status, 401);
});
