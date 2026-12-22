'use strict';

// League scoring: pure functions (no DB, no Express) turning per-race results
// into per-race points and season standings. The rules mirror the Hapoel
// workplace-league rulebook but every number is configurable per league via
// the settings JSON stored on the leagues row.

const { genderLabelG } = require('./race-results');

const DEFAULT_SETTINGS = {
  // Individual: points by place within a distance+gender+category group;
  // finishers past the end of the array get individual_other_points.
  individual_points: [20, 18, 16, 14, 12, 10, 8, 6, 4, 2],
  individual_other_points: 1,
  individual_best_n: 5, // best race scores counted per rider over the season

  // Team: every finisher earns team_points; a team's race score sums its best
  // team_top_runners values.
  team_scoring_mode: 'category', // 'category' (place within group) | 'overall'
  team_points: [10, 8, 6, 4, 2], // used when team_scoring_mode === 'category'
  team_overall_start: 100,       // used when team_scoring_mode === 'overall': 1st
  team_other_points: 1,          // = start, 2nd = start-1 … floored at this value
  team_top_runners: 5,
  team_best_n: 6, // best race scores counted per team over the season

  // A rider who started and did not finish (DNF) is placed after every
  // finisher of their group and scores individual points by that place, but
  // gives the team nothing. Off: only finishers score. DNS/DSQ never score.
  dnf_scores: false,
};

/** Merge stored settings over the defaults and validate. Throws on garbage. */
function normalizeSettings(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = raw.trim() ? JSON.parse(raw) : {}; } catch { throw new Error('settings is not valid JSON'); }
  }
  if (parsed == null) parsed = {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings must be an object');

  const s = { ...DEFAULT_SETTINGS, ...parsed };
  for (const key of ['individual_points', 'team_points']) {
    if (!Array.isArray(s[key]) || !s[key].length ||
        s[key].some((n) => typeof n !== 'number' || !Number.isFinite(n) || n < 0)) {
      throw new Error(`${key} must be a non-empty array of non-negative numbers`);
    }
    s[key] = s[key].map(Number);
  }
  for (const key of ['individual_other_points', 'team_other_points']) {
    if (typeof s[key] !== 'number' || !Number.isFinite(s[key]) || s[key] < 0) {
      throw new Error(`${key} must be a non-negative number`);
    }
  }
  for (const key of ['individual_best_n', 'team_top_runners', 'team_best_n', 'team_overall_start']) {
    if (!Number.isInteger(s[key]) || s[key] < 1) throw new Error(`${key} must be an integer >= 1`);
  }
  if (!['category', 'overall'].includes(s.team_scoring_mode)) {
    throw new Error('team_scoring_mode must be "category" or "overall"');
  }
  if (typeof s.dnf_scores !== 'boolean') throw new Error('dnf_scores must be true or false');
  // keep only known keys so stale/unknown fields never persist
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, s[k]]));
}

/**
 * Age categories are read by their number: "עד 42", "43-45", "46-50". Sorting
 * the labels as text put "עד 42" last, because Hebrew letters sort after
 * digits — the youngest group at the bottom of the standings, under 50-60.
 * The first number in the label is what orders them, whatever words surround
 * it, so "up to 42" and "מעל 60" both land where a reader expects.
 *
 * A category with no number at all (Elite, נוער) goes after the numbered ones
 * rather than interleaving by spelling. Equal numbers ("46-47" and "46-50")
 * fall back to the label.
 *
 * public/app.js sorts its own category sections and carries the same rule.
 */
function categoryNumber(label) {
  const m = String(label || '').match(/\d+/);
  return m ? Number(m[0]) : Number.POSITIVE_INFINITY;
}
function compareCategories(a, b) {
  return categoryNumber(a) - categoryNumber(b)
    || String(a || '').localeCompare(String(b || ''), undefined, { numeric: true });
}

/** Scoring group: riders place within their distance + gender + category. */
function groupKey(r) {
  return `${(r.distance || '').trim()}|${genderLabelG(r.gender)}|${(r.category || '').trim()}`;
}

/**
 * Score one race. `results` is the computeRaceResults array; finishers score,
 * and with dnf_scores so do DNFs (after the finishers, individual points
 * only). Returns rider points and team race scores.
 */
