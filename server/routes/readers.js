'use strict';

const crypto = require('crypto');
const express = require('express');
const { db, auditLog } = require('../db');
const { requireAuth, requireAdmin } = require('../auth');
const { sseBroadcast } = require('../events');
const multer = require('multer');
const { parseXlsxSheets, writeXlsx } = require('../xlsx');
const { niceName, disposition, leagueAbout } = require('../filenames');
const { getContest, isOrganizer, canView } = require('./contests');
const { computeRaceResults, formatElapsed, isFemaleG, isMaleG, genderLabelG } = require('../race-results');
const { normalizeSettings, computeLeagueStandings, scoreRace } = require('../league-scoring');
const { arrivalOrderPdf, raceResultsPdf, leagueIndividualPdf, leagueTeamPdf, raceTeamPointsPdf } = require('../results-pdf');

const uploadMemory = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const router = express.Router();

const MAX_BATCH = 500;
const EPC_RE = /^[0-9A-Fa-f]{4,64}$/;
// Mirrors Prefs.PROTOCOL_* in the Android app. 'demo' means no reader at all:
// the passes are simulated, so a demo run must never be shown as chip timing.
const READER_PROTOCOLS = ['llrp', 'ascii', 'uhf', 'demo'];

function viewableContest(req, res) {
  const contest = getContest(req.params.id);
  if (!contest) { res.status(404).json({ error: 'contest not found' }); return null; }
  if (!canView(contest, req.user, req.query.invite_code)) {
    res.status(403).json({ error: 'this contest is private' });
    return null;
  }
  return contest;
}

function organizerContest(req, res) {
  const contest = getContest(req.params.id);
  if (!contest) { res.status(404).json({ error: 'contest not found' }); return null; }
  if (!isOrganizer(contest, req.user)) { res.status(403).json({ error: 'organizer only' }); return null; }
  return contest;
}

// ---- Reader device management (organizer) ----

router.post('/contests/:id/readers', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'reader name required' });
  const role = req.body?.role === 'checkpoint' ? 'checkpoint' : 'primary';
  const token = `vgr_${crypto.randomBytes(24).toString('hex')}`;
  const info = db
    .prepare('INSERT INTO readers (contest_id, name, token, location, role) VALUES (?,?,?,?,?)')
    .run(contest.id, name, token, String(req.body?.location || '').trim(), role);
  auditLog(req.user.id, 'reader.create', 'contest', contest.id, `${role} ${name}`);
  res.status(201).json({ id: info.lastInsertRowid, name, token, role, location: req.body?.location || '' });
});

router.get('/contests/:id/readers', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const readers = db
    .prepare(
      `SELECT r.id, r.name, r.token, r.location, r.role, r.last_seen, r.created_at,
        (SELECT COUNT(*) FROM tag_reads WHERE reader_id = r.id) AS read_count
       FROM readers r WHERE r.contest_id = ? ORDER BY r.id`
    )
    .all(contest.id);
  res.json({ readers });
});

router.delete('/contests/:id/readers/:rid', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const info = db.prepare('DELETE FROM readers WHERE id = ? AND contest_id = ?').run(req.params.rid, contest.id);
  if (!info.changes) return res.status(404).json({ error: 'reader not found' });
  auditLog(req.user.id, 'reader.delete', 'contest', contest.id, `reader ${req.params.rid}`);
  res.json({ ok: true });
});

// ---- Auto-pairing: a secondary phone joins as a checkpoint with a short code ----
// The organizer reads the race's checkpoint_code off the Manage tab (or the
// phone scans it as a QR deep link). No auth: possessing the short code is the
// capability. It only mints a *checkpoint* reader (splits — never finish
// crossings) and never exposes anything about the race, so the blast radius of
// a leaked code is limited to extra split readers, which the organizer can
// delete. Returns the freshly-minted checkpoint token for the phone to store.
router.post('/join/checkpoint', (req, res) => {
  const raw = String(req.body?.code || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (!raw) return res.status(400).json({ error: 'join code required' });
  const contest = db.prepare("SELECT * FROM contests WHERE checkpoint_code = ? AND kind = 'race'").get(raw);
  if (!contest) return res.status(404).json({ error: 'invalid join code' });

  // A signed-in marshal re-joining the same race reuses their existing
  // checkpoint instead of minting a duplicate each time they scan the QR.
  if (req.user) {
    const mine = db
      .prepare("SELECT token, name FROM readers WHERE contest_id = ? AND role = 'checkpoint' AND created_by = ? ORDER BY id LIMIT 1")
      .get(contest.id, req.user.id);
    if (mine) {
      return res.json({ ok: true, token: mine.token, name: mine.name, reused: true, contest_id: contest.id, contest_title: contest.title });
    }
  }

  // Cap checkpoints per race so a leaked code can't create readers without bound.
  const cpCount = db
    .prepare("SELECT COUNT(*) AS n FROM readers WHERE contest_id = ? AND role = 'checkpoint'")
    .get(contest.id).n;
  if (cpCount >= 50) return res.status(429).json({ error: 'too many checkpoints for this race' });

  let name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) name = `Checkpoint ${cpCount + 1}`;
  const location = String(req.body?.location || '').trim().slice(0, 80);
  const token = `vgr_${crypto.randomBytes(24).toString('hex')}`;
  db.prepare('INSERT INTO readers (contest_id, name, token, location, role, created_by) VALUES (?,?,?,?,?,?)')
    .run(contest.id, name, token, location, 'checkpoint', req.user ? req.user.id : null);
  auditLog(req.user ? req.user.id : null, 'reader.join', 'contest', contest.id, `checkpoint ${name}`);
  res.status(201).json({
    ok: true, token, name,
    contest_id: contest.id, contest_title: contest.title,
  });
});

// ---- Ingestion: called by the Android bridge app, authenticated by reader token ----

// Server-anchored clock sync: the device sends its own "now" (client_time) with
// each ingest call; we store server_time − device_time as this reader's offset.
// Reads and the gun are then reconciled to the server clock when results are
// computed, so a reading device with a skewed clock still yields correct splits.
// Returns the offset in force for this reader (updated when client_time is given).
function recordClockOffset(reader, clientTime) {
  if (!clientTime) return reader.clock_offset_ms || 0;
  const t = Date.parse(clientTime);
  if (Number.isNaN(t)) return reader.clock_offset_ms || 0;
  const offset = Date.now() - t;
  db.prepare('UPDATE readers SET clock_offset_ms = ? WHERE id = ?').run(offset, reader.id);
  return offset;
}

router.post('/ingest/reads', (req, res) => {
  const token = req.headers['x-reader-token'] || req.body?.token;
  if (!token) return res.status(401).json({ error: 'X-Reader-Token header required' });
  const reader = db.prepare('SELECT * FROM readers WHERE token = ?').get(String(token));
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  if (req.body?.pre_reconciled === true) {
    // Reads are already in server time (the device baked in the offset it learned
    // while online), so no server-side offset — and clear any stale one.
    if (reader.clock_offset_ms) db.prepare('UPDATE readers SET clock_offset_ms = 0 WHERE id = ?').run(reader.id);
  } else {
    recordClockOffset(reader, req.body?.client_time);
  }

  // How this device is talking to the reader. Only the app knows — the website
  // used to state "RFID - LLRP" for every race from a hardcoded string, which
  // was wrong for an ASCII or UHF reader and badly wrong for a demo run, where
  // nothing is read at all. Whitelisted, because it is rendered to the public.
  // Older app builds send nothing and leave it NULL, and the panel then says
  // only "RFID", exactly as it does today.
  const proto = String(req.body?.reader || '').toLowerCase();
  if (READER_PROTOCOLS.includes(proto) && proto !== reader.protocol) {
    db.prepare('UPDATE readers SET protocol = ? WHERE id = ?').run(proto, reader.id);
  }

  const reads = Array.isArray(req.body?.reads) ? req.body.reads.slice(0, MAX_BATCH) : null;
  if (!reads) return res.status(400).json({ error: 'reads array required' });

  const assignments = new Map(
    db.prepare('SELECT epc, bib, participant FROM tag_assignments WHERE contest_id = ?')
      .all(reader.contest_id).map((a) => [a.epc.toUpperCase(), a])
  );

  const accepted = [];
  const insert = db.prepare(
    `INSERT INTO tag_reads (reader_id, contest_id, epc, rssi, antenna, manual, read_at, source)
     VALUES (?,?,?,?,?,?,?,'app')`
  );
  const tx = db.transaction(() => {
    for (const r of reads) {
      const epc = String(r?.epc || '').toUpperCase();
      if (!EPC_RE.test(epc)) continue;
      const readAt = r.read_at && !Number.isNaN(Date.parse(r.read_at)) ? new Date(r.read_at).toISOString() : new Date().toISOString();
      const rssi = Number.isFinite(Number(r.rssi)) ? Number(r.rssi) : null;
      const antenna = r.antenna != null && Number.isInteger(Number(r.antenna)) ? Number(r.antenna) : null;
      const info = insert.run(reader.id, reader.contest_id, epc, rssi, antenna, r.manual ? 1 : 0, readAt);
      accepted.push({ id: info.lastInsertRowid, epc, rssi, read_at: readAt, ...(assignments.get(epc) || {}) });
    }
    db.prepare(`UPDATE readers SET last_seen = datetime('now') WHERE id = ?`).run(reader.id);
  });
  tx();

  if (accepted.length) {
    sseBroadcast(reader.contest_id, 'tag_reads', {
      reader: { id: reader.id, name: reader.name, location: reader.location },
      reads: accepted.slice(-50),
    });
  }
  res.json({ ok: true, accepted: accepted.length, rejected: reads.length - accepted.length });
});

// Clear every read this checkpoint has recorded (reader-token auth). Used when a
// marshal stops the checkpoint and wants a clean count for the next session.
// Restricted to checkpoint readers so a finish/primary reader can never wipe its
// own crossings this way. Broadcasts so the web read count / results refresh.
router.post('/ingest/clear-reads', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  if (reader.role !== 'checkpoint') return res.status(400).json({ error: 'only checkpoint readers can self-clear' });
  const info = db.prepare('DELETE FROM tag_reads WHERE reader_id = ? AND contest_id = ?')
    .run(reader.id, reader.contest_id);
  sseBroadcast(reader.contest_id, 'tag_reads', {
    reader: { id: reader.id, name: reader.name, location: reader.location }, reads: [],
  });
  res.json({ ok: true, cleared: info.changes });
});

// Replace one chip's crossings from the timing app (reader-token auth).
//
// /ingest/reads only ever adds, and the app's own corrections — a nudged
// photo-finish, a swapped pair, a cancelled entry — are edits and deletes. They
// were applied to the phone's database and nowhere else, so the website kept
// publishing the original time, and re-uploading the corrected one would have
// added a lap rather than moved one. The timing device owns the crossings it
// recorded, so let it restate them: this swaps everything THIS reader holds for
// that chip for the set it sends. Idempotent, and a correction that fails to
// reach the server is simply re-sent on the next pass.
//
// Scoped to the calling reader's own rows: a checkpoint's splits for the same
// chip belong to another device and are never touched.
router.post('/ingest/replace-reads', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  if (reader.role === 'checkpoint') return res.status(403).json({ error: 'checkpoint readers cannot replace reads' });
  const epc = String(req.body?.epc || '').toUpperCase();
  if (!EPC_RE.test(epc)) return res.status(400).json({ error: 'valid epc required' });
  const reads = Array.isArray(req.body?.reads) ? req.body.reads.slice(0, MAX_BATCH) : null;
  if (!reads) return res.status(400).json({ error: 'reads array required' });

  const insert = db.prepare(
    `INSERT INTO tag_reads (reader_id, contest_id, epc, rssi, antenna, manual, read_at, source)
     VALUES (?,?,?,?,?,?,?,'app')`
  );
  let removed = 0;
  const kept = [];
  const tx = db.transaction(() => {
    removed = db.prepare('DELETE FROM tag_reads WHERE reader_id = ? AND contest_id = ? AND epc = ?')
      .run(reader.id, reader.contest_id, epc).changes;
    for (const r of reads) {
      if (!r?.read_at || Number.isNaN(Date.parse(r.read_at))) continue;
      const readAt = new Date(r.read_at).toISOString();
      const rssi = Number.isFinite(Number(r.rssi)) ? Number(r.rssi) : null;
      const info = insert.run(reader.id, reader.contest_id, epc, rssi, null, r.manual ? 1 : 0, readAt);
      kept.push({ id: info.lastInsertRowid, epc, rssi, read_at: readAt });
    }
    db.prepare(`UPDATE readers SET last_seen = datetime('now') WHERE id = ?`).run(reader.id);
  });
  tx();

  const assignment = db.prepare('SELECT bib, participant FROM tag_assignments WHERE contest_id = ? AND epc = ?')
    .get(reader.contest_id, epc);
  auditLog(null, 'read.replace', 'contest', reader.contest_id,
    `via reader ${reader.id} — epc ${epc}: ${removed} replaced by ${kept.length}`);
  sseBroadcast(reader.contest_id, 'tag_reads', {
    reader: { id: reader.id, name: reader.name, location: reader.location },
    reads: kept.map((k) => ({ ...k, ...(assignment || {}) })),
    replaced: { epc, removed },
  });
  res.json({ ok: true, removed, inserted: kept.length });
});

// Race reset from the timing app (reader-token auth). Restarting a race on the
// phone was purely local: the server kept the gun times, so the web went on
// showing the race live with the old results and there was no way to tell it
// otherwise. The phone is the authoritative timer, so let it say "un-start".
// clear_reads mirrors the app's Discard, which throws the recorded times away.
router.post('/ingest/race-reset', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  // Only the race's own timing device may do this; a checkpoint cannot.
  if (reader.role === 'checkpoint') return res.status(403).json({ error: 'checkpoint readers cannot reset a race' });
  const clearReads = req.body?.clear_reads === true;
  let cleared = 0;
  const tx = db.transaction(() => {
    db.prepare('UPDATE waves SET started_at = NULL WHERE contest_id = ?').run(reader.contest_id);
    if (clearReads) {
      cleared = db.prepare('DELETE FROM tag_reads WHERE contest_id = ?').run(reader.contest_id).changes;
    }
    // A reset race is being run again: don't leave it listed as finished.
    db.prepare(`UPDATE contests SET status = 'active' WHERE id = ? AND status = 'finished'`).run(reader.contest_id);
    db.prepare('UPDATE contests SET timing_ended_at = NULL WHERE id = ?').run(reader.contest_id);
  });
  tx();
  auditLog(null, 'race.reset', 'contest', reader.contest_id,
    `via reader ${reader.id}${clearReads ? ` — ${cleared} reads cleared` : ' — times kept'}`);
  sseBroadcast(reader.contest_id, 'wave_start', { reset: true });
  res.json({ ok: true, cleared });
});

// Start-list download for the offline timing app (reader-token auth):
// everything the phone needs to run the race with no connectivity.
router.get('/ingest/startlist', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  const contest = getContest(reader.contest_id);
  const tags = db
    .prepare(
      `SELECT a.epc, a.bib, a.participant, a.category, a.distance, a.team, a.gender, w.name AS wave
       FROM tag_assignments a LEFT JOIN waves w ON w.id = a.wave_id
       WHERE a.contest_id = ? ORDER BY a.bib, a.epc`
    )
    .all(contest.id);
  const waves = db.prepare('SELECT name, started_at FROM waves WHERE contest_id = ? ORDER BY id').all(contest.id);
  let lapTargets = {};
  try { lapTargets = JSON.parse(contest.lap_targets || '{}'); } catch { lapTargets = {}; }
  res.json({
    contest: { id: contest.id, title: contest.title },
    sport: contest.sport || '',
    suppress_secs: contest.suppress_secs,
    min_lap_gap_secs: contest.min_lap_gap_secs,
    record_laps: contest.record_laps,
    leader_ends_race: contest.leader_ends_race,
    lap_targets: lapTargets,
    race_laps: contest.race_laps,
    server_now: new Date().toISOString(), // lets a checkpoint learn the device↔server clock offset
    waves,
    racers: tags,
  });
});

