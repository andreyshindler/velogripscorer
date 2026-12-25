'use strict';

const crypto = require('crypto');
const express = require('express');
const { db, auditLog } = require('../db');
const { requireAuth } = require('../auth');
const { computeLeaderboard } = require('../scoring');
const { sseSubscribe, notify, dispatchWebhooks } = require('../events');
const { isTimeOnlySport, isXcoSport, computeRaceResults } = require('../race-results');
const { externalSql, isExternal } = require('../external-results');
const { raceSpan } = require('../race-span');

const router = express.Router();

const CATEGORIES = ['photo', 'design', 'code', 'writing', 'video', 'other'];
const BADGES = ['gold', 'silver', 'bronze'];

function getContest(id) {
  return db.prepare('SELECT * FROM contests WHERE id = ?').get(id);
}

function isOrganizer(contest, user) {
  return user && (user.id === contest.organizer_id || user.role === 'admin');
}

// Who may create/manage races & leagues. Admins always; any registered user
// only in open self-service mode (OPEN_REGISTRATION) — dev/test convenience.
// In the default curated mode (staging/prod), marshals cannot organize.
function canOrganize(user) {
  return !!user && (user.role === 'admin' || process.env.OPEN_REGISTRATION === '1');
}

// A checkpoint operator the organizer authorized: can view the race and its
// checkpoint join code from their own account, but not edit it.
function isCollaborator(contest, user) {
  if (!user) return false;
  return !!db
    .prepare('SELECT 1 FROM contest_collaborators WHERE contest_id = ? AND user_id = ?')
    .get(contest.id, user.id);
}

// Private contests are visible to the organizer, admins, approved participants,
// and anyone presenting the invite code (req 3.2).
function canView(contest, user, inviteCode) {
  // A race in a test league is hidden like the league itself: only the
  // league's creator and the race's own organizer see it, whatever its own
  // visibility says. Un-marking the league (or detaching the race) brings it
  // back. The timing app and readers use tokens, not this, so it still times.
  const testLeague = db.prepare(
    `SELECT l.created_by FROM league_races lr JOIN leagues l ON l.id = lr.league_id
      WHERE lr.contest_id = ? AND l.is_test = 1`).get(contest.id);
  if (testLeague) return !!user && (user.id === testLeague.created_by || user.id === contest.organizer_id);
  if (contest.visibility === 'public') return true;
  if (isOrganizer(contest, user)) return true;
  if (isCollaborator(contest, user)) return true;
  if (inviteCode && inviteCode === contest.invite_code) return true;
  if (user) {
    const row = db
      .prepare(`SELECT 1 FROM participants WHERE contest_id = ? AND user_id = ? AND status = 'approved'`)
      .get(contest.id, user.id);
    if (row) return true;
  }
  return false;
}

// A short, human-friendly join code (6 chars, no ambiguous 0/O/1/I) that a
// secondary phone types — or scans off a QR deep link — to auto-provision
// itself as a checkpoint reader. Generated lazily the first time a race's
// organizer needs it, and unique across contests.
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function genCheckpointCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
function ensureCheckpointCode(contest) {
  if (contest.kind !== 'race') return null;
  if (contest.checkpoint_code) return contest.checkpoint_code;
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = genCheckpointCode();
    const clash = db.prepare('SELECT 1 FROM contests WHERE checkpoint_code = ?').get(code);
    if (clash) continue;
    db.prepare('UPDATE contests SET checkpoint_code = ? WHERE id = ?').run(code, contest.id);
    contest.checkpoint_code = code;
    return code;
  }
  return null;
}

function votingOpen(contest) {
  if (contest.status !== 'active') return false;
  const now = new Date();
  if (now < new Date(contest.start_at) || now > new Date(contest.end_at)) return false;
  if (contest.voting_mode === 'closed') {
    if (contest.voting_start_at && now < new Date(contest.voting_start_at)) return false;
    if (contest.voting_end_at && now > new Date(contest.voting_end_at)) return false;
  }
  return true;
}

// Blind voting hides author identity until the contest is finished (req 3.4).
function blindActive(contest, user) {
  return !!contest.blind_voting && contest.status === 'active' && !isOrganizer(contest, user);
}

