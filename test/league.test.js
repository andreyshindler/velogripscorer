'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-league-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1'; // tests use self-service accounts; approval flow covered in approval.test.js
process.env.ADMIN_EMAIL = 'league-admin@test.local';
process.env.ADMIN_PASSWORD = 'admin-secret-1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { DEFAULT_SETTINGS, normalizeSettings, scoreRace, computeLeagueStandings, presetSettings } = require('../server/league-scoring');

seedAdmin();

const past = new Date(Date.now() - 3600_000).toISOString();
const future = new Date(Date.now() + 86400_000).toISOString();
const auth = (s) => ({ Authorization: `Bearer ${s.token}` });

let admin, user, league;
const races = []; // {contest, reader, wave, gun}

// ---- pure scoring unit tests ----

test('normalizeSettings merges over defaults and validates', () => {
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings('{"individual_best_n": 3}').individual_best_n, 3);
  assert.equal(normalizeSettings({ individual_best_n: 3 }).team_best_n, DEFAULT_SETTINGS.team_best_n);
  // unknown keys are dropped
  assert.equal('bogus' in normalizeSettings({ bogus: 1 }), false);
  assert.throws(() => normalizeSettings({ individual_points: 'nope' }));
  assert.throws(() => normalizeSettings({ individual_points: [] }));
  assert.throws(() => normalizeSettings({ individual_points: [10, -1] }));
  assert.throws(() => normalizeSettings({ team_best_n: 0 }));
  assert.throws(() => normalizeSettings({ team_top_runners: 1.5 }));
  assert.throws(() => normalizeSettings('not json {'));
});

test('scoreRace: points by category place, non-finishers score 0, ties share', () => {
  const fin = (bib, elapsed, over = {}) => ({
    bib, participant: `R${bib}`, status: 'finished', laps: 1, elapsed_ms: elapsed,
    distance: '5k', gender: 'M', category: 'A', team: 'T1', ...over,
  });
  const results = [
    fin('1', 1000), fin('2', 2000), fin('3', 2000),          // tie for 2nd
    fin('4', 4000),
    fin('9', 1500, { category: 'B' }),                        // other category: own winner
    { bib: '5', participant: 'DNF guy', status: 'DNF', laps: 0, distance: '5k', gender: 'M', category: 'A', team: 'T1' },
  ];
  const { riders } = scoreRace(results, DEFAULT_SETTINGS);
  const byBib = Object.fromEntries(riders.map((r) => [r.bib, r]));
  assert.equal(byBib['1'].points, 20);
  assert.equal(byBib['2'].points, 18, 'tied riders share the place');
  assert.equal(byBib['3'].points, 18);
  assert.equal(byBib['2'].place, 2);
  assert.equal(byBib['3'].place, 2);
  assert.equal(byBib['4'].place, 4, 'competition ranking skips after a tie');
  assert.equal(byBib['4'].points, 14);
  assert.equal(byBib['9'].points, 20, 'each category has its own winner');
  assert.equal(byBib['5'], undefined, 'non-finishers earn nothing');
});

test('scoreRace: team sums its best N runners only', () => {
  const fin = (bib, team, elapsed) => ({
    bib, participant: `R${bib}`, status: 'finished', laps: 1, elapsed_ms: elapsed,
    distance: '5k', gender: 'M', category: 'A', team,
  });
  // 6 Aces finish 1..6, 2 Solos finish 7..8
  const results = [
    fin('1', 'Aces', 100), fin('2', 'Aces', 200), fin('3', 'Aces', 300),
    fin('4', 'Aces', 400), fin('5', 'Aces', 500), fin('6', 'Aces', 600),
    fin('7', 'Solo', 700), fin('8', 'Solo', 800),
  ];
  const { teams } = scoreRace(results, DEFAULT_SETTINGS);
  const byTeam = Object.fromEntries(teams.map((t) => [t.team, t]));
  // Aces places 1-5 -> 10+8+6+4+2 = 30; the 6th rider (1 pt) is NOT counted
  assert.equal(byTeam['Aces'].points, 30);
  assert.equal(byTeam['Aces'].counted.length, 5);
  // Solo places 6,7 -> 1+1 = 2 (fewer than 5 runners: sum what exists)
  assert.equal(byTeam['Solo'].points, 2);
});

test('scoreRace: overall mode exposes each rider\'s overall place and every team member, best first', () => {
  // the team-points PDF prints these: place among all finishers -> 100, 99, …
  const fin = (bib, team, elapsed, category) => ({
    bib, participant: `R${bib}`, status: 'finished', laps: 1, elapsed_ms: elapsed, elapsed: `0:0${bib}`,
    distance: '5k', gender: 'M', category, team,
  });
  const results = [
    fin('1', 'Aces', 100, 'A'), fin('2', 'Solo', 200, 'B'), fin('3', 'Aces', 300, 'B'),
    fin('4', 'Aces', 400, 'A'), fin('5', 'Aces', 500, 'A'),
  ];
  const s = presetSettings('mtb'); // overall 100, 99, …; best 3 count
  const { riders, teams } = scoreRace(results, s);
  const byBib = Object.fromEntries(riders.map((r) => [r.bib, r]));
  assert.deepEqual(['1', '2', '3', '4', '5'].map((b) => byBib[b].overall_place), [1, 2, 3, 4, 5]);
  assert.deepEqual(['1', '2', '3', '4', '5'].map((b) => byBib[b].team_points), [100, 99, 98, 97, 96]);
  assert.equal(byBib['3'].elapsed, '0:03');
  const aces = teams.find((t) => t.team === 'Aces');
  assert.deepEqual(aces.members.map((m) => m.bib), ['1', '3', '4', '5'], 'all members, best first');
  assert.equal(aces.points, 100 + 98 + 97, 'the first three members make the score');
  assert.equal(aces.counted.length, 3);
  // category mode has no overall place
  assert.equal(scoreRace(results, DEFAULT_SETTINGS).riders[0].overall_place, null);
});

