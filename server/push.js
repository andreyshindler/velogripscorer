'use strict';

// Results notifications for "My number" (Web Push). A phone or browser that
// follows one or more league numbers gets one notification per number when a
// league race's results go up: the place, the time, the points, and where it
// leaves them in the league — and a tap opens that race's report.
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

const BASE = (process.env.BASE_PATH || '').replace(/\/+$/, '');
const MAX_FOLLOWS = 10;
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
`);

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
  },
  en: {
    place: '{p} in category', overall: '🏅 {p} overall', pts: '+{n} pts', league: '{p} in the league',
    up: '▲', down: '▼', dnf: 'Did not finish', dns: 'Did not start', dsq: 'Disqualified',
    test_title: '🔔 Notifications are on', test_body: 'We will tell you when results for {who} are up.',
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
      SELECT f.league_id, f.bib, s.endpoint, s.p256dh, s.auth, s.lang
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
      const msg = report && messageFor(report, id, f.lang);
      if (msg && await sender(f, msg)) sent++;
    }
  }
  return sent;
}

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
  db.prepare(`INSERT INTO push_subs (endpoint, p256dh, auth, base, lang) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, base = excluded.base, lang = excluded.lang`)
    .run(endpoint, String(keys.p256dh), String(keys.auth), BASE, lang);
  setFollows(endpoint, follows);
  res.json({ ok: true, follows: follows.length });
  // A first notification right away, so they see it works.
  if (req.body.test && follows.length) {
    const names = (Array.isArray(req.body.follows) ? req.body.follows : []).slice(0, 3)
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
  const tick = () => { sweep().catch((err) => console.warn('[push] sweep failed:', err.message)); };
  setInterval(tick, 60_000).unref();
}

module.exports = { router, sweep, start, messageFor, validEndpoint, publicKey: KEYS.publicKey };
