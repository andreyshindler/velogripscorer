'use strict';

// The results list of a race's page (public/app.js), run as the browser runs
// it: places within a group, laps kept by a DNF, riders still out while the
// race is on, and a search that never renumbers anyone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const between = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const ctx = vm.createContext({});
vm.runInContext(`
  const t = (k, v) => k + (v ? ':' + Object.values(v).join('/') : '');
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const LANG = 'he', MEDALS = { 1: '1st', 2: '2nd', 3: '3rd' };
  const compareCategories = (a, b) => (a < b ? -1 : 1), arrow = () => '', leagueAbsentHtml = () => '';
  const overallPodium = () => 5, RACE_STATUS_LABEL = () => ({});
  let raceRanksOnTime = false;
  const resView = { dist: '', cat: '', gender: '', q: '' };
  ${between('function lapTargetOf', 'function participantsCell')}
  ${between('function isFemaleW', '// Sports scored on a single crossing')}
  ${between('function isTimeOnlySport', '\n}')}\n}
  ${between('function sameResult', 'function bibNumW')}
  ${between('function bibNumW', '\n')}
  ${between('const byRank', '// A league rider who is DNS here only')}
  ${between('function racerMatches', 'function wireRacerSearch')}
  ${between('function liveLeaders', '// Light the ●')}
  globalThis.page = { quitText, quitNote, liveLeaders, resView, resultsList, raceWinners, lapTimesTable, resultGroups, gapText, stillRiding };
`, ctx);
const { quitText, quitNote, liveLeaders, resView, resultsList, raceWinners, lapTimesTable, resultGroups, stillRiding } = ctx.page;

