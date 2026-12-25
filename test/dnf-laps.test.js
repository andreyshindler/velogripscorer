'use strict';

// A DNF in a race over laps keeps the laps they completed: "finished one lap
// and quit" reads 1/3, lap 1's time, DNF on lap 2. RaceConsoleTest has the
// tablet's side of the same rule.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-dnf-'));

const request = require('supertest');
const { app } = require('../server/index');
const { db } = require('../server/db');
const { signToken } = require('../server/auth');
const { computeRaceResults } = require('../server/race-results');
const { scoreRace, normalizeSettings } = require('../server/league-scoring');

const gun = Date.now() - 7_200_000;
const at = (s) => new Date(gun + s * 1000).toISOString();
const owner = db.prepare(`INSERT INTO users (email, password_hash, name, role) VALUES ('dnf-laps@test.local','x','Org','admin')`).run().lastInsertRowid;

// [bib, declared status, crossings in seconds]. 3 laps; 1 wins at 2100.
const RIDERS = [
  ['1', '', [700, 1400, 2100]],
  ['2', '', [800, 1600, 2400]],
  ['3', '', [1000, 2200]], // closed by the leader, one lap down
  ['42', 'DNF', [980, 2070]],
  ['44', 'DNF', [1050]],
  ['61', 'DNF', []],
  ['70', 'DNS', []],
  ['80', 'DNF', [600, 1200, 1800]], // ahead of the winner, then taken out
];
function race(sport = 'MTB — Cross-country (XCO)', recordLaps = 1) {
  const id = db.prepare(`INSERT INTO contests (organizer_id, title, description, category, tags, visibility,
      start_at, end_at, kind, sport, status, suppress_secs, min_lap_gap_secs, record_laps, race_laps, leader_ends_race)
    VALUES (?,'DNF laps','','other','[]','public',?,?,'race',?,'finished',10,30,?,3,1)`).run(owner, at(-60), at(7000), sport, recordLaps).lastInsertRowid;
  const reader = db.prepare('INSERT INTO readers (contest_id, name, token, location) VALUES (?,?,?,?)').run(id, 'App', `dnf_${id}`, '').lastInsertRowid;
  const wave = db.prepare('INSERT INTO waves (contest_id, name, started_at) VALUES (?,?,?)').run(id, 'w', at(0)).lastInsertRowid;
  for (const [bib, status, secs] of RIDERS) {
    db.prepare('INSERT INTO tag_assignments (contest_id, epc, bib, participant, wave_id, racer_status) VALUES (?,?,?,?,?,?)')
      .run(id, `E${bib}`, bib, `Rider ${bib}`, wave, status);
    for (const s of secs) db.prepare('INSERT INTO tag_reads (reader_id, contest_id, epc, read_at) VALUES (?,?,?,?)').run(reader, id, `E${bib}`, at(s));
  }
  return db.prepare('SELECT * FROM contests WHERE id = ?').get(id);
}
const byBib = (rows) => Object.fromEntries(rows.map((r) => [r.bib, r]));

test('a DNF keeps the laps they completed, without a place or a time', () => {
  const rows = computeRaceResults(race());
  const by = byBib(rows);
  assert.deepEqual([by['42'].status, by['42'].laps, by['42'].dnf_of], ['DNF', 2, 3]);
  assert.deepEqual(by['44'].lap_ms, [1050_000]);
  assert.deepEqual([by['61'].status, by['61'].laps, by['61'].dnf_of], ['DNF', 0, 3]);
  assert.equal(by['70'].status, 'DNS');
  for (const b of ['42', '44', '61']) assert.ok(!by[b].rank && !by[b].elapsed && !by[b].laps_down, b);
  assert.deepEqual(rows.filter((r) => r.status === 'DNF').map((r) => r.bib), ['80', '42', '44', '61'], 'whoever got further first');
  // 80 was in first and declared out: the race still ends with the winner.
  assert.deepEqual(['1', '2', '3'].map((b) => [by[b].rank, by[b].laps]), [[1, 3], [2, 3], [3, 2]]);
});

test('a run, and a race that records no laps, keep a DNF as only a DNF', () => {
  for (const c of [race('Running'), race('MTB — Cross-country (XCO)', 0)]) {
    const r = byBib(computeRaceResults(c))['44'];
    assert.deepEqual([r.status, r.laps, r.lap_ms, r.dnf_of], ['DNF', 0, undefined, undefined]);
  }
});

test('a DNF or a time from the corrected sheet follows the same rule', () => {
  const c = race();
  const put = db.prepare('INSERT INTO result_overrides (contest_id, bib, status, elapsed_ms) VALUES (?,?,?,?)');
  put.run(c.id, '3', 'DNF', null);
  put.run(c.id, '42', '', 2500_000);
  put.run(c.id, '44', 'DNS', null);
  const by = byBib(computeRaceResults(c));
  assert.deepEqual([by['3'].status, by['3'].laps, by['3'].dnf_of, by['3'].elapsed], ['DNF', 2, 3, undefined]);
  assert.deepEqual([by['42'].status, by['42'].dnf_of], ['finished', undefined]);
  assert.deepEqual([by['44'].status, by['44'].laps, by['44'].lap_ms, by['44'].dnf_of], ['DNS', 0, undefined, undefined]);
});

test('the results CSV puts DNF on the lap they quit', async () => {
  const csv = (await request(app).get(`/api/contests/${race().id}/race-results?format=csv`)
    .set('Authorization', `Bearer ${signToken({ id: owner, role: 'admin' })}`)).text;
  const line = (b) => csv.split(/\r?\n/).find((l) => l.startsWith(`,${b},`));
  assert.match(line('42'), /,16:20\.0,18:10\.0,DNF,/);
  assert.match(line('44'), /,17:30\.0,DNF,,/);
  assert.match(line('61'), /,DNF,.*,DNF,,,/);
});

test('in a league that scores DNFs, the one who got further is placed first', () => {
  const { riders } = scoreRace(computeRaceResults(race()), normalizeSettings({ dnf_scores: true }));
  assert.deepEqual(riders.map((r) => r.bib), ['1', '2', '3', '80', '42', '44', '61']);
  const off = scoreRace(computeRaceResults(race()), normalizeSettings({}));
  assert.deepEqual(off.riders.map((r) => r.bib), ['1', '2', '3']);
});
