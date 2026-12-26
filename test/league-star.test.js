'use strict';

// The season's outstanding rider: who qualifies by the rulebook, the manager's
// switch and pick, and what everyone else is (not) told.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-star-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { leagueStar } = require('../server/league-star');

seedAdmin();

// ---- the rule ----

const fin = (bib) => ({ bib, status: 'finished', laps: 3 });
const race = (id, results, contest = {}) => ({ contest: { id, status: 'finished', private: false, hidden: false, ...contest }, results });
const row = (bib, total, places) => ({ bib, name: 'R' + bib, team: 'T', total, per_place: places });
const GROUPS = [
  { distance: '', gender: 'Male', category: '-42', rows: [row('1', 52, { 1: 1, 2: 1 }), row('2', 48, { 1: 2, 2: 2 })] },
  { distance: '', gender: 'Male', category: '50+', rows: [row('5', 26, { 1: 1 })] },
  { distance: '', gender: 'Female', category: '', rows: [row('7', 50, { 1: 1, 2: 2 })] },
];
const RACES = [race(1, ['1', '2', '5', '7'].map(fin)), race(2, ['1', '2', '7'].map(fin))];
const short = (s) => s.candidates.map((c) => `${c.bib} ${c.wins} ${c.ok ? 'ok' : 'no'}${c.barred ? ' barred' : ''}`);

test('the one who won their category in every race, women too', () => {
  const s = leagueStar(RACES, GROUPS, {});
  assert.deepEqual(short(s), ['1 2 ok', '7 1 no', '5 1 no']); // 7 came second once, 5 missed one
  assert.equal(s.over, true);
  assert.equal(s.winner, null); // nobody is chosen for the organizer
  assert.equal(leagueStar(RACES, GROUPS, { bib: '1' }).winner.bib, '1');
  assert.equal(leagueStar(RACES, GROUPS, { bib: '7' }).winner, null);
  assert.equal(leagueStar(RACES, GROUPS, { bib: '1', barred: ['1'] }).winner, null);
  // A lead in a race still being ridden is not a win yet.
  const live = leagueStar([RACES[0], race(2, ['1', '7'].map(fin), { status: 'active' })], GROUPS, {});
  assert.deepEqual(short(live), ['1 1 ok', '7 1 ok', '5 1 ok']);
  const ahead = [{ ...GROUPS[0], rows: [row('2', 50, { 1: 2, 2: 1 }), row('1', 26, { 1: 1 })] }]; // 2 is in, 1 still out there
  assert.deepEqual(short(leagueStar([RACES[0], race(2, [fin('2')], { status: 'active' })], ahead, {})), ['1 1 ok']);
});

test('the season is over only when every race is, and none is under review', () => {
  const s = leagueStar([...RACES, race(3, [], { status: 'active' })], GROUPS, { bib: '1' });
  assert.deepEqual([s.over, s.winner, s.done, s.total], [false, null, 2, 3]);
  assert.equal(leagueStar([...RACES, race(3, [], { private: true, hidden: true })], GROUPS, { bib: '1' }).over, false);
  // A race called off is not held against anyone.
  const off = leagueStar([...RACES, race(3, [])], GROUPS, { bib: '1' });
  assert.deepEqual([off.over, off.done, off.total, off.winner.bib], [true, 2, 2, '1']);
  assert.equal(leagueStar([], [], {}).over, false);
});

// ---- the site ----

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
let owner, other, league;
const seen = async (s) => { const r = request(app).get(`/api/leagues/${league.id}/standings`); if (s) r.set(auth(s)); return (await r).body; };
const set = (body, s = owner) => { const r = request(app).patch(`/api/leagues/${league.id}/star`).send(body); if (s) r.set(auth(s)); return r; };

test('hidden until the manager turns it on, and only the manager can', async () => {
  const reg = async (n) => (await request(app).post('/api/auth/register').send({ email: `${n}@star.test`, password: 'secret123', name: n })).body;
  owner = await reg('owner'); other = await reg('other');
  league = (await request(app).post('/api/leagues').set(auth(owner)).send({ name: 'MTB', preset: 'mtb' })).body.league;
  for (const n of [1, 2]) {
    const c = (await request(app).post('/api/contests').set(auth(owner)).send({ kind: 'race', title: 'Race ' + n, sport: 'MTB — Cross-country (XCO)', start_at: at(-5), end_at: at(-2) })).body;
    const id = c.id || c.contest.id, token = c.app_token || (c.contest && c.contest.app_token);
    const racers = [['1', '-42', 'M'], ['2', '-42', 'M'], ['5', '50+', 'M'], ['7', '', 'F']].map(([bib, category, gender]) => ({ bib, category, gender, participant: 'R' + bib, team: 'T', wave: 'w', epc: bib.padStart(24, '0') }));
    assert.ok((await request(app).post(`/api/contests/${id}/tags/bulk`).set(auth(owner)).send({ racers })).status < 300);
    const ingest = async (p, body) => { const r = await request(app).post('/api/ingest/' + p).set('X-Reader-Token', token).send(body); assert.ok(r.status < 300, p + JSON.stringify(r.body)); };
    await ingest('wave-start', { name: 'w', started_at: at(-5) });
    await ingest('reads', { reads: racers.filter((r) => n === 1 || r.bib !== '5').map((r, i) => ({ epc: r.epc, read_at: at(-4 + i / 60) })) });
    await ingest('finish', {});
    assert.ok((await request(app).post(`/api/leagues/${league.id}/races`).set(auth(owner)).send({ contest_id: id })).status < 300);
  }
  assert.equal((await seen()).star, null);
  assert.equal((await seen(other)).star, null);
  const mine = (await seen(owner)).star;
  assert.deepEqual([mine.on, mine.manage, mine.over], [false, true, true]);
  assert.deepEqual(short(mine).sort(), ['1 2 ok', '5 1 no', '7 2 ok']); // 5 missed a race
  assert.equal(mine.candidates[2].bib, '5'); // who does not qualify goes last
  assert.equal((await set({ on: true }, other)).status, 403);
  assert.equal((await set({ on: true }, null)).status, 401);
  assert.equal((await set({ on: true })).body.star.on, true);
  assert.deepEqual((await seen()).star.candidates.map((c) => c.bib).sort(), ['1', '7']); // only those who qualify
  assert.equal((await seen()).star.manage, undefined);
});