const rider = (bib, gender, category, lap_ms, extra = {}) => ({
  bib, participant: `Rider ${bib}`, gender, category, team: '', status: 'finished', laps: lap_ms.length, lap_ms,
  elapsed_ms: lap_ms[lap_ms.length - 1], elapsed: `E${bib}`, wave_started_at: '2026-12-25T06:30:00Z', ...extra,
});
const ROWS = [
  rider('10', 'M', 'A', [600000, 1200000, 1800000], { rank: 1, category_rank: 1 }),
  rider('11', 'F', 'B', [610000, 1220000, 1830000], { rank: 2, category_rank: 1 }),
  rider('12', 'F', 'B', [650000, 1300000], { rank: 3, category_rank: 2, laps_down: 1, lap_target: 3 }),
  { ...rider('42', 'M', 'A', [700000]), status: 'DNF', dnf_of: 3, elapsed: undefined, elapsed_ms: undefined },
  { ...rider('50', 'M', 'A', []), status: 'DNS', lap_ms: undefined, laps: 0, elapsed_ms: undefined },
];
const done = { status: 'finished', started: true, record_laps: 1, race_laps: 3, lap_targets: '{}', sport: 'MTB XCO' };
const list = (rows, view = {}, contest = done, more = {}) => {
  Object.assign(resView, { dist: '', cat: '', gender: '', q: '' }, view);
  const html = resultsList(rows, [], { live: contest.status !== 'finished', checkpoints: [], editable: false, contest, ...more });
  return { html, rows: [...html.matchAll(/<li class="rr ([^"]*)">([\s\S]*?)<\/li>/g)].map((m) => ({
    cls: m[1].trim(), place: m[2].match(/rr-rk">([^<]*)/)[1], bib: m[2].match(/#(\d+)/)[1], text: m[2] })) };
};

test('finishers in order, then those who quit with the laps they did', () => {
  const { rows } = list(ROWS);
  assert.deepEqual(rows.map((r) => [r.place, r.bib]), [['1', '10'], ['2', '11'], ['3', '12'], ['–', '42'], ['–', '50']]);
  assert.match(rows[2].text, /2\/3<\/bdi> · rp_fewer_1/);
  assert.match(rows[3].text, /11:40\.0<\/bdi><\/span><span class="warn">DNF/);
  assert.match(rows[3].text, /1\/3<\/bdi> laps/);
  assert.match(rows[0].text, /class="best"[^>]*>⚡ <bdi>10:00\.0/);
});

test('places are the group\'s own, and a search leaves them alone', () => {
  assert.deepEqual(list(ROWS, { gender: 'Female' }).rows.map((r) => [r.place, r.bib]), [['1', '11'], ['2', '12']]);
  assert.deepEqual(list(ROWS, { q: '12' }).rows.map((r) => [r.place, r.bib]), [['3', '12']]);
  assert.match(list(ROWS, { q: 'nobody' }).html, /rp_no_match/);
});

test('during a lap race only the full distance is a finish', () => {
  const live = { ...done, status: 'active' };
  const rows = [ROWS[0], ROWS[2], rider('13', 'M', 'A', [640000, 1290000], { rank: 4 })];
  assert.equal(stillRiding(live, rows[2]), true);
  assert.equal(stillRiding(live, ROWS[2]), false, 'closed by the leader: done');
  assert.equal(stillRiding({ ...live, sport: 'Running' }, rows[2]), false);
  assert.equal(stillRiding({ ...live, lap_targets: '{"MTB":2}', race_laps: null }, { ...rows[2], distance: 'MTB' }), false);
  const out = list(rows, {}, live);
  assert.deepEqual(out.rows.map((r) => [r.place, r.bib]), [['1', '10'], ['2', '12'], ['–', '13']]);
  assert.match(out.html, /rp_on_course <small>1</);
});

test('live leaders: most laps first, the gap taken at the end of the same lap', () => {
  const live = { ...done, status: 'active' };
  const rows = [rider('13', 'M', 'A', [640000, 1290000], { rank: 2 }), rider('10', 'M', 'A', [600000, 1200000, 1800000], { rank: 1 }), rider('15', 'M', 'A', [700000], { rank: 3 })];
  const html = liveLeaders(live, rows, 2);
  assert.deepEqual([...html.matchAll(/#(\d+)/g)].map((m) => m[1]), ['10', '13']);
  assert.match(html, /\+1:30\.0[\s\S]*lv_lap_of:3\/3/);
  assert.equal((html.match(/class="x"/g) || []).length, 5);
  assert.match(liveLeaders(live, [], 5), /lv_none/);
});

test('three of every group on the winners tab, and a group listed once', () => {
  const rows = [...ROWS, rider('14', 'F', 'נשים', [660000, 1320000, 1990000], { rank: 5 })];
  assert.deepEqual([...resultGroups(rows)].map((g) => g.label), ['female', 'male', 'A', 'B', 'נשים']);
  const html = raceWinners(7, ROWS, 'MTB', true, 'MTB XCO');
  assert.match(html, /href="#\/results\/7\/full\?dist=MTB&cat=B&gender="/);
  assert.match(html, /2nd Rider 12/);
});

test('while the race is on, only who has finished is on the podium or has a medal', () => {
  const c = { ...done, status: 'active' }, lap = (n) => Array.from({ length: n }, (_, i) => (i + 1) * 600000);
  const n = c.race_laps;
  const rows = [rider('1', 'M', 'A', lap(n), { rank: 1 }), rider('2', 'F', 'A', lap(n - 1), { rank: 2 }), rider('3', 'M', 'B', lap(n - 1), { rank: 3 })];
  const live = raceWinners(7, rows, '', false, 'MTB XCO', c), [head, wins] = live.split('class="cat-wins"');
  assert.match(head, /pod-name">Rider 1</);
  assert.doesNotMatch(head, /Rider [23]/);
  assert.match(head, /lv-now[\s\S]*rp_finishers:1[\s\S]*lv_riding_n:2/);
  assert.doesNotMatch(wins, /1st Rider [23]/); // a last lap is not a finish
  assert.equal((wins.match(/lv_riding_n:1/g) || []).length, 4); // women, men, A and B: one out in each
  const over = raceWinners(7, rows, '', true, 'MTB XCO', c);
  assert.match(over, /Rider 2</);
  assert.doesNotMatch(over, /lv-now/);
});

test('the lap table marks the fastest of each lap and the lap a DNF stopped on', () => {
  const html = lapTimesTable(ROWS);
  assert.equal((html.match(/class="best"/g) || []).length, 3);
  assert.match(html, /Rider 42[\s\S]*?11:40\.0[\s\S]*?class="warn">DNF/);
  assert.ok(!html.includes('Rider 50'));
});

test('a name is text, whatever is in it', () => {
  const { html } = list([rider('9', 'M', '<i>x', [1000], { participant: '<img src=x>', rank: 1 })]);
  assert.ok(!/<img|<i>x/.test(html));
});

test('those who quit apart from those who never came', () => {
  const off = (bib, status, extra = {}) => ({ ...ROWS[4], bib, participant: `Rider ${bib}`, status, ...extra });
  const rows = [...ROWS, off('51', 'DNF', { racer_status: 'DNF' }), off('49', 'DNF'), off('60', 'DSQ')];
  const { html } = list(rows);
  const secs = html.split('<h3 class="rp-sec">').slice(1).map((s) => `${s.match(/^\w+/)[0]} ${s.match(/<small>(\d+)/)[1]}: ${[...s.matchAll(/#(\d+)/g)].map((m) => m[1])}`);
  assert.deepEqual(secs, ['rp_not_finished 2: 42,51', 'rp_disqualified 1: 60', 'rp_not_started 2: 49,50']);
  assert.match(html, /#49[\s\S]*?rp_unseen/); // finished without a word on them: no DNF to their name
  assert.equal(quitText(done, rows), 'rp_quit_n:2'); // the number the list has
  assert.equal(quitText(done, ROWS), 'rp_quit_1:1');
  assert.equal(quitNote(done, ROWS.slice(0, 3)), '');
  assert.equal(quitText({ ...done, status: 'active' }, rows), ''); // still riding: too early to say
  assert.equal(quitText(done, [{ ...ROWS[3], league_no_show: true }]), '');
});

test('each rider\'s own fastest lap, beside the fastest of all', () => {
  const rows = [
    rider('1', 'M', 'A', [600000, 1210000, 1830000], { rank: 1 }), // holds the fastest of all: ⚡ and nothing else
    rider('2', 'M', 'A', [640000, 1260000, 1890000], { rank: 2 }), // 10:40, 10:20, 10:30
    rider('3', 'M', 'A', [650000], { rank: 3, laps_down: 2, lap_target: 3 }), // one lap: nothing to compare
    { ...rider('4', 'M', 'A', [700000, 1390000]), status: 'DNF', dnf_of: 3 }, // 11:40, 11:30
  ];
  const { html, rows: out } = list(rows);
  const marks = out.map((r) => [...r.text.matchAll(/class="(best|own)"[^>]*>(?:⚡ )?<bdi>([\d:.]+)/g)].map((m) => `${m[1]} ${m[2]}`).join());
  assert.deepEqual(marks, ['best 10:00.0', 'own 10:20.0', '', 'own 11:30.0']);
  assert.match(html, /rr-key">⚡ rp_key_fastest · <b>rp_key_green<\/b>: rp_key_own</);
  assert.match(list(rows, {}, { ...done, sport: 'Running' }).html, /rp_key_own_run</);
  assert.doesNotMatch(list([rider('1', 'M', 'A', [600000], { rank: 1 })]).html, /rr-key/); // no laps, no key
});
