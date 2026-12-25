'use strict';

// Results notifications for "My number" (Web Push). A phone or browser gets
// them for one number, the runner's own (the others it keeps are competitors
// being watched, and stay quiet). When a league race's results go up: the
// place, the time, the points, and where it leaves them in the league — and a
// tap opens that race's report.
//
// No account is needed: a subscription is the browser's push endpoint plus the
// numbers it follows. Nothing is sent until the race is finished AND public
// (a race under review stays quiet until it is published), and each race is
// announced once. Subscriptions remember which site they were made on
// (BASE_PATH), so staging — which gets a copy of production's database — never
// notifies production's followers, and production never notifies staging's.

const express = require('express');
const webpush = require('web-push');
const { db } = require('./db');
const { leagueShift } = require('./league-odds');

const BASE = (process.env.BASE_PATH || '').replace(/\/+$/, '');
// The first number a device sends is the runner's own. A page kept from before
// this was so may still send them all: the rest are left out.
const MAX_FOLLOWS = 1;
// Results often get a quick fix right after the race is closed: wait a little.
const GRACE_MINUTES = 2;

db.exec(`
  CREATE TABLE IF NOT EXISTS push_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
    base TEXT NOT NULL DEFAULT '', lang TEXT NOT NULL DEFAULT 'he',
    created_at TEXT NOT NULL DEFAULT (datetime('now')), last_sent_at TEXT);
  CREATE TABLE IF NOT EXISTS push_follows (
    endpoint TEXT NOT NULL REFERENCES push_subs(endpoint) ON DELETE CASCADE,
    league_id INTEGER NOT NULL, bib TEXT NOT NULL,
    PRIMARY KEY (endpoint, league_id, bib));
  CREATE TABLE IF NOT EXISTS push_races (contest_id INTEGER PRIMARY KEY, sent_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS push_sent (
    kind TEXT NOT NULL, contest_id INTEGER NOT NULL, endpoint TEXT NOT NULL, bib TEXT NOT NULL,
    sent_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (kind, contest_id, endpoint, bib));
`);
// Which notifications a device wants (JSON; a kind left out is on).
try { db.exec(`ALTER TABLE push_subs ADD COLUMN kinds TEXT NOT NULL DEFAULT ''`); }
catch (err) { if (!/duplicate column/.test(String(err.message))) throw err; }

// The same for devices that subscribed with several numbers: their own is the
// one written first.
db.exec('DELETE FROM push_follows WHERE rowid NOT IN (SELECT MIN(rowid) FROM push_follows GROUP BY endpoint)');

// The four kinds, each its own switch on the device:
//  finish   — "you finished": within a minute of crossing the line, while the race is still on
//  reminder — the evening before a race the number is entered in
//  passed   — results are up and someone went past them in the league
//  report   — results are up: place, time, points, league place
const KINDS = ['finish', 'reminder', 'passed', 'report'];
function cleanKinds(raw) {
  const out = {};
  for (const k of KINDS) out[k] = !(raw && typeof raw === 'object' && raw[k] === false);
  return out;
}
function kindsOf(sub) {
  try { return cleanKinds(sub.kinds ? JSON.parse(sub.kinds) : {}); } catch { return cleanKinds({}); }
}
// Once per kind, race, device and number.
function claim(kind, contestId, endpoint, bib) {
  return db.prepare('INSERT OR IGNORE INTO push_sent (kind, contest_id, endpoint, bib) VALUES (?, ?, ?, ?)')
    .run(kind, contestId, endpoint, bib).changes > 0;
}

// Local time where the races are (the evening-before reminder goes by it).
const TZ = process.env.RACE_TZ || 'Asia/Jerusalem';
function toInstant(v) {
  const s = String(v || '');
  return /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s) ? new Date(s.replace(' ', 'T') + 'Z') : new Date(s);
}
function localParts(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, hm: `${String(Number(p.hour) % 24).padStart(2, '0')}:${p.minute}` };
}