test('scoreRace: a partial-lap finisher still counts, ranked below full-lap finishers', () => {
  // MTB lap race: rider B did 3 of 4 laps and was finalised (status finished).
  // Even with a faster elapsed time, fewer laps must rank below the 4-lap rider,
  // but B still scores — it is not dropped for finishing short.
  const row = (bib, laps, elapsed) => ({
    bib, participant: `R${bib}`, status: 'finished', laps, elapsed_ms: elapsed,
    distance: '5k', gender: 'M', category: 'A', team: 'T1',
  });
  const results = [row('A', 4, 5000), row('B', 3, 4000)]; // B faster but a lap short
  const { riders } = scoreRace(results, DEFAULT_SETTINGS);
  const byBib = Object.fromEntries(riders.map((r) => [r.bib, r]));
  assert.ok(byBib['B'], 'the 3-lap finisher is counted, not dropped');
  assert.equal(byBib['A'].place, 1, 'more laps wins even with a slower time');
  assert.equal(byBib['B'].place, 2, 'the partial-lap rider ranks just below');
  assert.equal(byBib['A'].points, 20);
  assert.equal(byBib['B'].points, 18, 'the partial-lap rider still earns points');
});

test('normalizeSettings: MTB team_scoring_mode + team_overall_start', () => {
  const s = normalizeSettings({ team_scoring_mode: 'overall', team_overall_start: 100 });
  assert.equal(s.team_scoring_mode, 'overall');
  assert.equal(s.team_overall_start, 100);
  assert.equal(normalizeSettings({}).team_scoring_mode, 'category', 'default stays category');
  assert.throws(() => normalizeSettings({ team_scoring_mode: 'bogus' }));
  assert.throws(() => normalizeSettings({ team_overall_start: 0 }));
  assert.throws(() => normalizeSettings({ team_overall_start: 1.5 }));
});

test('presetSettings: mtb preset shape', () => {
  const m = presetSettings('mtb');
  assert.deepEqual(m.individual_points, [26, 24, 22, 20, 18, 16, 14, 12, 10, 8, 6, 4, 2]);
  assert.equal(m.individual_other_points, 0);
  assert.equal(m.individual_best_n, 5);
  assert.equal(m.team_scoring_mode, 'overall');
  assert.equal(m.team_overall_start, 100);
  assert.equal(m.team_top_runners, 3);
  assert.equal(m.team_best_n, 5);
  assert.throws(() => presetSettings('nope'));
  // running preset: the defaults, with DNFs scoring as on the organizer's sheets
  assert.deepEqual(presetSettings('running'), { ...DEFAULT_SETTINGS, dnf_scores: true });
});

test('scoreRace: MTB overall team points (100,99,…), best 3, individual per category', () => {
  const s = normalizeSettings(presetSettings('mtb'));
  const fin = (bib, team, cat, elapsed) => ({
    bib, participant: `R${bib}`, status: 'finished', laps: 1, elapsed_ms: elapsed,
    distance: '', gender: 'M', category: cat, team,
  });
  // overall order 1..6 across two categories and two teams
  const results = [
    fin('1', 'Alpha', 'Elite', 1000), // overall 1 -> team 100 ; Elite 1st -> ind 26
    fin('2', 'Beta', 'Elite', 1100),  // overall 2 -> team 99  ; Elite 2nd -> ind 24
    fin('3', 'Alpha', 'Elite', 1200), // overall 3 -> team 98  ; Elite 3rd -> ind 22
    fin('4', 'Beta', 'Sport', 1300),  // overall 4 -> team 97  ; Sport 1st -> ind 26
    fin('5', 'Alpha', 'Sport', 1400), // overall 5 -> team 96  ; Sport 2nd -> ind 24
    fin('6', 'Beta', 'Sport', 1500),  // overall 6 -> team 95  ; Sport 3rd -> ind 22
  ];
  const { riders, teams } = scoreRace(results, s);
  const byBib = Object.fromEntries(riders.map((r) => [r.bib, r]));
  // team points come from OVERALL place
  assert.equal(byBib['1'].team_points, 100);
  assert.equal(byBib['6'].team_points, 95);
  // individual points come from CATEGORY place (both category winners get 26)
  assert.equal(byBib['1'].points, 26);
  assert.equal(byBib['4'].points, 26, 'Sport winner also gets 26');
  assert.equal(byBib['2'].points, 24);
  assert.equal(byBib['3'].points, 22);
  // team race score = sum of best 3 overall-placed finishers
  const byTeam = Object.fromEntries(teams.map((t) => [t.team, t]));
  assert.equal(byTeam['Alpha'].points, 100 + 98 + 96); // 294
  assert.equal(byTeam['Beta'].points, 99 + 97 + 95);   // 291 (matches the user's example)
  assert.equal(byTeam['Alpha'].counted.length, 3);
});