// The timing device publishes its per-distance lap counts (and lap mode) so a
// checkpoint can cap manual taps at how many times a rider passes.
router.post('/ingest/lap-targets', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  const src = req.body?.lap_targets;
  // Merge-fill: the finish phone only supplies distances the organizer hasn't
  // set in the web, so an organizer-defined cap is never overwritten by a device.
  const contest = getContest(reader.contest_id);
  let merged = {};
  try { merged = JSON.parse(contest.lap_targets || '{}'); } catch { merged = {}; }
  if (src && typeof src === 'object') {
    for (const [dist, n] of Object.entries(src)) {
      const laps = Number(n);
      const key = String(dist).slice(0, 80);
      if (Number.isInteger(laps) && laps >= 1 && laps <= 999 && !(key in merged)) merged[key] = laps;
    }
  }
  // set_laps is the other thing: counts the operator changed on the timing
  // device, which win over what is here. Without it a race set to 3 laps at the
  // start line was scored on the website over the 2 it had been copied with, and
  // published a different winner. '' is a start list with no distances, whose
  // count is the race-wide one.
  const setLaps = req.body?.set_laps;
  if (setLaps && typeof setLaps === 'object' && !Array.isArray(setLaps) && reader.role !== 'checkpoint') {
    const said = [];
    for (const [dist, laps] of Object.entries(setLaps)) {
      if (!Number.isInteger(laps) || laps < 1 || laps > 999) continue;
      const key = dist.trim().slice(0, 80);
      if (key) merged[key] = laps;
      else db.prepare('UPDATE contests SET race_laps = ? WHERE id = ?').run(laps, reader.contest_id);
      said.push(`${key || '*'}=${laps}`);
    }
    if (said.length) {
      auditLog(null, 'race.laps_from_device', 'contest', reader.contest_id, `${said.join(', ')} via reader ${reader.id}`);
      sseBroadcast(reader.contest_id, 'tag_reads', { laps: true }); // open results pages rank again
    }
  }
  db.prepare('UPDATE contests SET lap_targets = ? WHERE id = ?').run(JSON.stringify(merged), reader.contest_id);

  // The four settings below are PRESENT only when the operator changed them on
  // the device and the server has not been told yet (Prefs.timingDirty in the
  // app). Absent means the device is asserting nothing, and whatever the
  // organizer set on the website stands.
  //
  // record_laps and leader_ends_race used to be sent on every run of the upload
  // loop, so a tablet that had not re-downloaded the start list would quietly
  // push its stale copy over a change made on the website minutes earlier. The
  // server cannot tell a stale assertion from a fresh one, so the app stopped
  // making one unless the operator actually touched the switch. An app built
  // before that change still sends them every time; only a new build fixes it.
  const setIfNum = (col, raw, max) => {
    // Not `Number(raw)` alone: Number(null), Number('') and Number([]) are all
    // 0, so a null — which is what a missing field becomes once JSON has been
    // through a round trip — would have set the column to zero. Zero is a
    // meaningful, damaging value here: no start suppression at all, so the
    // starting gun's own chip reads count as finishes.
    if (typeof raw !== 'number' && typeof raw !== 'string') return;
    if (typeof raw === 'string' && !raw.trim()) return;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > max) return;
    db.prepare(`UPDATE contests SET ${col} = ? WHERE id = ?`).run(Math.round(n), reader.contest_id);
  };
  // Start suppression and the minimum lap gap: the device is an equal author of
  // these now, so the operator can set them at the mat without a laptop.
  setIfNum('suppress_secs', req.body?.suppress_secs, 3600);
  setIfNum('min_lap_gap_secs', req.body?.min_lap_gap_secs, 3600);
  if (typeof req.body?.record_laps === 'boolean') {
    db.prepare('UPDATE contests SET record_laps = ? WHERE id = ?').run(req.body.record_laps ? 1 : 0, reader.contest_id);
  }
  // The timing app can also set the MTB leader-ends-race rule from its lap setup.
  if (typeof req.body?.leader_ends_race === 'boolean') {
    db.prepare('UPDATE contests SET leader_ends_race = ? WHERE id = ?').run(req.body.leader_ends_race ? 1 : 0, reader.contest_id);
  }
  res.json({ ok: true });
});

// Gun-time upload from the offline timing app (reader-token auth). Waves are
// matched by name and created if the start list originated on the phone.
router.post('/ingest/wave-start', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  const name = String(req.body?.name || '').trim();
  const startedAt = req.body?.started_at;
  if (!name) return res.status(400).json({ error: 'wave name required' });
  if (!startedAt || Number.isNaN(Date.parse(startedAt))) {
    return res.status(400).json({ error: 'valid started_at required' });
  }
  const at = new Date(startedAt).toISOString();
  // The gun was stamped by this device's clock; record its offset so the gun is
  // reconciled to server time alongside the reads.
  const gunOffset = recordClockOffset(reader, req.body?.client_time);
  let wave = db.prepare('SELECT * FROM waves WHERE contest_id = ? AND name = ?').get(reader.contest_id, name);
  if (!wave) {
    const info = db.prepare('INSERT INTO waves (contest_id, name, started_at, gun_offset_ms) VALUES (?,?,?,?)').run(reader.contest_id, name, at, gunOffset);
    wave = { id: info.lastInsertRowid, started_at: at };
  } else if (!wave.started_at || req.body?.force) {
    db.prepare('UPDATE waves SET started_at = ?, gun_offset_ms = ? WHERE id = ?').run(at, gunOffset, wave.id);
  } else {
    // already started on the server; keep the earlier gun time
    return res.json({ ok: true, started_at: wave.started_at, kept_existing: true });
  }
  // A gun fired (again) means the race is running, even if it was finished.
  db.prepare('UPDATE contests SET timing_ended_at = NULL WHERE id = ?').run(reader.contest_id);
  auditLog(null, 'wave.start_sync', 'contest', reader.contest_id, `${name} @ ${at} via reader ${reader.id}`);
  sseBroadcast(reader.contest_id, 'wave_start', { wave_id: wave.id, name, started_at: at });
  res.json({ ok: true, started_at: at });
});

function readerFromToken(req) {
  const token = req.headers['x-reader-token'] || req.body?.token;
  return token ? db.prepare('SELECT * FROM readers WHERE token = ?').get(String(token)) : null;
}

// The operator tapped Finish in the timing app: the race is over on the course,
// so it leaves the public live page and its clock stops — even before results
// are posted (which is what moves it to Finished races, see /ingest/finish).
router.post('/ingest/race-ended', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  if (reader.role === 'checkpoint') return res.status(403).json({ error: 'checkpoint readers cannot end a race' });
  db.prepare(`UPDATE contests SET timing_ended_at = datetime('now')
              WHERE id = ? AND timing_ended_at IS NULL`).run(reader.contest_id);
  auditLog(null, 'race.ended', 'contest', reader.contest_id, `via reader ${reader.id}`);
  sseBroadcast(reader.contest_id, 'race_ended', {});
  res.json({ ok: true });
});

// "Live results" switched on or off in the timing app. Off: the race leaves
// the public live page while it runs (the app holds its passes until the
// results are posted). On: it comes back.
router.post('/ingest/live', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  if (reader.role === 'checkpoint') return res.status(403).json({ error: 'checkpoint readers cannot change live results' });
  if (typeof req.body?.live !== 'boolean') return res.status(400).json({ error: 'live must be true or false' });
  db.prepare('UPDATE contests SET live_held = ? WHERE id = ?').run(req.body.live ? 0 : 1, reader.contest_id);
  auditLog(null, 'race.live', 'contest', reader.contest_id, `${req.body.live ? 'on' : 'off'} via reader ${reader.id}`);
  sseBroadcast(reader.contest_id, 'live_changed', { live: req.body.live });
  res.json({ ok: true, live: req.body.live });
});

// Mark the race finished from the timing app (reader-token auth) — used when
// the organizer posts results, so the race appears under "Finished races".
router.post('/ingest/finish', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  db.prepare(`UPDATE contests SET status = 'finished', finished_at = datetime('now')
              WHERE id = ? AND status = 'active'`).run(reader.contest_id);
  db.prepare('UPDATE contests SET live_held = 0 WHERE id = ?').run(reader.contest_id); // posted: nothing held any more
  // Every post, re-posts included: this is when the results last changed.
  db.prepare(`UPDATE contests SET results_at = datetime('now') WHERE id = ?`).run(reader.contest_id);
  // The app is authoritative for its race setup: adopt its lap mode so a
  // single-crossing race never shows phantom "lap times" from double reads.
  if (typeof req.body?.record_laps === 'boolean') {
    db.prepare('UPDATE contests SET record_laps = ? WHERE id = ?')
      .run(req.body.record_laps ? 1 : 0, reader.contest_id);
  }
  res.json({ ok: true });
});

// Racer statuses declared on the phone (DNS/DNF/DSQ, '' = racing). Without
// this sync a racer who never crossed would show "On course" on the web
// forever, because web results are recomputed from reads alone.
router.post('/ingest/racer-statuses', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  const statuses = Array.isArray(req.body?.statuses) ? req.body.statuses.slice(0, MAX_BATCH) : null;
  if (!statuses) return res.status(400).json({ error: 'statuses array required' });

  const update = db.prepare('UPDATE tag_assignments SET racer_status = ? WHERE contest_id = ? AND bib = ?');
  // A late start travels on this channel too: it belongs to the racer, like the
  // status, and the device decides it mid-race. Sent as epoch milliseconds;
  // null clears it, which is how the operator undoes the call.
  const setLate = db.prepare('UPDATE tag_assignments SET late_start_at = ? WHERE contest_id = ? AND bib = ?');
  let applied = 0;
  db.transaction(() => {
    for (const s of statuses) {
      const bib = String(s?.bib || '').trim();
      const status = String(s?.status || '').trim().toUpperCase();
      if (!bib || !['', 'DNS', 'DNF', 'DSQ'].includes(status)) continue;
      if (update.run(status, reader.contest_id, bib).changes > 0) applied++;
      // Only when the key is present, so a device that never sends it cannot
      // wipe a late start the operator set from somewhere else.
      if (Object.prototype.hasOwnProperty.call(s, 'late_start')) {
        const ms = Number(s.late_start);
        setLate.run(Number.isFinite(ms) && ms > 0 ? ms : null, reader.contest_id, bib);
      }
    }
  })();
  if (applied) sseBroadcast(reader.contest_id, 'tag_reads', { statuses: applied });
  res.json({ ok: true, applied });
});

// Race photo pushed from the app's Post Results screen (reader-token auth).
router.post('/ingest/photo', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  const photo = req.body && req.body.photo_url;
  if (typeof photo !== 'string' || !photo.startsWith('data:image/')) {
    return res.status(400).json({ error: 'photo_url must be a data:image/... string' });
  }
  db.prepare('UPDATE contests SET photo_url = ? WHERE id = ?').run(photo, reader.contest_id);
  res.json({ ok: true });
});

// Lightweight connectivity check for the app's "Test connection" button.
router.get('/ingest/ping', (req, res) => {
  const token = req.headers['x-reader-token'];
  const reader = token ? db.prepare('SELECT * FROM readers WHERE token = ?').get(String(token)) : null;
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  const contest = getContest(reader.contest_id);
  res.json({ ok: true, reader: { id: reader.id, name: reader.name, location: reader.location }, contest: { id: contest.id, title: contest.title } });
});

// ---- Reads & timing (organizer) ----

router.get('/contests/:id/reads', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const limit = Math.min(Number(req.query.limit) || 200, 2000);
  const rows = db
    .prepare(
      `SELECT t.id, t.epc, t.rssi, t.read_at, t.received_at, t.manual,
              r.name AS reader_name, r.location AS reader_location,
              a.bib, a.participant
       FROM tag_reads t
       JOIN readers r ON r.id = t.reader_id
       LEFT JOIN tag_assignments a ON a.contest_id = t.contest_id AND a.epc = t.epc
       WHERE t.contest_id = ?
       ORDER BY t.id DESC LIMIT ?`
    )
    .all(contest.id, limit);

  if (req.query.format === 'csv') {
    const header = 'read_at,epc,bib,participant,reader,location,rssi';
    const cell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', disposition(niceName(contest.title, 'reads', contest.start_at, 'csv'), `reads-${contest.id}.csv`));
    return res.send(
      '﻿' + [header, ...rows.map((x) => [x.read_at, x.epc, cell(x.bib), cell(x.participant), cell(x.reader_name), cell(x.reader_location), x.rssi ?? ''].join(','))].join('\n') + '\n'
    );
  }
  res.json({ reads: rows });
});

// Per-EPC summary: first/last passing and lap counts — a simple timing view.
router.get('/contests/:id/passings', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const rows = db
    .prepare(
      `SELECT t.epc, a.bib, a.participant,
              COUNT(*) AS passes, MIN(t.read_at) AS first_read, MAX(t.read_at) AS last_read
       FROM tag_reads t
       LEFT JOIN tag_assignments a ON a.contest_id = t.contest_id AND a.epc = t.epc
       WHERE t.contest_id = ?
       GROUP BY t.epc ORDER BY MIN(t.read_at)`
    )
    .all(contest.id)
    .map((r) => ({
      ...r,
      elapsed_seconds: Math.round((Date.parse(r.last_read) - Date.parse(r.first_read)) / 1000),
    }));
  res.json({ passings: rows });
});

// ---- EPC → participant assignment ----

// Where a racer came from — see tag_assignments.source. Anything else a caller
// sends is dropped to '' (unknown) rather than stored.
const RACER_SOURCES = new Set(['file', 'bot', 'web', 'copy', 'app']);
function racerSource(v) {
  const s = String(v || '').trim().toLowerCase();
  return RACER_SOURCES.has(s) ? s : '';
}

// One entry per RACER: assignments sharing a non-empty bib (two-chip racers)
// collapse into a single row whose `epcs` lists every chip.
router.get('/contests/:id/tags', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const rows = db.prepare(
    `SELECT a.epc, a.bib, a.participant, a.user_id, a.category, a.distance, a.team, a.gender,
            a.wave_id, a.racer_status, a.source, a.age, a.email, w.name AS wave_name
     FROM tag_assignments a LEFT JOIN waves w ON w.id = a.wave_id
     WHERE a.contest_id = ? ORDER BY CAST(a.bib AS INTEGER), a.bib, a.epc`
  ).all(contest.id);
  const racers = new Map();
  for (const r of rows) {
    const key = r.bib ? `b:${r.bib}` : `e:${r.epc}`;
    const g = racers.get(key);
    if (!g) racers.set(key, { ...r, epcs: [r.epc] });
    else {
      g.epcs.push(r.epc);
      if (!g.racer_status && r.racer_status) g.racer_status = r.racer_status;
      if (!g.source && r.source) g.source = r.source;
    }
  }
  res.json({ tags: [...racers.values()] });
});

// The start list as an Excel file in the Webscorer layout it is imported from
// (the same 17 columns, in the same order), so it can be opened, corrected and
// uploaded again with "Replace list". It is the list as it stands now: racers
// added in the bot or on the site, edits and chip swaps included. Info 2-5 are
// not kept, so they come out empty; a bib-derived chip id is not a real chip
// and is left out, as it was in the file.
const EXPORT_HEADER = ['Name', 'First name', 'Last name', 'Team name', 'Gender', 'Category', 'Age',
  'Distance', 'Wave', 'Bib', 'Chip ID', 'Chip ID2', 'Info 2', 'Info 3', 'Info 4', 'Info 5', 'Email'];