const getState = (k) => (db.prepare('SELECT value FROM push_state WHERE key = ?').get(k) || {}).value;
const setState = (k, v) => db.prepare('INSERT INTO push_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);

// Races that finished before notifications existed are not news: mark them
// all as announced the first time this runs.
if (!getState('baseline')) {
  db.prepare(`INSERT OR IGNORE INTO push_races (contest_id) SELECT id FROM contests WHERE status = 'finished'`).run();
  setState('baseline', new Date().toISOString());
}

// VAPID keys: from the environment if set, else made once and kept in the
// database (so they survive a redeploy — a new key would orphan every
// subscription).
function vapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  let pub = getState('vapid_public'), priv = getState('vapid_private');
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    pub = k.publicKey; priv = k.privateKey;
    setState('vapid_public', pub); setState('vapid_private', priv);
  }
  return { publicKey: pub, privateKey: priv };
}
const KEYS = vapidKeys();
// The VAPID "subject" (who is sending) must be an https: or mailto: URL, or
// the library throws: the site's own address when it is https, else a stand-in.
function vapidSubject() {
  try {
    const u = new URL(process.env.PUBLIC_BASE_URL || '');
    if (u.protocol === 'https:') return u.origin;
  } catch { /* not set */ }
  return 'https://velogripscorer.local';
}
webpush.setVapidDetails(vapidSubject(), KEYS.publicKey, KEYS.privateKey);

// Only the browsers' own push services: the server POSTs to the endpoint, so
// an arbitrary URL there would let anyone make it call any address.
const PUSH_HOSTS = [/(^|\.)fcm\.googleapis\.com$/, /(^|\.)android\.googleapis\.com$/, /(^|\.)push\.apple\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
function validEndpoint(e) {
  try {
    const u = new URL(String(e || ''));
    return u.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch { return false; }
}

// ---- wording (the language the follower chose on the site) ----
const WORDS = {
  he: {
    place: 'מקום {p} בקטגוריה', overall: '🏅 מקום {p} כללי', pts: '+{n} נק׳', league: 'מקום {p} בליגה',
    up: '▲', down: '▼', dnf: 'לא סיים', dns: 'לא זינק', dsq: 'נפסל',
    test_title: '🔔 ההתראות פעילות', test_body: 'נודיע לך כשיעלו תוצאות של {who}.',
    finish_title: '🏁 סיימת! {race}', finish_body: '{who}: {time} · מקום {p} בקטגוריה (תוצאה זמנית)',
    reminder_title: '📅 מחר: {race}', reminder_start: 'זינוק {hm}',
    passed_title: '⚠️ ירדת למקום {p} בליגה', passed_one: '{names} עקף אותך', passed_many: '{names} עקפו אותך',
    passed_body: '{who}: {passed} אחרי {race} (מקום {from} ← {to}).',
  },
  en: {
    place: '{p} in category', overall: '🏅 {p} overall', pts: '+{n} pts', league: '{p} in the league',
    up: '▲', down: '▼', dnf: 'Did not finish', dns: 'Did not start', dsq: 'Disqualified',
    test_title: '🔔 Notifications are on', test_body: 'We will tell you when results for {who} are up.',
    finish_title: '🏁 You finished! {race}', finish_body: '{who}: {time} · {p} in category (provisional)',
    reminder_title: '📅 Tomorrow: {race}', reminder_start: 'start {hm}',
    passed_title: '⚠️ Down to {p} in the league', passed_one: '{names} passed you', passed_many: '{names} passed you',
    passed_body: '{who}: {passed} after {race} ({from} → {to}).',
  },
};
const w = (lang, key, vars = {}) => String((WORDS[lang] || WORDS.he)[key]).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

/** The notification for one followed number in one race, or null. */
function messageFor(report, contestId, lang) {
  const race = report.races.find((r) => r.contest_id === contestId);
  if (!race || race.hidden || !race.result) return null;
  const res = race.result;
  const name = `#${report.rider.bib} ${report.rider.name}`;
  const parts = [];
  if (res.status === 'finished') {
    parts.push(w(lang, 'place', { p: res.category_place }), res.elapsed);
    if (res.distance_place && res.distance_place <= (res.overall_podium || 3)) parts.push(w(lang, 'overall', { p: res.distance_place }));
  } else if (['DNF', 'DNS', 'DSQ'].includes(res.status)) {
    parts.push(w(lang, res.status.toLowerCase()));
  } else return null; // still out on course: nothing to say yet
  if (res.points) parts.push(w(lang, 'pts', { n: res.points }));
  const la = res.league_after;
  if (la) {
    const arrow = la.prev_place && la.place !== la.prev_place ? ' ' + w(lang, la.place < la.prev_place ? 'up' : 'down') : '';
    parts.push(w(lang, 'league', { p: la.place }) + arrow);
  }
  return {
    title: `🏁 ${race.title}`,
    body: `${name}: ${parts.join(' · ')}`,
    url: `${BASE}/#/me/${report.league.id}/${encodeURIComponent(report.rider.bib)}/${contestId}`,
    tag: `vgs-${contestId}-${report.rider.bib}`,
  };
}

async function send(sub, payload) {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload), { TTL: 24 * 3600 }
    );
    db.prepare(`UPDATE push_subs SET last_sent_at = datetime('now') WHERE endpoint = ?`).run(sub.endpoint);
    return true;
  } catch (err) {
    // Gone: the browser unsubscribed or the app was removed. Forget it.
    if (err && (err.statusCode === 404 || err.statusCode === 410)) {
      db.prepare('DELETE FROM push_follows WHERE endpoint = ?').run(sub.endpoint);
      db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(sub.endpoint);
    } else {
      console.warn('[push] send failed:', (err && (err.statusCode || err.message)) || err);
    }
    return false;
  }
}

