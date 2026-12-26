'use strict';

// "My number" (public/mybib.js) as the browser draws it: a rider's page and one
// race's report, with the app's own helpers around it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const app = read('app.js'), my = read('mybib.js');
const cut = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const store = {};
const ctx = vm.createContext({
  localStorage: { getItem: (k) => (k === 'lang' ? 'he' : store[k] ?? null), setItem: (k, v) => { store[k] = v; } },
  document: { getElementById: () => null }, location: { hash: '' }, window: {}, navigator: {}, setInterval() {}, clearInterval() {},
});
vm.runInContext(`${read('i18n.js')}
  const main = { innerHTML: '' }, state = {}, BASE = '', api = async () => ({}), toast = () => {};
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const arrow = () => '', emptyPage = (o) => '<div class="nf">' + (o.title || '') + (o.text || '') + '<a href="' + o.href + '">' + o.label + '</a></div>';
  const sportLabel = (s) => s || '', leagueGroupName = (g) => g.category;
  ${cut(app, 'const isRunLeague', '// The season as a bar')}
  ${cut(app, 'function isFemaleW', '// Sports scored on a single crossing')}
  ${cut(app, 'function isTimeOnlySport', '\n}')}\n}
  ${my}
  meRenderPush = () => {}; mePushSync = () => {};
  globalThis.page = { mine: (list) => saveMyBibs(list), draw: (d) => { mePage(d); return main.innerHTML; }, report: (d, id) => { meReport(d, id); return main.innerHTML; } };`, ctx);
const { page } = ctx;
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const rows = (html) => [...html.matchAll(/<li class="(done|next|)"><span class="lgr-n([^"]*)">([\s\S]*?)<\/li>/g)].map((m) => [m[1], m[2].trim(), text(m[3])]);

const day = (n) => { const d = new Date(Date.now() + n * 864e5); d.setHours(8, 30, 0, 0); return d.toISOString(); };
const fin = (place, elapsed, extra = {}) => ({ status: 'finished', distance: '5K', category: 'A', points: 20, counted: true, elapsed, elapsed_ms: 1444000, category_place: place, category_count: 7, distance_place: 13, distance_count: 67, overall_podium: 3, lap_times_ms: [], ...extra });
const DATA = (extra = {}) => ({
  league: { id: 5, name: 'League <1>', preset: 'running' },
  rider: { bib: '551', name: 'Dana', team: 'North', distance: '5K', gender: 'Female', category: '45-49' },
  standing: { place: 1, of: 10, total: 40, best_n: 5, behind: { name: 'Noa', total: 34 } },
  team: { name: 'North', place: 1, of: 15, total: 92, mine: 20 }, odds: null,
  races: [
    { contest_id: 1, round: 1, title: 'One', sport: 'Running', status: 'finished', start_at: day(-40), entered: true, external_results: true, result: fin(1, '24:04.0') },
    { contest_id: 2, round: 2, title: 'Two', sport: 'Running', status: 'finished', start_at: day(-10), entered: true, result: { status: 'DNF', points: 2, distance: '5K' } },
    { contest_id: 3, round: 3, title: 'Not there', sport: 'Running', status: 'finished', start_at: day(-5), entered: false },
    { contest_id: 4, round: 4, title: 'Checked', sport: 'Running', status: 'finished', start_at: day(-1), hidden: true },
    { contest_id: 5, round: 5, title: 'Far', sport: 'Running', status: 'active', start_at: day(60), entered: false },
    { contest_id: 6, round: 6, title: 'Near', sport: 'Running', status: 'active', start_at: day(3), entered: false }],
  ...extra,
});

test('the page: who and where they stand, then every round and how it went', () => {
  page.mine([]);
  const html = page.draw(DATA());
  assert.match(html, /rp-hero is-league is-run/);
  assert.match(html, /League &lt;1>/);
  assert.match(text(html), /551 Dana North · 5K/);
  assert.match(text(html), /1 מקום מתוך 10 40 נקודות 2\/6 תחרויות/);
  const [r1, r2, r3, r4, r5, r6] = rows(html);
  assert.deepEqual([r1[0], r1[1]], ['done', 'm1']);
  assert.match(r1[2], /^R1 \d+ \S+ One 🥇 מקום 1 מתוך 7 · 20 נק' · 📄 תוצאות חיצוניות 24:04\.0$/);
  assert.match(html, /href="#\/me\/5\/551\/1"/);
  assert.match(r2[2], /Two .* 2 נק' לא סיים$/);
  assert.match(r3[2], /Not there .* לא השתתף$/);
  assert.match(r4[2], /Checked .*🔒 בבדיקה$/);
  assert.deepEqual([r5[0], r6[0]], ['', 'next']); // the soonest is next, whatever its round
  assert.match(r6[2], /Near .*08:30 בעוד 3 ימים$/);
  assert.doesNotMatch(html, /#\/me\/5\/551\/(2|3|4|5|6)"/); // only a race with a time has a report
});

test('before it is saved, one button; after, the numbers kept here and what is mine', () => {
  page.mine([]);
  assert.match(page.draw(DATA()), /id="me-save"/);
  page.mine([{ league_id: 5, bib: '551', name: 'Dana' }, { league_id: 5, bib: '7', name: 'Omer <b>' }]);
  const html = page.draw(DATA());
  assert.doesNotMatch(html, /id="me-save"/);
  assert.match(html, /id="me-forget"/); assert.match(html, /\?change"/); assert.match(html, /id="me-push"/);
  assert.match(html, /<span class="on">👤 #551 Dana<\/span>/);
  assert.match(html, /<a href="#\/me\/5\/7">#7 Omer &lt;b><\/a>/);
  assert.match(html, /class="me-add" href="#\/me\?new"/);
});

test('a provisional result says so', () => {
  const d = DATA(); d.races[0].status = 'active';
  assert.match(rows(page.draw(d))[0][2], /תוצאה זמנית/);
});

test("a race's report: its boxes, its laps and its facts, and none for a race with no result", () => {
  const d = DATA(); d.races[0].result = fin(1, '24:04.0', { lap_times_ms: [732200, 711800], pace_ms_per_km: 289000, behind: { name: 'Noa', gap_ms: 5000 } });
  const html = page.report(d, 1);
  assert.match(html, /class="rp-hero is-run"/);
  assert.match(text(html), /24:04\.0 זמן 1\/7 בקטגוריה 13\/67 ב-5K/);
  assert.match(html, /me-fast"><strong class="me-num">11:51\.8/);
  assert.deepEqual([...html.matchAll(/<li><span aria-hidden="true">(.+?)<\/span>/g)].map((m) => m[1]), ['💪', '⏱️', '⬇️', '🏅']);
  assert.match(html, /href="#\/results\/1\/full"/); assert.match(html, /📄/);
  assert.match(text(page.report(d, 2)), /לא סיים 2 נקודות ליגה/);
  assert.match(page.report(d, 4), /class="nf">בבדיקה/);
  assert.match(page.report(d, 99), /class="nf"/);
});
