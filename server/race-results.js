'use strict';

// Race results computed on the fly from raw chip reads — extracted from the
// /contests/:id/race-results route so the league standings can score attached
// races server-side without HTTP self-calls. Nothing is ever persisted: for
// every assigned tag whose wave has started,
//   - reads inside the suppression window (start .. start+suppress_secs) are
//     ignored (racers crossing the start-line antenna at the gun);
//   - the first valid read is the finish (single-crossing race) and each
//     subsequent read spaced >= min_lap_gap_secs starts a new lap;
//   - no valid reads => still on course (or DNS).

const { db } = require('./db');

/**
 * Sports scored on a single crossing of the line: ranked on elapsed time alone,
 * and created with lap recording off, because there an extra "lap" is a stray
 * double read rather than a place. Mirrored in public/app.js.
 */
function isTimeOnlySport(sport) {
  return /run|walk/i.test(String(sport || ''));
}

/**
 * MTB cross-country: a mass start over a fixed number of laps, where the first
 * rider home ends the race for everyone. Those two rules — lap recording and
 * the leader cutoff — are not optional extras for this format, they ARE the
 * format, so a race created with an XCO sport gets both turned on.
 * Mirrored in public/app.js.
 */
function isXcoSport(sport) {
  return /xco/i.test(String(sport || ''));
}

/**
 * Compute the ranked results for one contest row (needs suppress_secs and
 * min_lap_gap_secs on it). Returns the results array with rank / behind /
 * category_rank filled in for finishers.
 */