test('scoreRace: MTB overall points floor at team_other_points past the start', () => {
  const s = normalizeSettings(presetSettings('mtb')); // start 100, floor 1
  const many = Array.from({ length: 102 }, (_, i) => ({
    bib: String(i + 1), participant: 'r', status: 'finished', laps: 1, elapsed_ms: 1000 + i,
    distance: '', gender: 'M', category: 'Elite', team: 'T', // one team so all are members
  }));
  const { riders } = scoreRace(many, s);
  const byPlace = Object.fromEntries(riders.map((r) => [r.place, r]));
  assert.equal(byPlace[1].team_points, 100);
  assert.equal(byPlace[100].team_points, 1);
  assert.equal(byPlace[101].team_points, 1, 'floored at team_other_points');
  assert.equal(byPlace[102].team_points, 1);
});

test('team ties: more 10s, then more 8s…, then the fastest runner — never a shared place', () => {
  const fin = (bib, team, category, secs) => ({
    bib, participant: `R${bib}`, status: 'finished', laps: 1, elapsed_ms: secs * 1000,
    distance: '5K', gender: 'M', category, team,
  });
  // Both teams on 20: "Tens" = 10 + 10, "Aleph" = 8 + 6 + 6. Alphabetically
  // Aleph would come first; the tie-break puts the team with the 10s ahead.
  const results = [
    fin('1', 'Tens', 'A', 100), fin('2', 'Aleph', 'A', 110), fin('3', 'Aleph', 'A', 120),
    fin('4', 'Tens', 'B', 100), fin('5', 'Other', 'B', 105), fin('6', 'Aleph', 'B', 130),
    // identical breakdowns (one 10 each): the faster winner's team goes first
    fin('7', 'Slow', 'C', 300), fin('8', 'Quick', 'D', 200),
  ];
  const { teams } = scoreRace(results, DEFAULT_SETTINGS);
  const order = teams.map((t) => `${t.rank}:${t.team}:${t.points}`);
  assert.deepEqual(order, ['1:Tens:20', '2:Aleph:20', '3:Quick:10', '4:Slow:10', '5:Other:8']);

  // The season table uses the same rule on the runners' points across the
  // counted races, ahead of the per-race countback (20 vs 20 there).
  const st = computeLeagueStandings([{ contest: { id: 1 }, round: 1, results }], DEFAULT_SETTINGS);
  assert.deepEqual(st.teams.map((t) => t.team).slice(0, 2), ['Tens', 'Aleph']);
});

test('computeLeagueStandings: best-N races and identity by bib', () => {
  const mk = (cid, bib, elapsed, name) => ({
    contest: { id: cid }, round: cid,
    results: [{ bib, participant: name, status: 'finished', laps: 1, elapsed_ms: elapsed,
      distance: '5k', gender: 'M', category: 'A', team: 'T' }],
  });
  const races3 = [
    mk(1, '7', 100, 'Old Name'),
    mk(2, '7', 100, 'New Name'),
    mk(3, '7', 100, 'New Name'),
  ];
  const settings = normalizeSettings({ individual_best_n: 2, team_best_n: 2 });
  const { individual, teams } = computeLeagueStandings(races3, settings);
  assert.equal(individual.length, 1);
  const row = individual[0].rows[0];
  assert.equal(row.bib, '7');
  assert.equal(row.name, 'New Name', 'display name from the latest race');
  assert.equal(row.total, 40, 'best 2 of three 20-point wins');
  assert.equal(row.counted_ids.length, 2);
  assert.equal(Object.keys(row.per_race).length, 3);
  assert.equal(teams[0].total, 20, 'team best 2 of three 10-point scores');
});

// ---- API tests ----

async function makeRace(title, riders, gunOffsetMs) {
  const contest = (await request(app).post('/api/contests').set(auth(admin)).send({
    title, kind: 'race', start_at: past, end_at: future,
  })).body;
  const reader = (await request(app).post(`/api/contests/${contest.id}/readers`).set(auth(admin))
    .send({ name: 'Finish', location: 'finish' })).body;
  const wave = (await request(app).post(`/api/contests/${contest.id}/waves`).set(auth(admin))
    .send({ name: 'mass' })).body;
  const gun = new Date(Date.now() - gunOffsetMs);
  await request(app).post(`/api/contests/${contest.id}/waves/${wave.id}/start`).set(auth(admin))
    .send({ at: gun.toISOString() });

  const reads = [];
  for (const r of riders) {
    const res = await request(app).post(`/api/contests/${contest.id}/tags`).set(auth(admin)).send({
      epc: r.epc, bib: r.bib, participant: r.name, wave_id: wave.id,
      category: r.category, gender: r.gender || 'M', distance: r.distance || '5k',
      team: r.team || '', racer_status: r.status || '',
    });
    assert.equal(res.status, 201);
    if (r.finishSecs) reads.push({ epc: r.epc, read_at: new Date(gun.getTime() + r.finishSecs * 1000).toISOString() });
  }
  if (reads.length) {
    const res = await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token).send({ reads });
    assert.equal(res.status, 200);
    assert.equal(res.body.accepted, reads.length, 'all reads accepted');
  }
  return { contest, reader, wave, gun };
}

