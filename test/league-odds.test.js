'use strict';

// "My number" podium chances and the league move after each race
// (server/league-odds.js), worked on standings built by hand.

const test = require('node:test');
const assert = require('node:assert/strict');
const { podiumOdds, racesMovement } = require('../server/league-odds');
const { normalizeSettings, computeLeagueStandings } = require('../server/league-scoring');

const settings = normalizeSettings({ individual_best_n: 5 });
const T0 = Date.parse('2027-01-01T08:00:00Z');

// One group (5K, men, A); `places` = bibs in finishing order.
function race(id, status, places = []) {
  return {
    contest: { id, status, hidden: false },
    round: id,
    results: places.map((bib, i) => ({
      bib, participant: 'R' + bib, team: '', distance: '5K', gender: 'Male', category: 'A',
      status: 'finished', laps: 1, elapsed_ms: 1000000 + i * 1000, category_rank: i + 1,
    })),
  };
}
const season = (races) => ({ races, individual: computeLeagueStandings(races, settings).individual, settings });

test('a rider six points off the podium, three races left', () => {
  const s = season([
    race(1, 'finished', ['1', '2', '3', '4', '5']), // 20 18 16 14 12
    race(2, 'finished', ['1', '3', '2', '4', '5']), // 20 18 16 14 12
    race(3, 'active'), race(4, 'active'), race(5, 'active'),
  ]);
  const o = podiumOdds({ ...s, bib: '4' });
  assert.equal(o.place, 4);
  assert.equal(o.remaining, 3);
  assert.equal(o.verdict, 'open');
  assert.deepEqual(o.gap_to, { place: 3, name: 'R2', total: 34, gap: 6 });
  assert.equal(o.my_max, 28 + 60);
  // 2 and 3 average 17 a race, so first or second every time is needed.
  assert.equal(o.scenarios[0].league_place, 2);
  assert.equal(o.need_place, 1);
  assert.deepEqual(o.scenarios.map((x) => x.total), [88, 82, 76, 70, 64]);
});

test('the leader: lead over fourth, and a podium no one can take any more', () => {
  const s = season([
    race(1, 'finished', ['1', '2', '3', '4']),
    race(2, 'finished', ['1', '2', '3', '4']),
    race(3, 'finished', ['1', '2', '3', '4']),
    race(4, 'active'),
  ]);
  const o = podiumOdds({ ...s, bib: '1' });
  assert.equal(o.place, 1);
  assert.deepEqual(o.lead_over, { place: 4, name: 'R4', total: 42, gap: 18 });
  // 60 points; fourth can reach 42 + 20 = 62, so not secured yet.
  assert.equal(o.verdict, 'open');
  const s2 = season([
    race(1, 'finished', ['1', '2', '3', '4']),
    race(2, 'finished', ['1', '2', '3', '4']),
    race(3, 'finished', ['1', '2', '3', '4']),
    race(4, 'finished', ['1', '2', '3', '4']),
    race(5, 'active'),
  ]);
  // 80 against fourth's 56 + 20 = 76 and a newcomer's 20: secured.
  assert.equal(podiumOdds({ ...s2, bib: '1' }).verdict, 'clinched');
});

test('out of reach when three riders are beyond the most a rider can score', () => {
  const s = season([
    race(1, 'finished', ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']),
    race(2, 'finished', ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']),
    race(3, 'active'),
  ]);
  const o = podiumOdds({ ...s, bib: '11' }); // 1 + 1, at most 22
  assert.equal(o.verdict, 'out');
  assert.equal(o.need_place, null);
});

test('season over: the final place, no scenarios', () => {
  const s = season([race(1, 'finished', ['1', '2', '3', '4'])]);
  const o = podiumOdds({ ...s, bib: '2' });
  assert.equal(o.remaining, 0);
  assert.equal(o.verdict, 'final_podium');
  assert.equal(o.scenarios, undefined);
  assert.equal(podiumOdds({ ...s, bib: '4' }).verdict, 'final');
});

test('the move after each race, and the finish that would have lifted them', () => {
  const races = [
    race(1, 'finished', ['1', '2', '3', '4', '5']),
    race(2, 'finished', ['1', '2', '5', '3', '4']),
    race(3, 'active'),
  ];
  const m = racesMovement({ races, settings, bib: '5' });
  assert.equal(m[1].place, 5);
  assert.equal(m[1].prev_place, null);
  assert.equal(m[2].prev_place, 5);
  assert.equal(m[2].place, 4); // 12 + 16 = 28, behind bib 3's 16 + 14 = 30
  assert.deepEqual(m[2].ahead, { name: 'R3', total: 30 });
  // Second (18) would only have drawn level with bib 3 at 30; first is the sure one.
  assert.deepEqual(m[2].better, { race_place: 1, points: 20, league_place: 3, podium: true });
  assert.equal(m[2].points, 16);
  assert.equal(m[2].total, 28);
  assert.equal(m[2].prev_total, 12);
  assert.ok(!m[3], 'no entry for a race not run yet');
  // Fourth after race 1 (bib 4, 14): second that day (18) would have been third.
  const m4 = racesMovement({ races, settings, bib: '4' });
  assert.deepEqual(m4[1].better, { race_place: 2, points: 18, league_place: 3, podium: true });
});
