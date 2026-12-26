'use strict';

// The organizers' pages (public/app.js), run as the browser runs them: the
// start lists in the order they are needed, users with only the actions they
// may have, and the audit log by day.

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
  const LANG = 'en', avatar = () => '', sportLabel = (s) => s || '', isTimeOnlySport = (s) => /run/i.test(s || '');
  const toInstant = (v) => new Date(String(v).replace(' ', 'T') + 'Z'), clockOf = (iso) => iso.slice(11, 19);
  ${between('function shortPlace', '// Modal map: click')}
  ${between('const startListView', 'async function viewStartLists')}
  ${between('function startListsHtml', '// "⋯" on a card')}
  ${between('function userCard', '// Which leagues are open')}
  globalThis.page = { startListView, startListKind, startListOrder, startListsHtml, userCard, auditHtml };
`, ctx);
const { startListView, startListKind, startListOrder, startListsHtml, userCard, auditHtml } = ctx.page;

const day = (n) => new Date(Date.now() + n * 864e5).toISOString();
const race = (id, days, extra = {}) => ({ id, title: `Race ${id}`, sport: 'Running', start_at: day(days), status: 'active', racer_count: 5, location: '', league_names: '', league_id: null, ...extra });
const RACES = [
  race(1, 60, { league_names: 'South', league_id: 7 }), race(2, 5, { league_names: 'South', league_id: 7 }),
  race(3, -30, { status: 'finished', league_names: 'South', league_id: 7 }), race(4, -3, { status: 'finished', league_names: 'South', league_id: 7 }),
  race(5, -0.1, { location: 'Gilboa' }), race(6, 20, { title: 'A <b>name</b>' }),
];
const ids = (html) => [...html.matchAll(/data-row-id="(\d+)"/g)].map((m) => Number(m[1]));
const show = (view = {}, races = RACES) => { Object.assign(startListView, { q: '', kind: '' }, view); return startListsHtml(races, [{ id: 7, name: 'South' }, { id: 8, name: 'North' }]); };

test('the nearest race first, and the finished ones last, newest first', () => {
  assert.deepEqual(Array.from(startListOrder(RACES), (r) => r.id), [5, 2, 6, 1, 4, 3]);
  assert.deepEqual(RACES.map((r) => startListKind(r)), ['soon', 'soon', 'done', 'done', 'open', 'soon']);
});

test('under a header per league, the unattached last', () => {
  const html = show();
  assert.deepEqual(ids(html), [2, 1, 4, 3, 5, 6]);
  assert.match(html, /🏆 South<\/span> <small>4<[\s\S]*league_group_free<\/span> <small>2</);
  assert.doesNotMatch(show({}, RACES.slice(4)), /rp-sec/); // no league at all: a plain list
});

test('narrowed by kind and by name or place', () => {
  assert.deepEqual(ids(show({ kind: 'done' })), [4, 3]);
  assert.deepEqual(ids(show({ q: 'gil' })), [5]);
  assert.deepEqual(ids(show({ q: 'race', kind: 'soon' })), [2, 1]);
  assert.match(show({ q: 'nowhere' }), /rp_no_match/);
  assert.match(show({}, []), /no_contests/);
});

test('each list carries its status, its league and its actions', () => {
  const html = show({ q: 'race 3' });
  assert.match(html, /value="finished" selected/);
  assert.match(html, /assign-league" data-id="3" data-current="7"[\s\S]*value="7" selected/);
  for (const cls of ['list-dup', 'list-del', 'assign-status']) assert.match(html, new RegExp(`${cls}" data-id="3"`));
  assert.doesNotMatch(show(), /<b>name/); // a title is text
});

test('a user can be made an admin, banned or deleted; an admin is not deleted, nor oneself demoted', () => {
  const u = { id: 4, name: 'Dana', email: 'Dana@Example.com', role: 'marshal', reputation: 0, is_banned: 0 };
  const has = (html) => ['role', 'ban', 'del'].filter((k) => html.includes(`data-${k}="4"`));
  assert.deepEqual(has(userCard(u, false)), ['role', 'ban', 'del']);
  assert.deepEqual(has(userCard({ ...u, role: 'admin' }, false)), ['role', 'ban']);
  assert.deepEqual(has(userCard({ ...u, role: 'admin' }, true)), ['ban']);
  assert.match(userCard({ ...u, is_banned: 1 }, false), /us_banned[\s\S]*data-ban="4" data-to="0">us_unban/);
  assert.match(userCard(u, false), /data-find="dana dana@example.com"/);
});

