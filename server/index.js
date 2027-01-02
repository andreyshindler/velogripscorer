'use strict';

const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const { db, DATA_DIR } = require('./db');
const { optionalAuth } = require('./auth');
const { logActivity } = require('./activity-log');
const users = require('./routes/users');
const contests = require('./routes/contests');
const entries = require('./routes/entries');
const admin = require('./routes/admin');
const readers = require('./routes/readers');
const leagues = require('./routes/leagues');
const push = require('./push');
const ops = require('./ops-log');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.use(express.json({ limit: '6mb' })); // room for a base64 race photo
app.use((_req, res, next) => {
  // Basic hardening headers (OWASP baseline); TLS termination is the proxy's job.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
// An open page learns from any answer that a newer site is up (site-version.js).
const { VERSION, sendPage } = require('./site-version');
app.use('/api', (_req, res, next) => { res.setHeader('X-VGS-Version', VERSION); next(); });
app.use(optionalAuth);

// Activity log: record every state-changing web action (not passive reads, not
// the high-volume device ingest feed) to the daily log file.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.path.startsWith('/api/') && !req.path.startsWith('/api/ingest/')) {
    // Capture now: Express strips the mount prefix from req.path during routing,
    // so reading it inside the finish handler would drop the "/api" part.
    const method = req.method;
    const apiPath = req.path;
    res.on('finish', () => {
      const actor = (req.user && (req.user.email || req.user.id)) || 'anon';
      logActivity('web', actor, `${method} ${apiPath}`, res.statusCode);
    });
  }
  // The tablet's uploads are too many to list; one that was refused is news.
  if (req.path.startsWith('/api/ingest/')) {
    const line = `${req.method} ${req.path}`;
    res.on('finish', () => { if (res.statusCode >= 400) ops.logError('tablet', `${line} ${res.statusCode}`); });
  }
  next();
});

app.get('/api/health', (_req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

// Site traffic (server/analytics.js): a page view, and a "still watching"
// ping from a page left open. Fire-and-forget for the browser: always 204.
const analytics = require('./analytics');
app.post('/api/hit', (req, res) => {
  try {
    analytics.recordHit(req, { route: String(req.body?.route || '').slice(0, 200), ref: String(req.body?.ref || '').slice(0, 500) });
  } catch (err) { console.error('hit failed:', err.message); }
  res.status(204).end();
});
app.post('/api/hit/ping', (req, res) => {
  try { analytics.recordPing(req, req.body?.contest_id); } catch { /* best effort */ }
  res.status(204).end();
});

app.use('/api', ops.router);
app.use('/api', users.router);
app.use('/api', contests.router);
app.use('/api', entries.router);
app.use('/api', admin.router);
app.use('/api', readers.router);
app.use('/api', leagues.router);
app.use('/api', push.router);

app.get('/openapi.yaml', (_req, res) => res.sendFile(path.join(__dirname, '..', 'openapi.yaml')));
app.use('/uploads', express.static(path.join(DATA_DIR, 'uploads')));
// Staging wears blue in the browser tab (icon, manifest), production stays
// orange: the two are otherwise the same site in two tabs.
{
  const { isStaging, stagingIcon, stagingManifest } = require('./staging-icon');
  if (isStaging()) {
    const fs = require('fs');
    const pub = (f) => path.join(__dirname, '..', 'public', f);
    app.get('/icon.svg', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.type('image/svg+xml').send(stagingIcon(fs.readFileSync(pub('icon.svg'), 'utf8')));
    });
    app.get('/icon-512.png', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(pub('icon-512-staging.png'));
    });
    app.get('/manifest.webmanifest', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.type('application/manifest+json').send(stagingManifest(fs.readFileSync(pub('manifest.webmanifest'), 'utf8')));
    });
  }
}
app.get(['/', '/index.html'], sendPage);
app.use(
  express.static(path.join(__dirname, '..', 'public'), {
    setHeaders(res, filePath) {
      // The SPA shell and its scripts/styles have no content-hashed filenames,
      // so tell the browser to revalidate them every load (ETag → 304 when
      // unchanged, fresh copy right after a deploy). Fonts keep the default
      // long-lived caching. Without this a server-side change can leave clients
      // running a stale app.js.
      if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);
// Public results deep link -> the spectator results view. Redirecting (rather
// than serving the shell here) keeps the app's relative asset URLs correct and
// works whether or not a BASE_PATH prefix is in use.
app.get('/race-results/:id', (req, res) => {
  const base = req.originalUrl.replace(/\/race-results\/[^/?#]+.*$/, '');
  res.redirect(302, `${base}/#/results/${encodeURIComponent(req.params.id)}`);
});
// SPA fallback: any non-API GET serves the app shell.
app.get(/^\/(?!api\/|uploads\/).*/, sendPage);

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const status = err.name === 'MulterError' || /unsupported file type/.test(err.message) ? 400 : 500;
  if (status === 500) console.error(`${req.method} ${req.originalUrl.split('?')[0]}:`, err);
  res.status(status).json({ error: status === 400 ? err.message : 'internal server error' });
});

// Optional path-prefix hosting (e.g. BASE_PATH=/veloscorer behind a shared
// reverse proxy). The whole app mounts under the prefix; the bare prefix
// redirects to the trailing-slash form so the SPA's relative URLs resolve.
const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/+$/, '');
let rootApp = app;
if (BASE_PATH) {
  if (!BASE_PATH.startsWith('/')) throw new Error('BASE_PATH must start with /');
  rootApp = express();
  rootApp.disable('x-powered-by');
  rootApp.set('trust proxy', true);
  // Answer the container HEALTHCHECK at the root too — it probes
  // http://localhost:3000/api/health with no prefix, which would otherwise 404
  // under BASE_PATH and mark the container unhealthy even though the app is up.
  rootApp.get('/api/health', (_req, res) => res.json({ ok: true, ts: new Date().toISOString() }));
  rootApp.use((req, res, next) => {
    // exact bare prefix only — Express route matching would also swallow
    // the trailing-slash form and loop
    if (req.originalUrl.split('?')[0] === BASE_PATH) return res.redirect(301, BASE_PATH + '/');
    next();
  });
  rootApp.use(BASE_PATH, app);
  rootApp.get('/', (_req, res) => res.redirect(302, BASE_PATH + '/'));
}

// Seed an administrator account on first boot (configurable via env).
function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || 'admin@velogripscorer.local').toLowerCase();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return;
  const password = process.env.ADMIN_PASSWORD || 'change-me-please';
  db.prepare(`INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, 'admin')`).run(
    email, bcrypt.hashSync(password, 10), 'Administrator'
  );
  console.log(`Seeded admin account: ${email}`);
}

function start(port = process.env.PORT || 3000) {
  ops.capture();
  seedAdmin();
  setInterval(contests.sweepEndedContests, 60_000).unref();
  push.start(); // results notifications for "My number" followers
  analytics.startSampler(); // minute-by-minute "watching now", for race audience reports
  // Telegram start-list bot: only runs when a bot token is configured, so tests
  // (which never call start()) and default deployments are unaffected.
  if (process.env.TELEGRAM_BOT_TOKEN) {
    require('./telegram').startBot({ port, basePath: BASE_PATH });
  }
  return rootApp.listen(port, () =>
    console.log(`velogripscorer listening on http://localhost:${port}${BASE_PATH || ''}`));
}

if (require.main === module) start();

module.exports = { app: rootApp, start, seedAdmin };
