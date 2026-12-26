'use strict';

// The league's outstanding rider (רוכב מצטיין). The rulebook does not compute
// one, it says who may be: "a rider in first place of any age category, who
// took part in no fewer than 6 races, and with no disciplinary offence". As the
// league's owner reads it (26.12.2026), first in every one of the races. So
// this lists who qualifies, and the organizer picks one of them once the season
// is over.

/** A race counts as ridden once a lap was completed: finished, or a DNF with
 *  laps. Stopping before the first lap is as if they never rode (rule 10). */
const tookPart = (r) => r.status === 'finished' || (r.status === 'DNF' && (r.laps || 0) > 0);

/**
 * races, individual: as the standings have them. star: { bib, barred: [bib] }.
 * Returns { done, total, over, winner, candidates }: a rider of each
 * category, `ok` when they have won it in every race so far, else its leader.
 */
function leagueStar(races, individual, star) {
  const barred = new Set(star.barred || []);
  const seen = races.filter((r) => r.contest.status === 'finished' && !r.contest.hidden);
  const held = seen.filter((r) => r.results.some(tookPart));
  // A race marked finished that nobody rode was called off: nobody can be
  // asked to have won it. One still hidden is waited for.
  const total = races.length - (seen.length - held.length);
  const over = held.length > 0 && races.every((r) => r.contest.status === 'finished' && !r.contest.private);
  const candidates = individual.filter((g) => g.rows.length && g.rows[0].total > 0).map((g) => {
    const won = (row) => held.filter((x) => row.per_place[x.contest.id] === 1).length;
    // A race being ridden right now already moves the standings: look past them.
    const r = g.rows.find((row) => held.length && won(row) === held.length) || g.rows[0], wins = won(r);
    return {
      bib: r.bib, name: r.name, team: r.team, distance: g.distance, gender: g.gender, category: g.category,
      total: r.total, wins, ok: held.length > 0 && wins === held.length, barred: barred.has(r.bib),
    };
  });
  // Those who qualify first, then whoever came closest.
  candidates.sort((a, b) => (b.ok && !b.barred) - (a.ok && !a.barred) || b.wins - a.wins || b.total - a.total);
  // A pick stands only while it still qualifies: a corrected result, or a race
  // added to the season, can undo it.
  const winner = over && star.bib ? candidates.find((c) => c.bib === star.bib && c.ok && !c.barred) || null : null;
  return { done: held.length, total, over, winner, candidates };
}

module.exports = { leagueStar, tookPart };