test('an offence rules a rider out, and nobody but the manager is told', async () => {
  assert.equal((await set({ bib: '1' })).body.star.winner.bib, '1');
  assert.equal((await seen()).star.winner.bib, '1');
  const s = (await set({ barred: { bib: '1', on: true } })).body.star;
  assert.equal(s.winner, null);
  assert.ok(short(s).includes('1 2 ok barred'));
  const open = await seen();
  assert.deepEqual(open.star.candidates.map((c) => c.bib), ['7']);
  assert.doesNotMatch(JSON.stringify(open), /barred|star_bib|star_on/);
  const plain = await request(app).get(`/api/leagues/${league.id}`);
  assert.doesNotMatch(JSON.stringify(plain.body), /star_/);
  assert.doesNotMatch(JSON.stringify((await request(app).get('/api/leagues')).body), /star_/);
  assert.equal((await set({ bib: '1' })).status, 400); // ruled out
  assert.equal((await set({ bib: '5' })).status, 400); // missed a race
  assert.equal((await set({ barred: { bib: '1', on: false } })).body.star.winner.bib, '1'); // back as it was
});

test('a pick made while it is off stays between the manager and the site', async () => {
  await set({ on: false });
  assert.equal((await set({ bib: '7' })).body.star.winner.bib, '7');
  assert.equal((await seen()).star, null);
  await set({ on: true });
  assert.equal((await seen()).star.winner.bib, '7');
  assert.equal((await set({ bib: '' })).body.star.winner, null);
});

test('no pick before the season is over', async () => {
  const c = (await request(app).post('/api/contests').set(auth(owner)).send({ kind: 'race', title: 'Race 3', sport: 'MTB — Cross-country (XCO)', start_at: at(500), end_at: at(502) })).body;
  await request(app).post(`/api/leagues/${league.id}/races`).set(auth(owner)).send({ contest_id: c.id || c.contest.id });
  assert.equal((await set({ bib: '1' })).status, 409);
  const s = (await seen()).star;
  assert.deepEqual([s.done, s.total, s.over], [2, 3, false]);
});

// ---- the page ----

const src = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const between = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const ctx = vm.createContext({});
vm.runInContext(`
  const t = (k, v) => k + (v ? ':' + Object.values(v).join('/') : '');
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const racerLink = (bib, name) => esc(name);
  ${between('function isFemaleW', '// Sports scored on a single crossing')}
  ${between('function leagueGroupName', 'const LEAGUE_GROUP_TOP')}
  ${between('const STAR_TOP', 'function wireLeagueStar')}
  globalThis.html = leagueStarHtml;`, ctx);
const star = (more = {}, bib = '', barred = []) => ({ ...leagueStar(RACES, GROUPS, { bib, barred }), on: true, ...more });

test('the page: the switch and the list for the manager, a card for everyone', () => {
  const open = ctx.html(star());
  assert.doesNotMatch(open, /data-star-|type="radio"/);
  assert.match(open, /star_cand/);
  assert.match(open, /R1<[\s\S]*>2\/2</);
  assert.doesNotMatch(open, /R7|R5/);
  assert.match(ctx.html({ ...star(), candidates: star().candidates.filter((c) => !c.ok) }), /star_nobody/);
  assert.equal(ctx.html(star({ on: false, manage: true, over: false })).includes('class="star'), false); // the switch alone
  const mine = ctx.html(star({ manage: true }, '', ['1']));
  assert.match(mine, /data-star-on checked/);
  assert.match(mine, /value="1" disabled/);
  assert.match(mine, /data-star-bar="1" data-out="">star_unbar/);
  assert.doesNotMatch(mine, /data-star-bar="5"/); // out already
  const f = star(); f.winner = { ...f.candidates[0], gender: 'Female' };
  assert.match(ctx.html(f), /star_season_f</);
  assert.match(ctx.html(star({}, '1'), true), /star_season_run</);
  const evil = star(); evil.candidates[0].name = '<img src=x>';
  assert.doesNotMatch(ctx.html(evil), /<img/);
});

test('a long card shows three, and the rest when asked', () => {
  const many = (n) => { const s = star(); s.candidates = Array.from({ length: n }, (_, i) => ({ ...s.candidates[0], bib: String(i), name: 'N' + i })); return s; };
  const names = (h) => [...h.matchAll(/<b>N(\d)/g)].map((m) => m[1]).join('');
  assert.equal(names(ctx.html(many(9))), '012');
  assert.match(ctx.html(many(9)), /data-star-all aria-expanded="false">star_all:9/);
  assert.equal(names(ctx.html(many(9), false, true)), '012345678');
  assert.match(ctx.html(many(9), false, true), /star_less/);
  assert.equal(names(ctx.html(many(4))), '0123'); // one more is no reason for a button
  assert.doesNotMatch(ctx.html(many(4)), /data-star-all/);
});
