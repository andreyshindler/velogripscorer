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
  globalThis.page = { mine: (list) => saveMyBibs(list), draw: (d) => { mePage(d); return main.innerHTML; }, progress: (d) => meProgressCard(d), view: (v) => { meProgView = v; }, report: (d, id) => { meReport(d, id); return main.innerHTML; } };`, ctx);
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

// ---- the improvement graph ----
const ran = (round, pace, place, extra = {}) => ({ contest_id: round, round, title: `R${round}`, sport: 'Running', status: 'finished', start_at: day(round * 10 - 90), entered: true,
  result: { status: 'finished', distance: '5K', elapsed: '23:00.0', elapsed_ms: pace * 5000, pace_ms_per_km: pace * 1000, points: 10, distance_place: place, distance_count: 101, lap_times_ms: [], ...extra } });
const ahead = (round, extra = {}) => ({ contest_id: round, round, title: `R${round}`, sport: 'Running', status: 'active', start_at: day(round * 10), entered: false, ...extra });
const graph = (races, extra = {}) => { const d = DATA({ races, ...extra }), whole = page.draw(d), h = page.progress(d); assert.ok(whole.includes(`<div id="me-prog">${h}</div>`)); return h; };
const dots = (h) => [...h.matchAll(/<circle class="(best|)" cx="(\d+)" cy="(\d+)"/g)].map((m) => ({ best: !!m[1], x: +m[2], y: +m[3] }));
const chipOf = (h) => { const m = h.match(/<span class="verdict (v-\w+)">([^<]*)</); return [m[1], m[2]]; };

test('getting better: a runner sees the pace, a faster race is higher, the best one is marked', () => {
  page.mine([{ league_id: 5, bib: '551', name: 'Dana' }]); page.view('pace');
  const h = graph([ran(1, 286, 41), ran(2, 279, 36), ran(3, 281, 38), ran(4, 276, 31), ahead(5), ahead(6)]);
  assert.match(text(h), /השיפור שלי/);
  assert.match(text(h), /4:36 לק"מ, השיא שלך העונה/);
  assert.match(text(h), /מרוצי +5K +בלבד/);
  assert.deepEqual(chipOf(h), ['v-yes', '▲ מהיר ב-10 שנ׳ לק"מ']);
  const d = dots(h);
  assert.equal(d.length, 4);
  assert.deepEqual(d.map((x) => x.best), [false, false, false, true]);
  assert.ok(d[1].y < d[0].y && d[2].y > d[1].y && d[3].y < d[2].y);
  assert.ok(d[0].x > d[3].x); // Hebrew: the season runs from right to left
  assert.match(h, /data-prog="pace" aria-pressed="true"/);
  assert.match(h, /aria-label="R1 4:46, R2 4:39, R3 4:41, R4 4:36"/);
  assert.match(h, /class="r off"[^>]*>R5</);

  page.view('field');
  const f = graph([ran(1, 286, 41), ran(2, 279, 36), ran(3, 281, 38), ran(4, 276, 31), ahead(5), ahead(6)]);
  assert.match(text(f), /70% מהרצים ב- ?5K סיימו אחריך/);
  assert.deepEqual(chipOf(f), ['v-yes', '▲ 10%']);
  page.view('pace');
});

test('getting better: slower is said calmly, a second or two is not a cliff', () => {
  const h = graph([ran(1, 276, 31), ran(2, 278, 31)]);
  assert.deepEqual(chipOf(h), ['v-maybe', '▼ איטי ב-2 שנ׳ לק"מ']);
  assert.match(text(h), /4:38 לק"מ, בתחרות האחרונה/);
  const [a, b] = dots(h);
  assert.ok(b.y > a.y && b.y - a.y < 16);
  assert.deepEqual(chipOf(graph([ran(1, 276, 31), ran(2, 276, 31)])), ['v-no', 'ללא שינוי']);
});

test('getting better: a race with no time is a gap that says why, and other distances are not mixed in', () => {
  const quit = ran(2, 0, null, { status: 'DNF' });
  const h = graph([ran(1, 286, 41), quit, { ...ahead(3), status: 'finished' }, ran(4, 276, 31)]);
  assert.equal(dots(h).length, 2);
  assert.match(h, /class="l gap"/);
  assert.match(h, />DNF</);
  assert.match(h, />לא רצת</);
  const ten = graph([ran(1, 286, 41), ran(2, 310, 20, { distance: '10K<' }), ran(3, 276, 31)]);
  assert.equal(dots(ten).length, 2);
  assert.match(ten, />10K&lt;<\/text>/);
  // a race still being checked gives nothing away
  const hid = graph([ran(1, 286, 41), { ...ran(2, 200, 1), hidden: true }, ran(3, 276, 31)]);
  assert.equal(dots(hid).length, 2);
  assert.doesNotMatch(hid, /3:20|לא רצת/);
});

test('getting better: a rider is measured only against the others, never by time', () => {
  const bike = [ran(1, 286, 41), ran(2, 279, 21)].map((r) => ({ ...r, sport: 'MTB — Cross-country (XCO)' }));
  const h = graph(bike, { league: { id: 5, name: 'L', preset: 'mtb' } });
  assert.match(text(h), /80% מהרוכבים סיימו אחריך/);
  assert.doesNotMatch(h, /data-prog/);
  assert.match(text(h), /ולא לפי זמן/);
});

test('getting better: one race is a promise, none is nothing; a followed number is third person', () => {
  assert.match(text(graph([ran(1, 286, 41), ahead(2)])), /הגרף יופיע אחרי התחרות הבאה שלך/);
  assert.equal(graph([ran(1, 286, 41)]), '');
  assert.equal(graph([ahead(1), ahead(2)]), '');
  page.mine([{ league_id: 5, bib: '7', name: 'Omer' }, { league_id: 5, bib: '551', name: 'Dana' }]);
  const h = text(graph([ran(1, 286, 41), { ...ahead(2), status: 'finished' }, ran(3, 276, 31)]));
  assert.match(h, /לא רץ/);
  assert.doesNotMatch(h, /שלי|שלך|אחריך|לא רצת/);
  page.mine([]);
});
