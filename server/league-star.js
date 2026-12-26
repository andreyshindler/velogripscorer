'use strict';

// The league's outstanding rider (רוכב מצטיין). The rulebook does not compute
// one: "a rider in first place of any age category, who took part in no fewer
// than 6 races, and with no disciplinary offence". So this lists who qualifies,
// and the organizer picks one of them once the season is over.

/** A race counts as ridden once a lap was completed: finished, or a DNF with
 *  laps. Stopping before the first lap is as if they never rode (rule 10). */
const tookPart = (r) => r.status === 'finished' || (r.status === 'DNF' && (r.laps || 0) > 0);

const bibOf = (r) => String(r.bib || '').trim();

/**
 * races, individual: as the standings have them. star: { bib, barred: [bib] }.
 * Returns { done, total, over, winner, candidates }: a candidate per category,
 * its leader, `ok` while they have ridden every race so far.
 */
function leagueStar(races, individual, star) {
  const barred = new Set(star.barred || []);
  const held = races
    .filter((r) => r.contest.status === 'finished' && !r.contest.hidden)
    .map((r) => new Set(r.results.filter(tookPart).map(bibOf)))
    .filter((bibs) => bibs.size);
  // A race marked finished that nobody rode was called off: nobody can be
  // asked to have ridden it. One still hidden is waited for.
  const off = races.filter((r) => r.contest.status === 'finished' && !r.contest.hidden && !r.results.some(tookPart)).length;
  const total = races.length - off;
  const over = held.length > 0 && races.every((r) => r.contest.status === 'finished' && !r.contest.private);
  const candidates = individual.filter((g) => g.rows.length && g.rows[0].total > 0).map((g) => {
    const r = g.rows[0], rode = held.filter((bibs) => bibs.has(r.bib)).length;
    return {
      bib: r.bib, name: r.name, team: r.team, distance: g.distance, gender: g.gender, category: g.category,
      total: r.total, wins: Object.values(r.per_place).filter((p) => p === 1).length,
      rode, ok: rode === held.length, barred: barred.has(r.bib),
    };
  });
  // Those who qualify first, the strongest season on top.
  candidates.sort((a, b) => (b.ok && !b.barred) - (a.ok && !a.barred) || b.wins - a.wins || b.total - a.total);
  // A pick stands only while it still qualifies: a corrected result, or a race
  // added to the season, can undo it.
  const winner = over && star.bib ? candidates.find((c) => c.bib === star.bib && c.ok && !c.barred) || null : null;
  return { done: held.length, total, over, winner, candidates };
}

module.exports = { leagueStar, tookPart };
