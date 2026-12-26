'use strict';

// "My number": GET /leagues/:id/riders/:bib — a rider's own page and race
// report. Same numbers as the standings (it is computed with them), the
// riders either side, the team, and per race the time, places, laps, pace and
// the riders just ahead and behind. A private race stays shut to the public.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-me-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
let admin, league, r1, r2, r3;

const rider = (bib, who = admin) => {
  const req = request(app).get(`/api/leagues/${league.id}/riders/${bib}`);
  return who ? req.set(auth(who)) : req;
};

test('setup: a league of three rounds, two run, the third ahead', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  league = (await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'Run league', season: '2027', preset: 'running' })).body.league;
  const day = 24 * 3600e3;
  const g1 = Date.now() - 40 * day, g2 = Date.now() - 5 * day;
  const mk = async (title, gun) => (await request(app).post('/api/contests').set(auth(admin))
    .send({ kind: 'race', title, sport: 'Running', start_at: new Date(gun).toISOString(), end_at: new Date(gun + 3 * 3600e3).toISOString() })).body;
  r1 = await mk('Round 1', g1); r2 = await mk('Round 2', g2); r3 = await mk('Round 3', Date.now() + 20 * day);
  const field = [
    { bib: '156', participant: 'Asher', team: 'Maccabi', epc: pad('7728') },
    { bib: '150', participant: 'Naftali', team: 'Kamag', epc: pad('7722') },
    { bib: '154', participant: 'Asaf', team: 'Soroka', epc: pad('7726') },
    { bib: '151', participant: 'Michael', team: 'Kamag', epc: pad('7723') },
  ].map((r) => ({ ...r, distance: '5K', category: 'M45-49', gender: 'Male', wave: 'wave1' }));
  for (const [c, gun, finish] of [
    [r1, g1, { 156: [11, 22.13], 154: [11.3, 22.7], 150: [11.4, 22.72] }],
    [r2, g2, { 151: [10.4, 20.91], 156: [11.03, 21.86], 150: [11.2, 22.5], 154: [12, 24] }],
  ]) {
    await request(app).post(`/api/contests/${c.id}/tags/bulk`).set(auth(admin)).send({ racers: field });
    await request(app).patch(`/api/contests/${c.id}/lap-targets`).set(auth(admin)).send({ lap_targets: { '5K': 2 } });
    const { waves } = (await request(app).get(`/api/contests/${c.id}/waves`).set(auth(admin))).body;
    await request(app).post(`/api/contests/${c.id}/waves/${waves[0].id}/start`).set(auth(admin)).send({ at: new Date(gun).toISOString() });
    const reader = (await request(app).post(`/api/contests/${c.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
    const reads = [];
    for (const [bib, mins] of Object.entries(finish)) {
      const epc = field.find((x) => x.bib === bib).epc;
      for (const m of mins) reads.push({ epc, read_at: new Date(gun + m * 60e3).toISOString() });
    }
    await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token).send({ reads });
    await request(app).patch(`/api/contests/${c.id}/status`).set(auth(admin)).send({ status: 'finished' });
  }
  await request(app).post(`/api/contests/${r3.id}/tags/bulk`).set(auth(admin)).send({ racers: field });
  for (const c of [r1, r2, r3]) await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin)).send({ contest_id: c.id });
});

test('the page: who, where they stand, the riders either side, the team', async () => {
  const res = await rider('156', null);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body;
  assert.deepEqual(d.rider, { bib: '156', name: 'Asher', team: 'Maccabi', distance: '5K', gender: 'Male', category: 'M45-49' });
  // 1st (20) + 2nd (18) = 38; Asaf 18 + 14 = 32 and Naftali 16 + 16 = 32 (Asaf
  // has the better single result); Michael 20 from round 2 only — round 1
  // never saw him, which is not a DNF that scores.
  assert.equal(d.standing.place, 1);
  assert.equal(d.standing.total, 38);
  assert.equal(d.standing.of, 4);
  assert.equal(d.standing.ahead, null);
  assert.equal(d.standing.behind.bib, '154');
  assert.equal(d.standing.behind.total, 32);
  assert.equal(d.team.name, 'Maccabi');
  assert.equal(d.team.mine, 18, '10 + 8 team points');
  assert.deepEqual(d.races.map((r) => [r.title, !!r.entered]), [['Round 1', true], ['Round 2', true], ['Round 3', true]]);
  assert.equal(d.races[2].result.status, 'not_started');
});

test('the report: time, places, laps, pace, the riders just ahead and behind', async () => {
  const d = (await rider('156', null)).body;
  const r = d.races[1].result;
  assert.equal(r.status, 'finished');
  assert.equal(r.elapsed, '21:51.6');
  assert.equal(r.category_place, 2);
  assert.equal(r.category_count, 4);
  assert.equal(r.distance_place, 2);
  assert.equal(r.points, 18);
  assert.equal(r.team_points, 8);
  assert.equal(r.counted, true);
  assert.deepEqual(r.lap_times_ms, [661800, 649800], 'lap 2 faster than lap 1');
  assert.equal(r.pace_ms_per_km, Math.round(1311600 / 5));
  assert.equal(r.ahead.bib, '151');
  assert.equal(r.ahead.gap_ms, 57000);
  assert.equal(r.behind.bib, '150');
  assert.equal(r.behind.gap_ms, 38400);
  assert.ok(d.races.every((x) => x.sport), 'each race says its sport: the page is coloured by it');
});

test('a private round shows as under review to the public, nothing from it', async () => {
  await request(app).patch(`/api/contests/${r2.id}`).set(auth(admin)).send({ visibility: 'private' });
  const pub = (await rider('156', null)).body;
  assert.equal(pub.races[1].hidden, true);
  assert.equal(pub.races[1].result, undefined);
  assert.equal(pub.standing.total, 20, 'only round 1 counts for the public');
  const own = (await rider('156')).body;
  assert.equal(own.standing.total, 38, 'the organizer still sees everything');
  await request(app).patch(`/api/contests/${r2.id}`).set(auth(admin)).send({ visibility: 'public' });
});

test('an unknown number or league is a 404', async () => {
  assert.equal((await rider('999', null)).status, 404);
  assert.equal((await request(app).get('/api/leagues/9999/riders/156')).status, 404);
});

test('podium chances and the league move ride along with the page', async () => {
  const d = (await rider('156')).body;
  assert.equal(d.odds.place, d.standing.place);
  assert.equal(d.odds.remaining, 1, 'round 3 is still ahead');
  assert.ok(['open', 'clinched', 'out'].includes(d.odds.verdict));
  assert.equal(d.odds.scenarios.length, 5);
  const moves = d.races.filter((r) => r.result && r.result.league_after).map((r) => r.result.league_after);
  assert.equal(moves.length, 2, 'one move per round run');
  assert.equal(moves[1].total, d.standing.total);
  assert.equal(moves[1].prev_total, moves[0].total);
  // The public doesn't see a private round: no move for it, and it counts as a race left.
  await request(app).patch(`/api/contests/${r2.id}`).set(auth(admin)).send({ visibility: 'private' });
  const pub = (await rider('156', null)).body;
  assert.equal(pub.odds.remaining, 2);
  assert.equal(pub.races[1].result, undefined);
  await request(app).patch(`/api/contests/${r2.id}`).set(auth(admin)).send({ visibility: 'public' });
});

test('the overall podium per race: three deep in a running league', async () => {
  const d = (await rider('156')).body;
  const fin = d.races.filter((r) => r.result && r.result.status === 'finished');
  assert.ok(fin.length);
  for (const r of fin) assert.equal(r.result.overall_podium, 3);
});