function serializeContest(contest, user) {
  const criteria = db.prepare('SELECT id, name, weight FROM criteria WHERE contest_id = ?').all(contest.id);
  const prizes = db.prepare('SELECT * FROM prizes WHERE contest_id = ? ORDER BY rank').all(contest.id);
  const counts = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM entries WHERE contest_id = c.id AND status = 'visible') AS entry_count,
        (SELECT COUNT(DISTINCT voter_id) FROM votes v JOIN entries e ON e.id = v.entry_id
          WHERE e.contest_id = c.id) AS voter_count,
        (SELECT COUNT(*) FROM participants WHERE contest_id = c.id AND status = 'approved') AS participant_count,
        (SELECT COUNT(*) FROM follows WHERE contest_id = c.id) AS follower_count
       FROM contests c WHERE c.id = ?`
    )
    .get(contest.id);
  const organizer = db.prepare('SELECT id, name, avatar_url FROM users WHERE id = ?').get(contest.organizer_id);
  // What is actually known about how this race was timed. The race info panel
  // used to state all of this from hardcoded strings — "Android tablet",
  // "RFID - LLRP", "App" — on every race, so a race that had not been timed at
  // all, or was typed in by hand, still announced a tablet and a chip reader to
  // every spectator on the public results page. Each line is now derived, and
  // the panel drops the ones there is nothing to say about yet.
  //
  // A reader row exists from the moment the race is created (the organizer
  // needs its token), so its mere existence proves nothing: only last_seen says
  // something ever reported in.
  const reportedIn = db
    .prepare(`SELECT name, protocol FROM readers
               WHERE contest_id = ? AND name != 'Manual entry' AND last_seen IS NOT NULL
               ORDER BY id`)
    .all(contest.id);
  const timingReaders = reportedIn.map((r) => r.name);
  // The protocol the app reported. Older builds send nothing, so this stays
  // null and the panel falls back to plain "RFID".
  const protocol = (reportedIn.find((r) => r.protocol) || {}).protocol || null;
  const readSources = db
    .prepare('SELECT DISTINCT source FROM tag_reads WHERE contest_id = ? ORDER BY source')
    .all(contest.id)
    .map((r) => r.source);
  // A chip crossing: uploaded by the app AND not a marshal's tap. Only this
  // justifies claiming a chip reader was involved — a race scored entirely on
  // checkpoint taps goes through the same app and the same reader row.
  const chipRead = !!db
    .prepare("SELECT 1 FROM tag_reads WHERE contest_id = ? AND source = 'app' AND manual = 0 LIMIT 1")
    .get(contest.id);
  // A race is only "live" once its gun has fired — i.e. some wave has a start.
  const started = !!db
    .prepare('SELECT 1 FROM waves WHERE contest_id = ? AND started_at IS NOT NULL LIMIT 1')
    .get(contest.id);
  const out = {
    ...contest,
    tags: JSON.parse(contest.tags || '[]'),
    criteria,
    prizes,
    organizer,
    timing: { readers: timingReaders, sources: readSources, chip_read: chipRead, protocol },
    // Results that came in from someone else's timing (see external-results.js).
    external_results: isExternal(contest.id),
    // When it really ran: each wave's gun and the last finisher (race-span.js).
    race_span: raceSpan(contest),
    started,
    ...counts,
    voting_open: votingOpen(contest),
    is_organizer: isOrganizer(contest, user),
    is_following: user
      ? !!db.prepare('SELECT 1 FROM follows WHERE user_id = ? AND contest_id = ?').get(user.id, contest.id)
      : false,
  };
  const organizer_ = isOrganizer(contest, user);
  const collaborator_ = !organizer_ && isCollaborator(contest, user);
  out.is_collaborator = collaborator_;
  if (organizer_) {
    const reader = db.prepare("SELECT token FROM readers WHERE contest_id = ? AND role = 'primary' ORDER BY id LIMIT 1").get(contest.id);
    out.app_token = reader ? reader.token : null;
    out.checkpoint_code = ensureCheckpointCode(contest);
  } else {
    delete out.invite_code;
    // Checkpoint operators see only the join code (to pair a checkpoint phone) —
    // never the primary app token or the private invite code. Everyone else must
    // not see the raw code that rode in on the {...contest} spread.
    if (collaborator_) out.checkpoint_code = ensureCheckpointCode(contest);
    else delete out.checkpoint_code;
  }
  return out;
}

function validateCriteria(criteria) {
  if (!Array.isArray(criteria) || criteria.length === 0) return 'at least one judging criterion is required';
  for (const c of criteria) {
    if (!c || !String(c.name || '').trim()) return 'every criterion needs a name';
    const w = Number(c.weight);
    if (!Number.isFinite(w) || w <= 0 || w > 100) return 'criterion weights must be between 1 and 100';
  }
  const total = criteria.reduce((s, c) => s + Number(c.weight), 0);
  if (Math.round(total) !== 100) return `criterion weights must sum to 100 (got ${total})`;
  return null;
}

// ---- Listing, search & discovery (req 3.7) ----

router.get('/contests', (req, res) => {
  const { q, category, tag, status, sort, from, to } = req.query;
  let rows = db
    .prepare(
      `SELECT c.*, u.name AS organizer_name,
        (SELECT COUNT(*) FROM entries WHERE contest_id = c.id AND status='visible') AS entry_count,
        (SELECT COUNT(*) FROM votes v JOIN entries e ON e.id = v.entry_id WHERE e.contest_id = c.id) AS vote_count,
        (SELECT COUNT(*) FROM participants WHERE contest_id = c.id AND status='approved') AS participant_count,
        (SELECT GROUP_CONCAT(l.name, ', ') FROM league_races lr
           JOIN leagues l ON l.id = lr.league_id WHERE lr.contest_id = c.id) AS league_names,
        (SELECT lr.league_id FROM league_races lr WHERE lr.contest_id = c.id LIMIT 1) AS league_id,
        ${externalSql('c.id')} AS external_results,
        -- When the race was really run: its first gun (the list sorts by it).
        (SELECT MIN(w.started_at) FROM waves w WHERE w.contest_id = c.id AND w.started_at IS NOT NULL) AS first_gun_at
       FROM contests c JOIN users u ON u.id = c.organizer_id
       WHERE c.status != 'archived'`
    )
    .all()
    .filter((c) => canView(c, req.user, null))
    // Its real gun (the tablet's clock corrected) and last finisher, for the
    // card's "⏱️ זינוק · סיום" line; race-span.js keeps them between loads.
    .map((c) => {
      const span = c.kind === 'race' && c.first_gun_at && !c.external_results ? raceSpan(c) : null;
      return span ? { ...c, first_gun_at: span.first_gun_at, last_finish_at: span.last_finish_at } : c;
    });

  if (q) {
    const needle = String(q).toLowerCase();
    rows = rows.filter(
      (c) =>
        c.title.toLowerCase().includes(needle) ||
        c.description.toLowerCase().includes(needle) ||
        c.tags.toLowerCase().includes(needle) ||
        c.organizer_name.toLowerCase().includes(needle)
    );
  }
  if (category) rows = rows.filter((c) => c.category === category);
  if (tag) rows = rows.filter((c) => JSON.parse(c.tags).includes(tag));
  if (status) rows = rows.filter((c) => c.status === status);
  if (from) rows = rows.filter((c) => c.end_at >= from);
  if (to) rows = rows.filter((c) => c.start_at <= to);

  if (sort === 'popular') rows.sort((a, b) => b.vote_count + b.entry_count - (a.vote_count + a.entry_count));
  // Finished races rank by when they finished — start_at is only the scheduled
  // date, and it is the wrong answer for a race set up weeks before it is run.
  // Races finished before finished_at existed fall back to it.
  else if (status === 'finished') {
    const endedAt = (c) => c.finished_at || c.start_at;
    rows.sort((a, b) => (endedAt(a) < endedAt(b) ? 1 : endedAt(a) > endedAt(b) ? -1 : 0));
  } else rows.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

  res.json({
    contests: rows.slice(0, 100).map((c) => ({ ...c, tags: JSON.parse(c.tags || '[]'), voting_open: votingOpen(c) })),
  });
});

// The home page's summary: the season in numbers and the next race.
// The season is the active leagues' races (test leagues and races outside a
// league left out), the same races the leagues page counts: how many, how many
// of them are done, who is entered in them, and how many leagues.
// Public: what anyone can see (private races leave no trace here either).
router.get('/home-summary', (req, res) => {
  const visible = (c) => canView(c, req.user, null);
  const leagueIds = db.prepare(`SELECT id FROM leagues WHERE status = 'active' AND COALESCE(is_test, 0) = 0`).all().map((x) => x.id);
  const seasonRaces = leagueIds.length ? db.prepare(`SELECT DISTINCT c.id, c.status, c.sport FROM contests c JOIN league_races lr ON lr.contest_id = c.id
                                                      WHERE lr.league_id IN (${leagueIds.map(() => '?').join(',')})`).all(...leagueIds) : [];
  const ids = seasonRaces.map((c) => c.id);
  const riders = ids.length ? db.prepare(`SELECT COUNT(DISTINCT lower(trim(participant))) AS n FROM tag_assignments
                                            WHERE contest_id IN (${ids.map(() => '?').join(',')}) AND trim(participant) != ''`).get(...ids).n : 0;
  const leagues = db.prepare(`SELECT COUNT(DISTINCT lr.league_id) AS n FROM league_races lr JOIN leagues l ON l.id = lr.league_id
                              WHERE l.status = 'active' AND COALESCE(l.is_test, 0) = 0`).get().n;
  const stats = { races: ids.length, finished: seasonRaces.filter((c) => c.status === 'finished').length, riders, leagues };
  // The same four numbers split by sport: running (and walking) and cycling.
  const kindOf = (sport) => (isTimeOnlySport(sport) ? 'run' : 'ride');
  const bySport = { run: { races: 0, finished: 0, riders: 0, leagues: 0 }, ride: { races: 0, finished: 0, riders: 0, leagues: 0 } };
  for (const c of seasonRaces) {
    bySport[kindOf(c.sport)].races++;
    if (c.status === 'finished') bySport[kindOf(c.sport)].finished++;
  }
  for (const k of ['run', 'ride']) {
    const kIds = seasonRaces.filter((c) => kindOf(c.sport) === k).map((c) => c.id);
    bySport[k].riders = kIds.length ? db.prepare(`SELECT COUNT(DISTINCT lower(trim(participant))) AS n FROM tag_assignments
                                                   WHERE contest_id IN (${kIds.map(() => '?').join(',')}) AND trim(participant) != ''`).get(...kIds).n : 0;
  }
  // A league's sport is its races' (the first one's, as the leagues list has it).
  for (const id of leagueIds) {
    const first = db.prepare(`SELECT c.sport FROM league_races lr JOIN contests c ON c.id = lr.contest_id WHERE lr.league_id = ? ORDER BY lr.round LIMIT 1`).get(id);
    if (first) bySport[kindOf(first.sport)].leagues++;
  }
  stats.by_sport = bySport;
  // The next race: the soonest one not yet run (no gun) from today on.
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const upcoming = db.prepare(`SELECT c.*, (SELECT GROUP_CONCAT(l.name, ', ') FROM league_races lr JOIN leagues l ON l.id = lr.league_id
                                             WHERE lr.contest_id = c.id) AS league_names
                                 FROM contests c WHERE c.kind = 'race' AND c.status = 'active' AND c.start_at >= ?
                                  AND NOT EXISTS (SELECT 1 FROM waves w WHERE w.contest_id = c.id AND w.started_at IS NOT NULL)
                                ORDER BY datetime(c.start_at) LIMIT 20`).all(today.toISOString()).filter(visible);
  const n = upcoming[0];
  const next = n ? {
    id: n.id, title: n.title, start_at: n.start_at, sport: n.sport, location: n.location, league_names: n.league_names,
    distances: db.prepare(`SELECT DISTINCT trim(distance) AS d FROM tag_assignments WHERE contest_id = ? AND trim(distance) != '' ORDER BY d`).all(n.id).map((x) => x.d),
    entrants: db.prepare('SELECT COUNT(DISTINCT trim(bib)) AS n FROM tag_assignments WHERE contest_id = ?').get(n.id).n,
  } : null;
  res.json({ stats, next });
});

// A finished race's overall podium, for a card: the places that get a medal,
// five in cycling and three in running (overallPodium in app.js), of its main distance
// (the one most people finished), with how many finished and entered.
router.get('/contests/:id/podium', (req, res) => {
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.params.id);
  if (!c || !canView(c, req.user, null)) return res.status(404).json({ error: 'not found' });
  let results = [];
  try { results = computeRaceResults(c); } catch { /* mid-import */ }
  const entered = results.filter((r) => !r.league_no_show);
  const fin = entered.filter((r) => r.status === 'finished');
  const byDist = new Map();
  for (const r of fin) {
    const d = String(r.distance || '').trim();
    if (!byDist.has(d)) byDist.set(d, []);
    byDist.get(d).push(r);
  }
  const main = [...byDist.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  const timeOnly = isTimeOnlySport(c.sport);
  const ranked = (rows) => rows.slice().sort((a, b) => (timeOnly ? 0 : (b.laps || 0) - (a.laps || 0)) || a.elapsed_ms - b.elapsed_ms);
  const top = main ? ranked(main[1]).slice(0, timeOnly ? 3 : 5) : [];
  res.json({
    distance: main ? main[0] : '', distances: [...byDist.keys()].filter(Boolean).sort(),
    finishers: fin.length, entrants: entered.length,
    top: top.map((r) => ({ bib: r.bib, participant: r.participant, team: r.team || '', elapsed: r.elapsed })),
    // The first of every distance, for a card of a race over several.
    winners: [...byDist.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([distance, rows]) => { const [r] = ranked(rows); return { distance, bib: r.bib, participant: r.participant, elapsed: r.elapsed }; }),
  });
});

// Races that are actually live right now — the single source of truth for the
// public "Live results" tab. A race's end_at is only its scheduled date (a race
// is finished when the organizer posts results, not when the clock passes
// end_at), so we don't use the window here. Instead a race is live when it's
// active, a start gun has been fired, and timing has been active recently — so
// a race someone created but never started never shows, one that's had results
// posted (status flips to finished) drops off, and one left active but idle for
// hours auto-expires as a safety net.
const LIVE_IDLE_MS = 8 * 60 * 60 * 1000; // 8h with no gun/read → treat as over
router.get('/contests/live', (req, res) => {
  const rows = db
    .prepare(
      `SELECT c.*, u.name AS organizer_name,
        (SELECT GROUP_CONCAT(l.name, ', ') FROM league_races lr
           JOIN leagues l ON l.id = lr.league_id WHERE lr.contest_id = c.id) AS league_names,
        (SELECT lr.league_id FROM league_races lr WHERE lr.contest_id = c.id LIMIT 1) AS league_id,
        (SELECT MAX(w.started_at) FROM waves w WHERE w.contest_id = c.id AND w.started_at IS NOT NULL) AS last_wave_start,
        (SELECT w.started_at FROM waves w WHERE w.contest_id = c.id AND w.started_at IS NOT NULL
           ORDER BY w.started_at ASC LIMIT 1) AS first_wave_start,
        (SELECT w.gun_offset_ms FROM waves w WHERE w.contest_id = c.id AND w.started_at IS NOT NULL
           ORDER BY w.started_at ASC LIMIT 1) AS first_gun_offset_ms,
        (SELECT MAX(r.received_at) FROM tag_reads r WHERE r.contest_id = c.id) AS last_read_at
       FROM contests c JOIN users u ON u.id = c.organizer_id
       WHERE c.kind = 'race' AND c.status = 'active'`
    )
    .all()
    .filter((c) => canView(c, req.user, null));

  const now = Date.now();
  const live = rows
    .filter((c) => {
      if (!c.last_wave_start) return false; // gun never fired: not started
      if (c.timing_ended_at) return false;  // the operator tapped Finish
      if (c.live_held) return false;        // "Live results" switched off in the app
      const acts = [c.last_wave_start, c.last_read_at]
        .filter(Boolean)
        .map((s) => Date.parse(s))
        .filter((n) => !Number.isNaN(n));
      const lastActivity = acts.length ? Math.max(...acts) : 0;
      return now - lastActivity <= LIVE_IDLE_MS;
    })
    .map((c) => ({ ...c, tags: JSON.parse(c.tags || '[]') }));

  // Each wave's own gun, so a staggered race can show a clock per wave rather
  // than one race clock that is right for the first wave alone. Waves still
  // waiting for their gun come too — "not started yet" is worth showing.
  if (live.length) {
    const waveRows = db
      .prepare(
        `SELECT contest_id, name, started_at, gun_offset_ms FROM waves
          WHERE contest_id IN (${live.map(() => '?').join(',')})
          ORDER BY (started_at IS NULL), started_at ASC, id ASC`
      )
      .all(...live.map((c) => c.id));
    for (const c of live) {
      c.waves = waveRows
        .filter((w) => w.contest_id === c.id)
        .map(({ name, started_at, gun_offset_ms }) => ({ name, started_at, gun_offset_ms }));
      // The first finisher in each wave, with their time. Results come back
      // ranked, so the first finished row of a wave IS that wave's winner.
      // Only computed for races that are actually live, which is nearly always
      // none — an idle server pays nothing for this.
      let results = [];
      try { results = computeRaceResults(c); } catch { /* mid-import: skip */ }
      const distByWave = new Map();
      for (const r of results) {
        const name = String(r.wave || '');
        const d = String(r.distance || '').trim();
        if (d) {
          if (!distByWave.has(name)) distByWave.set(name, new Set());
          distByWave.get(name).add(d);
        }
        if (r.status !== 'finished') continue;
        const w = c.waves.find((x) => x.name === name && !x.leader);
        if (w) w.leader = { bib: r.bib, participant: r.participant, elapsed: r.elapsed };
      }
      // What each wave runs: "wave1" alone doesn't say whether it is the 10k or
      // the 5k. Summarised past two so a long list can't crowd out the clock —
      // the same rule the timing app's wave chips use.
      for (const w of c.waves) {
        const ds = [...(distByWave.get(w.name) || [])];
        if (ds.length) w.distance = ds.length <= 2 ? ds.join(' · ') : `${ds[0]} · ${ds[1]} …`;
      }
    }
  }
  // `now` lets the page run its race clocks off the server's clock: a viewer
  // whose device is minutes out would otherwise see a wrong elapsed time.
  res.json({ contests: live, now: new Date(now).toISOString() });
});

// Recommended contests based on tags of contests the user follows/entered (req 3.7)
router.get('/contests/recommended', requireAuth, (req, res) => {
  const myTags = new Set();
  const mine = db
    .prepare(
      `SELECT tags FROM contests WHERE id IN (
         SELECT contest_id FROM follows WHERE user_id = $id
         UNION SELECT contest_id FROM entries WHERE user_id = $id)`
    )
    .all({ id: req.user.id });
  for (const row of mine) for (const t of JSON.parse(row.tags || '[]')) myTags.add(t);

  const candidates = db
    .prepare(
      `SELECT * FROM contests WHERE status = 'active' AND visibility = 'public'
       AND organizer_id != ?
       AND id NOT IN (SELECT lr.contest_id FROM league_races lr JOIN leagues l ON l.id = lr.league_id
                       WHERE l.is_test = 1)
       ORDER BY created_at DESC LIMIT 200`
    )
    .all(req.user.id)
    .filter((c) => JSON.parse(c.tags || '[]').some((t) => myTags.has(t)))
    .slice(0, 10)
    .map((c) => ({ ...c, tags: JSON.parse(c.tags || '[]') }));
  res.json({ contests: candidates });
});

// Races organized by the logged-in user, with their app pairing tokens —
// lets the Android app offer "log in and pick your race" instead of manual
// token entry. Tokens are auto-created for races that predate them.
router.get('/my/races', requireAuth, (req, res) => {
  const races = db
    .prepare(
      `SELECT c.id, c.title, c.sport, c.location, c.start_at, c.end_at, c.status,
        (SELECT COUNT(DISTINCT CASE WHEN a.bib != '' THEN 'b' || a.bib ELSE 'e' || a.epc END)
           FROM tag_assignments a WHERE a.contest_id = c.id) AS racer_count,
        (SELECT token FROM readers r WHERE r.contest_id = c.id AND r.role = 'primary' ORDER BY r.id LIMIT 1) AS app_token,
        (SELECT GROUP_CONCAT(l.name, ', ') FROM league_races lr
           JOIN leagues l ON l.id = lr.league_id WHERE lr.contest_id = c.id) AS league_names,
        (SELECT lr.league_id FROM league_races lr WHERE lr.contest_id = c.id LIMIT 1) AS league_id,
        -- 1 when the race is in a test league: the app lists those apart, dimmed
        (SELECT COALESCE(MAX(l.is_test), 0) FROM league_races lr
           JOIN leagues l ON l.id = lr.league_id WHERE lr.contest_id = c.id) AS test_league
       FROM contests c WHERE c.organizer_id = ? AND c.kind = 'race'
       ORDER BY c.start_at DESC LIMIT 100`
    )
    .all(req.user.id);
  for (const race of races) {
    if (!race.app_token) {
      race.app_token = `vgr_${crypto.randomBytes(24).toString('hex')}`;
      db.prepare('INSERT INTO readers (contest_id, name, token, location) VALUES (?,?,?,?)')
        .run(race.id, 'Timing app', race.app_token, '');
    }
  }
  // Reader WiFi credentials for the timing app (env-configured, shared across
  // races). Only returned to the authenticated organizer.
  res.json({
    races,
    reader_wifi: {
      ssid: process.env.READER_WIFI_SSID || 'Tenda_raceit',
      password: process.env.READER_WIFI_PASSWORD || '',
    },
  });
});

// ---- Checkpoint operators (collaborators) --------------------------------
// The organizer authorizes registered users to help time the race; each then
// sees the race + its checkpoint join code under "Checkpoints" in their own
// account. They cannot edit the race or see the primary app token.

// Races the current user may operate checkpoints for (as a collaborator).
router.get('/my/checkpoints', requireAuth, (req, res) => {
  const races = db
    .prepare(
      `SELECT c.id, c.title, c.sport, c.location, c.start_at, c.end_at, c.status,
        c.checkpoint_code, c.kind, u.name AS organizer_name
       FROM contest_collaborators cc
       JOIN contests c ON c.id = cc.contest_id
       JOIN users u ON u.id = c.organizer_id
       WHERE cc.user_id = ? AND c.kind = 'race'
       ORDER BY c.start_at DESC LIMIT 100`
    )
    .all(req.user.id);
  for (const r of races) {
    if (!r.checkpoint_code) r.checkpoint_code = ensureCheckpointCode(r);
    delete r.kind;
  }
  res.json({ races });
});

router.get('/contests/:id/collaborators', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const collaborators = db
    .prepare(
      `SELECT cc.id, cc.user_id, u.name, u.email
       FROM contest_collaborators cc JOIN users u ON u.id = cc.user_id
       WHERE cc.contest_id = ? ORDER BY cc.id`
    )
    .all(contest.id);
  res.json({ collaborators });
});

// Marshals available to add as checkpoint operators for this race: every
// marshal-role user not already an operator (and not the organizer).
router.get('/contests/:id/marshal-candidates', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const marshals = db
    .prepare(
      `SELECT id, username, name, email FROM users
       WHERE role = 'marshal' AND is_banned = 0 AND approved = 1 AND id != ?
         AND id NOT IN (SELECT user_id FROM contest_collaborators WHERE contest_id = ?)
       ORDER BY COALESCE(NULLIF(username, ''), name) LIMIT 500`
    )
    .all(contest.organizer_id, contest.id);
  res.json({ marshals });
});

router.post('/contests/:id/collaborators', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  // Add by picked user id (from the marshal list) or by typed email.
  let user;
  if (req.body?.user_id) {
    user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(Number(req.body.user_id));
  } else {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'email required' });
    user = db.prepare('SELECT id, name, email FROM users WHERE email = ?').get(email);
  }
  if (!user) return res.status(404).json({ error: 'no registered user with that email' });
  if (user.id === contest.organizer_id) return res.status(400).json({ error: 'the organizer already has access' });
  const exists = db.prepare('SELECT id FROM contest_collaborators WHERE contest_id = ? AND user_id = ?').get(contest.id, user.id);
  if (exists) return res.status(409).json({ error: 'already added' });
  const info = db.prepare('INSERT INTO contest_collaborators (contest_id, user_id) VALUES (?,?)').run(contest.id, user.id);
  auditLog(req.user.id, 'collaborator.add', 'contest', contest.id, user.email);
  notify(user.id, 'checkpoint_access', `You can now operate checkpoints for "${contest.title}"`, { contest_id: contest.id, nav: 'checkpoints' });
  res.status(201).json({ id: info.lastInsertRowid, user_id: user.id, name: user.name, email: user.email });
});

router.delete('/contests/:id/collaborators/:cid', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const info = db.prepare('DELETE FROM contest_collaborators WHERE id = ? AND contest_id = ?').run(req.params.cid, contest.id);
  if (!info.changes) return res.status(404).json({ error: 'collaborator not found' });
  auditLog(req.user.id, 'collaborator.remove', 'contest', contest.id, `collab ${req.params.cid}`);
  res.json({ ok: true });
});

// Per-distance lap counts for the race, so a checkpoint marshal tapping bibs is
// capped at how many times each rider passes. Defined here (server-authoritative)
// rather than only on the finish phone, so the cap works even when no finish
// device has published its local lap config. Returns the race's distinct
// distances alongside the stored counts so the web can render one input each.
router.get('/contests/:id/lap-targets', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  let lapTargets = {};
  try { lapTargets = JSON.parse(contest.lap_targets || '{}'); } catch { lapTargets = {}; }
  const distances = db
    .prepare(
      `SELECT DISTINCT distance FROM tag_assignments
       WHERE contest_id = ? AND distance IS NOT NULL AND distance != '' ORDER BY distance`
    )
    .all(contest.id)
    .map((r) => r.distance);
  res.json({
    lap_targets: lapTargets, distances,
    race_laps: contest.race_laps, record_laps: contest.record_laps,
  });
});

router.patch('/contests/:id/lap-targets', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const hasTargets = req.body?.lap_targets !== undefined;
  const hasRace = req.body?.race_laps !== undefined;
  if (!hasTargets && !hasRace) return res.status(400).json({ error: 'lap_targets or race_laps required' });

  let clean;
  if (hasTargets) {
    const src = req.body.lap_targets;
    if (!src || typeof src !== 'object') return res.status(400).json({ error: 'lap_targets object required' });
    clean = {};
    for (const [dist, n] of Object.entries(src)) {
      const laps = Number(n);
      // A blank/0 entry means "no cap for this distance" — just omit it.
      if (Number.isInteger(laps) && laps >= 1 && laps <= 999) clean[String(dist).slice(0, 80)] = laps;
    }
    db.prepare('UPDATE contests SET lap_targets = ? WHERE id = ?').run(JSON.stringify(clean), contest.id);
  }
  let raceLaps = contest.race_laps;
  if (hasRace) {
    const n = Number(req.body.race_laps);
    // 0 / null / out of range clears the race-wide cap.
    raceLaps = Number.isInteger(n) && n >= 1 && n <= 999 ? n : null;
    db.prepare('UPDATE contests SET race_laps = ? WHERE id = ?').run(raceLaps, contest.id);
  }
  const lapTargetsNow = clean !== undefined ? clean
    : (() => { try { return JSON.parse(contest.lap_targets || '{}'); } catch { return {}; } })();
  // A count of 2 or more is a lap race, and laps are only counted while lap
  // recording is on: with it off the first crossing is the finish, so a 10K
  // set to 2 laps would have finished everyone after one. Setting such a count
  // turns recording on; it is never turned off from here, since a count of 1
  // says nothing about the other distances.
  let turnedOn = false;
  const multiLap = Object.values(lapTargetsNow).some((n) => n >= 2) || (raceLaps || 0) >= 2;
  if (multiLap && contest.record_laps === 0) {
    db.prepare('UPDATE contests SET record_laps = 1 WHERE id = ?').run(contest.id);
    turnedOn = true;
  }
  auditLog(req.user.id, 'contest.lap-targets', 'contest', contest.id,
    JSON.stringify({ lap_targets: clean, race_laps: raceLaps, ...(turnedOn ? { record_laps: 1 } : {}) }));
  res.json({
    ok: true,
    lap_targets: lapTargetsNow,
    race_laps: raceLaps,
    record_laps: turnedOn ? 1 : contest.record_laps,
    record_laps_turned_on: turnedOn,
  });
});

// A registered operator (or the organizer) mints a checkpoint token for a race
// they're authorized for — the app's "sign in & pick your race" flow, so the
// marshal never types the join code. Same result as POST /join/checkpoint, but
// authenticated by the account instead of the short code.
router.post('/contests/:id/checkpoint-token', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (contest.kind !== 'race') return res.status(400).json({ error: 'not a race' });
  if (!isOrganizer(contest, req.user) && !isCollaborator(contest, req.user)) {
    return res.status(403).json({ error: 'not authorized for this race' });
  }
  // Reuse this account's existing checkpoint for the race (so picking/re-scanning
  // doesn't pile up duplicates).
  const mine = db
    .prepare("SELECT token, name FROM readers WHERE contest_id = ? AND role = 'checkpoint' AND created_by = ? ORDER BY id LIMIT 1")
    .get(contest.id, req.user.id);
  if (mine) {
    return res.json({ ok: true, token: mine.token, name: mine.name, reused: true, contest_id: contest.id, contest_title: contest.title });
  }
  const cpCount = db
    .prepare("SELECT COUNT(*) AS n FROM readers WHERE contest_id = ? AND role = 'checkpoint'")
    .get(contest.id).n;
  if (cpCount >= 50) return res.status(429).json({ error: 'too many checkpoints for this race' });
  let name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) name = `Checkpoint ${cpCount + 1}`;
  const location = String(req.body?.location || '').trim().slice(0, 80);
  const token = `vgr_${crypto.randomBytes(24).toString('hex')}`;
  db.prepare('INSERT INTO readers (contest_id, name, token, location, role, created_by) VALUES (?,?,?,?,?,?)')
    .run(contest.id, name, token, location, 'checkpoint', req.user.id);
  auditLog(req.user.id, 'reader.checkpoint-token', 'contest', contest.id, name);
  res.status(201).json({ ok: true, token, name, contest_id: contest.id, contest_title: contest.title });
});

// ---- Creation & management (req 3.2) ----

router.post('/contests', requireAuth, (req, res) => {
  // Organizing (creating/managing races) is curated the same way registration
  // is: admin-only by default (marshals just operate checkpoints), but open to
  // any registered user in open self-service mode — the classic dev/test setup.
  if (!canOrganize(req.user)) return res.status(403).json({ error: 'only admins can create races' });
  const b = req.body || {};
  if (!b.title || !String(b.title).trim()) return res.status(400).json({ error: 'title required' });
  if (!b.start_at || !b.end_at) return res.status(400).json({ error: 'start_at and end_at required' });
  if (new Date(b.end_at) <= new Date(b.start_at)) return res.status(400).json({ error: 'end_at must be after start_at' });
  if (b.category && !CATEGORIES.includes(b.category)) return res.status(400).json({ error: 'invalid category' });
  // Two contest kinds: 'race' (RFID/manual timing, ranked by time) and
  // 'voting' (community-judged entries with weighted criteria). Default is
  // inferred for API compatibility: criteria supplied -> voting.
  const kind = b.kind === 'race' || b.kind === 'voting'
    ? b.kind
    : Array.isArray(b.criteria) && b.criteria.length ? 'voting' : 'race';
  if (kind === 'voting') {
    const criteriaError = validateCriteria(b.criteria);
    if (criteriaError) return res.status(400).json({ error: criteriaError });
  }
  if (b.voting_mode === 'closed' && (!b.voting_start_at || !b.voting_end_at)) {
    return res.status(400).json({ error: 'closed voting mode requires voting_start_at and voting_end_at' });
  }

  const insert = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO contests
          (organizer_id, title, description, category, tags, visibility, invite_code,
           voting_mode, blind_voting, scale_max, participant_cap,
           start_at, end_at, voting_start_at, voting_end_at, kind, sport, location, photo_url, organizer_name)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        req.user.id,
        String(b.title).trim(),
        String(b.description || ''),
        b.category || 'other',
        JSON.stringify(Array.isArray(b.tags) ? b.tags.map(String) : []),
        b.visibility === 'private' ? 'private' : 'public',
        b.visibility === 'private' ? crypto.randomBytes(6).toString('hex') : null,
        b.voting_mode === 'closed' ? 'closed' : 'open',
        b.blind_voting ? 1 : 0,
        Number(b.scale_max) >= 2 && Number(b.scale_max) <= 100 ? Number(b.scale_max) : 10,
        Number.isInteger(b.participant_cap) && b.participant_cap > 0 ? b.participant_cap : null,
        b.start_at,
        b.end_at,
        b.voting_start_at || null,
        b.voting_end_at || null,
        kind,
        String(b.sport || '').trim(),
        String(b.location || '').trim(),
        typeof b.photo_url === 'string' && b.photo_url.startsWith('data:image/') ? b.photo_url : '',
        String(b.organizer_name || '').trim().slice(0, 80)
      );
    const contestId = info.lastInsertRowid;
    // A running race is scored on one crossing of the line, so lap recording
    // starts OFF: left on, a second chip read a lap-gap after the finish counts
    // as another lap and drags the finish time out to that later crossing.
    // Lap sports keep the column default (on). Either way it stays editable.
    if (kind === 'race' && isTimeOnlySport(b.sport)) {
      db.prepare('UPDATE contests SET record_laps = 0 WHERE id = ?').run(contestId);
    }
    // XCO is the mirror image: a mass start over fixed laps, where the first
    // rider home ends it for the field. Both switches are what make the format
    // work, and leader_ends_race defaults to OFF, so an XCO race used to come
    // out scored as if every crossing were a finish. Set explicitly (not left
    // to the column default) so the intent survives a change to that default.
    if (kind === 'race' && isXcoSport(b.sport)) {
      db.prepare('UPDATE contests SET record_laps = 1, leader_ends_race = 1 WHERE id = ?').run(contestId);
    }
    if (kind === 'race') {
      // one device token per race, created up front: the organizer pastes it
      // into the Android timing app; no manual "reader" setup needed.
      db.prepare('INSERT INTO readers (contest_id, name, token, location) VALUES (?,?,?,?)')
        .run(contestId, 'Timing app', `vgr_${crypto.randomBytes(24).toString('hex')}`, '');
    }
    if (kind === 'voting') {
      const stmt = db.prepare('INSERT INTO criteria (contest_id, name, weight) VALUES (?, ?, ?)');
      for (const c of b.criteria) stmt.run(contestId, String(c.name).trim(), Math.round(Number(c.weight)));
    }
    if (Array.isArray(b.prizes)) {
      const pstmt = db.prepare('INSERT INTO prizes (contest_id, rank, name, type, details) VALUES (?,?,?,?,?)');
      for (const p of b.prizes) {
        if (p && p.name && Number.isInteger(Number(p.rank))) {
          pstmt.run(contestId, Number(p.rank), String(p.name), p.type || 'badge', String(p.details || ''));
        }
      }
    }
    return contestId;
  });

  const contestId = insert();
  auditLog(req.user.id, 'contest.create', 'contest', contestId, b.title);
  res.status(201).json(serializeContest(getContest(contestId), req.user));
});

router.get('/contests/:id', (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!canView(contest, req.user, req.query.invite_code)) {
    return res.status(403).json({ error: 'this contest is private' });
  }
  res.json(serializeContest(contest, req.user));
});

// Delete a race and everything under it (start list, reads, waves, results).
router.delete('/contests/:id', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const wipe = db.transaction(() => {
    // awards reference entries without cascade; clear them first
    db.prepare('DELETE FROM awards WHERE contest_id = ?').run(contest.id);
    db.prepare('DELETE FROM entries WHERE contest_id = ?').run(contest.id);
    db.prepare('DELETE FROM contests WHERE id = ?').run(contest.id);
  });
  wipe();
  auditLog(req.user.id, 'contest.delete', 'contest', contest.id, contest.title);
  res.json({ ok: true });
});

router.patch('/contests/:id', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const b = req.body || {};
  const fields = {
    title: b.title !== undefined ? String(b.title).trim() : contest.title,
    description: b.description !== undefined ? String(b.description) : contest.description,
    tags: b.tags !== undefined ? JSON.stringify(b.tags.map(String)) : contest.tags,
    start_at: b.start_at || contest.start_at,
    end_at: b.end_at || contest.end_at,
    // Location and sport were write-once: set at creation and then unreachable,
    // so a duplicated race was stuck with wherever the original was held (and a
    // typo was permanent). Both are editable now.
    location: b.location !== undefined ? String(b.location).trim() : contest.location,
    sport: b.sport !== undefined ? String(b.sport).trim() : contest.sport,
    voting_start_at: b.voting_start_at !== undefined ? b.voting_start_at : contest.voting_start_at,
    voting_end_at: b.voting_end_at !== undefined ? b.voting_end_at : contest.voting_end_at,
    blind_voting: b.blind_voting !== undefined ? (b.blind_voting ? 1 : 0) : contest.blind_voting,
    participant_cap: b.participant_cap !== undefined ? b.participant_cap : contest.participant_cap,
    photo_url: b.photo_url !== undefined
      ? (typeof b.photo_url === 'string' && (b.photo_url === '' || b.photo_url.startsWith('data:image/')) ? b.photo_url : contest.photo_url)
      : contest.photo_url,
  };
  if (new Date(fields.end_at) <= new Date(fields.start_at)) {
    return res.status(400).json({ error: 'end_at must be after start_at' });
  }
  db.prepare(
    `UPDATE contests SET title=?, description=?, tags=?, start_at=?, end_at=?, voting_start_at=?, voting_end_at=?,
     blind_voting=?, participant_cap=?, photo_url=?, location=?, sport=? WHERE id = ?`
  ).run(
    fields.title, fields.description, fields.tags, fields.start_at, fields.end_at, fields.voting_start_at,
    fields.voting_end_at, fields.blind_voting, fields.participant_cap, fields.photo_url,
    fields.location, fields.sport, contest.id
  );
  // Sport is editable, so a race can become XCO after it was created — the
  // usual route being a copy of last year's running event. Turn the two XCO
  // rules on then too, but ONLY on the transition INTO XCO: a race that was
  // already XCO keeps whatever the organizer last saved, so deliberately
  // unticking the leader rule (a combined running + MTB event needs it off)
  // is not quietly undone by an unrelated edit to the title.
  if (contest.kind === 'race' && isXcoSport(fields.sport) && !isXcoSport(contest.sport)) {
    db.prepare('UPDATE contests SET record_laps = 1, leader_ends_race = 1 WHERE id = ?').run(contest.id);
  }
  // Private hides the race — page, results, live stream, its points in a league
  // table — from everyone but its organizers until it is made public again:
  // "nobody sees it until the results are checked". Timing is untouched (the
  // app and readers use tokens), so it can run the whole race private.
  if (b.visibility === 'public' || b.visibility === 'private') {
    db.prepare('UPDATE contests SET visibility = ?, invite_code = COALESCE(invite_code, ?) WHERE id = ?')
      .run(b.visibility, crypto.randomBytes(6).toString('hex'), contest.id);
    if (b.visibility !== contest.visibility) {
      auditLog(req.user.id, 'contest.visibility', 'contest', contest.id, b.visibility);
    }
  }
  auditLog(req.user.id, 'contest.update', 'contest', contest.id);
  res.json(serializeContest(getContest(contest.id), req.user));
});

// Duplicate a race: clone the start list into a brand-new contest (new id,
// fresh pairing token, no reads/results) so the same roster can time another
// event without overwriting the original race's results.
router.post('/contests/:id/duplicate', requireAuth, (req, res) => {
  if (!canOrganize(req.user)) return res.status(403).json({ error: 'only admins can create races' });
  const src = getContest(req.params.id);
  if (!src) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(src, req.user)) return res.status(403).json({ error: 'organizer only' });
  const b = req.body || {};
  const title = String(b.title || `${src.title} (copy)`).trim().slice(0, 120) || src.title;

  const clone = db.transaction(() => {
    const info = db.prepare(
      `INSERT INTO contests
        (organizer_id, title, description, category, tags, visibility, invite_code,
         voting_mode, blind_voting, scale_max, participant_cap,
         start_at, end_at, voting_start_at, voting_end_at, kind, sport, location, photo_url, organizer_name,
         suppress_secs, min_lap_gap_secs, record_laps, leader_ends_race, race_laps, lap_targets)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      req.user.id, title, src.description, src.category, src.tags,
      src.visibility, src.visibility === 'private' ? crypto.randomBytes(6).toString('hex') : null,
      src.voting_mode, src.blind_voting, src.scale_max, src.participant_cap,
      b.start_at || src.start_at, b.end_at || src.end_at, src.voting_start_at, src.voting_end_at,
      src.kind, src.sport, src.location, src.photo_url, src.organizer_name,
      // The copy carries the scoring rules too. It used to clone only the two
      // debounce windows, so duplicating an XCO race produced one with no lap
      // count (race_laps and lap_targets are nullable, no default) and the
      // leader rule off — the same start list, silently scored as a single-lap
      // event. Of the four, only record_laps happened to survive, by sharing
      // the column default.
      src.suppress_secs, src.min_lap_gap_secs,
      src.record_laps, src.leader_ends_race, src.race_laps, src.lap_targets
    );
    const newId = info.lastInsertRowid;
    db.prepare('INSERT INTO readers (contest_id, name, token, location) VALUES (?,?,?,?)')
      .run(newId, 'Timing app', `vgr_${crypto.randomBytes(24).toString('hex')}`, '');
    // Recreate waves by name (no gun times) and remap the start list's wave_id.
    const waveMap = new Map();
    for (const w of db.prepare('SELECT id, name FROM waves WHERE contest_id = ?').all(src.id)) {
      const wi = db.prepare('INSERT INTO waves (contest_id, name, started_at) VALUES (?,?,NULL)').run(newId, w.name);
      waveMap.set(w.id, wi.lastInsertRowid);
    }
    const ins = db.prepare(
      `INSERT INTO tag_assignments (contest_id, epc, bib, participant, user_id, wave_id, category, distance, team, gender, racer_status, source, age, email)
       VALUES (?,?,?,?,?,?,?,?,?,?,'','copy',?,?)`
    );
    for (const a of db.prepare('SELECT * FROM tag_assignments WHERE contest_id = ?').all(src.id)) {
      ins.run(newId, a.epc, a.bib, a.participant, a.user_id,
        a.wave_id ? (waveMap.get(a.wave_id) || null) : null, a.category, a.distance, a.team, a.gender,
        a.age || '', a.email || '');
    }
    // The copy starts with NO league assignment — the organizer picks a league
    // for it explicitly (a duplicated list is often reused for a different event).
    return newId;
  });
  const newId = clone();
  auditLog(req.user.id, 'contest.duplicate', 'contest', newId, `from ${src.id}`);
  res.status(201).json(serializeContest(getContest(newId), req.user));
});

