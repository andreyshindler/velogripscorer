'use strict';

// What went wrong, kept where it can be read from outside. The container's own
// output is gone with every deploy, so errors also go to a file a day under
// DATA_DIR/logs (errors-YYYY-MM-DD.log, one JSON object a line): the server's,
// the tablet's refused uploads, and those of the pages in people's browsers.
//
// GET /api/ops/logs hands them, and the activity log, to whoever holds the
// log key: reading only, and nothing else on the site opens with it. An admin
// makes the key and turns the reading on and off (Admin → Audit log). It is
// signed with the site's secret, so staging, which shares it, takes the same
// key once reading is switched on there too. E-mail addresses, phone numbers
// and tokens are masked on the way out.

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { db, DATA_DIR, auditLog } = require('./db');
const { JWT_SECRET, requireAdmin, rateLimit } = require('./auth');
const { LOG_DIR, logActivity } = require('./activity-log');

const KEEP_DAYS = 30;
const MAX_PER_MINUTE = 120; // a loop of failures must not fill the disk
const MAX_TEXT = 4000;
const TAIL_BYTES = 2_000_000;

const dayOf = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const errorFile = (day = dayOf()) => path.join(LOG_DIR, `errors-${day}.log`);

let minute = 0, count = 0;
function logError(source, text, extra = {}) {
  try {
    const now = Date.now(), m = Math.floor(now / 60_000);
    if (m !== minute) { minute = m; count = 0; }
    if (++count > MAX_PER_MINUTE) return;
    // At once: the next line may be the last this process runs.
    fs.appendFileSync(errorFile(), JSON.stringify({ at: new Date(now).toISOString(), source, text: String(text).slice(0, MAX_TEXT), ...extra }) + '\n');
  } catch { /* logging must never break what it logs */ }
}

const said = (a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })());

/** From here on, what the server prints as an error is kept too. */
function capture() {
  const print = console.error;
  console.error = (...args) => { print(...args); logError('server', args.map(said).join(' ')); };
  process.on('uncaughtExceptionMonitor', (err, origin) => logError('server', `${origin}: ${said(err)}`));
  purge();
  setInterval(purge, 24 * 3600_000).unref();
  logActivity('server', 'system', 'started', require('./site-version').BUILD);
}

function purge(nowMs = Date.now()) {
  const oldest = `errors-${dayOf(nowMs - KEEP_DAYS * 864e5)}.log`;
  try {
    for (const f of fs.readdirSync(LOG_DIR)) if (/^errors-.*\.log$/.test(f) && f < oldest) fs.unlinkSync(path.join(LOG_DIR, f));
  } catch { /* next day */ }
}

const mask = (s) => String(s)
  .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>')
  .replace(/\b\d{8,}:[\w-]{30,}/g, '<token>')
  .replace(/([\w.+-])[\w.+-]*@([\w-]+\.[\w.-]+)/g, '$1***@$2')
  .replace(/(?:\+972[- ]?|\b0)5\d[- ]?\d{3}[- ]?\d{4}\b/g, '<phone>');

/** The last `lines` lines of a file that hold `q`, oldest first. */
function tail(file, lines, q) {
  let text;
  try {
    const size = fs.statSync(file).size, from = Math.max(0, size - TAIL_BYTES);
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(size - from); fs.readSync(fd, buf, 0, buf.length, from); text = buf.toString('utf8'); } finally { fs.closeSync(fd); }
    if (from) text = text.slice(text.indexOf('\n') + 1);
  } catch { return []; }
  // Masked first: a search must not find what the answer hides.
  return text.split('\n').filter(Boolean).map(mask).filter((l) => !q || l.toLowerCase().includes(q)).slice(-lines);
}

// ---- the key ----

const access = () => db.prepare('SELECT * FROM log_access WHERE id = 1').get() || { enabled: 0, not_before: 0, last_used_at: null };
const save = (a) => db.prepare(`INSERT INTO log_access (id, enabled, not_before) VALUES (1, ?, ?)
  ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, not_before = excluded.not_before`).run(a.enabled, a.not_before);

function requireLogKey(req, res, next) {
  let key = null;
  try { key = jwt.verify(String(req.get('x-log-key') || ''), JWT_SECRET, { audience: 'logs' }); } catch { /* not a key */ }
  const a = access();
  if (!key || !a.enabled || key.iat < a.not_before) return res.status(401).json({ error: 'log key required' });
  db.prepare('UPDATE log_access SET last_used_at = ? WHERE id = 1').run(new Date().toISOString());
  next();
}

const router = express.Router();

router.get('/ops/logs', rateLimit({ max: 60 }), requireLogKey, (req, res) => {
  const day = /^\d{4}-\d\d-\d\d$/.test(req.query.day || '') ? req.query.day : dayOf();
  const lines = Math.min(1000, Math.max(1, Number(req.query.lines) || 200));
  const q = String(req.query.q || '').toLowerCase();
  const { VERSION, BUILD } = require('./site-version');
  let files = [], disk_free_mb = null, db_mb = null;
  try { files = fs.readdirSync(LOG_DIR).filter((f) => f.endsWith('.log')).sort().slice(-60); } catch { /* none yet */ }
  try { const s = fs.statfsSync(DATA_DIR); disk_free_mb = Math.round(s.bavail * s.bsize / 1e6); } catch { /* unknown */ }
  try { db_mb = Math.round(fs.statSync(db.name).size / 1e5) / 10; } catch { /* unknown */ }
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    now: new Date().toISOString(), day, build: BUILD, version: VERSION,
    uptime_s: Math.round(process.uptime()), memory_mb: Math.round(process.memoryUsage().rss / 1e6), disk_free_mb, db_mb,
    files,
    errors: tail(errorFile(day), lines, q).map((l) => { try { return JSON.parse(l); } catch { return { text: l }; } }),
    activity: tail(path.join(LOG_DIR, `${day}.log`), lines, q),
  });
});

// An error in someone's browser (public/app.js sends the first few of a page).
router.post('/client-error', rateLimit({ max: 20 }), (req, res) => {
  const b = req.body || {}, cut = (x, n) => String(x ?? '').slice(0, n);
  if (b.message) {
    logError('browser', `${cut(b.message, 500)}\n${cut(b.stack, 2000)}`.trim(),
      { page: cut(b.page, 200), version: cut(b.version, 20), ua: cut(req.get('user-agent'), 200) });
  }
  res.status(204).end();
});

const state = () => { const a = access(); return { enabled: !!a.enabled, last_used_at: a.last_used_at }; };
router.get('/admin/log-access', requireAdmin, (_req, res) => res.json(state()));
router.patch('/admin/log-access', requireAdmin, (req, res) => {
  const enabled = req.body?.enabled ? 1 : 0;
  save({ ...access(), enabled });
  auditLog(req.user.id, enabled ? 'logs.on' : 'logs.off', 'logs', null);
  res.json(state());
});
// A new key ends the ones before it here, and is shown this once.
router.post('/admin/log-access/key', requireAdmin, (req, res) => {
  const iat = Math.floor(Date.now() / 1000);
  save({ enabled: 1, not_before: iat });
  auditLog(req.user.id, 'logs.key', 'logs', null);
  res.json({ ...state(), key: jwt.sign({ iat }, JWT_SECRET, { audience: 'logs', expiresIn: '365d' }) });
});

module.exports = { router, logError, capture, purge, mask, errorFile };