function scoreRace(results, settings) {
  const finished = results.filter((r) => r.status === 'finished');
  // DNFs who really started. A league no-show is a DNS row of its own. And a
  // racer the finished race simply never saw (no crossing at all) comes out of
  // computeRaceResults as DNF too, though nothing says they set off: they
  // score only once the organizer calls it a DNF (the status, or a corrected
  // result), or when they did cross at least once.
  const startedDnf = (r) => r.racer_status === 'DNF' || r.corrected || (r.laps || 0) > 0;
  const dnfs = settings.dnf_scores
    ? results.filter((r) => r.status === 'DNF' && !r.league_no_show && startedDnf(r))
    : [];

  // Group finishers, order by laps desc / elapsed asc (resultsCsv's byTime),
  // and assign competition-ranking places: ties share a place, next skips.
  const groups = new Map();
  for (const r of finished) {
    const k = groupKey(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }

  const pointsFor = (place, table, other) => (place <= table.length ? table[place - 1] : other);
  const byTime = (a, b) => (b.laps - a.laps) || (a.elapsed_ms - b.elapsed_ms);

  // Assign competition-ranking places (ties share, next skips) over an ordered
  // list; returns a Map from row -> place.
  const placeMap = (arr) => {
    const sorted = arr.slice().sort(byTime);
    const m = new Map();
    let place = 0;
    sorted.forEach((r, i) => {
      const prev = sorted[i - 1];
      if (!prev || prev.laps !== r.laps || prev.elapsed_ms !== r.elapsed_ms) place = i + 1;
      m.set(r, place);
    });
    return m;
  };

  // Team "overall" mode ranks every finisher together and awards
  // team_overall_start, start-1, … floored at team_other_points.
  const overall = settings.team_scoring_mode === 'overall';
  const overallPlace = overall ? placeMap(finished) : null;
  const overallTeamPoints = (r) =>
    Math.max(settings.team_other_points, settings.team_overall_start - (overallPlace.get(r) - 1));

  const riders = [];
  for (const arr of groups.values()) {
    arr.sort(byTime);
    let place = 0;
    arr.forEach((r, i) => {
      const prev = arr[i - 1];
      if (!prev || prev.laps !== r.laps || prev.elapsed_ms !== r.elapsed_ms) place = i + 1;
      riders.push({
        bib: String(r.bib || '').trim(),
        participant: r.participant,
        team: String(r.team || '').trim(),
        distance: (r.distance || '').trim(),
        gender: r.gender || '',
        category: (r.category || '').trim(),
        place,
        // place among every finisher (team "overall" mode only) and the time,
        // so a team-points sheet can show where each value came from
        overall_place: overall ? overallPlace.get(r) : null,
        laps: r.laps,
        elapsed: r.elapsed || '',
        elapsed_ms: r.elapsed_ms,
        points: pointsFor(place, settings.individual_points, settings.individual_other_points),
        team_points: overall ? overallTeamPoints(r) : pointsFor(place, settings.team_points, settings.team_other_points),
      });
    });
  }

  // DNFs go after the finishers of their group, one place each: whoever got
  // further (more laps) first, then by bib. Individual points by that place;
  // no team points, and they are not team members (see below).
  const dnfGroups = new Map();
  for (const r of dnfs) {
    const k = groupKey(r);
    if (!dnfGroups.has(k)) dnfGroups.set(k, []);
    dnfGroups.get(k).push(r);
  }
  for (const [k, arr] of dnfGroups) {
    arr.sort((a, b) => ((b.laps || 0) - (a.laps || 0))
      || String(a.bib || '').localeCompare(String(b.bib || ''), undefined, { numeric: true }));
    const after = (groups.get(k) || []).length;
    arr.forEach((r, i) => {
      const place = after + i + 1;
      riders.push({
        bib: String(r.bib || '').trim(),
        participant: r.participant,
        team: String(r.team || '').trim(),
        distance: (r.distance || '').trim(),
        gender: r.gender || '',
        category: (r.category || '').trim(),
        place,
        overall_place: null,
        laps: r.laps || 0,
        elapsed: '',
        elapsed_ms: null,
        status: 'DNF',
        points: pointsFor(place, settings.individual_points, settings.individual_other_points),
        team_points: 0,
      });
    });
  }

  // Team race score: sum of the team's best team_top_runners values.
  const byTeam = new Map();
  for (const r of riders) {
    if (!r.team || r.status === 'DNF') continue;
    if (!byTeam.has(r.team)) byTeam.set(r.team, []);
    byTeam.get(r.team).push(r);
  }
  const teams = [...byTeam.entries()].map(([team, members]) => {
    const ranked = members.slice().sort((a, b) => b.team_points - a.team_points);
    const counted = ranked.slice(0, settings.team_top_runners);
    return {
      team,
      points: counted.reduce((sum, m) => sum + m.team_points, 0),
      counted: counted.map((m) => ({ bib: m.bib, team_points: m.team_points })),
      // every member, best first: the first counted.length of them are the
      // ones the score is made of
      members: ranked,
    };
  });

  // Teams best first, every one with a place of its own: equal scores go to
  // the team with more of the top values (more 10s, then more 8s, …), and if
  // even that is identical, to the team whose fastest counted runner was
  // faster. Two teams sharing 4th left the league without an answer.
  const fastest = (t) => Math.min(...t.members.slice(0, t.counted.length)
    .map((m) => (Number.isFinite(m.elapsed_ms) ? m.elapsed_ms : Infinity)));
  teams.sort((a, b) => (b.points - a.points)
    || compareContributions(a.counted.map((m) => m.team_points), b.counted.map((m) => m.team_points))
    || (fastest(a) - fastest(b) || 0)
    || a.team.localeCompare(b.team));
  teams.forEach((t, i) => { t.rank = i + 1; });

  return { riders, teams };
}

/** Team tie-break on the points that made up the score: whoever has more of
 *  the highest value wins (more 10s), then of the next (8s), and so on —
 *  i.e. compare the values best first. Negative when `a` ranks higher. */
function compareContributions(a, b) {
  const xa = a.slice().sort((x, y) => y - x), xb = b.slice().sort((x, y) => y - x);
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const d = (xb[i] || 0) - (xa[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Sum the best n of a {contestId: points} map; returns {total, counted_ids}. */
function bestN(perRace, n) {
  const entries = Object.entries(perRace).sort((a, b) => b[1] - a[1]);
  const counted = entries.slice(0, n);
  return {
    total: counted.reduce((sum, [, pts]) => sum + pts, 0),
    counted_ids: counted.map(([cid]) => Number(cid)),
  };
}

// ---- tie-breaks (applied only when two rows have the same total) ----

/** The scores that made up the total, best first. */
function countbackScores(row) {
  return (row.counted_ids || [])
    .map((id) => row.per_race[id] || 0)
    .sort((x, y) => y - x);
}

/** Countback: the better single result wins, then the next, and so on. A rider
 *  who won a round outranks one who never did, on the same points. */
function compareCountback(a, b) {
  const xa = countbackScores(a), xb = countbackScores(b);
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const d = (xb[i] || 0) - (xa[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Still level: the most recent round decides. Walking back from the latest
 *  race, the first one that separates them wins it — on points, and on equal
 *  points (past the end of the points table everyone gets the same 1) by the
 *  place there, so whoever finished ahead stays ahead, as on the organizer's
 *  sheets. Having raced at all beats having sat it out. */
function compareRecency(a, b, orderedRaceIds) {
  for (let i = orderedRaceIds.length - 1; i >= 0; i--) {
    const id = orderedRaceIds[i];
    const pa = a.per_race[id], pb = b.per_race[id];
    const ranA = pa !== undefined, ranB = pb !== undefined;
    if (ranA && ranB) {
      if (pb !== pa) return pb - pa;
      const la = (a.per_place || {})[id], lb = (b.per_place || {})[id];
      if (la != null && lb != null && la !== lb) return la - lb;
    } else if (ranA !== ranB) return ranA ? -1 : 1;
  }
  return 0;
}

/**
 * Season standings. `races` = [{contest: {id,...}, round, results}] ordered by
 * round. Rider identity across races = trimmed bib (fixed for the season per
 * the rulebook); display fields come from the rider's latest appearance.
 */
function computeLeagueStandings(races, settings) {
  const riderMap = new Map(); // bib -> {bib, name, team, distance, gender, category, per_race}
  const teamMap = new Map();  // team -> {team, per_race}

  for (const race of races) {
    const { riders, teams } = scoreRace(race.results, settings);
    for (const r of riders) {
      if (!r.bib) continue; // no bib -> cannot be tracked across the season
      if (!riderMap.has(r.bib)) riderMap.set(r.bib, { bib: r.bib, per_race: {}, per_place: {} });
      const row = riderMap.get(r.bib);
      row.per_race[race.contest.id] = r.points;
      row.per_place[race.contest.id] = r.place; // for the tie-break (compareRecency)
      // latest appearance wins for display + grouping (races arrive in round order)
      row.name = r.participant;
      row.team = r.team;
      row.distance = r.distance;
      row.gender = r.gender;
      row.category = r.category;
    }
    for (const t of teams) {
      if (!teamMap.has(t.team)) teamMap.set(t.team, { team: t.team, per_race: {}, contributions: {} });
      teamMap.get(t.team).per_race[race.contest.id] = t.points;
      // the runners' points behind that score, for the season tie-break
      teamMap.get(t.team).contributions[race.contest.id] = t.counted.map((m) => m.team_points);
    }
  }

  // Individual standings grouped by the rider's (latest) scoring group.
  const groups = new Map();
  for (const row of riderMap.values()) {
    const { total, counted_ids } = bestN(row.per_race, settings.individual_best_n);
    const out = { bib: row.bib, name: row.name, team: row.team, per_race: row.per_race, per_place: row.per_place, counted_ids, total };
    const key = `${row.distance}|${genderLabelG(row.gender)}|${row.category}`;
    if (!groups.has(key)) {
      groups.set(key, { distance: row.distance, gender: genderLabelG(row.gender), category: row.category, rows: [] });
    }
    groups.get(key).rows.push(out);
  }
  // Equal totals are common in a points league, so they need a rule — sorting
  // on total alone left ties in map-insertion order, i.e. whoever happened to
  // appear first in the earliest race's results. Same rule for riders and teams.
  const orderedRaceIds = races.map((r) => r.contest.id);
  const byStandings = (idKey) => (a, b) =>
    b.total - a.total
    || compareCountback(a, b)
    || compareRecency(a, b, orderedRaceIds)
    || String(a[idKey] ?? '').localeCompare(String(b[idKey] ?? ''), undefined, { numeric: true });

  const individual = [...groups.values()];
  for (const g of individual) g.rows.sort(byStandings('bib'));
  individual.sort((a, b) =>
    a.distance.localeCompare(b.distance, undefined, { numeric: true })
    || a.gender.localeCompare(b.gender)
    || compareCategories(a.category, b.category));

  const teams = [...teamMap.values()].map((row) => {
    const { total, counted_ids } = bestN(row.per_race, settings.team_best_n);
    // Every runner's points in the races that count toward the total.
    const contributions = counted_ids.flatMap((id) => row.contributions[id] || []);
    return { team: row.team, per_race: row.per_race, counted_ids, total, contributions };
  });
  // Teams on equal totals: the same rule as within a race — more 10s across
  // the counted races, then more 8s, … — before the per-race countback.
  teams.sort((a, b) => (b.total - a.total)
    || compareContributions(a.contributions, b.contributions)
    || byStandings('team')(a, b));

  return { individual, teams };
}

// Descending points ramp, e.g. rampDown(26, 2, 2) -> [26,24,…,4,2].
function rampDown(start, step, min = 0) {
  const out = [];
  for (let v = start; v >= min; v -= step) out.push(v);
  return out;
}

// Scoring presets a league can be seeded with at creation time.
const PRESETS = {
  // The organizer's sheets score a DNF after the finishers.
  running: { ...DEFAULT_SETTINGS, dnf_scores: true },
  mtb: {
    ...DEFAULT_SETTINGS,
    // Individual: per-category place, 26,24,22,…,2 (place 14+ -> 0), best 5 of 6.
    individual_points: rampDown(26, 2, 2),
    individual_other_points: 0,
    individual_best_n: 5,
    // Team: overall placement 100,99,…,1 (floor 1), sum of best 3, best 5 of 6.
    team_scoring_mode: 'overall',
    team_overall_start: 100,
    team_other_points: 1,
    team_top_runners: 3,
    team_best_n: 5,
  },
};

/** Return a fresh copy of a named preset's settings. Throws on unknown name. */
function presetSettings(name) {
  const p = PRESETS[name];
  if (!p) throw new Error(`unknown preset: ${name}`);
  return { ...p };
}

module.exports = {
  DEFAULT_SETTINGS, PRESETS, presetSettings, rampDown,
  normalizeSettings, groupKey, scoreRace, computeLeagueStandings,
  compareCategories, compareContributions,
};