// Reopen a finished race back to active — undo an accidental "Post results"
// so the start list drops off the public "Finished races" page again.
router.post('/contests/:id/reopen', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  if (contest.kind !== 'race') return res.status(400).json({ error: 'only races can be reopened' });
  db.prepare(`UPDATE contests SET status = 'active', finished_at = NULL
              WHERE id = ? AND status = 'finished'`).run(contest.id);
  auditLog(req.user.id, 'contest.reopen', 'contest', contest.id);
  res.json({ ok: true, status: 'active' });
});

// Set a race's status straight from "My start lists" — organizer flips a list
// between active and finished without opening it. Reopen (above) is the
// finished->active special case wired into the Manage banner.
router.patch('/contests/:id/status', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  if (contest.kind !== 'race') return res.status(400).json({ error: 'only races have this status' });
  const status = req.body?.status;
  if (!['active', 'finished'].includes(status)) return res.status(400).json({ error: 'invalid status' });
  // Stamp when it finished, and clear that again when it is put back to
  // active, so "recently finished" orders by when the race actually ended.
  db.prepare(`UPDATE contests SET status = ?,
                finished_at = CASE WHEN ? = 'finished' THEN datetime('now') ELSE NULL END,
                results_at = CASE WHEN ? = 'finished' THEN datetime('now') ELSE results_at END
              WHERE id = ?`).run(status, status, status, contest.id);
  auditLog(req.user.id, 'contest.status', 'contest', contest.id, status);
  res.json({ ok: true, status });
});