function computeRaceResults(contest, { category, overrides = true } = {}) {
  const waves = new Map(db.prepare('SELECT * FROM waves WHERE contest_id = ?').all(contest.id).map((w) => [w.id, w]));
  const assignments = db
    .prepare('SELECT * FROM tag_assignments WHERE contest_id = ? ORDER BY bib, epc')
    .all(contest.id)
    .filter((a) => !category || a.category === category);
  // Reader roles: 'primary' reads (and any manual tap) are start/finish/lap
  // crossings; 'checkpoint' reads are split/pass times and must NOT count as
  // crossings. Default role is 'primary', so a race with no checkpoints behaves
  // exactly as before.
  const readerRole = new Map(
    db.prepare('SELECT id, name, location, role, clock_offset_ms FROM readers WHERE contest_id = ?').all(contest.id)
      .map((r) => [r.id, r])
  );
  // Reconcile a wave's gun to server time (0 offset when it was set from the web).
  const gunMs = (w) => Date.parse(w.started_at) + (w.gun_offset_ms || 0);
  const checkpointReaders = [...readerRole.values()]
    .filter((r) => r.role === 'checkpoint')
    .sort((a, b) => a.id - b.id);

  const allReads = db
    .prepare('SELECT epc, read_at, manual, reader_id, source FROM tag_reads WHERE contest_id = ? ORDER BY read_at')
    .all(contest.id);
  const readsByEpc = new Map();     // primary crossings (finish/lap)
  const cpReadsByEpc = new Map();   // checkpoint passes: epc -> [{at, reader_id}]
  for (const r of allReads) {
    const manual = !!r.manual;
    const role = readerRole.get(r.reader_id)?.role;
    const off = readerRole.get(r.reader_id)?.clock_offset_ms || 0;
    // Reconcile device reads to server time by the reader's clock offset.
    //
    // Whether a row needs that correction is a question of WHERE IT CAME FROM:
    // a timing device stamps in its own clock, an operator typing on the web
    // is already in server time. It is NOT the `manual` flag, which answers a
    // different question — whether this is a deliberate crossing, exempt from
    // the start-suppression window and the lap-gap dedupe.
    //
    // Reading `manual` as "already server time" was wrong for the one row that
    // is both: a time corrected on the tablet. It is deliberate, so it carries
    // the flag, and it is stamped in device time, so it still needs the
    // offset — which was then not applied, and every correction landed on the
    // website short by the device's clock offset while the untouched reads
    // beside it were right. A few tenths, on exactly the times an operator had
    // just gone to the trouble of fixing.
    const offset = r.source === 'manual' ? 0 : off;
    const at = Date.parse(r.read_at) + offset;
    // A read on a checkpoint reader is a split/pass — whether the tag was read by
    // RFID or the marshal tapped the bib in manually.
    if (role === 'checkpoint') {
      if (!cpReadsByEpc.has(r.epc)) cpReadsByEpc.set(r.epc, []);
      cpReadsByEpc.get(r.epc).push({ at, reader_id: r.reader_id });
    } else {
      if (!readsByEpc.has(r.epc)) readsByEpc.set(r.epc, []);
      readsByEpc.get(r.epc).push({ at, manual });
    }
  }

  const suppressMs = contest.suppress_secs * 1000;
  const lapGapMs = contest.min_lap_gap_secs * 1000;

  // MTB/XCO "leader ends the race" rule: when the first rider completes the
  // target lap count, the race is over — everyone still on course finishes only
  // their current lap. Needs a lap target (per-distance, else race-wide) and a
  // multi-lap race. Applied as a cutoff after all crossings are known (below).
  let lapTargets = {};
  try { lapTargets = contest.lap_targets ? JSON.parse(contest.lap_targets) : {}; } catch { lapTargets = {}; }
  const targetFor = (distance) => {
    const d = Number(lapTargets[distance]);
    if (Number.isFinite(d) && d > 0) return d;
    const r = Number(contest.race_laps);
    return Number.isFinite(r) && r > 0 ? r : null;
  };
  // The leader-ends-race rule is MTB-XCO only (mass-start, fixed laps) — never
  // running or XCM — so it also requires the race's sport to be an XCO type.
  const leaderRule = contest.leader_ends_race === 1 && contest.record_laps === 1
    && isXcoSport(contest.sport);

  // Racers can carry two chips (Chip ID + Chip ID2): assignments sharing a
  // non-empty bib are merged, and a read from either chip counts.
  const groups = new Map();
  for (const a of assignments) {
    const key = a.bib ? `bib:${a.bib}` : `epc:${a.epc}`;
    if (!groups.has(key)) groups.set(key, { ...a, epcs: [a.epc] });
    else {
      const g = groups.get(key);
      g.epcs.push(a.epc);
      if (!g.racer_status && a.racer_status) g.racer_status = a.racer_status;
      // Two chips, one racer: the later start wins, so a late start recorded
      // against either chip holds for the racer.
      if (a.late_start_at && (!g.late_start_at || a.late_start_at > g.late_start_at)) {
        g.late_start_at = a.late_start_at;
      }
    }
  }

  const results = [...groups.values()].map((a) => {
    const wave = a.wave_id ? waves.get(a.wave_id) : null;
    const base = {
      epc: a.epc, epcs: a.epcs.slice(), bib: a.bib, participant: a.participant, category: a.category,
      distance: a.distance || '', team: a.team || '', gender: a.gender || '',
      wave: wave ? wave.name : null, wave_started_at: wave ? wave.started_at : null,
      // The device-clock correction that goes with that gun, so a page showing
      // a running race clock counts from the same instant the scoring does.
      wave_gun_offset_ms: wave ? wave.gun_offset_ms || 0 : 0,
      // raw organizer override ('' when auto) so the web editor shows the true
      // stored value, not the computed DNS/DNF; ignored by the public views.
      racer_status: a.racer_status || '',
    };
    // Checkpoint split/pass times (elapsed from the wave gun), keyed by
    // checkpoint reader id. Only the first pass at each checkpoint after the gun.
    base.splits = {};
    if (wave && wave.started_at && checkpointReaders.length) {
      const cpStartMs = gunMs(wave);
      const cpReads = a.epcs.flatMap((epc) => cpReadsByEpc.get(epc) || []);
      for (const cp of checkpointReaders) {
        const first = cpReads
          .filter((x) => x.reader_id === cp.id && x.at >= cpStartMs)
          .reduce((min, x) => (min === null || x.at < min ? x.at : min), null);
        if (first !== null) base.splits[cp.id] = { elapsed_ms: first - cpStartMs, elapsed: formatElapsed(first - cpStartMs) };
      }
    }
    // Once the race is finished, a racer who never crossed is a non-finisher,
    // not still "on course": no started wave -> DNS, no finish read -> DNF.
    const raceFinished = contest.status === 'finished';
    // organizer-declared statuses override everything (Webscorer-style)
    // ... but in a lap race a DNF keeps the laps they did complete, times and
    // all: they quit on the one after. (RaceEngine on the tablet does the same.)
    const lapDnf = a.racer_status === 'DNF' && keepsDnfLaps(contest, targetFor(a.distance || ''));
    if (a.racer_status && !lapDnf) return { ...base, status: a.racer_status, laps: 0 };
    if (lapDnf && (!wave || !wave.started_at)) return { ...base, status: 'DNF', laps: 0 };
    if (!wave || !wave.started_at) return { ...base, status: raceFinished ? 'DNS' : 'not_started', laps: 0 };
    const startMs = gunMs(wave);
    const lateStartMs = Number(a.late_start_at) > 0 ? Number(a.late_start_at) : 0;
    // Operator taps are deliberate: exempt from the start-suppression window
    // and the lap-gap dedupe (each tap is one crossing) — mirrors the app.
    const valid = a.epcs
      .flatMap((epc) => readsByEpc.get(epc) || [])
      .sort((x, y) => x.at - y.at)
      // Nothing before the gun can be a crossing — a racer cannot cross the
      // line before they start. (Stale taps from a previous run, or a mis-tap
      // before the start, used to survive here and produce a NEGATIVE split.)
      // Manual taps still bypass the start-suppression window, but not the gun.
      //
      // A racer who started late carries their own threshold. Rolling over the
      // mat minutes after the gun is them setting off, and without this it
      // counted as their first lap — or, in a single-crossing race, as their
      // finish. Their elapsed is still measured from the gun, so the lateness
      // is their own loss, as it is in any mass start.
      // The late start suppresses a window after ITSELF, exactly as the gun
      // does: the racer is still clearing the mat, and the lap gap cannot help
      // because they have no crossing yet to be measured against.
      .filter((r) => r.at >= startMs
        && (r.manual || r.at >= Math.max(startMs, lateStartMs) + suppressMs));
    if (!valid.length && lapDnf) return { ...base, status: 'DNF', laps: 0, dnf_of: targetFor(a.distance || '') };
    if (!valid.length) return { ...base, status: raceFinished ? 'DNF' : 'on_course', laps: 0 };

    const target = targetFor(a.distance || '');
    const crossings = [];
    for (const r of valid) {
      // Their race ends at the target lap: once it is reached, later reads are
      // not laps. Without this a rider loitering near the mat picked up an
      // extra "lap" and their finish moved out to that crossing — and the
      // tablet disagreed, since RaceEngine has always capped at the target.
      if (target && crossings.length >= target) break;
      if (r.manual || !crossings.length || r.at - crossings[crossings.length - 1] >= lapGapMs) crossings.push(r.at);
      // Single-crossing race: the first valid crossing IS the finish.
      if (contest.record_laps === 0 && crossings.length) break;
    }
    const lastMs = crossings[crossings.length - 1];
    return {
      ...base,
      status: 'finished',
      laps: crossings.length,
      first_crossing_at: new Date(crossings[0]).toISOString(),
      last_crossing_at: new Date(lastMs).toISOString(),
      elapsed_ms: lastMs - startMs,
      elapsed: formatElapsed(lastMs - startMs),
      // elapsed of each counted crossing, for the per-lap view
      lap_splits: crossings.map((t) => formatElapsed(t - startMs)),
      lap_ms: crossings.map((t) => t - startMs),
      // kept only when the leader rule is on, stripped before returning.
      ...(leaderRule ? { _crossings: crossings.slice(), _startMs: startMs, _target: target } : {}),
      ...(lapDnf ? { _dnfOf: target } : {}),
    };
  });

  // Apply the leader cutoff once every racer's crossings are known. The cutoff
  // is the earliest wall-clock time any rider completes the target laps (first
  // overall finisher ends it for the whole field). Each racer then finishes on
  // the first crossing that reaches the target OR falls at/after the cutoff —
  // their current lap — and any crossing after that is ignored.
  if (leaderRule) {
    // Each distance is closed by its OWN leader. One cutoff for the whole race
    // let the winner of a 3-lap Sport field end a 4-lap Elite race a lap
    // early. RaceEngine.compute on the tablet keys it the same way.
    const distKey = (r) => String(r.distance || '').trim();
    const cutoffs = new Map();
    for (const r of results) {
      if (r.status === 'finished' && !r._dnfOf && r._target && r._crossings.length >= r._target) {
        const at = r._crossings[r._target - 1];
        const k = distKey(r);
        if (!cutoffs.has(k) || at < cutoffs.get(k)) cutoffs.set(k, at);
      }
    }
    for (const r of results) {
      const cutoff = cutoffs.get(distKey(r));
      if (cutoff === undefined) continue;
      {
        if (r.status !== 'finished' || !r._crossings) continue;
        let idx = -1;
        for (let i = 0; i < r._crossings.length; i++) {
          if ((r._target && i + 1 >= r._target) || r._crossings[i] >= cutoff) { idx = i; break; }
        }
        if (idx === -1) continue; // never reached target nor crossed after cutoff — leave as-is
        const kept = r._crossings.slice(0, idx + 1);
        const last = kept[kept.length - 1];
        r.laps = kept.length;
        r.last_crossing_at = new Date(last).toISOString();
        r.elapsed_ms = last - r._startMs;
        r.elapsed = formatElapsed(last - r._startMs);
        r.lap_splits = kept.map((t) => formatElapsed(t - r._startMs));
        r.lap_ms = kept.map((t) => t - r._startMs);
        // Finished on the crossing the leader's finish closed, short of the
        // full distance: how many laps short, for the "2/3 · -1 lap" mark.
        if (r._target && r.laps < r._target && last >= cutoff) {
          r.lap_target = r._target;
          r.laps_down = r._target - r.laps;
        }
      }
    }
    for (const r of results) { delete r._crossings; delete r._startMs; delete r._target; }
  }

  for (const r of results) {
    if (!r._dnfOf) continue;
    r.dnf_of = r._dnfOf; delete r._dnfOf;
    toDnf(r);
  }

  // Corrected results (a sheet uploaded on the website) replace what the chips
  // said for those racers — after every chip rule, before the ranking, so a
  // corrected racer is placed exactly like a timed one. Server-only: the
  // tablet never sees them, which is why RaceEngine has no counterpart.
  if (overrides) applyResultOverrides(contest, results, targetFor);

  // A finished league round lists the whole league: a rider on another round's
  // start list but not on this one is DNS here, so every round accounts for
  // every competitor of the season.
  if (contest.status === 'finished') {
    results.push(...leagueNoShows(contest, results).filter((r) => !category || r.category === category));
  }

  // Fastest time first (Webscorer default); more laps beats fewer for lap
  // races; DNS/DNF/DSQ and non-finishers sink to the bottom.
  // Running races are ranked on elapsed time ALONE: they are scored on one
  // crossing, so an extra "lap" there is a stray double read, and letting it
  // outrank a genuinely faster runner corrupts the result. Lap-based sports
  // (MTB XCO and friends) keep laps-first, where a lap really is a place.
  const timeOnly = isTimeOnlySport(contest.sport);
  const statusOrder = { finished: 0, on_course: 1, not_started: 2, DNF: 3, DSQ: 4, DNS: 5 };
  results.sort((x, y) => {
    const sx = statusOrder[x.status] ?? 9, sy = statusOrder[y.status] ?? 9;
    if (sx !== sy) return sx - sy;
    if (x.status === 'DNF') return y.laps - x.laps; // whoever got further
    if (x.status !== 'finished') return 0;
    return (timeOnly ? 0 : y.laps - x.laps) || x.elapsed_ms - y.elapsed_ms;
  });
  // overall rank + gap behind the leader + place within category
  //
  // A dead heat shares a place and the next one skips it: 1, 1, 3. Two riders
  // with the same laps and the same elapsed millisecond are not 2nd and 3rd —
  // which one printed first was decided by the order the rows came back, and
  // nothing about the race. The league standings have always shared the place
  // (see placeMap in league-scoring.js), so the same two riders were joint 2nd
  // in the standings and 2nd-and-3rd on the race page. This is that
  // disagreement settled, on the side that was arbitrary.
  //
  // Tied means what the sort above means by equal, so a time-only sport
  // compares the time alone: there a lap count carries no placing.
  const tiedWith = (a, b) => !!a && !!b
    && (timeOnly || a.laps === b.laps)
    && a.elapsed_ms === b.elapsed_ms;
  const categoryPlace = new Map();
  let leader = null;
  let finishers = 0, place = 0, prev = null;
  results.forEach((r) => {
    if (r.status !== 'finished') return;
    finishers += 1;
    place = tiedWith(prev, r) ? place : finishers;
    prev = r;
    r.rank = place;
    if (!leader) leader = r;
    // Ranked on time alone -> the gap is always a time gap; a lap count there
    // carries no placing, so "-1 lap" would be misleading.
    r.behind = r.rank === 1 ? '' : (!timeOnly && r.laps < leader.laps
      ? `-${leader.laps - r.laps} lap${leader.laps - r.laps > 1 ? 's' : ''}`
      : '+' + formatElapsed(r.elapsed_ms - leader.elapsed_ms));
    // Keyed by distance, GENDER and category — the same group the league
    // scores on (league-scoring.js groupKey), so one race cannot report a
    // category place that the standings then disagree with.
    //
    // Age bands repeat across fields — an XCO race with Elite and Sport has a
    // 43-45 in both, and a combined running + MTB event certainly does — so
    // keying on the category alone ranked a runner against a rider and handed
    // out one podium for two races. Gender is the same fault one level down:
    // where the category label is a plain age ("עד 44") and the gender lives
    // in its own column, the fastest woman was placed behind men she never
    // raced. Lists whose labels already name the gender ("גברים עד 44") are
    // unaffected, which is why this went unnoticed — and why the PDF, which
    // has always sectioned by gender, disagreed with this number.
    //
    // Through genderLabelG, so "Male", "גבר" and "גברים" are one group rather
    // than three, and anything unrecognised stays grouped as it is today.
    const key = `${r.distance || ''}\u0000${genderLabelG(r.gender)}\u0000${r.category || ''}`;
    const c = categoryPlace.get(key) || { seen: 0, place: 0, prev: null };
    c.seen += 1;
    c.place = tiedWith(c.prev, r) ? c.place : c.seen;
    c.prev = r;
    categoryPlace.set(key, c);
    r.category_rank = c.place;
  });

  return results;
}