router.get('/contests/:id/startlist.xlsx', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const rows = db.prepare(
    `SELECT a.epc, a.bib, a.participant, a.category, a.distance, a.team, a.gender, a.age, a.email,
            w.name AS wave_name
       FROM tag_assignments a LEFT JOIN waves w ON w.id = a.wave_id
      WHERE a.contest_id = ? ORDER BY a.rowid`
  ).all(contest.id);
  const racers = new Map();
  for (const r of rows) {
    const key = r.bib ? `b:${r.bib}` : `e:${r.epc}`;
    const g = racers.get(key);
    if (!g) racers.set(key, { ...r, epcs: [r.epc] });
    else {
      g.epcs.push(r.epc);
      for (const f of ['age', 'email']) if (!g[f] && r[f]) g[f] = r[f];
    }
  }
  const num = (s) => (/^\d{1,9}$/.test(String(s || '')) ? Number(s) : String(s || ''));
  const list = [...racers.values()].sort((a, b) => {
    const na = /^\d+$/.test(a.bib) ? Number(a.bib) : Infinity;
    const nb = /^\d+$/.test(b.bib) ? Number(b.bib) : Infinity;
    return na - nb || String(a.bib).localeCompare(String(b.bib)) || String(a.participant).localeCompare(String(b.participant));
  });
  const out = [EXPORT_HEADER];
  for (const r of list) {
    const synthetic = r.bib && /^\d{1,10}$/.test(r.bib) ? 'AA' + r.bib.padStart(4, '0') : null;
    const chips = r.epcs.filter((e) => e && e !== synthetic);
    const name = String(r.participant || '').trim();
    const sp = name.indexOf(' ');
    out.push([
      name, sp > 0 ? name.slice(0, sp) : name, sp > 0 ? name.slice(sp + 1).trim() : '',
      r.team || '', r.gender || '', r.category || '', num(r.age),
      r.distance || '', r.wave_name || '', num(r.bib),
      chips[0] || '', chips[1] || '', '', '', '', '', r.email || '',
    ]);
  }
  const file = `start-list-${contest.id}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', disposition(niceName(contest.title, 'startlist', contest.start_at, 'xlsx'), file));
  res.send(writeXlsx(out));
});

router.post('/contests/:id/tags', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const epc = String(req.body?.epc || '').toUpperCase().trim();
  const epc2 = String(req.body?.epc2 || '').toUpperCase().trim();
  const bib = String(req.body?.bib || '').trim();
  const participant = String(req.body?.participant || '').trim();
  if (!EPC_RE.test(epc)) return res.status(400).json({ error: 'epc must be a 4-64 char hex string' });
  if (epc2 && !EPC_RE.test(epc2)) return res.status(400).json({ error: 'second chip must be a 4-64 char hex string' });
  if (epc2 && !bib) return res.status(400).json({ error: 'a bib is required to pair two chips to one racer' });
  if (!participant) return res.status(400).json({ error: 'participant name required' });
  let waveId = null;
  if (req.body?.wave_id) {
    const wave = db.prepare('SELECT id FROM waves WHERE id = ? AND contest_id = ?').get(req.body.wave_id, contest.id);
    if (!wave) return res.status(400).json({ error: 'unknown wave for this contest' });
    waveId = wave.id;
  }
  // expect_new: this is meant to CREATE a racer, so an existing assignment on
  // the chip is a collision, not something to overwrite. Without it the upsert
  // below reassigns the row — and because the row IS the racer, the previous
  // holder does not merely lose the chip, they disappear from the start list
  // while the caller is told "added". Callers that legitimately re-save an
  // existing racer (the web Manage tab, a CSV re-import, an edit) omit it.
  if (req.body?.expect_new) {
    for (const candidate of [epc, epc2].filter(Boolean)) {
      const held = db.prepare('SELECT bib, participant FROM tag_assignments WHERE contest_id = ? AND epc = ?')
        .get(contest.id, candidate);
      if (held) {
        return res.status(409).json({
          error: 'chip already assigned', epc: candidate,
          held_by_bib: held.bib, held_by: held.participant,
        });
      }
    }
  }
  const racerStatus = ['', 'DNS', 'DNF', 'DSQ'].includes(req.body?.racer_status) ? req.body.racer_status : '';
  const category = String(req.body?.category || '').trim();
  const distance = String(req.body?.distance || '').trim();
  const team = String(req.body?.team || '').trim();
  const gender = String(req.body?.gender || '').trim();
  // Who is adding the racer (the bot says 'bot', the Manage tab 'web'). An
  // edit re-saves through here too, so an existing racer keeps the source it
  // was created with — the conflict branch below never touches it.
  const source = racerSource(req.body?.source);
  const upsert = db.prepare(
    `INSERT INTO tag_assignments (contest_id, epc, bib, participant, user_id, wave_id, category, distance, team, gender, racer_status, source, age, email)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (contest_id, epc) DO UPDATE SET bib = excluded.bib, participant = excluded.participant,
       user_id = excluded.user_id, wave_id = excluded.wave_id, category = excluded.category,
       distance = excluded.distance, team = excluded.team, gender = excluded.gender,
       racer_status = excluded.racer_status,
       age = CASE WHEN excluded.age != '' THEN excluded.age ELSE tag_assignments.age END,
       email = CASE WHEN excluded.email != '' THEN excluded.email ELSE tag_assignments.email END`
  );
  // A second chip added to a racer who is already on the list is the same
  // racer, not a new one from this caller.
  const existing = bib
    ? db.prepare(`SELECT source FROM tag_assignments WHERE contest_id = ? AND bib = ? AND source != '' LIMIT 1`)
      .get(contest.id, bib)
    : null;
  const rowSource = existing ? existing.source : source;
  // Age and e-mail come from the start-list file; an edit that does not send
  // them (the bot, the Manage form) leaves them as they are.
  const age = String(req.body?.age ?? '').trim().slice(0, 10);
  const email = String(req.body?.email ?? '').trim().slice(0, 200);
  // A status changed by this save (the bot's status buttons, the Manage form)
  // replaces the racer's corrected result. A re-save that keeps the status,
  // such as a name fix, leaves the correction alone.
  const prevStatus = bib
    ? db.prepare('SELECT racer_status FROM tag_assignments WHERE contest_id = ? AND bib = ? LIMIT 1').get(contest.id, bib)
    : null;
  db.transaction(() => {
    upsert.run(contest.id, epc, bib, participant, req.body?.user_id ?? null,
      waveId, category, distance, team, gender, racerStatus, rowSource, age, email);
    if (epc2 && epc2 !== epc) {
      upsert.run(contest.id, epc2, bib, participant, req.body?.user_id ?? null,
        waveId, category, distance, team, gender, racerStatus, rowSource, age, email);
    }
    // status belongs to the racer, not the chip — keep every chip in sync
    if (bib) db.prepare('UPDATE tag_assignments SET racer_status = ? WHERE contest_id = ? AND bib = ?')
      .run(racerStatus, contest.id, bib);
    if (prevStatus && (prevStatus.racer_status || '') !== racerStatus) dropCorrection(contest.id, bib, req.user.id);
  })();
  auditLog(req.user.id, 'tag.assign', 'contest', contest.id, `${epc}${epc2 ? '+' + epc2 : ''} -> ${participant}`);
  res.status(201).json({ ok: true });
});

// Deletes the RACER the chip belongs to: for a two-chip racer (same bib) both
// assignments go, so the start list never keeps an orphaned second chip.
/**
 * The timing device reports chips it has seen that match no racer it knows, so
 * /chip can bind one by scanning instead of the operator typing 24 hex
 * characters on a phone at the mat.
 *
 * Separate from /ingest/reads on purpose, and never written to tag_reads. A
 * sighting is not a crossing: it scores nothing, publishes nothing, and so can
 * be sent even while "Live results" is off — that setting exists to keep
 * RESULTS off the website during a race, and a chip belonging to nobody is not
 * a result. Without this, the one timing mode that holds everything back was
 * also the one where binding by scan could never work.
 */
router.post('/ingest/seen', (req, res) => {
  const reader = readerFromToken(req);
  if (!reader) return res.status(401).json({ error: 'unknown reader token' });
  const list = Array.isArray(req.body?.epcs) ? req.body.epcs.slice(0, 50) : [];
  const stmt = db.prepare(
    `INSERT INTO chip_sightings (contest_id, epc, seen_at) VALUES (?,?,datetime('now'))
     ON CONFLICT (contest_id, epc) DO UPDATE SET seen_at = excluded.seen_at`
  );
  let seen = 0;
  db.transaction(() => {
    for (const raw of list) {
      const epc = String(raw || '').toUpperCase().trim();
      if (!EPC_RE.test(epc)) continue;
      // A chip already on the start list is a racer, not something to bind.
      const known = db.prepare('SELECT 1 FROM tag_assignments WHERE contest_id = ? AND epc = ?')
        .get(reader.contest_id, epc);
      if (known) continue;
      stmt.run(reader.contest_id, epc);
      seen++;
    }
    // Keep it to the recent past: this is a live scratchpad, not a log.
    db.prepare("DELETE FROM chip_sightings WHERE contest_id = ? AND seen_at < datetime('now', '-1 hour')")
      .run(reader.contest_id);
  })();
  res.json({ ok: true, seen });
});

/**
 * Unassigned chips the reader saw recently, newest first — what /chip scans.
 *
 * `within` seconds filters to chips seen in that window, which is how a chip
 * being presented NOW is told from one seen earlier. Comparing sets of chips
 * instead would break the retry: after a scan times out the chip is already
 * known, so presenting the same one again would be ignored — exactly when the
 * operator is trying hardest. seen_at is refreshed on every sighting, so a
 * chip held to the mat is always inside the window. Filtered in SQL against
 * the database's own clock, so no two clocks have to agree.
 */
router.get('/contests/:id/chip-sightings', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const within = Math.min(Math.max(Number(req.query.within) || 3600, 1), 3600);
  const rows = db.prepare(
    `SELECT s.epc, s.seen_at FROM chip_sightings s
      WHERE s.contest_id = ?
        AND s.seen_at >= datetime('now', ?)
        AND NOT EXISTS (SELECT 1 FROM tag_assignments a
                         WHERE a.contest_id = s.contest_id AND a.epc = s.epc)
      ORDER BY s.seen_at DESC, s.epc LIMIT 50`
  ).all(contest.id, `-${within} seconds`);
  res.json({ sightings: rows });
});

/**
 * Swap or add ONE chip on a racer, picked out by bib. Built for the field,
 * where the alternative was the bot deleting the old assignment and then
 * upserting a new one — two calls with three faults between them:
 *
 *  - Not atomic, and the DELETE went first unconditionally. A failed upsert
 *    after it (an unknown wave, or just a dropped connection) left the racer
 *    with no chip and out of the start list, reported only as "update failed".
 *  - No duplicate check. POST /tags upserts ON CONFLICT (contest_id, epc) DO
 *    UPDATE SET bib = excluded.bib, so handing out a chip already in the list
 *    silently moved it to the new racer and deleted the old one.
 *  - It refused a racer carrying two chips outright, because DELETE by epc
 *    removes every row sharing the bib and would have taken both.
 *
 * One transaction here answers all three: the chip is checked free first, the
 * old row is removed and the new one written together or not at all, and a
 * second chip is left alone (mode 'replace') or created (mode 'add').
 */
router.post('/contests/:id/chips', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const bib = String(req.body?.bib || '').trim();
  const epc = String(req.body?.epc || '').toUpperCase().trim();
  const mode = req.body?.mode === 'add' ? 'add' : 'replace';
  if (!bib) return res.status(400).json({ error: 'bib required' });
  if (!EPC_RE.test(epc)) return res.status(400).json({ error: 'epc must be a 4-64 char hex string' });

  const rows = db.prepare(
    'SELECT epc, bib, participant FROM tag_assignments WHERE contest_id = ? AND bib = ? ORDER BY epc'
  ).all(contest.id, bib);
  if (!rows.length) return res.status(404).json({ error: `no racer with bib ${bib}` });

  // Already this racer's chip: nothing to do, and saying so beats a no-op that
  // looks like a failure to whoever is standing at the mat.
  if (rows.some((r) => r.epc === epc)) {
    return res.json({ ok: true, unchanged: true, bib, epc, participant: rows[0].participant });
  }
  // Held by somebody else — the case that used to steal it in silence.
  const taken = db.prepare(
    'SELECT bib, participant FROM tag_assignments WHERE contest_id = ? AND epc = ?'
  ).get(contest.id, epc);
  if (taken) {
    return res.status(409).json({
      error: 'chip already assigned', held_by_bib: taken.bib, held_by: taken.participant,
    });
  }
  if (mode === 'add' && rows.length >= 2) {
    return res.status(409).json({ error: 'racer already carries two chips', epcs: rows.map((r) => r.epc) });
  }

  const base = rows[0];
  const full = db.prepare('SELECT * FROM tag_assignments WHERE contest_id = ? AND epc = ?')
    .get(contest.id, base.epc);
  db.transaction(() => {
    // Delete by EPC, not by bib: the bib-wide delete would take the racer's
    // other chip with it, which is exactly why two-chip racers were refused.
    if (mode === 'replace') {
      db.prepare('DELETE FROM tag_assignments WHERE contest_id = ? AND epc = ?').run(contest.id, base.epc);
    }
    db.prepare(
      `INSERT INTO tag_assignments (contest_id, epc, bib, participant, user_id, wave_id,
         category, distance, team, gender, racer_status, source, age, email)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(contest.id, epc, full.bib, full.participant, full.user_id, full.wave_id,
      full.category, full.distance, full.team, full.gender, full.racer_status, full.source || '',
      full.age || '', full.email || '');
  })();
  auditLog(req.user.id, `chip.${mode}`, 'contest', contest.id, `bib ${bib}: ${epc}`);
  const epcs = db.prepare('SELECT epc FROM tag_assignments WHERE contest_id = ? AND bib = ? ORDER BY epc')
    .all(contest.id, bib).map((r) => r.epc);
  res.json({ ok: true, mode, bib, epc, participant: full.participant, epcs });
});

router.delete('/contests/:id/tags/:epc', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const epc = String(req.params.epc).toUpperCase();
  const row = db.prepare('SELECT bib FROM tag_assignments WHERE contest_id = ? AND epc = ?').get(contest.id, epc);
  if (row && row.bib) {
    db.prepare('DELETE FROM tag_assignments WHERE contest_id = ? AND bib = ?').run(contest.id, row.bib);
  } else {
    db.prepare('DELETE FROM tag_assignments WHERE contest_id = ? AND epc = ?').run(contest.id, epc);
  }
  res.json({ ok: true });
});

// ---- Start-list import ----
//
// Shared by the JSON bulk endpoint and the file-upload endpoint. Waves are
// matched by name and created on the fly; racers without a chip get a
// synthetic bib-based EPC; a second chip (Chip ID2) becomes an extra
// assignment on the same bib so either chip read counts for the racer.
// replace: wipe the existing start list first, so re-importing a corrected file
// yields exactly that file. Without it the import upserts by (contest_id, epc)
// and racers dropped from the new file linger from the old one.
// A merge keeps what the file has no column for: a sheet of bibs and times used
// to blank the distance, category and team of everyone in it.
// defaultWave: the wave of a racer who has none, on the list or in the file.
function importRacers(contest, racers, userId, { replace = false, defaultWave = '' } = {}) {
  const out = writeRacers(contest, racers, replace, defaultWave);
  auditLog(userId, 'tag.bulk_import', 'contest', contest.id,
    `${out.imported} racers${replace ? ` (replaced ${out.removed})` : ''}`);
  return out;
}

/** The start list as racers, one per bib (two chips are one racer). */
function rosterByBib(contestId) {
  const out = new Map();
  for (const r of db.prepare(
    `SELECT epc, bib, participant, racer_status FROM tag_assignments
      WHERE contest_id = ? ORDER BY CAST(bib AS INTEGER), bib, epc`).all(contestId)) {
    const key = r.bib ? `b:${r.bib}` : `e:${r.epc}`;
    const g = out.get(key);
    if (!g) out.set(key, { bib: r.bib || '', participant: r.participant || '', status: r.racer_status || '', epcs: [r.epc] });
    else { g.epcs.push(r.epc); if (!g.status) g.status = r.racer_status || ''; }
  }
  return out;
}

