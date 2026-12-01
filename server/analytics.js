'use strict';

// Site traffic, counted by the site itself — no third party, no cookies.
//
// Every page the public site shows sends one "hit" (POST /api/hit); a page
// that stays open on a race sends a small "ping" every 30 s so we know how
// many people are watching right now. A visitor is a hash of a salt that
// changes every day, the IP and the browser: it tells two visitors apart on
// one day and is useless for following anyone across days. The IP itself is
// never stored. Crawlers and link-preview bots are dropped, and so are signed-
// in admins (the organizer checking their own pages is not traffic).
//
// Days are Israel days (Asia/Jerusalem): a race-day spike lands on race day.

const crypto = require('crypto');
const { db } = require('./db');

const TZ = 'Asia/Jerusalem';
const RETAIN_DAYS = 400;

/** YYYY-MM-DD of `ms` in Israel. */
function dayOf(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(ms));
}
/** Hour 0-23 of `ms` in Israel. */
function hourOf(ms) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
}
/** Day of week 0 (Sunday) - 6 of `ms` in Israel. */
function weekdayOf(ms) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(new Date(ms));
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd);
}
/** The day `n` days before `day` (YYYY-MM-DD). */
function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---- who is visiting ----

const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegrambot|preview|headless|lighthouse|curl|wget|python|node-fetch|axios|monitor|uptime/i;
function isBot(ua) { return !ua || BOT_UA.test(ua); }

const saltCache = new Map();
function saltFor(day) {
  if (saltCache.has(day)) return saltCache.get(day);
  let row = db.prepare('SELECT salt FROM analytics_salts WHERE day = ?').get(day);
  if (!row) {
    db.prepare('INSERT OR IGNORE INTO analytics_salts (day, salt) VALUES (?, ?)').run(day, crypto.randomBytes(16).toString('hex'));
    row = db.prepare('SELECT salt FROM analytics_salts WHERE day = ?').get(day);
    // Yesterday's salt is all a visitor id can be checked against; older ones go.
    db.prepare('DELETE FROM analytics_salts WHERE day < ?').run(addDays(day, -2));
  }
  saltCache.clear();
  saltCache.set(day, row.salt);
  return row.salt;
}
function visitorId(req, day) {
  const ua = String(req.get('user-agent') || '');
  return crypto.createHash('sha256').update(`${saltFor(day)}|${req.ip}|${ua}`).digest('hex').slice(0, 16);
}

function deviceOf(ua) {
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet';
  if (/Mobi|iPhone|Android/i.test(ua)) return 'mobile';
  return 'desktop';
}

/** Where a visitor came from: the referrer's site, or the in-app browser. */
function sourceOf(ref, ua, ownHost) {
  let host = '';
  try { host = new URL(ref).hostname.toLowerCase(); } catch { host = ''; }
  if (host && ownHost && host === ownHost) return 'internal';
  if (/whatsapp|wa\.me/.test(host)) return 'whatsapp';
  if (/(^|\.)t\.me$|telegram/.test(host) || /Telegram/i.test(ua)) return 'telegram';
  if (/facebook|fb\.|instagram/.test(host) || /FBAN|FBAV|Instagram/i.test(ua)) return 'facebook';
  if (/google\./.test(host)) return 'google';
  if (host) return 'other';
  return 'direct';
}