// ---- Participation (req 3.2) ----

router.post('/contests/:id/join', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (contest.status !== 'active') return res.status(400).json({ error: 'contest is not active' });
  if (contest.visibility === 'private' && !canView(contest, req.user, req.body?.invite_code)) {
    return res.status(403).json({ error: 'invite code required to join this private contest' });
  }
  if (contest.participant_cap) {
    const n = db
      .prepare(`SELECT COUNT(*) AS n FROM participants WHERE contest_id = ? AND status = 'approved'`)
      .get(contest.id).n;
    if (n >= contest.participant_cap) return res.status(409).json({ error: 'contest is full' });
  }
  db.prepare(
    `INSERT INTO participants (contest_id, user_id, status) VALUES (?, ?, 'approved')
     ON CONFLICT (contest_id, user_id) DO NOTHING`
  ).run(contest.id, req.user.id);
  auditLog(req.user.id, 'contest.join', 'contest', contest.id);
  res.json({ ok: true });
});

router.post('/contests/:id/invite', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const invitee = db.prepare('SELECT * FROM users WHERE email = ?').get(String(req.body?.email || '').toLowerCase());
  if (!invitee) return res.status(404).json({ error: 'no user with that email' });
  notify(invitee.id, 'invite', `You are invited to "${contest.title}"`, {
    contest_id: contest.id,
    invite_code: contest.invite_code,
  });
  auditLog(req.user.id, 'contest.invite', 'contest', contest.id, invitee.email);
  res.json({ ok: true, invite_code: contest.invite_code });
});

