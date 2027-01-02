'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'velogripscorer.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'marshal' CHECK (role IN ('voter','marshal','admin')),
  bio           TEXT NOT NULL DEFAULT '',
  avatar_url    TEXT NOT NULL DEFAULT '',
  links         TEXT NOT NULL DEFAULT '[]',
  is_public     INTEGER NOT NULL DEFAULT 1,
  reputation    INTEGER NOT NULL DEFAULT 0,
  is_banned     INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organizer_id    INTEGER NOT NULL REFERENCES users(id),
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL DEFAULT 'other'
                  CHECK (category IN ('photo','design','code','writing','video','other')),
  tags            TEXT NOT NULL DEFAULT '[]',
  visibility      TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
  invite_code     TEXT,
  voting_mode     TEXT NOT NULL DEFAULT 'open' CHECK (voting_mode IN ('open','closed')),
  blind_voting    INTEGER NOT NULL DEFAULT 0,
  scale_max       INTEGER NOT NULL DEFAULT 10 CHECK (scale_max BETWEEN 2 AND 100),
  participant_cap INTEGER,
  start_at        TEXT NOT NULL,
  end_at          TEXT NOT NULL,
  voting_start_at TEXT,
  voting_end_at   TEXT,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','finished','archived')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS criteria (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  weight     INTEGER NOT NULL CHECK (weight BETWEEN 1 AND 100)
);

CREATE TABLE IF NOT EXISTS participants (
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  status     TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending','approved','rejected')),
  joined_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (contest_id, user_id)
);

CREATE TABLE IF NOT EXISTS entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id  INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','code','image','video','pdf','link')),
  body        TEXT NOT NULL DEFAULT '',
  language    TEXT NOT NULL DEFAULT '',
  file_path   TEXT,
  mime_type   TEXT,
  tags        TEXT NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','hidden','removed')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (contest_id, user_id, title)
);

CREATE TABLE IF NOT EXISTS votes (
  entry_id     INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  voter_id     INTEGER NOT NULL REFERENCES users(id),
  criterion_id INTEGER NOT NULL REFERENCES criteria(id) ON DELETE CASCADE,
  score        REAL NOT NULL CHECK (score >= 0),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (entry_id, voter_id, criterion_id)
);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  body       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','removed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK (target_type IN ('entry','comment','user','contest')),
  target_id   INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL REFERENCES users(id),
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolved_by INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  type       TEXT NOT NULL,
  message    TEXT NOT NULL,
  data       TEXT NOT NULL DEFAULT '{}',
  read       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS prizes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  rank       INTEGER NOT NULL CHECK (rank >= 1),
  name       TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'badge' CHECK (type IN ('badge','points','physical','coupon','premium')),
  details    TEXT NOT NULL DEFAULT '',
  UNIQUE (contest_id, rank)
);

CREATE TABLE IF NOT EXISTS awards (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id  INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  entry_id    INTEGER NOT NULL REFERENCES entries(id),
  user_id     INTEGER NOT NULL REFERENCES users(id),
  rank        INTEGER NOT NULL,
  badge       TEXT NOT NULL,
  prize_id    INTEGER REFERENCES prizes(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (contest_id, rank)
);

CREATE TABLE IF NOT EXISTS follows (
  user_id    INTEGER NOT NULL REFERENCES users(id),
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, contest_id)
);

