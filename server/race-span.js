'use strict';

// When a race timed here really ran: each wave's gun as the server reckons it
// (the start pressed on the tablet, corrected by the tablet's clock offset,
// the same instant every elapsed time is measured from), and when the last
// finisher crossed the line (gun + their time, as the results show it). Shown
// on the race's cards ("⏱️ זינוק 07:10:40 · סיום 08:31:47") and in its info
// panel, per wave.
//
// Not for external results (nothing was timed here) and not before the gun.
// The finish only once the race is over: finished, or its timing ended.
//
// Results take a full computation, too much for every race of a list on every
// load, so each race's span is kept until something that could move it
// changes: a read, a correction, a wave start, the race's status.

const { db } = require('./db');
const { computeRaceResults } = require('./race-results');
const { isExternal } = require('./external-results');

const cache = new Map(); // contest id -> { sig, span }

function signature(contest) {
  // Counts and sums, so an edited crossing time, a changed status or a new
  // sheet moves it as surely as an added row does.
  const r = db.prepare(`SELECT
      (SELECT COUNT(*) || ':' || IFNULL(MAX(id), 0) || ':' || IFNULL(SUM(julianday(read_at)), 0) FROM tag_reads WHERE contest_id = ?) AS reads,
      (SELECT COUNT(*) || ':' || IFNULL(SUM(elapsed_ms), 0) || ':' || IFNULL(GROUP_CONCAT(status, ''), '') || ':' || IFNULL(MAX(created_at), '') FROM result_overrides WHERE contest_id = ?) AS fixes,
      (SELECT GROUP_CONCAT(IFNULL(started_at, '') || '@' || IFNULL(gun_offset_ms, 0), ',') FROM waves WHERE contest_id = ?) AS guns,
      (SELECT COUNT(*) || ':' || IFNULL(GROUP_CONCAT(racer_status || distance || IFNULL(wave_id, '') || IFNULL(late_start_at, ''), ''), '') FROM tag_assignments WHERE contest_id = ?) AS racers`)
    .get(contest.id, contest.id, contest.id, contest.id);
  return [contest.status, contest.timing_ended_at || '', contest.lap_targets || '', contest.race_laps || '', r.reads, r.fixes, r.guns, r.racers].join('|');
}

function compute(contest) {
  if (isExternal(contest.id)) return null;
  const results = computeRaceResults(contest);
  const byWave = new Map();
  for (const r of results) {
    if (!r.wave_started_at || r.league_no_show) continue;
    const at = Date.parse(r.wave_started_at) + (r.wave_gun_offset_ms || 0);
    if (!Number.isFinite(at)) continue;
    if (!byWave.has(r.wave)) byWave.set(r.wave, { wave: r.wave, at, distances: new Set(), all: new Set() });
    // A wave is named by the distances its finishers ran: one racer entered in
    // the wrong wave who never finished (a 5K DNF left in the 10K wave) would
    // otherwise label it "10K, 5K". With no finisher yet, everyone in it counts.
    if (r.distance) {
      byWave.get(r.wave).all.add(r.distance);
      if (r.status === 'finished') byWave.get(r.wave).distances.add(r.distance);
    }
  }
  if (!byWave.size) return null; // no gun yet
  const guns = [...byWave.values()].sort((a, b) => a.at - b.at)
    .map((g) => ({ wave: g.wave, at: new Date(g.at).toISOString(), distances: [...(g.distances.size ? g.distances : g.all)].sort() }));
  const over = contest.status === 'finished' || !!contest.timing_ended_at;
  let last = null;
  if (over) {
    for (const r of results) {
      if (r.status !== 'finished' || !r.wave_started_at || !Number.isFinite(r.elapsed_ms)) continue;
      const t = Date.parse(r.wave_started_at) + (r.wave_gun_offset_ms || 0) + r.elapsed_ms;
      if (Number.isFinite(t) && (last == null || t > last)) last = t;
    }
  }
  return { guns, first_gun_at: guns[0].at, last_finish_at: last == null ? null : new Date(last).toISOString() };
}

/** {guns: [{wave, at, distances}], first_gun_at, last_finish_at} or null. */
function raceSpan(contest) {
  if (!contest || contest.kind !== 'race') return null;
  const sig = signature(contest);
  const hit = cache.get(contest.id);
  if (hit && hit.sig === sig) return hit.span;
  const span = compute(contest);
  cache.set(contest.id, { sig, span });
  return span;
}

module.exports = { raceSpan };