/** Only a race over laps, in a sport placed by laps, has laps to keep: on a
 *  run every DNF is the same DNF, and so is their order in the league. */
const keepsDnfLaps = (contest, target) => target > 1 && contest.record_laps !== 0 && !isTimeOnlySport(contest.sport);

/** A row computed as a finish, turned into a DNF after those laps. `dnf_of` is
 *  the distance they were to do. */
function toDnf(r) {
  r.status = 'DNF';
  for (const k of ['elapsed', 'elapsed_ms', 'laps_down', 'lap_target']) delete r[k];
}

/**
 * Apply the race's corrected results (result_overrides) to computed rows.
 * A status (DNF/DNS/DSQ) replaces the row's; a time makes the racer finished
 * on it, at the full distance (the lap target, else the laps the chips saw),
 * keeping the chip laps that came before it as splits. Rows are marked
 * corrected, with the chip's own time kept as chip_elapsed for comparison.
 */
function applyResultOverrides(contest, results, targetFor) {
  const rows = db.prepare('SELECT bib, elapsed_ms, status, lap_ms, lap_est FROM result_overrides WHERE contest_id = ?').all(contest.id);
  const json = (s) => { try { const v = JSON.parse(s || 'null'); return Array.isArray(v) ? v : null; } catch { return null; } };
  if (!rows.length) return;
  const byBib = new Map(rows.map((o) => [String(o.bib).trim(), o]));
  for (const r of results) {
    const o = byBib.get(String(r.bib || '').trim());
    if (!o || r.league_no_show) continue;
    r.corrected = true;
    r.chip_elapsed = r.status === 'finished' ? r.elapsed : (r.status || '');
    if (o.status === 'DNF' && keepsDnfLaps(contest, targetFor(r.distance || ''))) {
      r.dnf_of = targetFor(r.distance || '');
      toDnf(r);
      continue;
    }
    if (o.status) {
      Object.assign(r, { status: o.status, laps: 0 });
      for (const k of ['elapsed', 'elapsed_ms', 'lap_splits', 'lap_ms', 'first_crossing_at', 'last_crossing_at', 'laps_down', 'lap_target', 'dnf_of']) delete r[k];
      continue;
    }
    const ms = Number(o.elapsed_ms);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    // Splits given with the correction are the racer's laps exactly (the last
    // one is the finish); without them the chip laps before the finish stay.
    const given = json(o.lap_ms);
    const lapMs = given && given.length && Math.abs(given[given.length - 1] - ms) < 1500
      ? [...given.slice(0, -1), ms]
      : [...(r.lap_ms || []).filter((x) => x < ms - 1000), ms];
    const target = given && given.length ? null : targetFor(r.distance || '');
    const est = json(o.lap_est);
    if (given && est && est.length) r.lap_estimated = est.filter((n) => Number.isInteger(n) && n >= 1 && n <= lapMs.length);
    const startMs = r.wave_started_at ? Date.parse(r.wave_started_at) + (r.wave_gun_offset_ms || 0) : null;
    Object.assign(r, {
      status: 'finished',
      laps: Math.max(target || 0, lapMs.length),
      elapsed_ms: ms,
      elapsed: formatElapsed(ms),
      lap_ms: lapMs,
      lap_splits: lapMs.map(formatElapsed),
    });
    if (startMs != null && Number.isFinite(startMs)) {
      r.first_crossing_at = new Date(startMs + lapMs[0]).toISOString();
      r.last_crossing_at = new Date(startMs + ms).toISOString();
    }
    delete r.laps_down; delete r.lap_target; delete r.dnf_of;
  }
}