test('setup: admin + regular user + three races', async () => {
  const login = await request(app).post('/api/auth/login')
    .send({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  assert.equal(login.status, 200);
  admin = login.body;
  assert.equal(admin.user.role, 'admin');

  const reg = await request(app).post('/api/auth/register')
    .send({ email: 'runner@test.co', password: 'password123', name: 'Regular Runner' });
  assert.equal(reg.status, 201);
  user = reg.body;

  // Race 1: 13 finishers in category A (tests below-10th = 1 point), plus one
  // category-B rider and one DNF. Teams: Aces x6 finishers, Solo x2.
  const race1Riders = [];
  for (let i = 1; i <= 13; i++) {
    race1Riders.push({
      epc: `AA0100${String(i).padStart(2, '0')}`, bib: String(i), name: `Rider ${i}`,
      category: 'עד 44', finishSecs: 60 + i * 10,
      team: i <= 6 ? 'Aces' : (i <= 8 ? 'Solo' : ''),
    });
  }
  race1Riders.push({ epc: 'AA0100B1', bib: '50', name: 'B Winner', category: '45-49', finishSecs: 300 });
  race1Riders.push({ epc: 'AA0100D1', bib: '60', name: 'DNF Rider', category: 'עד 44', status: 'DNF' });
  races.push(await makeRace('Round 1', race1Riders, 3000_000));

  // Race 2: bibs 1-3 finish in reverse order (3 fastest); Aces only 2 riders.
  races.push(await makeRace('Round 2', [
    { epc: 'AA020001', bib: '1', name: 'Rider 1', category: 'עד 44', finishSecs: 90, team: 'Aces' },
    { epc: 'AA020002', bib: '2', name: 'Rider 2', category: 'עד 44', finishSecs: 80, team: 'Aces' },
    { epc: 'AA020003', bib: '3', name: 'Rider Three Renamed', category: 'עד 44', finishSecs: 70, team: 'Solo' },
  ], 2000_000));

  // Race 3: only bib 1 shows up and wins.
  races.push(await makeRace('Round 3', [
    { epc: 'AA030001', bib: '1', name: 'Rider 1', category: 'עד 44', finishSecs: 100, team: 'Aces' },
  ], 1000_000));
});

test('any signed-in user can create & manage their own league; not others races', async () => {
  assert.equal((await request(app).post('/api/leagues').send({ name: 'X' })).status, 401); // anonymous

  // A regular user creates their own league and becomes its owner.
  const own = await request(app).post('/api/leagues').set(auth(user)).send({ name: 'User League', season: '2026' });
  assert.equal(own.status, 201);
  const ownId = own.body.league.id;
  assert.equal(own.body.league.created_by, user.user.id);

  // They can edit it...
  assert.equal((await request(app).patch(`/api/leagues/${ownId}`).set(auth(user)).send({ season: '2027' })).status, 200);
  // ...but cannot attach a race they don't organise (the admin's races).
  assert.equal((await request(app).post(`/api/leagues/${ownId}/races`).set(auth(user))
    .send({ contest_id: races[0].contest.id })).status, 403);
  // The public list credits the league to its creator's name.
  const listed = (await request(app).get('/api/leagues?status=all')).body.leagues;
  assert.equal(listed.find((l) => l.id === ownId).organizer, 'Regular Runner');
  // Clean up so it doesn't affect later league listings.
  assert.equal((await request(app).delete(`/api/leagues/${ownId}`).set(auth(user))).status, 200);
});

test('league CRUD: create with defaults, patch settings, validation', async () => {
  const created = await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'Negev Running League', season: '2026' });
  assert.equal(created.status, 201);
  league = created.body.league;
  assert.equal(league.status, 'active');
  assert.deepEqual(league.settings, DEFAULT_SETTINGS);

  assert.equal((await request(app).post('/api/leagues').set(auth(admin)).send({ name: '  ' })).status, 400);
  assert.equal((await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'Bad', settings: { individual_points: 'zzz' } })).status, 400);

  const patched = await request(app).patch(`/api/leagues/${league.id}`).set(auth(admin))
    .send({ settings: { individual_best_n: 2, team_best_n: 2 } });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.league.settings.individual_best_n, 2);
  assert.equal(patched.body.league.settings.individual_points[0], 20, 'unspecified settings keep defaults');

  assert.equal((await request(app).patch(`/api/leagues/${league.id}`).set(auth(admin))
    .send({ status: 'bogus' })).status, 400);

  // creating with the MTB preset seeds the whole MTB settings block
  const mtb = await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'Negev MTB League', season: '2026', preset: 'mtb' });
  assert.equal(mtb.status, 201);
  assert.equal(mtb.body.league.settings.team_scoring_mode, 'overall');
  assert.equal(mtb.body.league.settings.team_top_runners, 3);
  assert.equal(mtb.body.league.settings.individual_points[0], 26);
  assert.equal((await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'Bad preset', preset: 'nope' })).status, 400);

  const listed = await request(app).get('/api/leagues');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.leagues.length, 2); // running + MTB
  assert.equal(listed.body.leagues[0].organizer, 'VeloGrip', 'admin-created leagues credit the brand');
});

test('league card location follows the next scheduled race, not round 1', async () => {
  const day = 864e5;
  const mkRace = async (title, startAt, location) => (await request(app).post('/api/contests').set(auth(admin))
    .send({ title, kind: 'race', start_at: startAt, end_at: new Date(Date.parse(startAt) + day).toISOString(), location })).body;
  const past = await mkRace('Round 1 (done)', new Date(Date.now() - 10 * day).toISOString(), 'Old Town');
  const soon = await mkRace('Round 2 (upcoming)', new Date(Date.now() + 5 * day).toISOString(), 'Next City');
  const far = await mkRace('Round 3 (later)', new Date(Date.now() + 40 * day).toISOString(), 'Far Away');

  const lg = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'Loc League', preset: 'running' })).body.league;
  // Attach out of date order to prove it's start_at, not round, that decides.
  for (const [c, round] of [[past, 1], [far, 3], [soon, 2]]) {
    assert.equal((await request(app).post(`/api/leagues/${lg.id}/races`).set(auth(admin))
      .send({ contest_id: c.id, round })).status, 201);
  }
  const card = (await request(app).get('/api/leagues?status=all')).body.leagues.find((l) => l.id === lg.id);
  assert.equal(card.location, 'Next City', 'shows the soonest upcoming race, not round 1 (Old Town)');
});

