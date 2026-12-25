'use strict';

// A league's page (public/app.js), run as the browser runs it: the riders'
// standings by group, the search across them, the rounds' list, the next race.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const between = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const ctx = vm.createContext({});
vm.runInContext(`
  const t = (k, v) => ({ female: 'נשים', male: 'גברים' })[k] || k + (v ? ':' + Object.values(v).join('/') : '');
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const LANG = 'he', arrow = () => '', fmtRaceDate = (d) => 'on ' + d, compareCategories = (a, b) => (a < b ? -1 : 1);
  ${between('function isFemaleW', '// Sports scored on a single crossing')}
  ${between('function racerMatches', 'function wireRacerSearch')}
  ${between('const leagueView', 'async function viewLeague(')}
  ${between('function rosterKeyOf', '// The team standings as a leaderboard')}
  ${between('function leagueMove', 'function leagueTeamsTable')}
  ${between('// A league race\'s live status', '// ---------- league detail modals')}
  ${between('function racerLink', '// Label for an individual scoring group')}
  globalThis.page = { leagueView, nextLeagueRace, withUnscored, leagueGroupName, leagueFilters, leagueIndividualList, leagueRacesList, daysAhead };
`, ctx);
const { leagueView, nextLeagueRace, withUnscored, leagueGroupName, leagueFilters, leagueIndividualList, leagueRacesList, daysAhead } = ctx.page;

const day = (n) => new Date(Date.now() + n * 864e5).toISOString();
const RACES = [
  { contest_id: 1, round: 1, title: 'One', status: 'finished', start_at: day(-40), end_at: day(-39.9) },
  { contest_id: 2, round: 2, title: 'Two', status: 'finished', start_at: day(-10), end_at: day(-9.9) },
  { contest_id: 4, round: 3, title: 'Later', status: 'active', start_at: day(50), end_at: day(50.1) },
  { contest_id: 3, round: 4, title: 'Sooner', status: 'active', start_at: day(21), end_at: day(21.1) },
];
const rider = (bib, total, extra = {}) => ({ bib: String(bib), name: `Rider ${bib}`, team: 'Team', per_race: { 1: total }, counted_ids: [1], total, prev_place: 1, ...extra });
const GROUPS = [
  { distance: '5K', gender: 'Female', category: 'נשים עד 44', rows: Array.from({ length: 9 }, (_, i) => rider(100 + i, 50 - i)) },
  { distance: '5K', gender: 'Male', category: 'עד 44', rows: [rider(201, 20, { per_race: { 1: 20, 2: 6 } }), rider(202, 18)] },
  { distance: '10K', gender: 'Male', category: 'עד 44', rows: [rider(301, 20), rider(302, 18), rider(303, 16)] },
];
const show = (view = {}, groups = GROUPS, races = RACES) => {
  Object.assign(leagueView, { dist: null, group: '', q: '' }, view);
  const filters = leagueFilters(groups), html = leagueIndividualList(groups, races);
  return { filters, html, heads: [...html.matchAll(/rp-sec"><span>(.*?)<\/span>/g)].map((m) => m[1].replace(/<.*?>/g, '')),
    rows: [...html.matchAll(/<li class="rr ([^"]*)">([\s\S]*?)<\/li>/g)].map((m) => [m[2].match(/rr-rk">([^<]*)/)[1], m[2].match(/#(\d+)/)[1], m[1].trim()]) };
};

test('a group is named with its gender once', () => {
  assert.equal(leagueGroupName(GROUPS[0]), 'נשים עד 44');
  assert.equal(leagueGroupName(GROUPS[1]), 'גברים עד 44');
  assert.equal(leagueGroupName({ gender: 'Male', category: '' }), 'גברים');
  assert.equal(leagueGroupName({ gender: '', category: '' }), 'overall');
});

test('the first five of a long group, all of a short one, and all of the one picked', () => {
  const all = show();
  assert.deepEqual(all.heads, ['נשים עד 44', 'גברים עד 44']); // the first distance only
  assert.deepEqual(all.rows.map((r) => r[1]), ['100', '101', '102', '103', '104', '201', '202']);
  assert.match(all.html, /data-lgroup="5K\|Female\|נשים עד 44">rp_all_n:9/);
  const one = show({ dist: '5K', group: '5K|Female|נשים עד 44' });
  assert.equal(one.rows.length, 9);
  assert.doesNotMatch(one.html, /lg-more/);
  assert.match(all.filters, /data-ldist="5K" class="on"[^>]*>5K<small>11 racers/);
});

test('a search looks through every distance and keeps the places', () => {
  const by = show({ dist: '5K', q: '30' });
  assert.deepEqual(by.rows, [['1', '301', 'p1'], ['2', '302', 'p2'], ['3', '303', 'p3']]);
  assert.deepEqual(by.heads, ['10K · גברים עד 44']);
  assert.deepEqual(show({ q: 'rider 108' }).rows, [['9', '108', '']]);
  assert.match(show({ q: 'nobody' }).html, /rp_no_match/);
});

test('rounds that were run only, a dropped score marked, and no place without points', () => {
  const groups = withUnscored(GROUPS, [{ bib: '299', name: 'New', team: '', distance: '5K', gender: 'Male', category: 'עד 44' }]);
  const { html, rows } = show({ dist: '5K', group: '5K|Male|עד 44' }, groups);
  assert.deepEqual(rows, [['1', '201', 'p1'], ['2', '202', 'p2'], ['–', '299', 'out']]);
  assert.match(html, /class="drop" title="Two"><small>R2<\/small> <bdi>6/);
  assert.match(html, /league_dropped_note/);
  assert.doesNotMatch(html, /R3|R4/);
  assert.doesNotMatch(show({ dist: '10K' }).html, /league_dropped_note/); // nothing dropped there
  assert.match(leagueIndividualList([], RACES), /league_no_scores/);
});

test('the next race is the soonest ahead, whatever its round', () => {
  assert.equal(nextLeagueRace(RACES).title, 'Sooner');
  assert.equal(nextLeagueRace(RACES.slice(0, 2)), null);
  const now = new Date(2026, 11, 25, 23, 30);
  assert.equal(daysAhead(new Date(2026, 11, 25, 23, 50), now), 'lg_today');
  assert.equal(daysAhead(new Date(2026, 11, 26, 0, 10), now), 'lg_tomorrow'); // the calendar, not 24 hours
  assert.equal(daysAhead(new Date(2027, 0, 15, 7, 0), now), 'lg_in_days:21');
});

test('the rounds: who took each, what is next, and nothing of a race under review', () => {
  const teams = [{ team: 'A', per_race: { 1: 40, 2: 30 } }, { team: 'B', per_race: { 1: 44, 2: 30 } }];
  const items = (races) => leagueRacesList(races, teams).split('<li ').slice(1);
  const [one, two, later, sooner] = items(RACES);
  assert.match(one, /lgr-won">🥇 <bdi><a[^>]*>B<\/a><\/bdi> · <b>44/);
  assert.match(two, />A<\/a><\/bdi>, <bdi><a[^>]*>B<\/a><\/bdi> · <b>30/); // level on points
  assert.match(one, /data-id="1"/);
  assert.match(later, /league_race_scheduled/);
  assert.match(sooner, /class="next"[\s\S]*lg_in_days:21/);
  const [hidden] = items([{ ...RACES[0], hidden: true, private: true, external_results: true }]);
  assert.match(hidden, /private_review/);
  assert.doesNotMatch(hidden, /href=|lgr-won|data-id|external_results/);
  assert.match(leagueRacesList([], []), /league_no_races_attached/);
});