/** A public page as stored: its kind, and the race or league it shows. */
function pageOf(route) {
  const [page = '', arg = ''] = String(route || '').replace(/^[#/]+/, '').split('/');
  const id = /^\d+$/.test(arg) ? Number(arg) : null;
  if (page === 'results') return { page: 'results', contest_id: id, league_id: null };
  if (page === 'league') return { page: 'league', contest_id: null, league_id: id };
  return { page: page || 'home', contest_id: null, league_id: null };
}

const NOT_COUNTED = new Set(['admin', 'login', 'contest', 'myleagues', 'checkpoints', 'profile', 'startlists']);

/** Record one page view (or, kind 'pdf', one download). Returns whether it counted. */
function recordHit(req, { route, ref, kind = 'view', contestId = null, leagueId = null } = {}) {
  const ua = String(req.get('user-agent') || '');
  if (isBot(ua)) return false;
  if (req.user && req.user.role === 'admin') return false;
  const now = Date.now();
  const day = dayOf(now);
  let where = { page: kind, contest_id: contestId, league_id: leagueId };
  if (kind === 'view') {
    where = pageOf(route);
    if (NOT_COUNTED.has(where.page)) return false;
  }
  db.prepare(
    `INSERT INTO page_views (ts, day, visitor, page, contest_id, league_id, source, device, kind)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(new Date(now).toISOString(), day, visitorId(req, day), where.page, where.contest_id, where.league_id,
    sourceOf(ref, ua, req.hostname), deviceOf(ua), kind);
  return true;
}

// ---- watching now ----

const PRESENCE_MS = 75_000; // a page pings every 30 s; two missed pings = gone
const presence = new Map(); // visitor -> { at, contestId }

function recordPing(req, contestId) {
  const ua = String(req.get('user-agent') || '');
  if (isBot(ua) || (req.user && req.user.role === 'admin')) return;
  presence.set(visitorId(req, dayOf()), { at: Date.now(), contestId: Number(contestId) || null });
}

/** People on the site now, and per race: {total, byContest: Map}. */
function watchingNow(nowMs = Date.now()) {
  const byContest = new Map();
  let total = 0;
  for (const [v, p] of presence) {
    if (nowMs - p.at > PRESENCE_MS) { presence.delete(v); continue; }
    total++;
    if (p.contestId) byContest.set(p.contestId, (byContest.get(p.contestId) || 0) + 1);
  }
  return { total, byContest };
}

/** Once a minute: write how many watched each race, for its audience report. */
function sampleMinute(nowMs = Date.now()) {
  const { total, byContest } = watchingNow(nowMs);
  const minute = new Date(Math.floor(nowMs / 60_000) * 60_000).toISOString();
  const put = db.prepare(
    `INSERT INTO presence_minutes (contest_id, minute, viewers) VALUES (?,?,?)
     ON CONFLICT (contest_id, minute) DO UPDATE SET viewers = MAX(viewers, excluded.viewers)`);
  if (total) put.run(0, minute, total);
  for (const [cid, n] of byContest) put.run(cid, minute, n);
}

function purgeOld(nowMs = Date.now()) {
  const cutoff = addDays(dayOf(nowMs), -RETAIN_DAYS);
  db.prepare('DELETE FROM page_views WHERE day < ?').run(cutoff);
  db.prepare('DELETE FROM presence_minutes WHERE minute < ?').run(`${cutoff}T00:00:00.000Z`);
}

let timer = null;
function startSampler() {
  if (timer) return;
  timer = setInterval(() => {
    try { sampleMinute(); } catch (err) { console.error('traffic sample failed:', err.message); }
  }, 60_000);
  timer.unref();
  setInterval(() => { try { purgeOld(); } catch { /* next time */ } }, 24 * 3600_000).unref();
}

// ---- reports ----

const RANGES = { today: 1, week: 7, month: 30, year: 365 };

function titleOf(row) {
  if (row.contest_id) {
    const c = db.prepare('SELECT title FROM contests WHERE id = ?').get(row.contest_id);
    return c ? c.title : `#${row.contest_id}`;
  }
  if (row.league_id) {
    const l = db.prepare('SELECT name FROM leagues WHERE id = ?').get(row.league_id);
    return l ? l.name : `#${row.league_id}`;
  }
  return row.page;
}

/** Traffic between two Israel days (inclusive). */
function periodStats(from, to) {
  const q = (sql, ...a) => db.prepare(sql).all(from, to, ...a);
  const perDay = q(`SELECT day, COUNT(DISTINCT visitor) AS visitors, COUNT(*) AS views FROM page_views
                    WHERE kind = 'view' AND day BETWEEN ? AND ? GROUP BY day`);
  const map = new Map(perDay.map((d) => [d.day, d]));
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = map.get(d);
    days.push({ day: d, visitors: r ? r.visitors : 0, views: r ? r.views : 0 });
  }
  const visitors = days.reduce((s, d) => s + d.visitors, 0);
  const views = days.reduce((s, d) => s + d.views, 0);
  const peak = days.reduce((best, d) => (d.visitors > (best ? best.visitors : 0) ? d : best), null);
  const top = q(`SELECT page, contest_id, league_id, COUNT(*) AS views, COUNT(DISTINCT visitor || day) AS visitors
                 FROM page_views WHERE kind = 'view' AND day BETWEEN ? AND ?
                 GROUP BY page, contest_id, league_id ORDER BY views DESC LIMIT 40`)
    .map((r) => ({ ...r, title: titleOf(r) }));
  // One vote per visitor a day: how they first arrived, and on what.
  const first = q(`SELECT source, device FROM page_views p
                   WHERE kind = 'view' AND day BETWEEN ? AND ?
                     AND id = (SELECT MIN(id) FROM page_views x WHERE x.visitor = p.visitor AND x.day = p.day AND x.kind = 'view')`);
  const share = (key) => {
    const counts = {};
    for (const r of first) if (r[key] !== 'internal') counts[r[key]] = (counts[r[key]] || 0) + 1;
    const n = Object.values(counts).reduce((s, v) => s + v, 0) || 1;
    return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ key: k, count: v, pct: Math.round(v / n * 100) }));
  };
  const pdfs = db.prepare("SELECT COUNT(*) AS n FROM page_views WHERE kind = 'pdf' AND day BETWEEN ? AND ?").get(from, to).n;
  return { from, to, days, visitors, views, peak, top, sources: share('source'), devices: share('device'), pdfs };
}