router.post('/contests/:id/follow', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest || !canView(contest, req.user, null)) return res.status(404).json({ error: 'contest not found' });
  db.prepare('INSERT OR IGNORE INTO follows (user_id, contest_id) VALUES (?, ?)').run(req.user.id, contest.id);
  res.json({ ok: true });
});

router.delete('/contests/:id/follow', requireAuth, (req, res) => {
  db.prepare('DELETE FROM follows WHERE user_id = ? AND contest_id = ?').run(req.user.id, req.params.id);
  res.json({ ok: true });
});

// ---- Leaderboard & results (req 3.5) ----

router.get('/contests/:id/leaderboard', (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!canView(contest, req.user, req.query.invite_code)) return res.status(403).json({ error: 'this contest is private' });

  let board = computeLeaderboard(contest.id);
  if (blindActive(contest, req.user)) {
    board = board.map((row) => ({
      ...row,
      author_name: row.user_id === req.user?.id ? row.author_name : 'Hidden until voting ends',
      author_avatar: row.user_id === req.user?.id ? row.author_avatar : '',
      user_id: row.user_id === req.user?.id ? row.user_id : null,
    }));
  }

  if (req.query.format === 'csv') {
    const header = 'rank,entry,author,score,pct_of_max,votes';
    const lines = board.map((r) =>
      [r.rank, csvCell(r.title), csvCell(r.author_name), r.score, r.pct_of_max, r.votes].join(',')
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leaderboard-${contest.id}.csv"`);
    return res.send([header, ...lines].join('\n') + '\n');
  }

  const awards = db.prepare('SELECT * FROM awards WHERE contest_id = ? ORDER BY rank').all(contest.id);
  res.json({ contest_id: contest.id, scale_max: contest.scale_max, generated_at: new Date().toISOString(), leaderboard: board, awards });
});

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Score history for charts (req 3.5)
router.get('/contests/:id/history', (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!canView(contest, req.user, req.query.invite_code)) return res.status(403).json({ error: 'this contest is private' });
  const rows = db
    .prepare(
      `SELECT h.entry_id, e.title, h.score, h.created_at FROM score_history h
       JOIN entries e ON e.id = h.entry_id WHERE h.contest_id = ? ORDER BY h.id`
    )
    .all(contest.id);
  res.json({ history: rows });
});