let leaguesMod = null; // required lazily: routes/leagues pulls in most of the app
function leagues() { return leaguesMod || (leaguesMod = require('./routes/leagues')); }

/** Announce every league race whose results just went up. Returns how many sent. */
async function sweep(sender = send) {
  const due = db.prepare(`
    SELECT c.id FROM contests c
     WHERE c.status = 'finished' AND c.visibility = 'public'
       AND c.id IN (SELECT contest_id FROM league_races)
       AND c.id NOT IN (SELECT contest_id FROM push_races)
       AND datetime(COALESCE(c.finished_at, c.results_at, c.end_at, c.start_at)) <= datetime('now', ?)`)
    .all(`-${GRACE_MINUTES} minutes`);
  let sent = 0;
  for (const { id } of due) {
    // Claim it first: a slow send must not announce the race twice.
    if (!db.prepare('INSERT OR IGNORE INTO push_races (contest_id) VALUES (?)').run(id).changes) continue;
    const follows = db.prepare(`
      SELECT f.league_id, f.bib, s.endpoint, s.p256dh, s.auth, s.lang, s.kinds
        FROM push_follows f JOIN push_subs s ON s.endpoint = f.endpoint
       WHERE s.base = ? AND f.league_id IN (SELECT league_id FROM league_races WHERE contest_id = ?)`).all(BASE, id);
    const reports = new Map(); // league|bib -> report (several phones may follow one rider)
    for (const f of follows) {
      const key = `${f.league_id}|${f.bib}`;
      if (!reports.has(key)) {
        const league = leagues().getLeague(f.league_id);
        let report = null;
        try { report = league ? leagues().riderReport(league, f.bib, null) : null; } catch (err) { console.warn('[push] report failed:', err.message); }
        reports.set(key, report);
      }
      const report = reports.get(key);
      if (!report) continue;
      const kinds = kindsOf(f);
      const msg = kinds.report ? messageFor(report, id, f.lang) : null;
      if (msg) { if (await sender(f, msg)) sent++; continue; }
      // No report for them (they did not race, or asked not to get one):
      // say so if someone went past them in the league.
      if (!kinds.passed) continue;
      const pm = passedMessage(f.league_id, f.bib, id, report, f.lang);
      if (pm && await sender(f, pm)) sent++;
    }
  }
  return sent;
}

// "Someone went past you" after race `contestId`, or null.
function passedMessage(leagueId, bib, contestId, report, lang) {
  const league = leagues().getLeague(leagueId);
  if (!league) return null;
  const { races, settings } = leagues().leagueSeason(league, null);
  const shift = leagueShift({ races, settings, bib, contestId });
  if (!shift || !shift.passers.length) return null;
  const race = races.find((r) => r.contest.id === contestId);
  const names = shift.passers.slice(0, 3).map((x) => x.name).join(', ') + (shift.passers.length > 3 ? '…' : '');
  return {
    title: w(lang, 'passed_title', { p: shift.to }),
    body: w(lang, 'passed_body', {
      who: `#${bib} ${report.rider.name}`, race: race ? race.contest.title : '',
      passed: w(lang, shift.passers.length > 1 ? 'passed_many' : 'passed_one', { names }),
      from: shift.from, to: shift.to,
    }),
    url: `${BASE}/#/me/${leagueId}/${encodeURIComponent(bib)}`,
    tag: `vgs-passed-${contestId}-${bib}`,
  };
}