/** The range ending today, with the same span before it for comparison. */
function rangeStats(range = 'week', nowMs = Date.now()) {
  const n = RANGES[range] || 7;
  const to = dayOf(nowMs);
  const from = addDays(to, -(n - 1));
  const cur = periodStats(from, to);
  const prev = periodStats(addDays(from, -n), addDays(from, -1));
  const pct = (a, b) => (b ? Math.round((a - b) / b * 100) : null);
  return {
    range, ...cur,
    change: { visitors: pct(cur.visitors, prev.visitors), views: pct(cur.views, prev.views) },
    now: watchingNow(nowMs).total,
    live: liveRaces(nowMs),
  };
}

/** Races watched right now: [{id, title, viewers}]. */
function liveRaces(nowMs = Date.now()) {
  const { byContest } = watchingNow(nowMs);
  return [...byContest.entries()].sort((a, b) => b[1] - a[1])
    .map(([id, viewers]) => ({ id, title: titleOf({ contest_id: id }), viewers }));
}

/** One race's audience: who watched it live, the peak, by hour, PDFs, sources. */
function raceAudience(contestId) {
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(contestId);
  if (!c) return null;
  const gun = db.prepare('SELECT MIN(started_at) AS g FROM waves WHERE contest_id = ? AND started_at IS NOT NULL').get(contestId).g;
  const end = c.timing_ended_at || c.finished_at;
  const endIso = end ? new Date(/[TZ]/.test(end) ? end : end.replace(' ', 'T') + 'Z').toISOString() : new Date().toISOString();
  const visitors = db.prepare(
    "SELECT COUNT(DISTINCT visitor || day) AS n FROM page_views WHERE kind = 'view' AND contest_id = ?").get(contestId).n;
  const live = gun ? db.prepare(
    `SELECT COUNT(DISTINCT visitor || day) AS n FROM page_views
      WHERE kind = 'view' AND contest_id = ? AND ts BETWEEN ? AND ?`).get(contestId, gun, endIso).n : 0;
  const peak = db.prepare(
    'SELECT viewers, minute FROM presence_minutes WHERE contest_id = ? ORDER BY viewers DESC, minute LIMIT 1').get(contestId);
  const hours = new Map();
  for (const m of db.prepare('SELECT minute, viewers FROM presence_minutes WHERE contest_id = ?').all(contestId)) {
    const h = hourOf(Date.parse(m.minute));
    hours.set(h, Math.max(hours.get(h) || 0, m.viewers));
  }
  const pdfs = db.prepare("SELECT COUNT(*) AS n FROM page_views WHERE kind = 'pdf' AND contest_id = ?").get(contestId).n;
  const first = db.prepare(
    `SELECT source FROM page_views p WHERE kind = 'view' AND contest_id = ?
       AND id = (SELECT MIN(id) FROM page_views x WHERE x.visitor = p.visitor AND x.day = p.day AND x.contest_id = p.contest_id)`)
    .all(contestId);
  const counts = {};
  for (const r of first) if (r.source !== 'internal') counts[r.source] = (counts[r.source] || 0) + 1;
  const n = Object.values(counts).reduce((s, v) => s + v, 0) || 1;
  return {
    id: c.id, title: c.title, visitors, live,
    peak: peak ? { viewers: peak.viewers, at: peak.minute } : null,
    hours: [...hours.entries()].sort((a, b) => a[0] - b[0]).map(([hour, viewers]) => ({ hour, viewers })),
    pdfs,
    sources: Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([key, v]) => ({ key, pct: Math.round(v / n * 100) })),
  };
}

module.exports = {
  dayOf, hourOf, weekdayOf, addDays, isBot, deviceOf, sourceOf, pageOf,
  recordHit, recordPing, watchingNow, sampleMinute, startSampler, purgeOld,
  periodStats, rangeStats, raceAudience, liveRaces, RANGES,
};