/**
 * What importing this file would do, both ways, without doing it: each import
 * is really run and rolled back, so the answer is the import's own and cannot
 * drift from it.
 */
function previewImport(contest, racers) {
  const before = rosterByBib(contest.id);
  const run = (replace) => {
    let result, after;
    const undo = new Error('preview');
    try {
      db.transaction(() => {
        result = writeRacers(contest, racers, replace);
        after = rosterByBib(contest.id);
        throw undo;
      })();
    } catch (err) { if (err !== undo) throw err; }
    return { result, after };
  };
  const rep = run(true), mer = run(false);
  const who = (r) => ({ bib: r.bib, participant: r.participant });
  const gone = [...before].filter(([k]) => !rep.after.has(k)).map(([, r]) => r);
  return {
    existing: before.size,
    file: rep.after.size,
    skipped: rep.result.skipped,
    errors: rep.result.errors,
    added: [...rep.after.keys()].filter((k) => !before.has(k)).length,
    missing: gone.map(who), // on the list, not in the file: replace removes them, merge keeps them
    merged_total: mer.after.size,
    statuses: [...before.values()].filter((r) => r.status).length, // marks that replace clears
    // Merging matches by chip, so a racer whose chip changed keeps the old one too.
    old_chip_kept: [...rep.after].filter(([k, r]) => (mer.after.get(k)?.epcs.length || 0) > r.epcs.length)
      .map(([, r]) => who(r)),
  };
}

function writeRacers(contest, racers, replace, defaultWave = '') {
  const waveIdByName = new Map(
    db.prepare('SELECT id, name FROM waves WHERE contest_id = ?').all(contest.id).map((w) => [w.name, w.id])
  );
  const upsert = db.prepare(
    // A racer the file carries is a file racer, even one first added by hand:
    // the list now comes from the file.
    `INSERT INTO tag_assignments (contest_id, epc, bib, participant, wave_id, category, distance, team, gender, racer_status, source, age, email)
     VALUES (?,?,?,?,?,?,?,?,?,'','file',?,?)
     ON CONFLICT (contest_id, epc) DO UPDATE SET bib = excluded.bib, participant = excluded.participant,
       wave_id = excluded.wave_id, category = excluded.category,
       distance = excluded.distance, team = excluded.team, gender = excluded.gender, source = 'file',
       age = excluded.age, email = excluded.email`
  );
  const newWave = db.prepare('INSERT INTO waves (contest_id, name) VALUES (?, ?)');
  const byEpc = db.prepare('SELECT * FROM tag_assignments WHERE contest_id = ? AND epc = ?');
  const byBib = db.prepare("SELECT * FROM tag_assignments WHERE contest_id = ? AND bib = ? AND bib != '' ORDER BY epc");

  let imported = 0;
  let removed = 0;
  const errors = [];
  const tx = db.transaction(() => {
    if (replace) {
      // Same transaction as the insert: a bad file can't leave the race with an
      // emptied start list. Recorded chip reads are keyed by EPC and are left
      // alone, so re-importing the same people keeps their times.
      removed = db.prepare('DELETE FROM tag_assignments WHERE contest_id = ?').run(contest.id).changes;
    }
    racers.forEach((row, i) => {
      const bib = String(row?.bib ?? '').trim();
      let epc = String(row?.epc ?? '').trim().toUpperCase();
      const epc2 = String(row?.epc2 ?? '').trim().toUpperCase();
      // Who this is on the list already: by chip, else by bib. A row with no
      // chip is about the chips they have, not one more.
      const sameBib = byBib.all(contest.id, bib);
      const known = (epc && byEpc.get(contest.id, epc)) || sameBib[0] || null;
      const absent = new Set(known && Array.isArray(row?.absent) ? row.absent : []);
      const value = (field, given) => (absent.has(field) ? known[field] : given);
      const participant = value('participant', String(row?.participant ?? row?.name ?? '').trim());
      if (!participant) { errors.push(`row ${i + 1}: name missing`); return; }
      const epcs = !epc && sameBib.length ? sameBib.map((r) => r.epc) : null;
      if (epcs) epc = epcs[0];
      if (!epc) {
        if (!/^\d{1,10}$/.test(bib)) { errors.push(`row ${i + 1}: needs an EPC or a numeric bib`); return; }
        epc = 'AA' + bib.padStart(4, '0');
      }
      if (!EPC_RE.test(epc)) { errors.push(`row ${i + 1}: invalid EPC "${epc}"`); return; }
      let waveId = absent.has('wave') ? known.wave_id : null;
      const waveName = waveId ? '' : String(row?.wave ?? '').trim() || defaultWave;
      if (waveName) {
        if (!waveIdByName.has(waveName)) {
          waveIdByName.set(waveName, newWave.run(contest.id, waveName).lastInsertRowid);
        }
        waveId = waveIdByName.get(waveName);
      }
      const category = value('category', String(row?.category ?? '').trim());
      const distance = value('distance', String(row?.distance ?? '').trim());
      const team = value('team', String(row?.team ?? '').trim());
      const gender = value('gender', normalizeGender(row?.gender));
      const age = value('age', String(row?.age ?? '').trim().slice(0, 10));
      const email = value('email', String(row?.email ?? '').trim().slice(0, 200));
      const listBib = value('bib', bib);
      for (const chip of epcs || [epc]) upsert.run(contest.id, chip, listBib, participant, waveId, category, distance, team, gender, age, email);
      imported++;
      if (epc2 && EPC_RE.test(epc2) && epc2 !== epc) {
        upsert.run(contest.id, epc2, listBib, participant, waveId, category, distance, team, gender, age, email);
      }
    });
  });
  tx();
  return { imported, removed, replaced: replace, skipped: racers.length - imported, errors: errors.slice(0, 20) };
}

// Header names recognized in uploaded files (Webscorer exports, our CSV
// template, Hebrew sheets). Matched case-insensitively.
// Column names seen in the files organizers actually hand over. The Hebrew
// ones matter as much as the English: a workplace league's own results export
// says "מס רץ" and "שם הרץ", and the team column is the employer — "שם המפעל"
// — not the word for a team.
const FILE_HEADERS = {
  bib: ['bib', 'number', 'num', '#', 'מספר', 'מספר חזה', 'חזה', 'מס רץ', 'מס׳ רץ', "מס' רץ", 'מספר רץ'],
  participant: ['name', 'participant', 'racer', 'runner', 'שם', 'שם מלא', 'שם הרץ', 'שם הרוכב', 'שם המשתתף'],
  category: ['category', 'cat', 'קטגוריה'],
  wave: ['wave', 'heat', 'מקצה'],
  epc: ['epc', 'chip', 'tag', 'chip id', 'chipid', 'שבב', 'תג'],
  epc2: ['chip id2', 'chipid2', 'epc2', 'chip 2', 'שבב 2'],
  distance: ['distance', 'מרחק'],
  team: ['team', 'team name', 'קבוצה', 'שם קבוצה', 'מפעל', 'שם המפעל', 'שם מפעל'],
  gender: ['gender', 'sex', 'מין', 'מגדר'],
  age: ['age', 'גיל'],
  email: ['email', 'e-mail', 'mail', 'אימייל', 'מייל', 'דוא"ל', 'דואל', 'דוא״ל'],
};

// Canonical 'Male' / 'Female' / '' from the many spellings seen in start lists.
// The vocabulary lives in race-results.js, with the scoring that depends on it.
const normalizeGender = (raw) => genderLabelG(raw);

/** The column map a row gives if it is a header row, else null. */
function headerColumns(row) {
  const header = (row || []).map((h) => String(h ?? '').trim().toLowerCase());
  const cols = {};
  let found = false;
  for (const [field, names] of Object.entries(FILE_HEADERS)) {
    const idx = header.findIndex((h) => names.includes(h));
    if (idx >= 0) { cols[field] = idx; found = true; }
  }
  return found ? cols : null;
}

/**
 * @param allowPositional false for a workbook of several sheets: a tab with no
 *   header is notes or a lookup table, and reading it by column position would
 *   invent racers out of whatever it happens to contain. A single-sheet file
 *   keeps the old behaviour, where a bare list of rows is a valid start list.
 */
function rowsToRacers(rows, allowPositional = true) {
  if (!rows.length) return [];
  // The header is not always the first row: a results export usually opens
  // with a merged title line ("מירוץ נתיבות 13/11/2026 — תוצאות"), and taking
  // that as the header used to drop the file into the positional fallback,
  // which read the title's one cell as a bib and every real column as the
  // wrong field. Look for the header among the first few rows instead.
  let headerAt = -1, cols = null;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const found = headerColumns(rows[i]);
    if (found) { headerAt = i; cols = found; break; }
  }
  if (!cols) {
    if (!allowPositional) return [];
    // positional fallback: bib, name, category, wave, epc
    cols = { bib: 0, participant: 1, category: 2, wave: 3, epc: 4 };
  }
  // The columns the file does not have at all: it says nothing about them, so
  // a merge leaves them as they are (an empty cell does say "none").
  const absent = Object.keys(FILE_HEADERS).filter((f) => cols[f] === undefined);
  return rows.slice(headerAt + 1).map((cells) => {
    const get = (field) => (cols[field] !== undefined ? String(cells[cols[field]] ?? '').trim() : '');
    return {
      bib: get('bib'), participant: get('participant'), category: get('category'),
      wave: get('wave'), epc: get('epc'), epc2: get('epc2'),
      distance: get('distance'), team: get('team'), gender: get('gender'),
      age: get('age'), email: get('email'), absent,
    };
  }).filter((r) => r.participant || r.bib);
}

function parseCsvBuffer(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const firstLine = text.split('\n')[0] || '';
  const delimiter = [',', ';', '\t'].reduce((best, d) =>
    firstLine.split(d).length > firstLine.split(best).length ? d : best, ',');
  const parseLine = (line) => {
    const cells = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = false;
        else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === delimiter) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    return cells.map((s) => s.trim());
  };
  return text.split(/\r?\n/).filter((l) => l.trim()).map(parseLine);
}

router.post('/contests/:id/tags/bulk', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const racers = Array.isArray(req.body?.racers) ? req.body.racers.slice(0, 2000) : null;
  if (!racers || !racers.length) return res.status(400).json({ error: 'racers array required' });
  res.json(importRacers(contest, racers, req.user.id, { replace: req.body?.replace === true }));
});

// File upload: .xlsx (Excel / Webscorer export) or .csv, parsed server-side.
router.post('/contests/:id/startlist-file', requireAuth, uploadMemory.single('file'), (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'file required' });
  // Every sheet of a workbook, not just the first: a results file that splits
  // its distances across tabs would otherwise import as one distance, with no
  // error to say the rest had been dropped.
  let sheets;
  try {
    const isXlsx = /\.xlsx$/i.test(req.file.originalname || '')
      || req.file.buffer.subarray(0, 2).toString('latin1') === 'PK';
    sheets = isXlsx ? parseXlsxSheets(req.file.buffer)
                    : [{ name: '', rows: parseCsvBuffer(req.file.buffer) }];
  } catch (err) {
    return res.status(400).json({ error: `could not read file: ${err.message}` });
  }
  const single = sheets.length === 1;
  const all = sheets.flatMap((s) => rowsToRacers(s.rows, single));
  // A workbook often carries a summary tab that repeats every runner from the
  // per-distance tabs. The upsert would collapse them anyway, but the import
  // would then report twice the racers it actually added, so drop the repeats
  // here and count what really went in. First occurrence wins.
  const seen = new Set();
  const racers = all.filter((r) => {
    const key = (r.epc || '').toUpperCase() || (r.bib ? 'bib:' + r.bib : '');
    if (!key) return true;                     // no identity yet: let it through to be reported
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 2000);
  if (!racers.length) return res.status(400).json({ error: 'no racers found in the file' });
  if (String(req.body?.preview ?? '') === 'true') return res.json(previewImport(contest, racers));
  // multipart: the flag arrives as a form field, so it is a string.
  const replace = String(req.body?.replace ?? '') === 'true';
  res.json(importRacers(contest, racers, req.user.id, { replace }));
});

// ---- Results imported from a race timed elsewhere ----
//
// A league round can be run by someone else's timing. Its results still have
// to count, so the organizer uploads the finished results sheet: each runner
// with bib, name, team, gender, category, distance and a net time (or a
// DNF/DNS/DSQ status). The runners go onto the race's start list like any
// upload, and each time becomes one finish crossing at gun + time, on a reader
// of its own ("Imported results"). From there the race is scored, ranked and
// counted in the league exactly as if it had been timed here.
//
// Re-uploading replaces the previous import's times (that reader's reads are
// cleared first), so a corrected sheet can simply be uploaded again.
const RESULT_HEADERS = {
  time: ['time', 'net time', 'chip time', 'elapsed', 'finish time', 'result',
    'זמן', 'זמן נטו', 'זמן סיום', 'זמן שבב', 'תוצאה'],
  status: ['status', 'סטטוס', 'מצב'],
};
const IMPORT_READER = 'Imported results';

/** Net time → ms. "42:13" is minutes:seconds, "1:02:13" hours too; a bare
 *  number below 1 is an Excel time (a fraction of a day), otherwise seconds. */
function parseNetTimeMs(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 0 && n < 1 ? Math.round(n * 86_400_000) : Math.round(n * 1000);
  }
  const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{2}(?:[.,]\d+)?)$/);
  if (!m) return null;
  return Math.round(((Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + parseFloat(m[3].replace(',', '.'))) * 1000);
}

function parseResultStatus(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return '';
  if (/^DN?F$|לא סיים/.test(s)) return 'DNF';
  if (/^DNS$|לא זינק|לא התחיל/.test(s)) return 'DNS';
  if (/^DSQ$|^DQ$|נפסל/.test(s)) return 'DSQ';
  return '';
}

/** One sheet → [{racer, ms, status}] — only sheets with a time column count. */
function rowsToResults(rows) {
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const cols = headerColumns(rows[i]);
    if (!cols) continue;
    const header = (rows[i] || []).map((h) => String(h ?? '').trim().toLowerCase());
    const timeAt = header.findIndex((h) => RESULT_HEADERS.time.includes(h));
    const statusAt = header.findIndex((h) => RESULT_HEADERS.status.includes(h));
    if (timeAt < 0 && statusAt < 0) return [];
    const racers = rowsToRacers([rows[i], ...rows.slice(i + 1)], false);
    // rowsToRacers drops rows with neither name nor bib; keep the cells aligned.
    const body = rows.slice(i + 1).filter((cells) => {
      const get = (f) => (cols[f] !== undefined ? String(cells[cols[f]] ?? '').trim() : '');
      return get('participant') || get('bib');
    });
    return racers.map((racer, k) => ({
      racer,
      ms: timeAt >= 0 ? parseNetTimeMs(body[k][timeAt]) : null,
      status: statusAt >= 0 ? parseResultStatus(body[k][statusAt]) : '',
    }));
  }
  return [];
}