test('league type can be switched, re-applying that type’s default scoring', async () => {
  // A running league starts on the default point table.
  const created = await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'Switchable', season: '2026', preset: 'running' });
  const lg = created.body.league;
  assert.equal(lg.preset, 'running', 'preset is stored');
  assert.equal(lg.settings.individual_points[0], 20);

  // Switch to MTB → points and team mode become the MTB preset, preset persists.
  const toMtb = await request(app).patch(`/api/leagues/${lg.id}`).set(auth(admin)).send({ preset: 'mtb' });
  assert.equal(toMtb.status, 200);
  assert.equal(toMtb.body.league.preset, 'mtb');
  assert.deepEqual(toMtb.body.league.settings.individual_points, [26, 24, 22, 20, 18, 16, 14, 12, 10, 8, 6, 4, 2]);
  assert.equal(toMtb.body.league.settings.team_scoring_mode, 'overall');

  // It sticks after a reload, and switching back restores the running table.
  const reloaded = (await request(app).get(`/api/leagues/${lg.id}`)).body.league;
  assert.equal(reloaded.preset, 'mtb');
  assert.equal(reloaded.settings.individual_points[0], 26);
  const back = await request(app).patch(`/api/leagues/${lg.id}`).set(auth(admin)).send({ preset: 'running' });
  assert.equal(back.body.league.settings.individual_points[0], 20);
  assert.equal(back.body.league.preset, 'running');

  // An unknown type is rejected.
  assert.equal((await request(app).patch(`/api/leagues/${lg.id}`).set(auth(admin))
    .send({ preset: 'nope' })).status, 400);
});

test('a race takes its sport from the league type, on attach and on a type switch', async () => {
  const mk = async (title, sport) => (await request(app).post('/api/contests').set(auth(admin)).send({
    title, kind: 'race', sport, start_at: past, end_at: future,
  })).body;
  const sportOf = async (id) => (await request(app).get(`/api/contests/${id}`).set(auth(admin))).body.sport;
  const lg = (await request(app).post('/api/leagues').set(auth(admin))
    .send({ name: 'Sport follows type', preset: 'running' })).body.league;

  // A race created as MTB and attached to a running league becomes Running.
  const a = await mk('Run R1', 'MTB — Cross-country (XCO)');
  await request(app).post(`/api/leagues/${lg.id}/races`).set(auth(admin)).send({ contest_id: a.id });
  assert.equal(await sportOf(a.id), 'Running');

  // Switching the league to MTB moves its races to MTB…
  await request(app).patch(`/api/leagues/${lg.id}`).set(auth(admin)).send({ preset: 'mtb' });
  assert.equal(await sportOf(a.id), 'MTB — Cross-country (XCO)');

  // …and an MTB discipline already chosen is kept as it is.
  const b = await mk('Marathon', 'MTB — Marathon (XCM)');
  await request(app).post(`/api/leagues/${lg.id}/races`).set(auth(admin)).send({ contest_id: b.id });
  assert.equal(await sportOf(b.id), 'MTB — Marathon (XCM)');
});

test('a non-owner (non-admin) cannot manage someone else\'s league', async () => {
  assert.equal((await request(app).patch(`/api/leagues/${league.id}`).set(auth(user)).send({ name: 'hijack' })).status, 403);
  assert.equal((await request(app).delete(`/api/leagues/${league.id}`).set(auth(user))).status, 403);
  assert.equal((await request(app).post(`/api/leagues/${league.id}/races`).set(auth(user))
    .send({ contest_id: races[0].contest.id })).status, 403);
});

test('attach races: rounds, duplicates, non-race contests', async () => {
  for (const [i, r] of races.entries()) {
    const res = await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin))
      .send({ contest_id: r.contest.id });
    assert.equal(res.status, 201);
    assert.equal(res.body.races[i].round, i + 1, 'round defaults to MAX+1');
  }
  const dup = await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin))
    .send({ contest_id: races[0].contest.id });
  assert.equal(dup.status, 409);

  const voting = (await request(app).post('/api/contests').set(auth(admin)).send({
    title: 'Voting thing', category: 'other', start_at: past, end_at: future,
    criteria: [{ name: 'Overall', weight: 100 }],
  })).body;
  const bad = await request(app).post(`/api/leagues/${league.id}/races`).set(auth(admin))
    .send({ contest_id: voting.id });
  assert.equal(bad.status, 400);

  const info = await request(app).get(`/api/leagues/${league.id}`);
  assert.equal(info.status, 200);
  assert.equal(info.body.races.length, 3);
});

test('duplicating an attached race leaves the copy unassigned to any league', async () => {
  const before = (await request(app).get(`/api/leagues/${league.id}`)).body.races.length;
  const dup = (await request(app).post(`/api/contests/${races[0].contest.id}/duplicate`).set(auth(admin))
    .send({ title: 'Copy of R1' })).body;
  const after = (await request(app).get(`/api/leagues/${league.id}`)).body.races;
  assert.equal(after.length, before, 'duplicate does not add itself to the source league');
  assert.ok(!after.some((r) => r.contest_id === dup.id), 'copy is not in the league');
});