// Server-sent events stream for real-time updates (req 3.4 / NFR)
router.get('/contests/:id/stream', (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!canView(contest, req.user, req.query.invite_code)) return res.status(403).json({ error: 'this contest is private' });
  sseSubscribe(contest.id, res);
});

// ---- Finishing a contest: declare winners, hand out prizes (req 3.5/3.8) ----

function finishContest(contest, actorId) {
  const board = computeLeaderboard(contest.id);
  const prizes = db.prepare('SELECT * FROM prizes WHERE contest_id = ? ORDER BY rank').all(contest.id);
  const winners = [];

  const finish = db.transaction(() => {
    db.prepare(`UPDATE contests SET status = 'finished' WHERE id = ?`).run(contest.id);
    const top = board.slice(0, Math.max(3, prizes.length)).filter((r) => r.votes > 0);
    for (const row of top) {
      const badge = BADGES[row.rank - 1] || `top-${row.rank}`;
      const prize = prizes.find((p) => p.rank === row.rank) || null;
      db.prepare(
        `INSERT INTO awards (contest_id, entry_id, user_id, rank, badge, prize_id) VALUES (?,?,?,?,?,?)`
      ).run(contest.id, row.entry_id, row.user_id, row.rank, badge, prize ? prize.id : null);
      db.prepare('UPDATE users SET reputation = reputation + ? WHERE id = ?').run(
        Math.max(0, 40 - 10 * row.rank) + 10, row.user_id
      );
      winners.push({ ...row, badge, prize: prize ? { name: prize.name, type: prize.type, details: prize.details } : null });
    }
  });
  finish();

  for (const w of winners) {
    notify(w.user_id, 'award', `You won ${w.badge} in "${contest.title}"!`, {
      contest_id: contest.id,
      entry_id: w.entry_id,
      rank: w.rank,
      prize: w.prize,
      redemption: w.prize ? 'Check your email for redemption instructions.' : undefined,
    });
  }
  const followers = db.prepare('SELECT user_id FROM follows WHERE contest_id = ?').all(contest.id);
  for (const f of followers) {
    notify(f.user_id, 'contest_finished', `Voting has ended for "${contest.title}" — results are out`, { contest_id: contest.id });
  }
  dispatchWebhooks(contest.id, 'contest.finished', { winners: winners.map((w) => ({ entry_id: w.entry_id, rank: w.rank, score: w.score })) });
  if (winners.length) dispatchWebhooks(contest.id, 'winner.declared', { winners });
  auditLog(actorId, 'contest.finish', 'contest', contest.id);
  return winners;
}