// Follows of this site in the leagues of race `contestId` that want `kind`.
function followsFor(contestId, kind) {
  return db.prepare(`
    SELECT f.league_id, f.bib, s.endpoint, s.p256dh, s.auth, s.lang, s.kinds
      FROM push_follows f JOIN push_subs s ON s.endpoint = f.endpoint
     WHERE s.base = ? AND f.league_id IN (SELECT league_id FROM league_races WHERE contest_id = ?)`)
    .all(BASE, contestId).filter((f) => kindsOf(f)[kind]);
}

/** "You finished": a followed number crossing the line of a league race that
 *  is still on (public, a gun fired in the last 12 hours). Provisional — the
 *  report comes when the race is closed. */
async function sweepFinishes(sender = send) {
  const live = db.prepare(`
    SELECT c.* FROM contests c
     WHERE c.status != 'finished' AND c.visibility = 'public' AND c.live_held = 0
       AND c.id IN (SELECT contest_id FROM league_races)
       AND EXISTS (SELECT 1 FROM waves w WHERE w.contest_id = c.id AND w.started_at IS NOT NULL
                     AND datetime(w.started_at) >= datetime('now', '-12 hours'))`).all();
  let sent = 0;
  for (const contest of live) {
    const follows = followsFor(contest.id, 'finish');
    if (!follows.length) continue;
    let results;
    try { results = computeRaceResults()(contest); } catch (err) { console.warn('[push] live results failed:', err.message); continue; }
    for (const f of follows) {
      const r = results.find((x) => String(x.bib || '').trim() === f.bib && !x.league_no_show);
      if (!r || r.status !== 'finished') continue;
      if (!claim('finish', contest.id, f.endpoint, f.bib)) continue;
      const msg = {
        title: w(f.lang, 'finish_title', { race: contest.title }),
        body: w(f.lang, 'finish_body', { who: `#${f.bib} ${r.participant || ''}`.trim(), time: r.elapsed, p: r.category_rank || '–' }),
        url: `${BASE}/#/me/${f.league_id}/${encodeURIComponent(f.bib)}/${contest.id}`,
        tag: `vgs-finish-${contest.id}-${f.bib}`,
      };
      if (await sender(f, msg)) sent++;
    }
  }
  return sent;
}

/** The evening before (from 18:00 local): a league race tomorrow that a
 *  followed number is entered in — the start time, the wave, the distance. */
async function sweepReminders(sender = send, now = new Date()) {
  const here = localParts(now);
  if (here.hour < 18) return 0;
  const tomorrow = localParts(new Date(now.getTime() + 24 * 3600e3)).ymd;
  const upcoming = db.prepare(`
    SELECT c.* FROM contests c
     WHERE c.status != 'finished' AND c.visibility = 'public' AND c.start_at IS NOT NULL
       AND c.id IN (SELECT contest_id FROM league_races)
       AND datetime(c.start_at) BETWEEN datetime(?, '-1 day') AND datetime(?, '+3 days')`).all(now.toISOString(), now.toISOString())
    .filter((c) => localParts(toInstant(c.start_at)).ymd === tomorrow);
  let sent = 0;
  for (const contest of upcoming) {
    const at = localParts(toInstant(contest.start_at));
    for (const f of followsFor(contest.id, 'reminder')) {
      const entry = db.prepare(`SELECT a.distance, w.name AS wave FROM tag_assignments a LEFT JOIN waves w ON w.id = a.wave_id
                                 WHERE a.contest_id = ? AND TRIM(a.bib) = ? LIMIT 1`).get(contest.id, f.bib);
      if (!entry) continue; // not on this race's start list
      if (!claim('reminder', contest.id, f.endpoint, f.bib)) continue;
      const bits = [];
      if (at.hm !== '00:00') bits.push(w(f.lang, 'reminder_start', { hm: at.hm })); // a date-only race has no start time
      if (entry.wave) bits.push(entry.wave);
      if (entry.distance) bits.push(entry.distance);
      bits.push(`#${f.bib}`);
      const msg = {
        title: w(f.lang, 'reminder_title', { race: contest.title }),
        body: bits.join(' · '),
        url: `${BASE}/#/me/${f.league_id}/${encodeURIComponent(f.bib)}`,
        tag: `vgs-reminder-${contest.id}-${f.bib}`,
      };
      if (await sender(f, msg)) sent++;
    }
  }
  return sent;
}

