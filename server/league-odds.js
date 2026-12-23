'use strict';

// "My number" analysis: a rider's chances at the podium of their league group,
// and how each race moved them in it. Built on the same standings the league
// page shows (computeLeagueStandings), so the numbers agree with it.
//
// Two kinds of answer, kept apart on purpose:
//  - certain: podium clinched / out of reach. Worked out from the most anyone
//    could still score (first place in every race left), so it is never wrong.
//  - estimated: "finish Nth in every race left and you end up Mth". That needs
//    a guess about everyone else; the guess is that each rider keeps scoring
//    their season average per race (a missed race counts as 0).

const { computeLeagueStandings } = require('./league-scoring');

const PODIUM = 3;

function pointsFor(place, settings) {
  const table = settings.individual_points;
  return place <= table.length ? table[place - 1] : settings.individual_other_points;
}

// Season total from a list of race scores: the best n count.
function bestOf(values, n) {
  return [...values].sort((a, b) => b - a).slice(0, n).reduce((s, v) => s + v, 0);
}

// Place among `others` for a total: everyone on more is ahead, and so is
// everyone level (a tie may go either way, so the answer never flatters).
function rankAmong(total, others) {
  return 1 + others.filter((x) => x >= total - 1e-9).length;
}

function groupOfBib(individual, bib) {
  return individual.find((g) => g.rows.some((row) => row.bib === bib)) || null;
}

/**
 * Podium chances for `bib` in their group.
 * races: leagueSeason races (round order); individual: its standings.
 */
function podiumOdds({ races, individual, settings, bib }) {
  const group = groupOfBib(individual, bib);
  const rows = group ? group.rows : [];
  const idx = rows.findIndex((r) => r.bib === bib);
  const me = idx >= 0 ? rows[idx] : { bib, per_race: {}, total: 0 };
  const others = rows.filter((r) => r.bib !== bib);

  // A race still to come, or one this viewer can't see yet: its points are
  // not known, so it counts as a race left.
  const done = races.filter((r) => r.contest.status === 'finished' && !r.contest.hidden);
  const remaining = races.length - done.length;
  const n = settings.individual_best_n;
  const top = pointsFor(1, settings);
  const vals = (row) => Object.values(row.per_race || {});
  const out = {
    podium: PODIUM, remaining, best_n: n, max_per_race: top,
    place: idx >= 0 ? idx + 1 : null, of: rows.length, total: me.total,
  };

  // The rider on either side of the podium line, to say how far it is.
  if (out.place && out.place <= PODIUM) {
    const next = rows[PODIUM];
    if (next) out.lead_over = { place: PODIUM + 1, name: next.name, total: next.total, gap: me.total - next.total };
  } else if (rows[PODIUM - 1]) {
    const third = rows[PODIUM - 1];
    out.gap_to = { place: PODIUM, name: third.name, total: third.total, gap: third.total - me.total };
  }

  if (!remaining) { out.verdict = out.place && out.place <= PODIUM ? 'final_podium' : 'final'; return out; }

  // Certain: the most each rider can still reach.
  const maxOf = (row) => bestOf([...vals(row), ...Array(remaining).fill(top)], n);
  const myMax = maxOf(me);
  out.my_max = myMax;
  const outOfReach = others.filter((r) => r.total > myMax).length >= PODIUM;
  // Clinched: fewer than three others can still reach my points — counting
  // someone with no points yet, who could win every race left.
  const newcomerMax = bestOf(Array(remaining).fill(top), n);
  const canCatch = others.filter((r) => maxOf(r) >= me.total).length;
  const clinched = me.total > 0 && newcomerMax < me.total && canCatch < PODIUM;
  out.verdict = clinched ? 'clinched' : outOfReach ? 'out' : 'open';

  // Estimated: everyone else keeps their season average per race.
  const avg = (row) => (done.length ? vals(row).reduce((s, v) => s + v, 0) / done.length : 0);
  const projected = others.map((r) => bestOf([...vals(r), ...Array(remaining).fill(avg(r))], n));
  const scenario = (place) => {
    const pts = pointsFor(place, settings);
    const total = bestOf([...vals(me), ...Array(remaining).fill(pts)], n);
    return { place, points: pts, total, league_place: rankAmong(total, projected) };
  };
  const lastPlace = settings.individual_points.length + 1; // past the table: "other" points
  out.scenarios = [];
  for (let p = 1; p <= Math.min(5, lastPlace); p++) out.scenarios.push(scenario(p));
  // The lowest place, the same in every race left, that still ends on the podium.
  let need = null;
  for (let p = 1; p <= lastPlace; p++) if (scenario(p).league_place <= PODIUM) need = p;
  out.need_place = out.verdict === 'out' ? null : need;
  // Past the points table every finisher scores the same: just finishing does.
  out.need_finish = out.need_place === lastPlace;
  return out;
}