test('league "updated" is when results last went up, not the last round on the calendar', async () => {
  const lg = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'Updated date' })).body.league;
  const mk = async (title, start) => (await request(app).post('/api/contests').set(auth(admin)).send({
    title, kind: 'race', start_at: start, end_at: new Date(Date.parse(start) + 3600_000).toISOString(),
  })).body;
  const done = await mk('Round 1', '2026-11-13T07:00:00.000Z');
  const later = await mk('Round 6', '2027-04-09T05:30:00.000Z');
  for (const c of [done, later]) {
    await request(app).post(`/api/leagues/${lg.id}/races`).set(auth(admin)).send({ contest_id: c.id });
  }
  const meta = async () => (await request(app).get(`/api/leagues/${lg.id}/standings`)).body.meta;
  assert.equal((await meta()).updated_at, null, 'nothing run yet: no date');
  const before = Date.now() - 2000;
  await request(app).patch(`/api/contests/${done.id}/status`).set(auth(admin)).send({ status: 'finished' });
  // when the results went up (now), not the race day and not the last round
  const at = Date.parse((await meta()).updated_at);
  assert.ok(at >= before && at <= Date.now() + 2000, `updated_at ${(await meta()).updated_at} is when results went up`);
});

test('a finished league round lists the whole league: riders not on its start list are DNS', async () => {
  const lg = (await request(app).post('/api/leagues').set(auth(admin)).send({ name: 'Whole field' })).body.league;
  const mk = async (title, start) => (await request(app).post('/api/contests').set(auth(admin)).send({
    title, kind: 'race', sport: 'Running', start_at: start, end_at: new Date(Date.parse(start) + 3600_000).toISOString(),
  })).body;
  const r1 = await mk('Round one', '2026-11-13T07:00:00.000Z');
  const r2 = await mk('Round two', '2027-01-13T07:00:00.000Z');
  await request(app).post(`/api/contests/${r1.id}/tags/bulk`).set(auth(admin))
    .send({ racers: [{ bib: '1', participant: 'Was there', team: 'T' }] });
  // Round two's list has the whole season, round one only had bib 1.
  await request(app).post(`/api/contests/${r2.id}/tags/bulk`).set(auth(admin)).send({ racers: [
    { bib: '1', participant: 'Was there', team: 'T' },
    { bib: '2', participant: 'Joined later', team: 'T', category: 'F', distance: '5K', gender: 'F' },
  ] });
  for (const c of [r1, r2]) await request(app).post(`/api/leagues/${lg.id}/races`).set(auth(admin)).send({ contest_id: c.id });
  const rr = async (id) => (await request(app).get(`/api/contests/${id}/race-results`)).body.results;

  assert.equal((await rr(r1.id)).length, 1, 'an unfinished round shows only its own list');
  await request(app).patch(`/api/contests/${r1.id}/status`).set(auth(admin)).send({ status: 'finished' });
  const res = await rr(r1.id);
  const later = res.find((r) => r.bib === '2');
  assert.ok(later, 'the league rider missing from round one is listed');
  assert.equal(later.status, 'DNS');
  assert.equal(later.participant, 'Joined later');
  assert.equal(later.team, 'T');
  assert.equal(later.league_no_show, true);
  assert.equal(res.filter((r) => r.bib === '1').length, 1, 'no duplicate for a rider who was on the list');
  // Round two is not finished: it is not padded.
  assert.equal((await rr(r2.id)).length, 2);
});

test('standings: per-race points, best-N totals, bib identity, teams', async () => {
  const res = await request(app).get(`/api/leagues/${league.id}/standings`);
  assert.equal(res.status, 200);
  const { individual, teams, races: raceList } = res.body;
  assert.equal(raceList.length, 3);
  // Racer count is the roster across all rounds (distinct bibs 1-13, 50, 60 =
  // 15), including the DNF rider — not just the finishers who scored.
  assert.equal(res.body.meta.racer_count, 15, 'counts every assigned racer, deduped across rounds');
  // The roster has everyone on a start list — the DNF rider (bib 60) too, who
  // has no points — with how each race went, for the team card.
  const roster = res.body.roster;
  assert.equal(roster.length, 15);
  const dnf = roster.find((r) => r.bib === '60');
  assert.equal(dnf.name, 'DNF Rider');
  assert.equal(Object.values(dnf.statuses)[0], 'DNF');
  assert.ok(!individual.some((g) => g.rows.some((r) => r.bib === '60')), 'no points: not in the standings rows');
  // Each race carries its full time window so the client can label live status.
  assert.ok(raceList.every((r) => r.start_at && r.end_at), 'races expose start_at and end_at');

  const groupA = individual.find((g) => g.category === 'עד 44');
  assert.ok(groupA, 'category group exists');
  const byBib = Object.fromEntries(groupA.rows.map((r) => [r.bib, r]));
  const [r1id, r2id, r3id] = races.map((r) => String(r.contest.id));

  // Race 1 mapping: place 1..10 -> 20..2, places 11-13 -> 1
  assert.equal(byBib['1'].per_race[r1id], 20);
  assert.equal(byBib['2'].per_race[r1id], 18);
  assert.equal(byBib['10'].per_race[r1id], 2);
  assert.equal(byBib['11'].per_race[r1id], 1);
  assert.equal(byBib['13'].per_race[r1id], 1);

  // Category B rider won his own category despite slowest overall time
  const groupB = individual.find((g) => g.category === '45-49');
  assert.equal(groupB.rows[0].per_race[r1id], 20);

  // DNF rider earns nothing anywhere
  assert.equal(byBib['60'], undefined);

  // Race 2: bib 3 fastest -> 20, bib 2 -> 18, bib 1 -> 16
  assert.equal(byBib['3'].per_race[r2id], 20);
  assert.equal(byBib['2'].per_race[r2id], 18);
  assert.equal(byBib['1'].per_race[r2id], 16);

  // Bib 1 season with individual_best_n=2: scores 20,16,20 -> best two = 40
  assert.equal(byBib['1'].per_race[r3id], 20);
  assert.equal(byBib['1'].total, 40);
  assert.equal(byBib['1'].counted_ids.length, 2);
  assert.ok(!byBib['1'].counted_ids.includes(Number(r2id)), 'the 16 is the dropped score');

  // Identity by bib: display name from the latest appearance
  assert.equal(byBib['3'].name, 'Rider Three Renamed');

  // Standings sorted by total within the group; bib 1 (40) leads
  assert.equal(groupA.rows[0].bib, '1');

  // Teams. Race1: Aces riders placed 1-6 -> top5 = 10+8+6+4+2 = 30; Solo (places 7,8) = 1+1 = 2.
  // Race2: Aces places 3,2 -> 6+8 = 14; Solo place 1 -> 10.
  // Race3: Aces place 1 -> 10.
  // team_best_n=2: Aces = 30+14 = 44; Solo = 10+2 = 12.
  const byTeam = Object.fromEntries(teams.map((t) => [t.team, t]));
  assert.equal(byTeam['Aces'].per_race[r1id], 30);
  assert.equal(byTeam['Aces'].per_race[r2id], 14);
  assert.equal(byTeam['Aces'].per_race[r3id], 10);
  assert.equal(byTeam['Aces'].total, 44);
  assert.equal(byTeam['Solo'].total, 12);
  assert.equal(teams[0].team, 'Aces');
});