CREATE TABLE IF NOT EXISTS webhooks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  events     TEXT NOT NULL DEFAULT '["contest.finished","winner.declared","abuse.reported"]',
  secret     TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER,
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id   INTEGER,
  details     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS score_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  score      REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS readers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  token      TEXT NOT NULL UNIQUE,
  location   TEXT NOT NULL DEFAULT '' , -- e.g. start line, finish line, checkpoint 1
  last_seen  TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tag_reads (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  reader_id   INTEGER NOT NULL REFERENCES readers(id) ON DELETE CASCADE,
  contest_id  INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  epc         TEXT NOT NULL,
  rssi        REAL,
  read_at     TEXT NOT NULL,           -- when the reader saw the tag (device clock)
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tag_assignments (
  contest_id  INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  epc         TEXT NOT NULL,
  bib         TEXT NOT NULL DEFAULT '',
  participant TEXT NOT NULL,           -- display name of the rider/participant
  user_id     INTEGER REFERENCES users(id),
  PRIMARY KEY (contest_id, epc)
);

CREATE TABLE IF NOT EXISTS waves (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  started_at TEXT,                     -- ISO with milliseconds; null until the gun goes off
  UNIQUE (contest_id, name)
);

-- Per-chat state for the Telegram start-list bot: which race the chat is
-- working on and any in-progress add/edit wizard (JSON in the state column).
CREATE TABLE IF NOT EXISTS telegram_sessions (
  chat_id           TEXT PRIMARY KEY,
  active_contest_id INTEGER,
  state             TEXT NOT NULL DEFAULT '',
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A league is a season series of races: per-race points are computed from each
-- attached race's results and aggregated into individual + team standings.
-- Scoring rules live in the settings JSON (see server/league-scoring.js defaults).
CREATE TABLE IF NOT EXISTS leagues (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  season     TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','finished','archived')),
  settings   TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS league_races (
  league_id  INTEGER NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  round      INTEGER NOT NULL,
  PRIMARY KEY (league_id, contest_id)
);

-- Self-service Telegram runners: a runner DMs the bot, submits a bib and waits
-- for an admin to approve. Kept separate from telegram_sessions (which is the
-- operator's per-chat state) so runners never receive operator-only broadcasts.
-- State without an extra column: pending+bib='' = awaiting bib; pending+bib set
-- = awaiting admin; approved = menu; rejected = declined.
CREATE TABLE IF NOT EXISTS runners (
  chat_id    TEXT PRIMARY KEY,
  tg_user_id TEXT NOT NULL DEFAULT '',
  tg_name    TEXT NOT NULL DEFAULT '',
  name       TEXT NOT NULL DEFAULT '',
  bib        TEXT NOT NULL DEFAULT '',
  league_id  INTEGER REFERENCES leagues(id) ON DELETE SET NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT,
  decided_by TEXT
);

-- Predefined email recipients managed from the Telegram bot (in addition to
-- the static EMAIL_RECIPIENTS env list). email is unique (case-insensitive).
CREATE TABLE IF NOT EXISTS email_recipients (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  label      TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_recipients ON email_recipients(lower(email));

-- Checkpoint operators: registered users the organizer authorizes to help time a
-- race. They can view the race and its checkpoint join code inside their own
-- account (so they can pair a checkpoint phone) but cannot edit the race.
CREATE TABLE IF NOT EXISTS contest_collaborators (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (contest_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_collab_user ON contest_collaborators(user_id);

CREATE INDEX IF NOT EXISTS idx_league_races      ON league_races(league_id, round);
CREATE INDEX IF NOT EXISTS idx_reads_contest     ON tag_reads(contest_id, read_at);
CREATE INDEX IF NOT EXISTS idx_reads_epc         ON tag_reads(contest_id, epc);
CREATE INDEX IF NOT EXISTS idx_entries_contest   ON entries(contest_id);
CREATE INDEX IF NOT EXISTS idx_votes_entry       ON votes(entry_id);
CREATE INDEX IF NOT EXISTS idx_comments_entry    ON comments(entry_id);
CREATE INDEX IF NOT EXISTS idx_notifications_usr ON notifications(user_id, read);
CREATE INDEX IF NOT EXISTS idx_history_entry     ON score_history(entry_id);
`);

// Idempotent column migrations for databases created before these fields existed.
for (const stmt of [
  `ALTER TABLE tag_assignments ADD COLUMN wave_id INTEGER REFERENCES waves(id)`,
  `ALTER TABLE tag_assignments ADD COLUMN category TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE contests ADD COLUMN suppress_secs INTEGER NOT NULL DEFAULT 10`,
  `ALTER TABLE contests ADD COLUMN min_lap_gap_secs INTEGER NOT NULL DEFAULT 30`,
  `ALTER TABLE contests ADD COLUMN kind TEXT NOT NULL DEFAULT 'voting'`,
  `ALTER TABLE contests ADD COLUMN sport TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE contests ADD COLUMN location TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE contests ADD COLUMN photo_url TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE contests ADD COLUMN organizer_name TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE tag_assignments ADD COLUMN racer_status TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE tag_assignments ADD COLUMN distance TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE tag_assignments ADD COLUMN team TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE tag_assignments ADD COLUMN gender TEXT NOT NULL DEFAULT ''`,
  // A racer who started late: the moment they were first seen going out.
  // Their reads before it are them leaving the start, not laps. Stored as
  // epoch milliseconds, and NULL for everyone who started with the gun.
  `ALTER TABLE tag_assignments ADD COLUMN late_start_at INTEGER`,
  // Where the racer came from: 'file' (start-list import), 'bot' (Telegram),
  // 'web' (Manage tab), 'copy' (duplicated race), 'app' (bib tapped in with
  // no racer behind it). '' = added before this was recorded.
  `ALTER TABLE tag_assignments ADD COLUMN source TEXT NOT NULL DEFAULT ''`,
  // Kept from the start-list file so the Excel export gives back what came in.
  // Nothing scores on them.
  `ALTER TABLE tag_assignments ADD COLUMN age TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE tag_assignments ADD COLUMN email TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE tag_reads ADD COLUMN antenna INTEGER`,
  // Operator taps from the app/web: exempt from the start-suppression window.
  `ALTER TABLE tag_reads ADD COLUMN manual INTEGER NOT NULL DEFAULT 0`,
  // 0 = single-crossing race: the first valid crossing is the finish and
  // later reads are ignored (no phantom "laps" from double reads).
  `ALTER TABLE contests ADD COLUMN record_laps INTEGER NOT NULL DEFAULT 1`,
  // Timestamp of the one-time "race is a day away" Telegram reminder, so it
  // fires at most once per race. NULL = not sent yet.
  `ALTER TABLE contests ADD COLUMN reminder_sent_at TEXT`,
  // Self-declared runner name (typed during onboarding), shown to the admin
  // for confirmation. Distinct from tg_name (the Telegram profile name).
  `ALTER TABLE runners ADD COLUMN name TEXT NOT NULL DEFAULT ''`,
  // New self-registrations wait for admin approval before they can log in.
  // Default 1 so every existing account (and the seeded admin) stays approved;
  // the register route inserts 0 for new sign-ups.
  `ALTER TABLE users ADD COLUMN approved INTEGER NOT NULL DEFAULT 1`,
  // Reader role: 'primary' is the start/finish/lap device (default, so every
  // existing reader keeps counting as crossings); 'checkpoint' is a secondary
  // reading point whose reads are split/pass times, never finish crossings.
  `ALTER TABLE readers ADD COLUMN role TEXT NOT NULL DEFAULT 'primary'`,
  // Short, human-friendly code a secondary phone enters (or scans as a QR deep
  // link) to auto-provision itself as a checkpoint reader for this race, without
  // the organizer copying a long token by hand. Generated lazily per race.
  `ALTER TABLE contests ADD COLUMN checkpoint_code TEXT`,
  // Server-anchored clock correction: server_time − device_time for this reader,
  // measured from a client_time the device sends on ingest. Reads (and the gun)
  // are reconciled to the server clock at compute time so a checkpoint phone
  // with a skewed clock still yields correct split times. 0 = no correction.
  `ALTER TABLE readers ADD COLUMN clock_offset_ms INTEGER NOT NULL DEFAULT 0`,
  // The clock offset applied to this wave's gun time (the offset of the device
  // that fired it; 0 when set from the web, which is already server time).
  `ALTER TABLE waves ADD COLUMN gun_offset_ms INTEGER NOT NULL DEFAULT 0`,
  // Optional handle a user can log in with instead of their email. Unique
  // (case-insensitive) among users who set one; NULL/'' for those who don't.
  `ALTER TABLE users ADD COLUMN username TEXT`,
  // The user who provisioned a checkpoint reader by joining (NULL for organizer-
  // added or anonymous code joins). Lets a signed-in marshal re-scan the same
  // race and get their existing checkpoint back instead of a duplicate.
  `ALTER TABLE readers ADD COLUMN created_by INTEGER`,
  // Per-distance lap counts (JSON {distance: laps}) published by the timing
  // device, so a checkpoint can cap manual taps at the number of laps a rider
  // makes. NULL = unknown (checkpoint then doesn't cap).
  `ALTER TABLE contests ADD COLUMN lap_targets TEXT`,
  // A race-wide lap count that binds to the race regardless of distance (set
  // from the bot or web). Used as the cap when a rider's distance has no
  // per-distance override. NULL = no race-wide cap.
  `ALTER TABLE contests ADD COLUMN race_laps INTEGER`,
  // The scoring preset a league's type maps to ('running' | 'mtb' | ''). Seeds
  // the settings at creation and can be switched later to re-apply that type's
  // default point tables. '' = legacy leagues created before this field.
  `ALTER TABLE leagues ADD COLUMN preset TEXT NOT NULL DEFAULT ''`,
  // MTB/XCO rule: when the first rider completes the target laps, the race is
  // over — everyone still out finishes only their current lap. 1 = apply the
  // rule in results (needs a lap target); 0 = every crossing counts (default).
  `ALTER TABLE contests ADD COLUMN leader_ends_race INTEGER NOT NULL DEFAULT 0`,
  // When results were actually posted. start_at is only the SCHEDULED date, so
  // without this "recently finished" ranked a race run today below one
  // scheduled weeks later — a race set up for August and run in October sank
  // out of the list the moment it finished. NULL for races finished before
  // this column existed; callers fall back to start_at for those.
  `ALTER TABLE contests ADD COLUMN finished_at TEXT`,
  // How a read reached us: 'app' (the timing app uploaded it), 'manual' (typed
  // into the website) or 'import' (read out of a file). The race info panel
  // used to ASSERT "timed on an Android tablet, updated from the app" on every
  // race, from a hardcoded string, including races that had never been timed at
  // all. last_seen cannot answer it, because a file import stamps that too.
  // Rows written before this column default to 'app', which is what nearly all
  // of them were; nothing can tell retroactively.
  `ALTER TABLE tag_reads ADD COLUMN source TEXT NOT NULL DEFAULT 'app'`,
  // Which reader protocol the timing app is bridging: 'llrp', 'ascii', 'uhf' or
  // 'demo'. Reported by the app on upload — it is the only side that knows, and
  // the race info panel used to simply assert LLRP. A property of the
  // connection, not of each read, so it lives on the reader. NULL while nothing
  // has said (an older app build, or a reader that has never reported).
  `ALTER TABLE readers ADD COLUMN protocol TEXT`,
  // Chips the reader has seen that belong to NO racer in the start list, so
  // /chip can bind one by scanning. Deliberately NOT tag_reads: a sighting is
  // not a crossing and must never reach scoring, which is what lets the timing
  // app report these even while "Live results" is off. That setting holds back
  // RESULTS; an unassigned chip is not one, and the operator is standing at the
  // mat waiting for it. One row per chip per race, refreshed on each sighting.
  `CREATE TABLE IF NOT EXISTS chip_sightings (
     contest_id INTEGER NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
     epc        TEXT NOT NULL,
     seen_at    TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (contest_id, epc)
   )`,
  // A test league is seen only by the user who created it, and so are the
  // races attached to it (canView in routes/contests.js), so a league can be
  // set up and tried out on the live site without anyone else seeing it.
  `ALTER TABLE leagues ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0`,
  // The season's outstanding rider (server/league-star.js): shown to everyone or
  // only to the league's manager, the bib picked, and the bibs a disciplinary
  // offence rules out (a JSON list only the manager ever gets).
  `ALTER TABLE leagues ADD COLUMN star_on INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE leagues ADD COLUMN star_bib TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE leagues ADD COLUMN star_barred TEXT NOT NULL DEFAULT '[]'`,
  // When the bot sent the operators the race's public link because it went
  // live (first gun fired). Once per race; NULL = not sent.
  `ALTER TABLE contests ADD COLUMN live_link_sent_at TEXT`,
  // When the timing app finished the race (the operator's Finish). The race
  // leaves the live page then, though results are only final once posted.
  // Cleared when the race is reset or a gun is fired again.
  `ALTER TABLE contests ADD COLUMN timing_ended_at TEXT`,
  // When the race's results were last posted (from the app, imported from a
  // sheet, or the race marked finished on the web): a league shows it as
  // "updated". Unlike finished_at it moves on every re-post.
  `ALTER TABLE contests ADD COLUMN results_at TEXT`,
  // Site traffic (server/analytics.js): one row per page view or PDF download.
  // visitor is a hash with a daily salt; no IP or cookie is kept.
  `CREATE TABLE IF NOT EXISTS page_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, day TEXT NOT NULL, visitor TEXT NOT NULL,
    page TEXT NOT NULL, contest_id INTEGER, league_id INTEGER, source TEXT, device TEXT,
    kind TEXT NOT NULL DEFAULT 'view')`,
  `CREATE INDEX IF NOT EXISTS idx_page_views_day ON page_views (day)`,
  `CREATE INDEX IF NOT EXISTS idx_page_views_contest ON page_views (contest_id)`,
  `CREATE TABLE IF NOT EXISTS analytics_salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL)`,
  // How many watched each race, minute by minute (contest_id 0 = the whole site).
  `CREATE TABLE IF NOT EXISTS presence_minutes (
    contest_id INTEGER NOT NULL, minute TEXT NOT NULL, viewers INTEGER NOT NULL,
    PRIMARY KEY (contest_id, minute))`,
  // When the bot sent the race's audience report (once per race).
  `ALTER TABLE contests ADD COLUMN audience_sent_at TEXT`,
  // Reports the bot has sent, by key (e.g. weekly:2026-12-06), so none goes twice.
  `CREATE TABLE IF NOT EXISTS bot_reports (key TEXT PRIMARY KEY, sent_at TEXT NOT NULL)`,
  // Finish camera. The bot's "is the camera recording?" a few minutes before
  // the start (once per race), and the operator's answer to it: '' not yet,
  // 'recording', or 'none' (no camera at this race).
  `ALTER TABLE contests ADD COLUMN camera_reminder_sent_at TEXT`,
  `ALTER TABLE contests ADD COLUMN camera_state TEXT NOT NULL DEFAULT ''`,
  // Where the race's gun falls in the finish video, set on the website's video
  // page: JSON {wave, video_s, file}. The rest of the race is lined up from it.
  `ALTER TABLE contests ADD COLUMN video_sync TEXT NOT NULL DEFAULT ''`,
  // "Live results" switched off on the timing app mid-race: the race leaves the
  // website's live page (and on-course notifications hold) until it is
  // switched on again or the results are posted.
  `ALTER TABLE contests ADD COLUMN live_held INTEGER NOT NULL DEFAULT 0`,
  // Corrected results, uploaded as a sheet ("results for correction"): one row
  // per racer (by bib) that replaces what the chips said — a final time, or a
  // DNF/DNS/DSQ. Kept apart from the reads, so clearing them brings the chip
  // results straight back.
  `CREATE TABLE IF NOT EXISTS result_overrides (
    contest_id INTEGER NOT NULL, bib TEXT NOT NULL,
    elapsed_ms INTEGER, status TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (contest_id, bib))`,
  // A corrected result can carry its lap splits too: JSON arrays of the
  // cumulative time at the end of each lap (ms), and which laps are estimates
  // (1-based) so the results can mark them.
  `ALTER TABLE result_overrides ADD COLUMN lap_ms TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE result_overrides ADD COLUMN lap_est TEXT NOT NULL DEFAULT ''`,
  // Whether the logs can be read with the log key, and since when a key counts
  // (server/ops-log.js).
  `CREATE TABLE IF NOT EXISTS log_access (id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0, last_used_at TEXT)`,
]) {
  try {
    db.exec(stmt);
  } catch (err) {
    if (!/duplicate column/.test(String(err.message))) throw err;
  }
}

// One-time widen of the users.role CHECK to allow the 'marshal' role (the
// regular non-admin role, renamed from the legacy 'voter'). SQLite can't ALTER a
// CHECK in place, so rebuild the table when the old constraint is still present,
// migrating every non-admin to 'marshal'. Runs with foreign keys off (the
// standard SQLite table-rebuild pattern); ids are preserved so references hold.
const usersDef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
if (usersDef && !/marshal/.test(usersDef.sql)) {
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(`CREATE TABLE users_new (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name          TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'marshal' CHECK (role IN ('voter','marshal','admin')),
      bio           TEXT NOT NULL DEFAULT '',
      avatar_url    TEXT NOT NULL DEFAULT '',
      links         TEXT NOT NULL DEFAULT '[]',
      is_public     INTEGER NOT NULL DEFAULT 1,
      reputation    INTEGER NOT NULL DEFAULT 0,
      is_banned     INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      approved      INTEGER NOT NULL DEFAULT 1,
      username      TEXT
    )`);
    db.exec(`INSERT INTO users_new
        (id,email,password_hash,name,role,bio,avatar_url,links,is_public,reputation,is_banned,created_at,approved,username)
      SELECT id,email,password_hash,name,
        CASE WHEN role='admin' THEN 'admin' ELSE 'marshal' END,
        bio,avatar_url,links,is_public,reputation,is_banned,created_at,approved,username
      FROM users`);
    db.exec('DROP TABLE users');
    db.exec('ALTER TABLE users_new RENAME TO users');
  })();
  db.pragma('foreign_keys = ON');
}

// Enforce unique usernames case-insensitively, but only for users who set one
// (partial index skips the NULL/'' rows). Created after the ALTER above so the
// column exists on databases upgraded from before this feature.
db.exec(
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username
     ON users (lower(username)) WHERE username IS NOT NULL AND username != ''`
);

function auditLog(userId, action, targetType, targetId, details) {
  db.prepare(
    `INSERT INTO audit_log (user_id, action, target_type, target_id, details)
     VALUES (?, ?, ?, ?, ?)`
  ).run(userId ?? null, action, targetType || '', targetId ?? null, details ? String(details) : '');
}

module.exports = { db, auditLog, DATA_DIR };