/**
 * How each finished race moved `bib` in their group: place and points after
 * it against before it, the riders either side, and — when a better finish
 * that day would have lifted them (onto the podium, or one place up) — which.
 * Returns { [contest_id]: {...} } for races the rider took part in.
 */
function racesMovement({ races, settings, bib }) {
  const out = {};
  let before = null;
  for (let i = 0; i < races.length; i++) {
    const race = races[i];
    if (race.contest.status !== 'finished' || race.contest.hidden) continue;
    const { individual } = computeLeagueStandings(races.slice(0, i + 1), settings);
    const group = groupOfBib(individual, bib);
    const rows = group ? group.rows : [];
    const idx = rows.findIndex((r) => r.bib === bib);
    const now = idx >= 0 ? { place: idx + 1, of: rows.length, total: rows[idx].total } : null;
    const raced = idx >= 0 && rows[idx].per_race[race.contest.id] !== undefined;
    if (raced) {
      const me = rows[idx];
      const row = {
        place: now.place, of: now.of, total: now.total,
        points: me.per_race[race.contest.id],
        prev_place: before ? before.place : null, prev_total: before ? before.total : 0,
        ahead: rows[idx - 1] ? { name: rows[idx - 1].name, total: rows[idx - 1].total } : null,
        behind: rows[idx + 1] ? { name: rows[idx + 1].name, total: rows[idx + 1].total } : null,
      };
      // Would a better finish that day have lifted them?
      const target = now.place > PODIUM ? PODIUM : now.place - 1;
      const dayPlace = (me.per_place || {})[race.contest.id];
      if (target >= 1 && dayPlace > 1) {
        const rest = rows.filter((r) => r.bib !== bib).map((r) => r.total);
        for (let p = dayPlace - 1; p >= 1; p--) {
          const per = { ...me.per_race, [race.contest.id]: pointsFor(p, settings) };
          const total = bestOf(Object.values(per), settings.individual_best_n);
          if (rankAmong(total, rest) <= target) {
            row.better = { race_place: p, points: pointsFor(p, settings), league_place: target, podium: target === PODIUM && now.place > PODIUM };
            break;
          }
        }
      }
      out[race.contest.id] = row;
    }
    before = now;
  }
  return out;
}

module.exports = { podiumOdds, racesMovement, pointsFor, bestOf, PODIUM };

/**
 * Where `bib` stood in their group just before race `contestId` and just after
 * it, and who went past them in it — for "you were overtaken" when they did not
 * race that day (or did, and dropped). Null unless they dropped.
 */
function leagueShift({ races, settings, bib, contestId }) {
  const i = races.findIndex((r) => r.contest.id === contestId);
  if (i < 1) return null;
  const standing = (upTo) => {
    const { individual } = computeLeagueStandings(races.slice(0, upTo), settings);
    const g = groupOfBib(individual, bib);
    return g ? g.rows : [];
  };
  const before = standing(i), after = standing(i + 1);
  const bi = before.findIndex((r) => r.bib === bib), ai = after.findIndex((r) => r.bib === bib);
  if (bi < 0 || ai < 0 || ai <= bi) return null;
  const aheadBefore = new Set(before.slice(0, bi).map((r) => r.bib));
  const passers = after.slice(0, ai).filter((r) => !aheadBefore.has(r.bib)).map((r) => ({ name: r.name, total: r.total }));
  return { from: bi + 1, to: ai + 1, of: after.length, total: after[ai].total, passers };
}

module.exports.leagueShift = leagueShift;