router.post('/contests/:id/results-file', requireAuth, uploadMemory.single('file'), (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  if (contest.kind !== 'race') return res.status(400).json({ error: 'only a race takes results' });
  if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'file required' });
  let sheets;
  try {
    const isXlsx = /\.xlsx$/i.test(req.file.originalname || '')
      || req.file.buffer.subarray(0, 2).toString('latin1') === 'PK';
    sheets = isXlsx ? parseXlsxSheets(req.file.buffer)
                    : [{ name: '', rows: parseCsvBuffer(req.file.buffer) }];
  } catch (err) {
    return res.status(400).json({ error: `could not read file: ${err.message}` });
  }
  // A summary tab repeats the runners of the per-distance tabs: first one wins.
  const seen = new Set();
  const rows = sheets.flatMap((s) => rowsToResults(s.rows)).filter((r) => {
    const key = r.racer.bib ? 'b:' + r.racer.bib : 'n:' + r.racer.participant;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 2000);
  if (!rows.length) {
    return res.status(400).json({ error: 'no results found: the sheet needs a bib or name column and a time column' });
  }

  // Runners onto the start list (merge). Without a wave they share one.
  const imp = importRacers(contest, rows.map((r) => r.racer), req.user.id, { defaultWave: 'Results' });

  let finishers = 0, statuses = 0;
  const errors = [...imp.errors];
  db.transaction(() => {
    // Every wave these runners are in needs a gun to measure from: the race's
    // own start time, unless the wave already has one.
    db.prepare(`UPDATE waves SET started_at = ?, gun_offset_ms = 0
                WHERE contest_id = ? AND started_at IS NULL
                  AND id IN (SELECT wave_id FROM tag_assignments WHERE contest_id = ? AND wave_id IS NOT NULL)`)
      .run(new Date(contest.start_at).toISOString(), contest.id, contest.id);
    const waves = new Map(db.prepare('SELECT * FROM waves WHERE contest_id = ?').all(contest.id).map((w) => [w.id, w]));

    let reader = db.prepare('SELECT * FROM readers WHERE contest_id = ? AND name = ?').get(contest.id, IMPORT_READER);
    if (!reader) {
      const id = db.prepare('INSERT INTO readers (contest_id, name, token, location) VALUES (?,?,?,?)')
        .run(contest.id, IMPORT_READER, `vgr_${crypto.randomBytes(24).toString('hex')}`, 'finish').lastInsertRowid;
      reader = { id };
    }
    db.prepare('DELETE FROM tag_reads WHERE reader_id = ?').run(reader.id); // a re-upload replaces

    const byBib = db.prepare('SELECT * FROM tag_assignments WHERE contest_id = ? AND bib = ? ORDER BY epc LIMIT 1');
    const byName = db.prepare("SELECT * FROM tag_assignments WHERE contest_id = ? AND bib = '' AND participant = ? LIMIT 1");
    const setStatus = db.prepare('UPDATE tag_assignments SET racer_status = ? WHERE contest_id = ? AND (epc = ? OR (bib != \'\' AND bib = ?))');
    const insert = db.prepare(
      "INSERT INTO tag_reads (reader_id, contest_id, epc, read_at, manual, source) VALUES (?,?,?,?,1,'import')");
    for (const r of rows) {
      const a = r.racer.bib ? byBib.get(contest.id, r.racer.bib) : byName.get(contest.id, r.racer.participant);
      if (!a) continue; // importRacers already said why
      if (r.status) {
        setStatus.run(r.status, contest.id, a.epc, a.bib);
        statuses++;
        continue;
      }
      const w = a.wave_id ? waves.get(a.wave_id) : null;
      if (r.ms == null || !w || !w.started_at) {
        if (errors.length < 20) errors.push(`${r.racer.bib || r.racer.participant}: no time`);
        continue;
      }
      setStatus.run('', contest.id, a.epc, a.bib); // a time beats an earlier DNF
      const gun = Date.parse(w.started_at) + (w.gun_offset_ms || 0);
      insert.run(reader.id, contest.id, a.epc, new Date(gun + r.ms).toISOString());
      finishers++;
    }
    // Anyone on the start list the results don't mention never ran: DNS, not
    // DNF (the race is final, so with no crossing they would read as DNF).
    db.prepare(`UPDATE tag_assignments SET racer_status = 'DNS'
                WHERE contest_id = ? AND racer_status = ''
                  AND NOT EXISTS (SELECT 1 FROM tag_reads r JOIN tag_assignments b
                                    ON b.contest_id = r.contest_id AND b.epc = r.epc
                                  WHERE r.contest_id = tag_assignments.contest_id
                                    AND (b.epc = tag_assignments.epc
                                         OR (b.bib != '' AND b.bib = tag_assignments.bib)))`)
      .run(contest.id);
    // One finish per runner, and the results are final.
    db.prepare(`UPDATE contests SET record_laps = 0, status = 'finished',
                  finished_at = COALESCE(finished_at, datetime('now')),
                  results_at = datetime('now') WHERE id = ?`).run(contest.id);
  })();
  auditLog(req.user.id, 'race.import_results', 'contest', contest.id, `${finishers} finishers, ${statuses} statuses`);
  sseBroadcast(contest.id, 'tag_reads', { reads: [] });
  res.json({ racers: imp.imported, finishers, statuses, errors: errors.slice(0, 20) });
});

// ---- Corrected results: download a sheet, fix it, upload it back ----
//
// One row per racer, in a format that never changes: the chips' time next to
// a "Final result" column, filled in with what the race shows now. The
// organizer edits only that column — a time (net, from the racer's own gun) or
// DNF/DNS/DSQ — and uploads the sheet again. The racers are matched by bib,
// stay in their wave and distance, and the corrections are kept apart from the
// reads (result_overrides), so "clear corrections" gives back the chip results.
// An upload replaces the previous one: the sheet IS the list of corrections.
//
// The organizer's own later change to one racer (a status set in the results
// editor, the bot or Manage, or a crossing edited in the results editor) is
// newer than the sheet, so it removes that racer's correction. Otherwise the
// sheet's time keeps overriding it: the editor shows DNF while the results
// still show a time. The last thing the organizer did wins. A sheet
// downloaded afterwards shows the new result, so uploading it again keeps it.
function dropCorrection(contestId, bib, userId) {
  const b = String(bib || '').trim();
  if (!b) return false;
  const n = db.prepare('DELETE FROM result_overrides WHERE contest_id = ? AND bib = ?').run(contestId, b).changes;
  if (n) auditLog(userId, 'results.correction.drop', 'contest', contestId, `bib ${b}`);
  return n > 0;
}
const bibOfEpc = (contestId, epc) =>
  (db.prepare('SELECT bib FROM tag_assignments WHERE contest_id = ? AND epc = ?').get(contestId, epc) || {}).bib || '';
const wantsReplace = (req) => req.body?.replace_correction === true || req.query?.replace_correction === '1';

const CORRECTION_HEADER = ['Bib', 'Chip ID', 'Name', 'Distance', 'Category', 'Team name', 'Gender', 'Wave',
  'Laps', 'Chip time', 'Final result (תוצאה סופית)'];
const FINAL_HEADERS = ['final result (תוצאה סופית)', 'final result', 'final', 'final time', 'corrected',
  'corrected result', 'תוצאה סופית', 'תוצאה מתוקנת', 'זמן סופי', 'זמן מתוקן'];

const resultCell = (r) => (r.status === 'finished' ? r.elapsed
  : ['DNF', 'DNS', 'DSQ'].includes(r.status) ? r.status : '');
const normBib = (v) => String(v ?? '').trim().replace(/\.0+$/, '');

router.get('/contests/:id/results-correction.xlsx', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const chip = new Map(computeRaceResults(contest, { overrides: false })
    .filter((r) => !r.league_no_show).map((r) => [normBib(r.bib) || r.epc, r]));
  const now = computeRaceResults(contest).filter((r) => !r.league_no_show);
  const num = (v) => (/^\d{1,9}$/.test(String(v || '')) ? Number(v) : String(v || ''));
  // Lap splits ride along at the end for a lap race: filled in for racers whose
  // correction carries them, so a sheet downloaded again uploads them again.
  let targets = {};
  try { targets = JSON.parse(contest.lap_targets || '{}') || {}; } catch { targets = {}; }
  const withLaps = new Map(db.prepare("SELECT bib, lap_ms, lap_est FROM result_overrides WHERE contest_id = ? AND lap_ms != ''")
    .all(contest.id).map((o) => [normBib(o.bib), o]));
  const nLaps = Math.max(Number(contest.race_laps) || 0, ...Object.values(targets).map(Number).filter(Number.isFinite),
    ...[...withLaps.values()].map((o) => { try { return JSON.parse(o.lap_ms).length; } catch { return 0; } }));
  const lapHeader = nLaps > 1 ? [...Array.from({ length: nLaps }, (_, i) => `מצטבר ${i + 1}`), 'הקפות משוערות'] : [];
  const out = [[...CORRECTION_HEADER, ...lapHeader]];
  const order = (r) => (/^\d+$/.test(normBib(r.bib)) ? Number(normBib(r.bib)) : Infinity);
  for (const r of [...now].sort((a, b) => order(a) - order(b))) {
    const c = chip.get(normBib(r.bib) || r.epc) || r;
    const synthetic = r.bib ? 'AA' + String(r.bib).padStart(4, '0') : null;
    const chipId = (r.epcs || [r.epc]).find((e) => e && e !== synthetic) || '';
    out.push([
      num(normBib(r.bib)), chipId ? num(chipId.replace(/^0+(?=.)/, '')) : '', r.participant || '',
      r.distance || '', r.category || '', r.team || '', r.gender || '', r.wave || '',
      c.status === 'finished' ? c.laps : 0, resultCell(c), resultCell(r),
      ...(lapHeader.length ? lapCells(withLaps.get(normBib(r.bib)), nLaps) : []),
    ]);
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', disposition(niceName(contest.title, 'correction', contest.start_at, 'xlsx'), `results-correction-${contest.id}.xlsx`));
  res.send(writeXlsx(out));
});

function lapCells(o, n) {
  let ms = [], est = [];
  try { ms = o ? JSON.parse(o.lap_ms) : []; est = o && o.lap_est ? JSON.parse(o.lap_est) : []; } catch { ms = []; }
  return [...Array.from({ length: n }, (_, i) => (ms[i] != null ? formatElapsed(ms[i]) : '')), est.join(', ')];
}

/** A "Final result" cell -> {status} | {ms} | {empty} | {bad}. Excel may hand a
 *  typed time back as a fraction of a day, in either plain or e-notation. */
function parseFinalCell(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { empty: true };
  const status = parseResultStatus(s);
  if (status) return { status };
  if (/^\d+(\.\d+)?e-?\d+$/i.test(s)) {
    const n = Number(s);
    if (n > 0 && n < 1) return { ms: Math.round(n * 86_400_000) };
  }
  const ms = parseNetTimeMs(s);
  return ms && ms > 0 ? { ms } : { bad: true };
}

/**
 * A row's lap splits -> {ms: cumulative ms per lap, est: [lap numbers]}, or
 * null when the row has none (or they don't add up: reported, and the result
 * is still corrected, just without them). The last split is the finish; one
 * missing at the end is the final time.
 */
function lineLaps(l, v, key, errors) {
  if (!v.ms || (!l.cum && !l.dur)) return null;
  const parse = (x) => { const p = parseFinalCell(x); return p.ms || null; };
  let ms;
  if (l.cum) {
    ms = l.cum.map(parse);
  } else {
    let t = 0;
    ms = l.dur.map((x) => { const d = parse(x); if (d == null) return null; t += d; return t; });
  }
  while (ms.length && ms[ms.length - 1] == null) ms.pop();
  if (!ms.length) return null;
  const bad = (why) => { if (errors.length < 30) errors.push(`${key}: ${why}`); return null; };
  if (ms.some((x) => x == null)) return bad('a lap is missing in the middle');
  for (let i = 1; i < ms.length; i++) if (ms[i] <= ms[i - 1]) return bad('laps out of order');
  const last = ms[ms.length - 1];
  if (last > v.ms + 1500) return bad('laps add up to more than the final time');
  if (last < v.ms - 1500) ms.push(v.ms); // the finish is the last lap
  else ms[ms.length - 1] = v.ms;
  const est = (String(l.est || '').match(/\d+/g) || []).map(Number).filter((n) => n >= 1 && n <= ms.length);
  return { ms, est: [...new Set(est)].sort((a, b) => a - b) };
}

router.get('/contests/:id/results-corrections', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const n = db.prepare('SELECT COUNT(*) AS n FROM result_overrides WHERE contest_id = ?').get(contest.id).n;
  res.json({ count: n });
});

router.delete('/contests/:id/results-corrections', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const n = db.prepare('DELETE FROM result_overrides WHERE contest_id = ?').run(contest.id).changes;
  auditLog(req.user.id, 'results.corrections_cleared', 'contest', contest.id, `${n}`);
  sseBroadcast(contest.id, 'tag_reads', { reads: [] });
  res.json({ cleared: n });
});

// One racer's correction only (the results editor's "remove this correction"):
// the rest of the sheet stays.
router.delete('/contests/:id/results-corrections/:bib', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  if (!dropCorrection(contest.id, req.params.bib, req.user.id)) return res.status(404).json({ error: 'no correction for that bib' });
  sseBroadcast(contest.id, 'tag_reads', { reads: [] });
  res.json({ ok: true });
});