test('the audit log: a header per day, and a search through all of it', () => {
  const log = [
    { id: 3, user_name: 'Dana', action: 'race.create', target_type: 'contest', target_id: 9, details: '<i>x</i>', created_at: '2026-12-25 10:20:30' },
    { id: 2, user_name: null, action: 'user.login', target_type: 'user', target_id: 1, details: '', created_at: '2026-12-25 09:00:00' },
    { id: 1, user_name: 'Omer', action: 'user.login', target_type: 'user', target_id: 2, details: '', created_at: '2026-12-23 09:00:00' },
  ];
  const html = auditHtml(log, '');
  assert.equal(html.match(/rp-sec/g).length, 2);
  assert.match(html, /10:20<\/time>/);
  assert.doesNotMatch(html, /<i>x/);
  assert.equal(auditHtml(log, 'LOGIN').match(/class="item au"/g).length, 2);
  assert.match(auditHtml(log, 'zzz'), /rp_no_match/);
});

test('an audit entry in words: what was done, to what, and by whom', () => {
  const entry = (action, extra = {}) => ({ id: 1, user_id: 1, user_name: 'Dana', action, target_type: 'contest', target_id: 9, target_name: 'Hills', details: '', created_at: '2026-12-25 10:20:30', ...extra });
  const say = (a) => auditHtml([a], '').replace(/<h3[\s\S]*?<\/h3>/, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.match(say(entry('contest.lap-targets', { details: '{"race_laps":3}' })), /au_contest_lap_targets|contest.lap-targets/);
  assert.match(say(entry('contest.lap-targets', { details: '{"race_laps":3}' })), /Hills · mg_laps_n:3/);
  assert.match(say(entry('tag.bulk_import', { details: '14 racers' })), /Hills · 14 racers/);
  assert.match(say(entry('wave.start_sync', { user_id: null, user_name: null, details: 'Elite @ 2026-12-25T06:30:00.123Z via reader 8' })), /Hills · Elite au_by_app/);
  assert.doesNotMatch(say(entry('user.login', { target_type: 'user', target_id: 1, target_name: 'Dana' })), /Dana.*Dana/);
  assert.match(say(entry('contest.delete', { target_name: null, details: 'Gone' })), /contest 9 · Gone/);
  // Whatever is shortened is still there in full.
  assert.match(auditHtml([entry('wave.start_sync', { details: 'Elite @ 2026-12-25T06:30:00.123Z via reader 8' })], ''), /title="wave.start_sync · contest 9 · Elite @ 2026-12-25T06:30:00.123Z via reader 8"/);
  assert.match(auditHtml([entry('contest.update')], 'hills'), /class="item au"/); // found by the race's name
});

test('every action the server logs has its words, in both languages', () => {
  const dir = path.join(__dirname, '../server'), files = [...fs.readdirSync(dir).filter((f) => f.endsWith('.js')), ...fs.readdirSync(path.join(dir, 'routes')).map((f) => 'routes/' + f)];
  const said = files.flatMap((f) => [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/auditLog\(([^\n]*)/g)].flatMap((m) => [...m[1].split(/, *'(?:contest|user|league|entry|system|runner|comment)'/)[0].matchAll(/'([a-z]+\.[a-z_.-]+)'/g)].map((x) => x[1])));
  const actions = new Set([...said, 'chip.add', 'chip.replace', 'admin.report_dismiss', 'admin.report_remove', 'admin.report_ban']);
  assert.ok(actions.size > 55, String(actions.size));
  const w = vm.createContext({ localStorage: { getItem: () => 'he', setItem() {} } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/i18n.js'), 'utf8') + ';globalThis.I = I18N;', w);
  for (const l of ['en', 'he']) assert.deepEqual([...actions].filter((a) => !w.I[l]['au_' + a.replace(/[.-]/g, '_')]), [], l);
});