/**
 * League riders missing from this race's start list, as DNS rows. They come
 * from the start lists of the other races in the same league(s), by bib, the
 * latest race's details winning. Nothing is stored: removing a rider from the
 * season's lists removes them here too. Rows carry league_no_show so the
 * results editor can tell they have no start-list entry of their own here.
 */
function leagueNoShows(contest, results) {
  const leagueIds = db.prepare('SELECT league_id FROM league_races WHERE contest_id = ?')
    .all(contest.id).map((r) => r.league_id);
  if (!leagueIds.length) return [];
  const here = new Set(results.map((r) => String(r.bib || '').trim()).filter(Boolean));
  const rows = db.prepare(
    `SELECT a.* FROM tag_assignments a JOIN contests c ON c.id = a.contest_id
      WHERE a.contest_id != ? AND TRIM(a.bib) != ''
        AND a.contest_id IN (SELECT contest_id FROM league_races
                              WHERE league_id IN (${leagueIds.map(() => '?').join(',')}))
      ORDER BY c.start_at, a.contest_id`
  ).all(contest.id, ...leagueIds);
  const byBib = new Map();
  for (const a of rows) byBib.set(a.bib.trim(), a); // latest race wins
  return [...byBib.entries()].filter(([bib]) => !here.has(bib)).map(([bib, a]) => ({
    epc: a.epc, epcs: [a.epc], bib, participant: a.participant, category: a.category,
    distance: a.distance || '', team: a.team || '', gender: a.gender || '',
    wave: null, wave_started_at: null, wave_gun_offset_ms: 0,
    racer_status: 'DNS', splits: {}, status: 'DNS', laps: 0, league_no_show: true,
  }));
}