router.post('/contests/:id/finish', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  if (contest.status !== 'active') return res.status(400).json({ error: 'contest already finished' });
  res.json({ ok: true, winners: finishContest(contest, req.user.id) });
});

// Auto-finish VOTING contests whose end date has passed: close voting and
// declare winners (req 3.6). Races are deliberately excluded — a race's end_at
// is just its scheduled date, and it's finished only when the organizer posts
// results (or flips the status manually). Sweeping races here would silently
// re-finish any race the organizer just reopened/set active.
function sweepEndedContests() {
  const ended = db
    .prepare(`SELECT * FROM contests WHERE status = 'active' AND kind = 'voting' AND end_at < datetime('now')`)
    .all();
  for (const contest of ended) {
    try {
      finishContest(contest, null);
    } catch (err) {
      console.error(`auto-finish failed for contest ${contest.id}:`, err.message);
    }
  }
}

// ---- Webhook management (req 3.10) ----

router.get('/contests/:id/webhooks', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  res.json({ webhooks: db.prepare('SELECT id, url, events FROM webhooks WHERE contest_id = ?').all(contest.id) });
});

router.post('/contests/:id/webhooks', requireAuth, (req, res) => {
  const contest = getContest(req.params.id);
  if (!contest) return res.status(404).json({ error: 'contest not found' });
  if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
  const { url, events, secret } = req.body || {};
  if (!url || !/^https?:\/\//.test(url)) return res.status(400).json({ error: 'valid url required' });
  const info = db
    .prepare('INSERT INTO webhooks (contest_id, url, events, secret) VALUES (?,?,?,?)')
    .run(contest.id, url, JSON.stringify(events || ['contest.finished', 'winner.declared', 'abuse.reported']), secret || '');
  auditLog(req.user.id, 'webhook.create', 'contest', contest.id, url);
  res.status(201).json({ id: info.lastInsertRowid });
});

module.exports = { router, getContest, canView, votingOpen, blindActive, isOrganizer, canOrganize, sweepEndedContests };