test('standings CSV: public, BOM, both tables', async () => {
  const ind = await request(app).get(`/api/leagues/${league.id}/standings?format=csv&table=individual`);
  assert.equal(ind.status, 200);
  assert.match(ind.headers['content-type'], /text\/csv/);
  assert.ok(ind.text.startsWith('﻿'), 'BOM for Excel Hebrew');
  assert.match(ind.text, /Rider 1/);
  assert.match(ind.text, /R1,R2,R3,Total/);

  const team = await request(app).get(`/api/leagues/${league.id}/standings?format=csv&table=team`);
  assert.equal(team.status, 200);
  assert.match(team.text, /Aces/);
  assert.match(team.text.split('\n')[1], /^1,Aces/);
});

test('round renumber + detach + delete league', async () => {
  const renum = await request(app).patch(`/api/leagues/${league.id}/races/${races[2].contest.id}`)
    .set(auth(admin)).send({ round: 9 });
  assert.equal(renum.status, 200);
  assert.equal(renum.body.races.find((r) => r.contest_id === races[2].contest.id).round, 9);

  const detach = await request(app).delete(`/api/leagues/${league.id}/races/${races[2].contest.id}`)
    .set(auth(admin));
  assert.equal(detach.status, 200);
  assert.equal((await request(app).get(`/api/leagues/${league.id}`)).body.races.length, 2);

  const del = await request(app).delete(`/api/leagues/${league.id}`).set(auth(admin));
  assert.equal(del.status, 200);
  assert.equal((await request(app).get(`/api/leagues/${league.id}`)).status, 404);
  // contests survive league deletion
  const c = await request(app).get(`/api/contests/${races[0].contest.id}`).set(auth(admin));
  assert.equal(c.status, 200);
});

// A points league produces ties constantly, so the order among equal totals is
// a real result, not a detail. Reproduces a 3-way tie on 32 seen in production.
test('computeLeagueStandings: ties break on countback, then the latest round', () => {
  // One race = one group of finishers; points come from finishing order.
  const race = (cid, order) => ({
    contest: { id: cid }, round: cid,
    results: order.map((bib, i) => ({
      bib, participant: 'R' + bib, status: 'finished', laps: 1, elapsed_ms: 1000 * (i + 1),
      distance: '5k', gender: 'F', category: '45-49', team: 'T' + bib,
    })),
  });
  // R1 order: 551,550,554,561,553   R2 order: 553,561,554,556
  // Totals -> 554: 16+16=32, 561: 14+18=32, 553: 12+20=32
  const races = [race(1, ['551', '550', '554', '561', '553']), race(2, ['553', '561', '554', '556'])];
  const settings = normalizeSettings({ individual_best_n: 2, team_best_n: 2 });
  const { individual } = computeLeagueStandings(races, settings);
  const rows = individual[0].rows;

  const tied = rows.filter((r) => r.total === 32).map((r) => r.bib);
  assert.deepEqual(tied, ['553', '561', '554'],
    'on equal totals the better single result ranks higher (20 > 18 > 16)');
  // Sanity: the ranking is still points-first overall.
  assert.deepEqual(rows.map((r) => r.total), [32, 32, 32, 20, 18, 14]);
});

test('computeLeagueStandings: a fully level tie still has a stable order', () => {
  const race = (cid, order) => ({
    contest: { id: cid }, round: cid,
    results: order.map((bib, i) => ({
      bib, participant: 'R' + bib, status: 'finished', laps: 1, elapsed_ms: 1000 * (i + 1),
      distance: '5k', gender: 'M', category: 'A', team: 'T' + bib,
    })),
  });
  // Identical scorelines both rounds -> countback and recency cannot separate.
  const races = [race(1, ['20', '3']), race(2, ['20', '3'])];
  const settings = normalizeSettings({ individual_best_n: 2, team_best_n: 2 });
  const a = computeLeagueStandings(races, settings).individual[0].rows.map((r) => r.bib);
  const b = computeLeagueStandings(races, settings).individual[0].rows.map((r) => r.bib);
  assert.deepEqual(a, b, 'the same input must always produce the same order');
});