let raceResultsMod = null;
function computeRaceResults() { return (raceResultsMod || (raceResultsMod = require('./race-results'))).computeRaceResults; }

// ---- API ----
const router = express.Router();

router.get('/push/key', (req, res) => res.json({ key: KEYS.publicKey }));

function cleanFollows(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_FOLLOWS)
    .map((x) => ({ league_id: Number(x && x.league_id), bib: String((x && x.bib) || '').trim().slice(0, 16) }))
    .filter((x) => Number.isInteger(x.league_id) && x.league_id > 0 && x.bib);
}
function setFollows(endpoint, follows) {
  db.transaction(() => {
    db.prepare('DELETE FROM push_follows WHERE endpoint = ?').run(endpoint);
    const ins = db.prepare('INSERT OR IGNORE INTO push_follows (endpoint, league_id, bib) VALUES (?, ?, ?)');
    for (const f of follows) ins.run(endpoint, f.league_id, f.bib);
  })();
}

// Subscribe (or update): {subscription: {endpoint, keys: {p256dh, auth}}, follows: [{league_id, bib, name?}], lang, test}
router.post('/push/subscribe', (req, res) => {
  const sub = req.body && req.body.subscription;
  const endpoint = sub && sub.endpoint;
  const keys = (sub && sub.keys) || {};
  if (!validEndpoint(endpoint) || !keys.p256dh || !keys.auth) return res.status(400).json({ error: 'not a push subscription' });
  const lang = req.body.lang === 'en' ? 'en' : 'he';
  const follows = cleanFollows(req.body.follows);
  db.prepare(`INSERT INTO push_subs (endpoint, p256dh, auth, base, lang, kinds) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, base = excluded.base,
                lang = excluded.lang, kinds = excluded.kinds`)
    .run(endpoint, String(keys.p256dh), String(keys.auth), BASE, lang, JSON.stringify(cleanKinds(req.body.kinds)));
  setFollows(endpoint, follows);
  res.json({ ok: true, follows: follows.length });
  // A first notification right away, so they see it works.
  if (req.body.test && follows.length) {
    const names = (Array.isArray(req.body.follows) ? req.body.follows : []).slice(0, MAX_FOLLOWS)
      .map((x) => `#${String(x.bib || '').trim()}${x.name ? ' ' + String(x.name).slice(0, 40) : ''}`).join(', ');
    send({ endpoint, p256dh: String(keys.p256dh), auth: String(keys.auth) },
      { title: w(lang, 'test_title'), body: w(lang, 'test_body', { who: names }), url: `${BASE}/#/me`, tag: 'vgs-test' });
  }
});

// The numbers followed changed (one saved or removed on the device).
router.post('/push/follows', (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (!endpoint || !db.prepare('SELECT 1 FROM push_subs WHERE endpoint = ?').get(endpoint)) return res.status(404).json({ error: 'not subscribed' });
  const follows = cleanFollows(req.body.follows);
  setFollows(endpoint, follows);
  if (req.body.kinds) db.prepare('UPDATE push_subs SET kinds = ? WHERE endpoint = ?').run(JSON.stringify(cleanKinds(req.body.kinds)), endpoint);
  res.json({ ok: true, follows: follows.length });
});

router.post('/push/unsubscribe', (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (endpoint) {
    db.prepare('DELETE FROM push_follows WHERE endpoint = ?').run(String(endpoint));
    db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(String(endpoint));
  }
  res.json({ ok: true });
});

function start() {
  const tick = async () => {
    for (const job of [sweepFinishes, sweep, sweepReminders]) {
      try { await job(); } catch (err) { console.warn('[push] sweep failed:', err.message); }
    }
  };
  setInterval(tick, 60_000).unref();
}

module.exports = { router, sweep, sweepFinishes, sweepReminders, start, messageFor, validEndpoint, cleanKinds, publicKey: KEYS.publicKey };
