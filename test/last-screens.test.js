'use strict';

// The screens that open over a page, and the ones with nothing to show
// (public/app.js), run as the browser runs them: a league's team and rider, a
// result's crossings, the arrival times, and what a notification says.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const src = read('app.js');
const between = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const lang = { now: 'he' };
const ctx = vm.createContext({ lang, localStorage: { getItem: () => 'he', setItem() {} } });
vm.runInContext(`
  ${read('i18n.js')}
  globalThis.words = { I18N, use: (l) => { LANG = l; } };
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const arrow = () => '', compareCategories = (a, b) => (a < b ? -1 : 1);
  let opened = null; const closeModal = () => {}, wireModalLinks = () => {}, openModal = (title, html) => { opened = { title, html }; return {}; };
  ${between('function isFemaleW', '// Sports scored on a single crossing')}
  ${between('function racerMatches', 'function wireRacerSearch')}
  ${between('const leagueView', 'async function viewLeague(')}
  ${between('function rosterKeyOf', '// The team standings as a leaderboard')}
  ${between('// "Today", "tomorrow"', "// The league's rounds down a line")}
  let currentLeague = null;
  ${between('function racerLink', '// Delegate clicks/keydowns on racer')}
  ${between('const modalTiles', '// Global dismissals')}
  ${between('function crossingRows', '// Organizer result editor')}
  ${between('const arrivalView', '// distance -> ordered category groups')}
  ${between('function notifText', 'let notifTimer')}
  ${between('const SERVER_SAYS', '// ---------- auth')}
  ${between('function emptyPage', '// A link to another page opens it')}
  ${between('function placeName', '// Modal map: click')}
  ${between('const MEDALS', 'const overallPodium')}
  ${between('function finishedWinners', '// "📄 תוצאות חיצוניות"')}
  globalThis.page = { finishedWinners, placeName, shortPlace, crossingRows, arrivalView, arrivalTimesTable, notifText, SERVER_SAYS, serverSays, raceNotFound, racePrivate,
    team: (l, x) => { currentLeague = l; openTeamModal(x); return opened; }, racer: (l, b) => { currentLeague = l; opened = null; openRacerModal(b); return opened; } };
`, ctx);
const { page, words } = ctx;
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const items = (html) => [...html.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => text(m[1]));

const day = (n) => new Date(Date.now() + n * 864e5).toISOString();
const LEAGUE = () => ({
  league: { id: 5 },
  races: [
    { contest_id: 1, round: 1, title: 'One', status: 'finished', start_at: day(-40) },
    { contest_id: 2, round: 2, title: 'Two', status: 'finished', start_at: day(-10) },
    { contest_id: 3, round: 3, title: 'Checked', status: 'finished', hidden: true, start_at: day(-1) },
    { contest_id: 4, round: 4, title: 'Next', status: 'active', start_at: day(3) },
    { contest_id: 6, round: 5, title: 'Far', status: 'active', start_at: '2099-03-06T07:00:00Z' },
  ],
  teams: [{ team: 'B', total: 40 }, { team: 'A "1"', total: 31 }],
  individual: [
    { distance: '5K', gender: 'Male', category: 'עד 44', rows: [
      { bib: '7', name: 'Seven', team: 'B', per_race: { 1: 20 }, counted_ids: [1], total: 20 },
      { bib: '8', name: 'Eight', team: 'A "1"', per_race: { 1: 4, 2: 18 }, counted_ids: [2], total: 18 }] },
    { distance: '10K', gender: 'Female', category: '', rows: [{ bib: '9', name: 'Nine', team: 'A "1"', per_race: { 1: 19 }, counted_ids: [1], total: 19 }] },
  ],
  roster: [
    { bib: '8', name: 'Eight', team: 'A "1"', statuses: {} },
    { bib: '9', name: 'Nine', team: 'A "1"', statuses: { 2: 'DNF' } },
    { bib: '11', name: 'No points', team: 'A "1"', distance: '5K', gender: 'Male', category: 'עד 44', statuses: { 1: 'DNS' } }],
});

test('a team: its place, every rider of it by points, and the ones without any last', () => {
  const { html } = page.team(LEAGUE(), 'A "1"');
  assert.match(text(html), /^2 מקום בליגה 31 נקודות 3 חברי קבוצה/);
  assert.deepEqual(items(html), ['#9 Nine 10K · נשים R1 19 R2 DNF 19', '#8 Eight 5K · גברים עד 44 R1 4 R2 18 18', '#11 No points 5K · גברים עד 44 R1 DNS R2 – –']);
  assert.match(html, /class="drop" title="One"/); // 4 points that are not in the total
  assert.match(html, /אינן נספרות/);
  assert.doesNotMatch(html, /Checked/); // a race still being checked is not shown as run
  assert.doesNotMatch(page.team(LEAGUE(), 'B').html, /אינן נספרות/);
});