router.post('/contests/:id/results-corrections', requireAuth, uploadMemory.single('file'), (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'file required' });
  let sheets;
  try {
    const isXlsx = /\.xlsx$/i.test(req.file.originalname || '')
      || req.file.buffer.subarray(0, 2).toString('latin1') === 'PK';
    sheets = isXlsx ? parseXlsxSheets(req.file.buffer)
                    : [{ name: '', rows: parseCsvBuffer(req.file.buffer) }];
  } catch (err) {
    return res.status(400).json({ error: `could not read file: ${err.message}` });
  }

  // Every row of every sheet that has a bib (or chip) column and a final one.
  const lines = [];
  for (const sheet of sheets) {
    const rows = sheet.rows || [];
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const header = (rows[i] || []).map((h) => String(h ?? '').trim().toLowerCase());
      const finalAt = header.findIndex((h) => FINAL_HEADERS.includes(h));
      const cols = headerColumns(rows[i]);
      if (finalAt < 0 || !cols || (cols.bib === undefined && cols.epc === undefined)) continue;
      // Lap splits, optional: cumulative ("מצטבר 1", "Split 1") or per lap
      // ("הקפה 1", "Lap 1"); and which of them are estimates.
      const cum = [], dur = [];
      header.forEach((h, k) => {
        let m = h.match(/^(?:מצטבר|split|cumulative|cum\.?)\s*(\d{1,2})$/i);
        if (m) { cum[Number(m[1]) - 1] = k; return; }
        m = h.match(/^(?:הקפה|lap)\s*(\d{1,2})$/i);
        if (m) dur[Number(m[1]) - 1] = k;
      });
      const estAt = header.findIndex((h) => ['הקפות משוערות', 'estimated laps', 'estimated'].includes(h));
      for (const cells of rows.slice(i + 1)) {
        const get = (k) => (cols[k] !== undefined ? String(cells[cols[k]] ?? '').trim() : '');
        if (!get('bib') && !get('epc')) continue;
        const pick = (idx) => idx.map((k) => (k === undefined ? '' : cells[k]));
        lines.push({
          bib: normBib(get('bib')), epc: get('epc'), distance: get('distance'), final: cells[finalAt],
          cum: cum.length ? pick(cum) : null, dur: !cum.length && dur.length ? pick(dur) : null,
          est: estAt >= 0 ? String(cells[estAt] ?? '') : '',
        });
      }
      break;
    }
  }
  if (!lines.length) {
    return res.status(400).json({ error: 'no corrections found: the sheet needs a Bib column and a "Final result" column' });
  }

  // The racers as they stand (chips only), by bib and by chip.
  const chipResults = computeRaceResults(contest, { overrides: false }).filter((r) => !r.league_no_show);
  const byBib = new Map(chipResults.filter((r) => r.bib).map((r) => [normBib(r.bib), r]));
  const byChip = new Map();
  for (const r of chipResults) for (const e of (r.epcs || [r.epc])) if (e) byChip.set(e.toUpperCase(), r);
  const findRacer = (l) => (l.bib && byBib.get(l.bib))
    || (l.epc && /^[0-9a-f]{1,24}$/i.test(l.epc) && byChip.get(l.epc.toUpperCase().padStart(24, '0'))) || null;

  // A racer can appear on several rows (a passings log has one per crossing):
  // the filled-in rows decide; among different values, the row whose distance
  // is the racer's own wins, and the disagreement is reported.
  const perRacer = new Map();
  const unknown = new Set();
  for (const l of lines) {
    const r = findRacer(l);
    if (!r) { unknown.add(l.bib || l.epc); continue; }
    const key = normBib(r.bib) || r.epc;
    if (!perRacer.has(key)) perRacer.set(key, { r, rows: [] });
    perRacer.get(key).rows.push(l);
  }
  const conflicts = [], errors = [], empty = [];
  const decided = [];
  for (const [key, { r, rows }] of perRacer) {
    const filled = rows.map((l) => ({ l, v: parseFinalCell(l.final) })).filter((x) => !x.v.empty);
    if (!filled.length) { empty.push(key); continue; }
    const bad = filled.filter((x) => x.v.bad);
    for (const x of bad) if (errors.length < 30) errors.push(`${key}: "${String(x.l.final).trim()}"`);
    let good = filled.filter((x) => !x.v.bad);
    if (!good.length) continue;
    const sig = (v) => v.status || String(Math.round(v.ms / 100));
    if (new Set(good.map((x) => sig(x.v))).size > 1) {
      // Their own distance first; among several of those (a lap row and a
      // finish row of a passings log) the latest time is the finish.
      const own = good.filter((x) => x.l.distance && x.l.distance === (r.distance || ''));
      const pool = own.length ? own : good;
      const timed = pool.filter((x) => x.v.ms);
      const pick = timed.length ? timed.reduce((a, b) => (b.v.ms > a.v.ms ? b : a)) : pool[pool.length - 1];
      conflicts.push({
        bib: key, name: r.participant || '',
        chosen: pick.v.status || formatElapsed(pick.v.ms),
        others: good.filter((x) => x !== pick).map((x) => `${x.v.status || formatElapsed(x.v.ms)}${x.l.distance ? ` (${x.l.distance})` : ''}`),
      });
      good = [pick];
    }
    const line = good[good.length - 1];
    decided.push({ key, r, v: line.v, laps: lineLaps(line.l, line.v, key, errors) });
  }

  let corrected = 0, statuses = 0, unchanged = 0, withLaps = 0;
  db.transaction(() => {
    db.prepare('DELETE FROM result_overrides WHERE contest_id = ?').run(contest.id);
    const ins = db.prepare('INSERT INTO result_overrides (contest_id, bib, elapsed_ms, status, lap_ms, lap_est) VALUES (?,?,?,?,?,?)');
    for (const { key, r, v, laps } of decided) {
      if (!normBib(r.bib)) { if (errors.length < 30) errors.push(`${key}: no bib — cannot be corrected`); continue; }
      // The same as the chips already say: nothing to correct (unless the
      // sheet brings lap splits, which the chips may not have).
      if (v.status && r.status === v.status) { unchanged++; continue; }
      if (!laps && v.ms && r.status === 'finished' && Math.abs((r.elapsed_ms || 0) - v.ms) < 100) { unchanged++; continue; }
      ins.run(contest.id, normBib(r.bib), v.ms || null, v.status || '',
        laps ? JSON.stringify(laps.ms) : '', laps && laps.est.length ? JSON.stringify(laps.est) : '');
      if (v.status) statuses++; else corrected++;
      if (laps) withLaps++;
    }
    db.prepare("UPDATE contests SET results_at = datetime('now') WHERE id = ?").run(contest.id);
  })();
  auditLog(req.user.id, 'results.corrections', 'contest', contest.id, `${corrected} times, ${statuses} statuses`);
  sseBroadcast(contest.id, 'tag_reads', { reads: [] });
  res.json({
    corrected, statuses, unchanged, with_laps: withLaps,
    empty: empty.slice(0, 50), unknown: [...unknown].slice(0, 50),
    conflicts: conflicts.slice(0, 50), errors,
  });
});

// Merge an offline checkpoint's reads (CSV/XLSX of bib-or-epc + time) into a
// checkpoint reader — the "connect after the race and merge" path for a
// standalone reader. A networked checkpoint uses /ingest/reads instead.
const FILE_READ_HEADERS = {
  bib: FILE_HEADERS.bib,
  epc: FILE_HEADERS.epc,
  time: ['time', 'read_at', 'timestamp', 'pass', 'pass time', 'passtime', 'elapsed', 'seconds', 'sec', 'זמן', 'שעה'],
};
function rowsToReads(rows) {
  if (!rows.length) return [];
  const header = rows[0].map((h) => String(h ?? '').trim().toLowerCase());
  const cols = {}; let hasHeader = false;
  for (const [field, names] of Object.entries(FILE_READ_HEADERS)) {
    const idx = header.findIndex((h) => names.includes(h));
    if (idx >= 0) { cols[field] = idx; hasHeader = true; }
  }
  if (!hasHeader) Object.assign(cols, { bib: 0, time: 1 }); // positional: bib, time
  return rows.slice(hasHeader ? 1 : 0).map((cells) => {
    const get = (f) => (cols[f] !== undefined ? String(cells[cols[f]] ?? '').trim() : '');
    return { bib: get('bib'), epc: get('epc'), time: get('time') };
  }).filter((r) => (r.bib || r.epc) && r.time);
}

router.post('/contests/:id/readers/:rid/import-reads', requireAuth, uploadMemory.single('file'), (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const reader = db.prepare('SELECT * FROM readers WHERE id = ? AND contest_id = ?').get(req.params.rid, contest.id);
  if (!reader) return res.status(404).json({ error: 'reader not found' });
  if (reader.role !== 'checkpoint') return res.status(400).json({ error: 'reads can only be imported into a checkpoint reader' });
  if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'file required' });
  let sheets;
  try {
    const isXlsx = /\.xlsx$/i.test(req.file.originalname || '') || req.file.buffer.subarray(0, 2).toString('latin1') === 'PK';
    sheets = isXlsx ? parseXlsxSheets(req.file.buffer)
                    : [{ name: '', rows: parseCsvBuffer(req.file.buffer) }];
  } catch (err) {
    return res.status(400).json({ error: `could not read file: ${err.message}` });
  }
  // Every sheet, for the same reason the start-list upload takes every sheet:
  // a reader that exports one tab per session would otherwise merge one of them.
  const reads = sheets.flatMap((s) => rowsToReads(s.rows)).slice(0, 5000);
  if (!reads.length) return res.status(400).json({ error: 'no reads found in the file' });

  const waves = new Map(db.prepare('SELECT id, started_at FROM waves WHERE contest_id = ?').all(contest.id).map((w) => [w.id, w]));
  const byBib = new Map(); const byEpc = new Map();
  for (const a of db.prepare('SELECT epc, bib, wave_id FROM tag_assignments WHERE contest_id = ?').all(contest.id)) {
    if (a.bib && !byBib.has(a.bib)) byBib.set(a.bib, a);
    byEpc.set(a.epc.toUpperCase(), a);
  }
  const raceDay = (contest.start_at || new Date().toISOString()).slice(0, 10);
  // A time cell may be an ISO datetime, a HH:MM:SS time-of-day on race day, or a
  // plain number = elapsed seconds from the racer's wave gun.
  const resolveReadAt = (raw, assignment) => {
    const s = String(raw).trim();
    if (!s) return null;
    if (/[-/T]/.test(s) && !Number.isNaN(Date.parse(s))) return new Date(s).toISOString();
    if (/^\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
      const t = Date.parse(`${raceDay}T${s.length <= 5 ? s + ':00' : s}`);
      if (!Number.isNaN(t)) return new Date(t).toISOString();
    }
    const secs = Number(s);
    if (Number.isFinite(secs) && assignment?.wave_id) {
      const w = waves.get(assignment.wave_id);
      if (w?.started_at) return new Date(Date.parse(w.started_at) + secs * 1000).toISOString();
    }
    return null;
  };

  // Read out of a file, not off the mat: the panel must not call this a race
  // timed on a tablet just because the reader row it landed on says so.
  const insert = db.prepare(
    "INSERT INTO tag_reads (reader_id, contest_id, epc, read_at, manual, source) VALUES (?,?,?,?,0,'import')");
  let imported = 0; const errors = [];
  db.transaction(() => {
    for (const r of reads) {
      let epc = String(r.epc || '').toUpperCase();
      let assignment = epc ? byEpc.get(epc) : null;
      if (!epc && r.bib) { assignment = byBib.get(r.bib); epc = assignment ? assignment.epc.toUpperCase() : ''; }
      if (!epc || !EPC_RE.test(epc)) { if (errors.length < 5) errors.push(`${r.bib || r.epc}: unknown racer`); continue; }
      const readAt = resolveReadAt(r.time, assignment);
      if (!readAt) { if (errors.length < 5) errors.push(`${r.bib || epc}: bad time "${r.time}"`); continue; }
      insert.run(reader.id, contest.id, epc, readAt);
      imported++;
    }
    db.prepare("UPDATE readers SET last_seen = datetime('now') WHERE id = ?").run(reader.id);
  })();
  if (imported) sseBroadcast(contest.id, 'tag_reads', { reader: { id: reader.id, name: reader.name, location: reader.location }, reads: [] });
  auditLog(req.user.id, 'reader.import_reads', 'contest', contest.id, `${reader.name}: ${imported}`);
  res.json({ imported, skipped: reads.length - imported, errors });
});

// ---- Waves & race start (Webscorer-style: gun time per wave) ----

router.get('/contests/:id/waves', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const waves = db
    .prepare(
      `SELECT w.*, (SELECT COUNT(DISTINCT CASE WHEN a.bib != '' THEN 'b' || a.bib ELSE 'e' || a.epc END)
                      FROM tag_assignments a WHERE a.wave_id = w.id) AS racer_count
       FROM waves w WHERE w.contest_id = ? ORDER BY w.id`
    )
    .all(contest.id);
  res.json({ waves, suppress_secs: contest.suppress_secs, min_lap_gap_secs: contest.min_lap_gap_secs });
});

router.post('/contests/:id/waves', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'wave name required' });
  try {
    const info = db.prepare('INSERT INTO waves (contest_id, name) VALUES (?, ?)').run(contest.id, name);
    auditLog(req.user.id, 'wave.create', 'contest', contest.id, name);
    res.status(201).json({ id: info.lastInsertRowid, name, started_at: null });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) return res.status(409).json({ error: 'wave name already exists' });
    throw err;
  }
});

// Start the wave: records the gun time (millisecond ISO). Re-starting is
// rejected unless force=true, so a stray double-tap can't wipe race times.
router.post('/contests/:id/waves/:wid/start', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const wave = db.prepare('SELECT * FROM waves WHERE id = ? AND contest_id = ?').get(req.params.wid, contest.id);
  if (!wave) return res.status(404).json({ error: 'wave not found' });
  if (wave.started_at && !req.body?.force) {
    return res.status(409).json({ error: 'wave already started (pass force=true to restart)' });
  }
  const at = req.body?.at && !Number.isNaN(Date.parse(req.body.at))
    ? new Date(req.body.at).toISOString()
    : new Date().toISOString();
  db.prepare('UPDATE waves SET started_at = ? WHERE id = ?').run(at, wave.id);
  auditLog(req.user.id, 'wave.start', 'contest', contest.id, `${wave.name} @ ${at}`);
  sseBroadcast(contest.id, 'wave_start', { wave_id: wave.id, name: wave.name, started_at: at });
  res.json({ ok: true, started_at: at });
});

// Swap the racers of two waves: everyone in wave A moves to wave B and back.
// The waves keep their names, order and place on the tablet's "Start wave"
// button — only who stands in them changes. That is the organizer turning the
// start order around ("10K goes first after all") without editing each racer.
// Refused once either gun has fired: by then reads are timed from it.
router.post('/contests/:id/waves/swap', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const get = db.prepare('SELECT * FROM waves WHERE id = ? AND contest_id = ?');
  const a = get.get(req.body?.a, contest.id);
  const b = get.get(req.body?.b, contest.id);
  if (!a || !b) return res.status(404).json({ error: 'wave not found' });
  if (a.id === b.id) return res.status(400).json({ error: 'pick two different waves' });
  if (a.started_at || b.started_at) {
    return res.status(409).json({ error: 'wave already started — racers can no longer be swapped' });
  }
  const moved = db.transaction(() => db.prepare(
    `UPDATE tag_assignments SET wave_id = CASE wave_id WHEN ? THEN ? ELSE ? END
      WHERE contest_id = ? AND wave_id IN (?, ?)`
  ).run(a.id, b.id, a.id, contest.id, a.id, b.id).changes)();
  auditLog(req.user.id, 'wave.swap', 'contest', contest.id, `${a.name} <-> ${b.name} (${moved} chips)`);
  res.json({ ok: true, moved });
});

// ---- Finish video (the website's video page) ----
// The video itself never reaches the server: the browser plays it from the
// organizer's own disk. All that is kept is where one wave's gun falls in it —
// every other moment (other waves, each crossing) follows from the gun times
// already stored — so the page opens lined up on any device, by anyone who
// manages the race.
function videoSyncOf(contest) {
  try {
    const v = JSON.parse(contest.video_sync || 'null');
    return v && Number.isFinite(Number(v.video_s)) ? v : null;
  } catch { return null; }
}

router.get('/contests/:id/video-sync', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  res.json({ sync: videoSyncOf(contest), camera_state: contest.camera_state || '' });
});

router.put('/contests/:id/video-sync', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  if (req.body?.sync === null) {
    db.prepare("UPDATE contests SET video_sync = '' WHERE id = ?").run(contest.id);
    return res.json({ sync: null });
  }
  const wave = String(req.body?.wave ?? '').slice(0, 80);
  const videoS = Number(req.body?.video_s);
  // Negative is allowed: a camera switched on after the gun still lines up —
  // from racers seen crossing (by: 'riders') — with the gun before its start.
  if (!Number.isFinite(videoS) || Math.abs(videoS) > 48 * 3600) {
    return res.status(400).json({ error: 'video_s must be the gun\'s position in the video, in seconds' });
  }
  const w = db.prepare('SELECT started_at FROM waves WHERE contest_id = ? AND name = ?').get(contest.id, wave);
  if (!w || !w.started_at) return res.status(400).json({ error: 'that wave has no gun time to line up with' });
  const by = req.body?.by === 'riders' ? 'riders' : 'gun';
  const sync = { wave, video_s: Math.round(videoS * 1000) / 1000, file: String(req.body?.file || '').slice(0, 200), by };
  if (by === 'riders') sync.n = Math.max(1, Math.min(50, Math.round(Number(req.body?.n) || 1)));
  db.prepare('UPDATE contests SET video_sync = ? WHERE id = ?').run(JSON.stringify(sync), contest.id);
  auditLog(req.user.id, 'video.sync', 'contest', contest.id, `${wave} @ ${sync.video_s}s (${by}${sync.n ? ' x' + sync.n : ''})`);
  res.json({ sync });
});

router.delete('/contests/:id/waves/:wid', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  db.prepare('UPDATE tag_assignments SET wave_id = NULL WHERE contest_id = ? AND wave_id = ?').run(contest.id, req.params.wid);
  const info = db.prepare('DELETE FROM waves WHERE id = ? AND contest_id = ?').run(req.params.wid, contest.id);
  if (!info.changes) return res.status(404).json({ error: 'wave not found' });
  res.json({ ok: true });
});

router.patch('/contests/:id/timing-settings', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const suppress = Number(req.body?.suppress_secs);
  const lapGap = Number(req.body?.min_lap_gap_secs);
  db.prepare('UPDATE contests SET suppress_secs = ?, min_lap_gap_secs = ?, record_laps = ?, leader_ends_race = ? WHERE id = ?').run(
    Number.isFinite(suppress) && suppress >= 0 ? Math.round(suppress) : contest.suppress_secs,
    Number.isFinite(lapGap) && lapGap >= 0 ? Math.round(lapGap) : contest.min_lap_gap_secs,
    typeof req.body?.record_laps === 'boolean' ? (req.body.record_laps ? 1 : 0) : contest.record_laps,
    typeof req.body?.leader_ends_race === 'boolean' ? (req.body.leader_ends_race ? 1 : 0) : contest.leader_ends_race,
    contest.id
  );
  res.json({ ok: true });
});