// The organizer's sheets (running league, round 2): a DNF is placed after the
// finishers of their category and scores individual points by that place,
// but adds nothing to the team.
test('dnf_scores: a DNF scores after the finishers, individual points only', () => {
  const row = (bib, status, elapsed, team = 'T' + bib) => ({
    bib, participant: 'R' + bib, status, laps: status === 'finished' ? 1 : 0, elapsed_ms: elapsed,
    distance: '5K', gender: 'F', category: '50-55', team,
  });
  const results = [
    row('704', 'finished', 1000, 'Maccabi'), row('706', 'finished', 2000),
    { ...row('710', 'DNF', null), racer_status: 'DNF' }, { ...row('703', 'DNF', null, 'Maccabi'), corrected: true },
    row('711', 'DNF', null), // never seen by the finished race: not known to have started
    row('705', 'DNS', null), { ...row('707', 'DNS', null), league_no_show: true },
    row('709', 'DSQ', null),
  ];
  const off = scoreRace(results, normalizeSettings({}));
  assert.deepEqual(off.riders.map((r) => r.bib), ['704', '706'], 'off by default: only finishers score');

  const { riders, teams } = scoreRace(results, normalizeSettings({ dnf_scores: true }));
  const by = Object.fromEntries(riders.map((r) => [r.bib, r]));
  assert.deepEqual(riders.map((r) => r.bib), ['704', '706', '703', '710'], 'DNFs after the finishers, then by bib');
  assert.equal(by['703'].place, 3);
  assert.equal(by['703'].points, 16);
  assert.equal(by['710'].place, 4);
  assert.equal(by['710'].points, 14);
  assert.equal(by['703'].team_points, 0);
  assert.equal(by['703'].status, 'DNF');
  assert.equal(by['705'], undefined, 'DNS never scores');
  assert.equal(by['711'], undefined, 'a DNF with no crossing and no organizer call does not score');
  assert.equal(by['709'], undefined, 'DSQ never scores');
  const maccabi = teams.find((t) => t.team === 'Maccabi');
  assert.equal(maccabi.points, 10, 'the DNF adds nothing to the team');
  assert.deepEqual(maccabi.members.map((m) => m.bib), ['704'], 'and is not listed as a team member');

  assert.equal(presetSettings('running').dnf_scores, true, 'the running preset scores DNFs');
  assert.equal(presetSettings('mtb').dnf_scores, false);
  assert.throws(() => normalizeSettings({ dnf_scores: 'yes' }));
});

// Past the end of the points table everyone gets the same point; the one who
// finished ahead in that race ranks ahead, as on the organizer's sheets.
test('computeLeagueStandings: equal points in a race go by the place in it', () => {
  const s = normalizeSettings({ individual_points: [20, 18], individual_other_points: 1 });
  const results = ['1', '2', '161', '152'].map((bib, i) => ({
    bib, participant: 'R' + bib, status: 'finished', laps: 1, elapsed_ms: 1000 * (i + 1),
    distance: '5K', gender: 'M', category: '45-49', team: 'T',
  }));
  const rows = computeLeagueStandings([{ contest: { id: 1 }, round: 1, results }], s).individual[0].rows;
  assert.deepEqual(rows.map((r) => [r.bib, r.total]), [['1', 20], ['2', 18], ['161', 1], ['152', 1]],
    '161 finished ahead of 152, both on 1 point: 161 first, not the lower bib');
});

// ---- category order -------------------------------------------------------
// Reported from the standings page: "עד 42" sat under 50-60, at the bottom.
// The labels were sorted as text, and Hebrew letters sort after digits, so the
// youngest group landed last.

test('categories are ordered by their number, so "up to 42" comes first', () => {
  const { compareCategories } = require('../server/league-scoring');
  const cats = ['46-47', '50-60', 'עד 42', '43-45', '46-50'];
  assert.deepEqual(cats.slice().sort(compareCategories),
    ['עד 42', '43-45', '46-47', '46-50', '50-60']);
  // The words around the number do not decide anything, only the number.
  assert.deepEqual(['מעל 60', 'עד 42', '46-50'].sort(compareCategories),
    ['עד 42', '46-50', 'מעל 60']);
  // A category with no number at all goes after the numbered ones rather than
  // interleaving by spelling.
  assert.deepEqual(['Elite', '50-60', 'עד 42'].sort(compareCategories),
    ['עד 42', '50-60', 'Elite']);
  // Same first number: the label decides, so the order is at least stable.
  assert.deepEqual(['46-50', '46-47'].sort(compareCategories), ['46-47', '46-50']);
});

test('the standings sections come out in that order', () => {
  const rider = (bib, category) => ({
    bib, participant: 'R' + bib, status: 'finished', laps: 1, elapsed_ms: 60_000,
    distance: 'MTB', gender: 'M', category, team: 'T',
  });
  const races = [{
    contest: { id: 1 }, round: 1,
    results: [rider('1', '50-60'), rider('2', 'עד 42'), rider('3', '46-47'), rider('4', '43-45')],
  }];
  const { individual } = computeLeagueStandings(races, normalizeSettings({}));
  assert.deepEqual(individual.map((g) => g.category),
    ['עד 42', '43-45', '46-47', '50-60'],
    'the youngest group heads the page, not trails it');
});