test('a rider: every round, what is next and when, and a way to their own page', () => {
  const { html } = page.racer(LEAGUE(), '8');
  assert.match(text(html), /^8 A &quot;1&quot; 5K · גברים עד 44 2 מקום בקטגוריה 18 נקודות 2 מרוצים עם ניקוד/);
  assert.deepEqual(items(html).slice(0, 4), ['R1 One 4 נק׳', 'R2 Two 18 נק׳', 'R3 Checked 🔒 בבדיקה', 'R4 Next בעוד 3 ימים']);
  assert.match(html, /href="#\/me\/5\/8"/);
  assert.doesNotMatch(html, /#\/results\/(3|4|6)"/); // only a race with results to see is a link
  assert.match(text(page.racer(LEAGUE(), '11').html), /11 .*? – מקום בקטגוריה 0 נקודות 0 מרוצים[\s\S]*R1 One DNS R2 Two –/);
  assert.equal(page.racer(LEAGUE(), '404'), null);
});

test('a crossing says which lap it is, or that it was not counted, and who recorded it', () => {
  const gun = Date.parse('2026-12-25T07:00:00Z');
  const at = (id, s, extra = {}) => ({ id, read_at: new Date(gun + s * 1000).toISOString(), reader_name: 'Timing app', reader_location: '', ...extra });
  const reads = [at(1, 700), at(2, 712), at(3, 1405.04, { manual: 1 }), at(4, 2100, { reader_name: 'Manual entry', reader_location: 'manual', manual: 1 })];
  const row = { status: 'finished', lap_ms: [700000, 1405040, 2100000] };
  const say = (r, x = reads) => Array.from(page.crossingRows(r, x, gun), (c) => `${c.name} / ${c.note}`);
  assert.deepEqual(say(row), ['הקפה 1 / נקלט בטאבלט', 'חציה / נקלט בטאבלט · לא נספרה', 'הקפה 2 / נקלט בטאבלט · הזמן תוקן ידנית', '🏁 סיום / הוקלד ידנית']);
  assert.equal(say({ ...row, status: 'DNF' })[3], 'הקפה 3 / הוקלד ידנית'); // laps, and no finish
  assert.equal(say({ ...row, corrected: true })[0], 'חציה / נקלט בטאבלט'); // the sheet's laps are not the chip's
  assert.equal(say(row, [at(1, 700, { reader_name: 'Gate <2>' })])[0], 'הקפה 1 / <bdi>Gate &lt;2></bdi>');
  assert.equal(page.crossingRows(row, reads, null)[0].at, null); // no gun: nothing to measure from
});

test('arrival times: finishes in the order they happened, or every lap', () => {
  const r = (bib, distance, lap_ms, extra = {}) => ({ bib, participant: 'R' + bib, distance, lap_ms, status: 'finished', wave_started_at: '2026-12-25T05:00:00Z', ...extra });
  const rows = [r('1', '5K', [60000, 130000]), r('2', '10K', [50000, 120500]), r('3', '5K', [1000], { status: 'DNF' })];
  assert.deepEqual(items(page.arrivalTimesTable(rows)), ['1 07:02:00.5 R2 #2 10K · 🏁 סיום 2:00.5', '2 07:02:10.0 R1 #1 5K · 🏁 סיום 2:10.0']);
  Object.assign(page.arrivalView, { laps: true, dist: '5K' });
  assert.deepEqual(items(page.arrivalTimesTable(rows)), ['1 07:01:00.0 R1 #1 5K · הקפה 1/2 1:00.0', '2 07:02:10.0 R1 #1 5K · 🏁 סיום 2:10.0']);
  Object.assign(page.arrivalView, { laps: false, dist: '' });
  assert.doesNotMatch(page.arrivalTimesTable([rows[0]]), /data-arr="dist/); // one distance: nothing to pick
});

test('a notification is read in the language of the site', () => {
  const stored = [
    { type: 'checkpoint_access', message: 'You can now operate checkpoints for "מרוץ "הרים" 1"' },
    { type: 'registration', message: 'New registration awaiting approval: Dana (d@example.com)' },
    { type: 'account_approved', message: 'You are now an administrator.' },
    { type: 'account_approved', message: 'Your account has been approved — you can now log in.' },
    { type: 'contest_finished', message: 'Voting has ended for "One" — results are out' },
    { type: 'other', message: 'As it was stored' }];
  assert.deepEqual(stored.map((n) => page.notifText(n)), ['קיבלת גישה להפעיל נקודות ביקורת במרוץ "מרוץ "הרים" 1"', 'הרשמה חדשה מחכה לאישור: Dana (d@example.com)',
    'קיבלת הרשאת מנהל', 'החשבון שלך אושר', 'המרוץ "One" הסתיים והתוצאות פורסמו', 'As it was stored']);
  words.use('en');
  assert.equal(page.notifText(stored[0]), 'You can now operate checkpoints in "מרוץ "הרים" 1"');
  words.use('he');
});

test("the server's own words are translated, and still the ones it says", () => {
  const server = ['auth.js', 'routes/users.js', 'routes/contests.js'].map((f) => fs.readFileSync(path.join(__dirname, '../server', f), 'utf8')).join();
  for (const [said, key] of Object.entries(page.SERVER_SAYS)) {
    assert.ok(server.includes(`'${said}'`), said);
    for (const l of ['en', 'he']) assert.ok(words.I18N[l][key], `${l} ${key}`);
  }
  assert.equal(page.serverSays('invalid credentials'), 'האימייל או הסיסמה לא נכונים.');
  assert.equal(page.serverSays('something new'), 'something new');
});

test('a race that is not there says so and leads to the results', () => {
  assert.match(text(page.raceNotFound()), /המרוץ לא נמצא .* לכל התוצאות$/);
  assert.match(page.raceNotFound(), /href="#\/finished"/);
  assert.match(text(page.racePrivate()), /^🔒 התוצאות של המרוץ הזה בבדיקה/);
});

test('every word the pages ask for exists in both languages', () => {
  const used = new Set(['app.js', 'video.js', 'mybib.js'].flatMap((f) => [...read(f).matchAll(/\bt\('([a-z][a-z0-9_]*)'/g)].map((m) => m[1])).filter((k) => !k.endsWith('_')));
  for (const l of ['en', 'he']) assert.deepEqual([...used].filter((k) => words.I18N[l][k] === undefined), [], l);
});

test("a finished race's card: three with medals, a cycling podium's 4th and 5th in a small line", () => {
  const top = ['A', 'B', 'C', 'D <x>', 'E'].map((participant, i) => ({ participant, elapsed: `1:0${i}.0` }));
  const card = (n, winners = []) => page.finishedWinners({ top: top.slice(0, n), winners });
  assert.equal(text(card(5)), '🥇 A 1:00.0 🥈 B 1:01.0 🥉 C 1:02.0 4. D &lt;x> 1:03.0 5. E 1:04.0');
  assert.equal(card(5).match(/fc-more/g).length, 1);
  assert.match(text(card(4)), /4\. D &lt;x> 1:03\.0$/);
  assert.doesNotMatch(card(3), /fc-more/);
  assert.equal(card(0), '');
  assert.equal(text(card(3, [{ distance: '10K', ...top[0] }, { distance: '5K', ...top[1] }])), '10K 🥇 A 1:00.0 5K 🥇 B 1:01.0');
});

test('no field on a phone is small enough for an iPhone to zoom in on', () => {
  assert.match(read('styles.css'), /@media \(max-width: 760px\), \(pointer: coarse\) \{\s*input:not\(#me-bib\), select, textarea \{ font-size: 16px !important; \}/);
});

test('a place picked on the map is named shortly, in the language of the site', () => {
  assert.equal(page.placeName({ display_name: 'קריית גת, נפת אשקלון, מחוז הדרום, ישראל', address: { city: 'קריית גת' } }), 'קריית גת');
  assert.equal(page.placeName({ display_name: 'פארק נחל, באר שבע, מחוז הדרום', address: { city: 'באר שבע' } }), 'פארק נחל, באר שבע');
  assert.equal(page.placeName({ error: 'Unable to geocode' }), ''); // the coordinates stay
  // Those stored with their districts before: the place alone, on the site and in the bot.
  const bot = require('vm').runInNewContext(`(${require('fs').readFileSync(require('path').join(__dirname, '../server/telegram.js'), 'utf8').match(/function shortPlace[\s\S]*?\n}/)[0]})`);
  for (const short of [page.shortPlace, bot]) {
    assert.equal(short('Sdot Negev Regional Council, Beersheba Subdistrict, South District'), 'Sdot Negev Regional Council');
    assert.equal(short('קריית גת, נפת אשקלון, מחוז הדרום'), 'קריית גת');
    assert.equal(short('פארק נחל, באר שבע'), 'פארק נחל, באר שבע'); // no district: as it was typed
    assert.equal(short('יער להב'), 'יער להב');
    assert.equal(short(null), '');
  }
  assert.match(src, /nominatim[^`]*accept-language=\$\{LANG\}/);
});

test('a date field keeps to its box on an iPhone, its day before its hour', () => {
  const css = read('styles.css'), rule = css.match(/input:is\(\[type=date\], \[type=datetime-local\], \[type=time\]\) \{([^}]*)\}/);
  for (const want of ['-webkit-appearance: none', 'box-sizing: border-box', 'min-width: 0', 'direction: ltr']) assert.ok(rule[1].includes(want), want);
  for (const m of src.matchAll(/<input[^>]*(?:name="location"|id="l-location"|id="cp-location")[^>]*/g)) assert.match(m[0], /dir="auto"/);
});