// Resolve the league a race belongs to and compute its season standings, so a
// per-race view can offer the same team/individual PDFs the league page does.
// Returns null when the race is not attached to any league.
function leagueContext(contestId, user = null) {
  const lr = db.prepare('SELECT league_id FROM league_races WHERE contest_id = ?').get(contestId);
  if (!lr) return null;
  const league = db.prepare('SELECT * FROM leagues WHERE id = ?').get(lr.league_id);
  if (!league) return null;
  const settings = normalizeSettings(league.settings);
  const attached = db.prepare(
    `SELECT lr.contest_id, lr.round FROM league_races lr JOIN contests c ON c.id = lr.contest_id
       WHERE lr.league_id = ? ORDER BY lr.round, datetime(c.start_at)`
  ).all(league.id);
  const races = attached.map((row) => {
    const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(row.contest_id);
    return {
      contest: { id: c.id, title: c.title, start_at: c.start_at, end_at: c.end_at, status: c.status },
      round: row.round,
      // Another round that is private scores nothing here either (see standings).
      results: canView(c, user, null) ? computeRaceResults(c) : [],
    };
  });
  const { individual, teams } = computeLeagueStandings(races, settings);
  const raceList = races.map((r) => ({
    contest_id: r.contest.id, round: r.round, title: r.contest.title,
    start_at: r.contest.start_at, end_at: r.contest.end_at, status: r.contest.status,
  }));
  return { league: { ...league, settings }, settings, individual, teams, raceList };
}