function formatElapsed(ms) {
  const tenths = Math.round(ms / 100);
  const h = Math.floor(tenths / 36000);
  const m = Math.floor((tenths % 36000) / 600);
  const s = Math.floor((tenths % 600) / 10);
  const t = tenths % 10;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m)) + `:${String(s).padStart(2, '0')}.${t}`;
}

/**
 * Gender, as start lists actually spell it.
 *
 * The scoring group is distance + gender + category, so a value this does not
 * recognise reads as blank and the men and women of a category are ranked
 * against each other. The league's own result files say "גברים" and "נשים" —
 * the plural, the way a category heading reads — and that spelling was in none
 * of the four separate lists this codebase used to keep, one per file. Nothing
 * showed it: races whose category labels already name the gender ("גברים עד
 * 44") scored correctly anyway, and the fault only surfaces on a start list
 * whose categories are plain ages.
 *
 * One list now, exported, so a spelling added here is understood everywhere.
 * public/app.js keeps its own copy (it is served to the browser and cannot
 * require this); it carries a comment pointing back here.
 */
const MALE_WORDS = ['m', 'male', 'man', 'men', 'boy', 'ז', 'זכר', 'גבר', 'גברים', 'בן', 'בנים'];
const FEMALE_WORDS = ['f', 'female', 'woman', 'women', 'girl', 'נ', 'נקבה', 'אישה', 'אשה', 'נשים', 'בת', 'בנות'];

const normGenderWord = (g) => String(g ?? '').trim().toLowerCase();
const isFemaleG = (g) => FEMALE_WORDS.includes(normGenderWord(g));
const isMaleG = (g) => MALE_WORDS.includes(normGenderWord(g));
const genderLabelG = (g) => (isMaleG(g) ? 'Male' : isFemaleG(g) ? 'Female' : '');

module.exports = {
  computeRaceResults, formatElapsed, isFemaleG, isMaleG, genderLabelG, isTimeOnlySport, isXcoSport,
  MALE_WORDS, FEMALE_WORDS,
};