// ---- Race results: elapsed = first read after wave start + suppression ----
// The computation lives in server/race-results.js (shared with league standings).
router.get('/contests/:id/race-results', async (req, res) => {
  const contest = viewableContest(req, res);
  if (!contest) return;

  const results = computeRaceResults(contest, { category: req.query.category });

  if (req.query.format === 'csv') {
    // CSV export is organizer-only; the public page still reads the JSON results.
    if (!isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
    return res.type('text/csv; charset=utf-8')
      .set('Content-Disposition', disposition(niceName(contest.title, 'results', contest.start_at, 'csv'), `race-results-${contest.id}.csv`))
      .send('﻿' + resultsCsv(results)); // BOM so Excel reads Hebrew as UTF-8
  }
  if (req.query.format === 'pdf') {
    const doc = req.query.doc;
    // Every PDF is for the racers: the race's results sheet, its team points
    // and the season's standings — anyone who can see the race can download
    // them (a private race is already shut to everyone but its organizers by
    // viewableContest). The raw exports — the CSV and the taps log — stay
    // organizer-only.
    // ...except the arrival order (bib + result), which the timer sends to
    // the race's organizer from the bot: organizer-only.
    const publicDoc = !doc || ['teampoints', 'individual', 'team'].includes(doc);
    if (!publicDoc && !isOrganizer(contest, req.user)) return res.status(403).json({ error: 'organizer only' });
    // A download is traffic too (the race's audience report counts them).
    try { require('../analytics').recordHit(req, { kind: 'pdf', contestId: contest.id }); } catch { /* never blocks the file */ }
    try {
      if (doc === 'arrivals') {
        const buf = await arrivalOrderPdf(contest, results);
        return res.type('application/pdf')
          .set('Content-Disposition', disposition(niceName(contest.title, 'arrivals', contest.start_at, 'pdf'), `arrival-order-${contest.id}.pdf`))
          .send(buf);
      }
      // This race's team points worked out rider by rider, by the league's rules.
      if (doc === 'teampoints') {
        const lr = db.prepare('SELECT league_id FROM league_races WHERE contest_id = ?').get(contest.id);
        const league = lr && db.prepare('SELECT settings FROM leagues WHERE id = ?').get(lr.league_id);
        if (!league) return res.status(400).json({ error: 'race not in a league' });
        const settings = normalizeSettings(league.settings);
        const buf = await raceTeamPointsPdf(contest, scoreRace(computeRaceResults(contest), settings), settings);
        return res.type('application/pdf')
          .set('Content-Disposition', disposition(niceName(contest.title, 'teampoints', contest.start_at, 'pdf'), `team-points-${contest.id}.pdf`))
          .send(buf);
      }
      // Season standings PDFs (team / per-category individual) require the race
      // to belong to a league — that's where cumulative + rounds come from.
      if (doc === 'team' || doc === 'individual') {
        const lc = leagueContext(contest.id, req.user);
        if (!lc) return res.status(400).json({ error: 'race not in a league' });
        let buf, name;
        if (doc === 'team') {
          buf = await leagueTeamPdf(lc.league, lc.teams, lc.raceList);
          name = `team-standings-${contest.id}.pdf`;
        } else {
          // Accumulated season standings across every round (R1..Rn + total),
          // per category — same shape as the team PDF, not just this one race.
          buf = await leagueIndividualPdf(lc.league, lc.individual, lc.raceList);
          name = `individual-standings-${contest.id}.pdf`;
        }
        return res.type('application/pdf')
          .set('Content-Disposition', disposition(niceName(leagueAbout(lc.league), doc, contest.start_at, 'pdf'), name))
          .send(buf);
      }
      const buf = await raceResultsPdf(contest, results); // async; Express 4 won't catch a rejection
      return res.type('application/pdf')
        .set('Content-Disposition', disposition(niceName(contest.title, 'results', contest.start_at, 'pdf'), `race-results-${contest.id}.pdf`))
        .send(buf);
    } catch (err) {
      return res.status(500).json({ error: 'pdf build failed' });
    }
  }
  // Checkpoint readers (split columns); each result row carries r.splits keyed by id.
  const checkpoints = db
    .prepare("SELECT id, name, location FROM readers WHERE contest_id = ? AND role = 'checkpoint' ORDER BY id")
    .all(contest.id);
  res.json({ results, checkpoints, suppress_secs: contest.suppress_secs, min_lap_gap_secs: contest.min_lap_gap_secs });
});

/**
 * Webscorer-style sectioned results CSV: for each distance an Overall / Female
 * / Male section, then one section per category+gender. Each section repeats a
 * full header (Place … % Median) with a Lap column per completed lap.
 */
function resultsCsv(results) {
  const cell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  const finished = results.filter((r) => r.status === 'finished');
  const byTime = (a, b) => (b.laps - a.laps) || (a.elapsed_ms - b.elapsed_ms);

  // Place within gender / category, computed across each distance.
  const placeMap = (keyFn) => {
    const groups = new Map();
    for (const r of finished) {
      const k = keyFn(r);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    const rank = new Map();
    for (const arr of groups.values()) {
      arr.sort(byTime);
      arr.forEach((r, i) => rank.set(r, i + 1));
    }
    return rank;
  };
  const genderRank = placeMap((r) => `${r.distance}|${(r.gender || '').toLowerCase()}`);
  const catRank = placeMap((r) => `${r.distance}|${r.category}|${(r.gender || '').toLowerCase()}`);
  const median = (nums) => {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const pct = (x) => `${Math.round(x * 100) / 100}%`;

  const lines = [];
  // Non-finishers of this race (DNF/DSQ/DNS, or still out) close each section
  // they belong to, the status in the Time column; league riders who were never
  // on this start list are left out of the sheet.
  const out = results.filter((r) => r.status !== 'finished' && !r.league_no_show);
  // A DNF's laps, then "DNF" on the one they quit.
  const outLaps = (r, n) => Array.from({ length: n }, (_, j) => (!r.dnf_of ? ''
    : j < r.laps ? formatElapsed(r.lap_ms[j] - (j > 0 ? r.lap_ms[j - 1] : 0)) : j === r.laps ? 'DNF' : ''));
  const section = (title, rowsIn, outIn = []) => {
    const rows = rowsIn.slice().sort(byTime);
    if (!rows.length && !outIn.length) return;
    const maxLaps = rows.reduce((mx, r) => Math.max(mx, r.lap_ms ? r.lap_ms.length : 0), 0);
    const lapCols = Array.from({ length: maxLaps }, (_, i) => `Lap ${i + 1}`);
    const header = ['Place', 'Bib', 'Name', 'First name', 'Last name', 'Team name', 'Distance',
      'Category', 'Gender', 'Chip id', 'Chip id2', 'Time', 'Place in gender', 'Place in category',
      ...lapCols, 'Difference', '% Winning', '% Back', '% Average', '% Median'];
    lines.push(['', '', title].map(cell).join(','));
    lines.push(header.map(cell).join(','));

    const outLines = () => outIn.forEach((r) => {
      const parts = String(r.participant || '').trim().split(/\s+/);
      lines.push(['', r.bib, r.participant, parts[0] || '', parts.slice(1).join(' '), r.team || '', r.distance || '',
        r.category || '', genderLabelG(r.gender), (r.epcs && r.epcs[0]) || r.epc || '', (r.epcs && r.epcs[1]) || '',
        r.status, '', '', ...outLaps(r, lapCols.length), '', '', '', '', ''].map(cell).join(','));
    });
    if (!rows.length) { outLines(); return; }
    const leaderMs = rows[0].elapsed_ms;
    const times = rows.map((r) => r.elapsed_ms);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const med = median(times);
    let prevMs = null, prevPlace = 0;
    rows.forEach((r, i) => {
      const place = (prevMs !== null && r.elapsed_ms === prevMs) ? prevPlace : i + 1;
      prevMs = r.elapsed_ms; prevPlace = place;
      const parts = String(r.participant || '').trim().split(/\s+/);
      const first = parts[0] || '';
      const last = parts.slice(1).join(' ');
      const laps = [];
      for (let j = 0; j < maxLaps; j++) {
        laps.push(r.lap_ms && j < r.lap_ms.length
          ? ((r.lap_estimated || []).includes(j + 1) ? '≈' : '') + formatElapsed(r.lap_ms[j] - (j > 0 ? r.lap_ms[j - 1] : 0)) : '');
      }
      const diff = r.elapsed_ms === leaderMs ? '-' : '+' + formatElapsed(r.elapsed_ms - leaderMs);
      const back = r.elapsed_ms === leaderMs ? '-' : '+' + pct((r.elapsed_ms - leaderMs) / leaderMs * 100);
      lines.push([place, r.bib, r.participant, first, last, r.team || '', r.distance || '',
        r.category || '', genderLabelG(r.gender), (r.epcs && r.epcs[0]) || r.epc || '',
        (r.epcs && r.epcs[1]) || '', r.elapsed, genderRank.get(r) || '', catRank.get(r) || '',
        ...laps, diff, pct(leaderMs / r.elapsed_ms * 100), back,
        pct(avg / r.elapsed_ms * 100), pct(med / r.elapsed_ms * 100)].map(cell).join(','));
    });
    outLines();
  };

  const distances = [...new Set([...finished, ...out].map((r) => r.distance))];
  for (const d of distances) {
    const inD = finished.filter((r) => r.distance === d);
    const outD = out.filter((r) => r.distance === d);
    const label = d || 'Overall';
    section(`${label} - Overall`, inD, outD);
    section(`${label} - Female`, inD.filter((r) => isFemaleG(r.gender)), outD.filter((r) => isFemaleG(r.gender)));
    section(`${label} - Male`, inD.filter((r) => isMaleG(r.gender)), outD.filter((r) => isMaleG(r.gender)));
  }
  for (const d of distances) {
    const inD = finished.filter((r) => r.distance === d);
    const outD = out.filter((r) => r.distance === d);
    const label = d || 'Overall';
    const combos = [...new Set([...inD, ...outD].filter((r) => r.category).map((r) => `${r.category}|${(r.gender || '').toLowerCase()}`))];
    for (const combo of combos) {
      const [cat, g] = combo.split('|');
      const gl = genderLabelG(g);
      const mine = (r) => r.category === cat && (r.gender || '').toLowerCase() === g;
      section(`${label} - ${cat}${gl ? ` - ${gl}` : ''}`, inD.filter(mine), outD.filter(mine));
    }
  }
  return lines.join('\n') + '\n';
}

// HH:MM:SS.t time-of-day from an ISO timestamp (device clock as stored).
// The race's local clock: what the timer's watch said at the line. This was
// UTC, two hours (three in summer) behind an Israeli race — a crossing at
// 08:43 came out as 06:43. RACE_TZ overrides it for a race run elsewhere.
const RACE_TZ = process.env.RACE_TZ || 'Asia/Jerusalem';
const todFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: RACE_TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function timeOfDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${todFormat.format(d)}.${Math.floor(d.getUTCMilliseconds() / 100)}`;
}

// Taps log: one row per counted crossing (start-suppression + lap-gap applied),
// in chronological order, labelled Lap 1…Lap n / Finish per racer's lap target.
// Mirrors the timing app's own passing log so each race has an auditable trail.
router.get('/contests/:id/taps', (req, res) => {
  const contest = organizerContest(req, res); // export is organizer-only, not for shared viewers
  if (!contest) return;

  const waves = new Map(db.prepare('SELECT * FROM waves WHERE contest_id = ?').all(contest.id).map((w) => [w.id, w]));
  const assignments = db.prepare('SELECT * FROM tag_assignments WHERE contest_id = ? ORDER BY bib, epc').all(contest.id);
  const reads = db
    .prepare(
      `SELECT t.epc, t.rssi, t.antenna, t.read_at, r.name AS reader_name
       FROM tag_reads t JOIN readers r ON r.id = t.reader_id
       WHERE t.contest_id = ? ORDER BY t.read_at`
    )
    .all(contest.id);
  const readsByEpc = new Map();
  for (const r of reads) {
    if (!readsByEpc.has(r.epc)) readsByEpc.set(r.epc, []);
    readsByEpc.get(r.epc).push(r);
  }

  const suppressMs = contest.suppress_secs * 1000;
  const lapGapMs = contest.min_lap_gap_secs * 1000;

  // Merge two-chip racers by bib so a read from either chip counts.
  const groups = new Map();
  for (const a of assignments) {
    const key = a.bib ? `bib:${a.bib}` : `epc:${a.epc}`;
    if (!groups.has(key)) groups.set(key, { ...a, epcs: [a.epc] });
    else groups.get(key).epcs.push(a.epc);
  }

  const rows = [];
  for (const g of groups.values()) {
    const wave = g.wave_id ? waves.get(g.wave_id) : null;
    if (g.racer_status || !wave || !wave.started_at) continue; // no timed crossings
    const startMs = Date.parse(wave.started_at);
    const valid = g.epcs
      .flatMap((epc) => readsByEpc.get(epc) || [])
      .map((r) => ({ ...r, ms: Date.parse(r.read_at) }))
      .filter((r) => r.ms >= startMs + suppressMs)
      .sort((x, y) => x.ms - y.ms);

    // Collapse reads within the lap gap into one crossing per lap.
    const crossings = [];
    let lastMs = null;
    for (const r of valid) {
      if (lastMs !== null && r.ms - lastMs < lapGapMs) continue;
      lastMs = r.ms;
      crossings.push(r);
    }
    // Last crossing is the Finish (server treats last read as the finish); the
    // rest are Lap 1…Lap n-1.
    crossings.forEach((r, idx) => {
      const tap = idx === crossings.length - 1 ? 'Finish' : `Lap ${idx + 1}`;
      rows.push({
        bib: g.bib, epc: r.epc, name: g.participant,
        tap, timeTap: formatElapsed(r.ms - startMs),
        distance: g.distance || '', category: g.category || '', team: g.team || '',
        gender: g.gender || '', reader: r.reader_name || '', antenna: r.antenna ?? '',
        peak: r.rssi ?? '', timeOfDay: timeOfDay(r.read_at),
        sortMs: r.ms,
      });
    });
  }
  rows.sort((a, b) => a.sortMs - b.sortMs);

  const cell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  const header = ['Seq #', 'Bib', 'Chip ID', 'Name', 'Tap', 'Time tap', 'Bib tap',
    'Distance', 'Category', 'Team name', 'Gender', 'Reader', 'Antenna', 'Peak Signal', 'Time tap (time of day)'];
  const lines = rows.map((r, i) =>
    [i + 1, cell(r.bib), cell(r.epc), cell(r.name), r.tap, r.timeTap, '',
      cell(r.distance), cell(r.category), cell(r.team), cell(r.gender), cell(r.reader), r.antenna, r.peak, r.timeOfDay].join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', disposition(niceName(contest.title, 'taps', contest.start_at, 'csv'), `race-${contest.id}-taps.csv`));
  res.send('﻿' + [header.join(','), ...lines].join('\n') + '\n'); // BOM so Excel reads Hebrew
});

// Public start list for a viewable contest (spectators, participants).
router.get('/contests/:id/startlist', (req, res) => {
  const contest = viewableContest(req, res);
  if (!contest) return;
  const racers = db
    .prepare(
      `SELECT a.bib, a.participant, a.category, a.distance, a.team, a.gender, a.racer_status, w.name AS wave
       FROM tag_assignments a LEFT JOIN waves w ON w.id = a.wave_id
       WHERE a.contest_id = ?
       GROUP BY CASE WHEN a.bib != '' THEN a.bib ELSE a.epc END
       ORDER BY CAST(a.bib AS INTEGER), a.bib`
    )
    .all(contest.id);
  const waves = db.prepare('SELECT name, started_at FROM waves WHERE contest_id = ? ORDER BY id').all(contest.id);
  res.json({ racers, waves });
});

// ---- Manual passing (tap-to-record fallback, by bib) ----

router.post('/contests/:id/manual-read', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const bib = String(req.body?.bib || '').trim();
  if (!bib) return res.status(400).json({ error: 'bib required' });

  let assignment = db
    .prepare('SELECT * FROM tag_assignments WHERE contest_id = ? AND bib = ?')
    .get(contest.id, bib);
  if (!assignment) {
    if (!/^\d{1,10}$/.test(bib)) return res.status(400).json({ error: 'no tag assignment for that bib' });
    // Synthesize an EPC for bib-only racers: decimal digits are valid hex.
    const epc = 'AA' + bib.padStart(4, '0');
    db.prepare(
      `INSERT INTO tag_assignments (contest_id, epc, bib, participant, source) VALUES (?,?,?,?,'app')
       ON CONFLICT (contest_id, epc) DO NOTHING`
    ).run(contest.id, epc, bib, `Bib ${bib}`);
    assignment = db.prepare('SELECT * FROM tag_assignments WHERE contest_id = ? AND epc = ?').get(contest.id, epc);
  }

  let manual = db.prepare(`SELECT * FROM readers WHERE contest_id = ? AND name = 'Manual entry'`).get(contest.id);
  if (!manual) {
    const info = db.prepare('INSERT INTO readers (contest_id, name, token, location) VALUES (?,?,?,?)')
      .run(contest.id, 'Manual entry', `vgr_${crypto.randomBytes(24).toString('hex')}`, 'manual');
    manual = { id: info.lastInsertRowid, name: 'Manual entry', location: 'manual' };
  }

  const at = req.body?.at && !Number.isNaN(Date.parse(req.body.at))
    ? new Date(req.body.at).toISOString()
    : new Date().toISOString();
  // A time picked off the finish video is still a manual time, but says where
  // it came from, so a later look at the reads can tell the two apart.
  const source = req.body?.source === 'video' ? 'video' : 'manual';
  db.prepare(
    'INSERT INTO tag_reads (reader_id, contest_id, epc, rssi, manual, read_at, source) VALUES (?,?,?,?,1,?,?)')
    .run(manual.id, contest.id, assignment.epc, null, at, source);
  auditLog(req.user.id, 'read.manual', 'contest', contest.id, `bib ${bib} @ ${at}${source === 'video' ? ' (video)' : ''}`);
  // From the results editor: the typed crossing replaces this racer's
  // corrected result (see dropCorrection). Other callers (the tablet's taps,
  // the video page) leave the corrections alone.
  if (wantsReplace(req)) dropCorrection(contest.id, bib, req.user.id);
  sseBroadcast(contest.id, 'tag_reads', {
    reader: { id: manual.id, name: manual.name, location: manual.location },
    reads: [{ epc: assignment.epc, rssi: null, read_at: at, bib: assignment.bib, participant: assignment.participant }],
  });
  res.status(201).json({ ok: true, epc: assignment.epc, read_at: at });
});

// ---- Results editing (organizer corrections) ----

// Delete one crossing (raw read). Results are recomputed from reads, so removing
// a spurious read (double-count, wrong racer, bad time) fixes a finish/lap.
router.delete('/contests/:id/reads/:readId', requireAuth, requireAdmin, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const readId = Number(req.params.readId);
  const row = db.prepare('SELECT * FROM tag_reads WHERE id = ? AND contest_id = ?').get(readId, contest.id);
  if (!row) return res.status(404).json({ error: 'read not found' });
  db.prepare('DELETE FROM tag_reads WHERE id = ?').run(readId);
  auditLog(req.user.id, 'read.delete', 'contest', contest.id, `read ${readId} epc ${row.epc} @ ${row.read_at}`);
  if (wantsReplace(req)) dropCorrection(contest.id, bibOfEpc(contest.id, row.epc), req.user.id);
  sseBroadcast(contest.id, 'tag_reads', { deleted: [readId] });
  res.json({ ok: true });
});

// Change one crossing's time (organizer): edit a lap/finish in place. `at` is an
// ISO instant; the read is also marked manual so the corrected time is exempt
// from the start-suppression window and lap-gap dedupe (a deliberate crossing).
router.patch('/contests/:id/reads/:readId', requireAuth, requireAdmin, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const readId = Number(req.params.readId);
  const row = db.prepare('SELECT * FROM tag_reads WHERE id = ? AND contest_id = ?').get(readId, contest.id);
  if (!row) return res.status(404).json({ error: 'read not found' });
  const at = req.body?.at;
  if (!at || Number.isNaN(Date.parse(at))) return res.status(400).json({ error: 'at must be an ISO date-time' });
  const iso = new Date(at).toISOString();
  // Also now an operator-entered time, in server time rather than the device's,
  // so results must not put the reader's clock offset on it. `source` is what
  // says that; `manual` only says the crossing is deliberate.
  db.prepare("UPDATE tag_reads SET read_at = ?, manual = 1, source = 'manual' WHERE id = ?").run(iso, readId);
  auditLog(req.user.id, 'read.edit', 'contest', contest.id, `read ${readId} epc ${row.epc} -> ${iso}`);
  if (wantsReplace(req)) dropCorrection(contest.id, bibOfEpc(contest.id, row.epc), req.user.id);
  sseBroadcast(contest.id, 'tag_reads', { edited: [{ id: readId, read_at: iso }] });
  res.json({ ok: true, read_at: iso });
});

// ---- League riders shown DNS here from other rounds' start lists ----
//
// A finished league round lists every league rider; one who is not on its
// start list shows as DNS (leagueNoShows), taken from the start list of
// another race in the league. A stale entry there (a rider whose bib was
// fixed in one round but not in a copied list) shows up in every round, and
// the organizer could not remove it from the race where they saw it. These
// two calls name the races that entry comes from, and remove it from them.
function leagueRiderSources(contest, bib) {
  return db.prepare(
    `SELECT c.id, c.title, c.start_at,
            (SELECT COUNT(*) FROM tag_reads r WHERE r.contest_id = c.id AND r.epc IN
               (SELECT x.epc FROM tag_assignments x WHERE x.contest_id = c.id AND TRIM(x.bib) = ?)) AS reads
       FROM contests c
      WHERE c.id != ?
        AND c.id IN (SELECT contest_id FROM league_races WHERE league_id IN
                      (SELECT league_id FROM league_races WHERE contest_id = ?))
        AND EXISTS (SELECT 1 FROM tag_assignments a WHERE a.contest_id = c.id AND TRIM(a.bib) = ?)
      ORDER BY datetime(c.start_at), c.id`
  ).all(bib, contest.id, contest.id, bib);
}
const onOwnList = (contestId, bib) =>
  !!db.prepare('SELECT 1 FROM tag_assignments WHERE contest_id = ? AND TRIM(bib) = ?').get(contestId, bib);

router.get('/contests/:id/league-rider/:bib', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const bib = String(req.params.bib || '').trim();
  if (onOwnList(contest.id, bib)) return res.status(409).json({ error: 'this rider is on this race\'s own start list' });
  const races = leagueRiderSources(contest, bib);
  const who = races.length
    ? db.prepare('SELECT participant FROM tag_assignments WHERE contest_id = ? AND TRIM(bib) = ? LIMIT 1').get(races[races.length - 1].id, bib)
    : null;
  res.json({
    bib, participant: who ? who.participant : '',
    races: races.map((r) => ({ id: r.id, title: r.title, start_at: r.start_at, has_reads: r.reads > 0 })),
  });
});

router.delete('/contests/:id/league-rider/:bib', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const bib = String(req.params.bib || '').trim();
  if (onOwnList(contest.id, bib)) return res.status(409).json({ error: 'this rider is on this race\'s own start list' });
  const removed = [], kept = [];
  db.transaction(() => {
    for (const r of leagueRiderSources(contest, bib)) {
      const target = getContest(r.id);
      // A race where the rider has crossings keeps them: that is a real
      // result, not a stale entry. So does a race this user does not run.
      if (r.reads > 0 || !isOrganizer(target, req.user)) { kept.push({ id: r.id, title: r.title }); continue; }
      db.prepare('DELETE FROM tag_assignments WHERE contest_id = ? AND TRIM(bib) = ?').run(r.id, bib);
      db.prepare('DELETE FROM result_overrides WHERE contest_id = ? AND TRIM(bib) = ?').run(r.id, bib);
      auditLog(req.user.id, 'tag.delete', 'contest', r.id, `league rider ${bib} (from race ${contest.id})`);
      removed.push({ id: r.id, title: r.title });
    }
  })();
  sseBroadcast(contest.id, 'tag_reads', { reads: [] });
  res.json({ removed, kept });
});

// ---- The same racer in the league's other races ----
//
// A racer is one person across a league, by bib, but every race keeps its own
// copy on its start list. A fix made in one race (a name, a team, a category,
// a bib typed wrong) used to stay in that race, so the old details came back
// in the next one — and a bib fixed in round 2 but not in round 3 showed the
// racer twice. After an edit the results editor asks whether to make the same
// change in the other races: these two calls list where the racer is, and
// apply it there. Wave, status and chips belong to each race and stay as
// they are.
const COPY_FIELDS = ['bib', 'participant', 'team', 'category', 'distance', 'gender'];
function leagueCopies(contest, bib) {
  return db.prepare(
    `SELECT c.id, c.title, c.start_at, c.status,
            (SELECT COUNT(*) FROM tag_reads r WHERE r.contest_id = c.id AND r.epc IN
               (SELECT x.epc FROM tag_assignments x WHERE x.contest_id = c.id AND TRIM(x.bib) = ?))
            + (SELECT COUNT(*) FROM result_overrides o WHERE o.contest_id = c.id AND TRIM(o.bib) = ?) AS reads
       FROM contests c
      WHERE c.id != ?
        AND c.id IN (SELECT contest_id FROM league_races WHERE league_id IN
                      (SELECT league_id FROM league_races WHERE contest_id = ?))
        AND EXISTS (SELECT 1 FROM tag_assignments a WHERE a.contest_id = c.id AND TRIM(a.bib) = ?)
      ORDER BY datetime(c.start_at), c.id`
  ).all(bib, bib, contest.id, contest.id, bib);
}

router.get('/contests/:id/league-copies/:bib', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const bib = String(req.params.bib || '').trim();
  const races = leagueCopies(contest, bib).filter((r) => isOrganizer(getContest(r.id), req.user)).map((r) => {
    const a = db.prepare(`SELECT bib, participant, team, category, distance, gender FROM tag_assignments
                           WHERE contest_id = ? AND TRIM(bib) = ? LIMIT 1`).get(r.id, bib);
    return { id: r.id, title: r.title, start_at: r.start_at, status: r.status, has_reads: r.reads > 0, racer: a };
  });
  res.json({ bib, races });
});

router.post('/contests/:id/league-copies/:bib', requireAuth, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const bib = String(req.params.bib || '').trim();
  const changes = {};
  for (const k of COPY_FIELDS) {
    if (req.body?.changes && req.body.changes[k] !== undefined) changes[k] = String(req.body.changes[k] ?? '').trim();
  }
  if (!Object.keys(changes).length) return res.status(400).json({ error: 'nothing to change' });
  if (changes.bib === '') return res.status(400).json({ error: 'a bib cannot be removed this way' });
  const wanted = new Set((Array.isArray(req.body?.contest_ids) ? req.body.contest_ids : []).map(Number));
  const updated = [], skipped = [];
  db.transaction(() => {
    for (const r of leagueCopies(contest, bib)) {
      if (!wanted.has(r.id)) continue;
      if (!isOrganizer(getContest(r.id), req.user)) { skipped.push({ id: r.id, title: r.title, reason: 'not_yours' }); continue; }
      // A new bib that someone else already wears in that race would merge
      // two people into one: leave that race as it is.
      if (changes.bib && changes.bib !== bib
          && db.prepare('SELECT 1 FROM tag_assignments WHERE contest_id = ? AND TRIM(bib) = ?').get(r.id, changes.bib)) {
        skipped.push({ id: r.id, title: r.title, reason: 'bib_taken' });
        continue;
      }
      const keys = Object.keys(changes);
      db.prepare(`UPDATE tag_assignments SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE contest_id = ? AND TRIM(bib) = ?`)
        .run(...keys.map((k) => changes[k]), r.id, bib);
      if (changes.bib && changes.bib !== bib) {
        db.prepare('UPDATE OR IGNORE result_overrides SET bib = ? WHERE contest_id = ? AND TRIM(bib) = ?').run(changes.bib, r.id, bib);
      }
      auditLog(req.user.id, 'tag.edit', 'contest', r.id, `league copy of ${bib} from race ${contest.id}: ${JSON.stringify(changes)}`);
      sseBroadcast(r.id, 'tag_reads', { reads: [] });
      updated.push({ id: r.id, title: r.title });
    }
  })();
  res.json({ updated, skipped });
});

// Set a racer's status override (''=auto | DNS | DNF | DSQ) without touching the
// rest of their start-list row. Applies to every chip of a two-chip racer.
router.patch('/contests/:id/racer-status', requireAuth, requireAdmin, (req, res) => {
  const contest = organizerContest(req, res);
  if (!contest) return;
  const status = ['', 'DNS', 'DNF', 'DSQ'].includes(req.body?.status) ? req.body.status : null;
  if (status === null) return res.status(400).json({ error: 'status must be one of "", DNS, DNF, DSQ' });
  const bib = String(req.body?.bib || '').trim();
  const epc = String(req.body?.epc || '').toUpperCase().trim();
  const before = db.prepare(`SELECT bib FROM tag_assignments WHERE contest_id = ? AND ${bib ? 'bib' : 'epc'} = ?`)
    .get(contest.id, bib || epc);
  const info = bib
    ? db.prepare('UPDATE tag_assignments SET racer_status = ? WHERE contest_id = ? AND bib = ?').run(status, contest.id, bib)
    : db.prepare('UPDATE tag_assignments SET racer_status = ? WHERE contest_id = ? AND epc = ?').run(status, contest.id, epc);
  if (!info.changes) return res.status(404).json({ error: 'no such racer in this contest' });
  auditLog(req.user.id, 'racer.status', 'contest', contest.id, `${bib || epc} -> ${status || 'auto'}`);
  // Setting a status here is a deliberate call on this racer, newer than the
  // corrections sheet, even when it repeats the status already stored.
  const dropped = before ? dropCorrection(contest.id, before.bib, req.user.id) : false;
  sseBroadcast(contest.id, 'tag_reads', { statuses: [{ bib, epc, racer_status: status }] });
  res.json({ ok: true, correction_dropped: dropped });
});

module.exports = { router };
