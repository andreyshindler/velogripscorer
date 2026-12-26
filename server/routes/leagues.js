'use strict';

// Leagues: a season series of races. Admins create a league, attach races
// (contests with kind='race') as numbered rounds, and tune the scoring rules;
// standings (individual by category + teams) are public and recomputed from
// each race's live results on every request — nothing is persisted, so a
// late-corrected race result flows straight into the season table.

const express = require('express');
const { db, auditLog } = require('../db');
const { requireAuth } = require('../auth');
const { computeRaceResults, genderLabelG } = require('../race-results');
const { normalizeSettings, computeLeagueStandings, presetSettings, scoreRace } = require('../league-scoring');
const { leagueTeamPdf, leagueIndividualPdf } = require('../results-pdf');
const { isTimeOnlySport } = require('../race-results');
const { niceName, disposition, leagueAbout } = require('../filenames');
const { canView } = require('./contests');
const { externalSql } = require('../external-results');
const { leagueStar } = require('../league-star');
const { podiumOdds, racesMovement } = require('../league-odds');

const router = express.Router();

function getLeague(id) {
  return db.prepare('SELECT * FROM leagues WHERE id = ?').get(id);
}

function leagueJson(league) {
  // The outstanding rider is told by starView alone: who was ruled out, and a
  // pick not published yet, are for the league's manager only.
  const { star_on, star_bib, star_barred, ...rest } = league;
  return { ...rest, settings: normalizeSettings(league.settings) };
}

/** The outstanding rider as this viewer may see it: null while it is hidden. */
function starView(league, races, individual, user) {
  const manage = canManageLeague(league, user);
  if (!manage && !league.star_on) return null;
  let barred = [];
  try { barred = JSON.parse(league.star_barred || '[]'); } catch { /* none */ }
  const star = leagueStar(races, individual, { bib: league.star_bib, barred });
  if (manage) return { on: !!league.star_on, manage: true, ...star };
  const open = ({ barred: out, ...c }) => c;
  return { on: true, ...star, winner: star.winner && open(star.winner), candidates: star.candidates.filter((c) => c.ok && !c.barred).map(open) };
}

// Any logged-in user may create a league; only its creator (or an admin) may
// manage it afterwards.
function canManageLeague(league, user) {
  return !!user && (user.role === 'admin' || league.created_by === user.id);
}

// A test league is visible to the user who created it and nobody else — not
// other admins, not the public. Anything else that can't see it gets a 404, so
// its existence isn't given away either.
function canSeeLeague(league, user) {
  return !league.is_test || (!!user && league.created_by === user.id);
}

// A race's sport follows its league's type: a running league's races are
// Running (ranked on time alone), an MTB league's are MTB (laps first). An MTB
// discipline already set (XCM, Enduro…) is kept; a legacy league with no type
// changes nothing. Returns the sport to store, or null to leave it as it is.
function sportForPreset(preset, current) {
  const sport = String(current || '');
  if (preset === 'running') return isTimeOnlySport(sport) ? null : 'Running';
  if (preset === 'mtb') return /^mtb/i.test(sport) ? null : 'MTB — Cross-country (XCO)';
  return null;
}

function alignRaceSport(league, contestId) {
  const c = db.prepare('SELECT sport FROM contests WHERE id = ?').get(contestId);
  const next = c && sportForPreset(league.preset, c.sport);
  if (next) db.prepare('UPDATE contests SET sport = ? WHERE id = ?').run(next, contestId);
}

function leagueRaces(leagueId) {
  return db.prepare(
    `SELECT lr.contest_id, lr.round, c.title, c.start_at, c.end_at, c.status, c.visibility,
            ${externalSql('c.id')} AS external_results
       FROM league_races lr JOIN contests c ON c.id = lr.contest_id
      WHERE lr.league_id = ? ORDER BY lr.round, datetime(c.start_at)`
  ).all(leagueId);
}

// How many distinct racers take part in the league — the roster across all of
// its races' start lists, not just the finishers who scored (so a league whose
// races haven't finished still shows its real racer count). A racer is
// identified by bib (else EPC), the same identity used across rounds, so
// someone entered in several rounds is counted once.
function leagueRacerCount(leagueId) {
  return db.prepare(
    `SELECT COUNT(DISTINCT CASE WHEN a.bib != '' THEN 'b' || a.bib ELSE 'e' || a.epc END) AS n
       FROM tag_assignments a
      WHERE a.contest_id IN (SELECT lr.contest_id FROM league_races lr WHERE lr.league_id = ?)`
  ).get(leagueId).n;
}

// ---- public reads ----

router.get('/leagues', (req, res) => {
  // Default hides archived leagues; ?status=<x> filters, ?status=all shows everything.
  const status = req.query.status || '';
  const where = status === 'all' ? '1=1' : status ? 'l.status = ?' : "l.status != 'archived'";
  const rows = db.prepare(
    `SELECT l.id, l.name, l.season, l.status, l.created_at, l.settings, l.preset, l.created_by, l.is_test,
            (SELECT COUNT(*) FROM league_races lr WHERE lr.league_id = l.id) AS race_count,
            (SELECT COUNT(*) FROM league_races lr JOIN contests c ON c.id = lr.contest_id
              WHERE lr.league_id = l.id AND c.status = 'finished') AS finished_race_count,
            (SELECT c.sport FROM league_races lr JOIN contests c ON c.id = lr.contest_id
              WHERE lr.league_id = l.id ORDER BY lr.round LIMIT 1) AS sport,
            -- Location of the NEXT scheduled race (soonest race yet to start);
            -- if the season's races have all started, fall back to the most
            -- recently started one.
            (SELECT c.location FROM league_races lr JOIN contests c ON c.id = lr.contest_id
              WHERE lr.league_id = l.id
              ORDER BY (datetime(c.start_at) >= datetime('now')) DESC,
                       CASE WHEN datetime(c.start_at) >= datetime('now') THEN datetime(c.start_at) END ASC,
                       datetime(c.start_at) DESC
              LIMIT 1) AS location,
            (SELECT u.name FROM users u WHERE u.id = l.created_by) AS creator_name,
            (SELECT u.role FROM users u WHERE u.id = l.created_by) AS creator_role
       FROM leagues l WHERE ${where} ORDER BY l.created_at DESC`
  ).all(...(status && status !== 'all' ? [status] : [])).filter((l) => canSeeLeague(l, req.user));
  const leagues = rows.map(({ settings, creator_name, creator_role, ...row }) => ({
    ...row,
    racer_count: leagueRacerCount(row.id),
    // Who to credit: the creator's name, or the brand for the admin account /
    // legacy leagues whose creator was removed.
    organizer: creator_role && creator_role !== 'admin' && creator_name ? creator_name : 'VeloGrip',
  }));
  res.json({ leagues });
});

router.get('/leagues/:id', (req, res) => {
  const league = getLeague(req.params.id);
  if (!league || !canSeeLeague(league, req.user)) return res.status(404).json({ error: 'league not found' });
  res.json({ league: leagueJson(league), races: leagueRaces(league.id) });
});

// The league's races with their results, as this viewer may see them, and the
// season standings they make: the standings page and a rider's own page both
// start here, so the two can never disagree.
function leagueSeason(league, user) {
  const settings = normalizeSettings(league.settings);
  const races = leagueRaces(league.id).map((row) => {
    const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(row.contest_id);
    const visible = canView(contest, user, null);
    return {
      contest: {
        id: contest.id, title: contest.title, start_at: contest.start_at, end_at: contest.end_at,
        status: contest.status, sport: contest.sport, location: contest.location,
        results_at: contest.results_at, finished_at: contest.finished_at,
        private: contest.visibility === 'private', hidden: !visible,
        external: !!row.external_results,
      },
      round: row.round,
      // A private race (results still being checked) scores nothing for anyone
      // who can't open it — its points would give away what the race hides.
      results: visible ? computeRaceResults(contest) : [],
    };
  });
  const { individual, teams } = computeLeagueStandings(races, settings);
  return { settings, races, individual, teams };
}

router.get('/leagues/:id/standings', async (req, res) => {
  const league = getLeague(req.params.id);
  if (!league || !canSeeLeague(league, req.user)) return res.status(404).json({ error: 'league not found' });
  const { settings, races, individual, teams } = leagueSeason(league, req.user);
  const raceList = races.map((r) => ({
    contest_id: r.contest.id, round: r.round, title: r.contest.title,
    start_at: r.contest.start_at, end_at: r.contest.end_at, status: r.contest.status,
    // private: the race is hidden until its results are checked. hidden: and
    // this viewer is one of those it is hidden from (no link, no PDF).
    private: r.contest.private, hidden: r.contest.hidden,
    external_results: r.contest.external,
  }));

  // Summary panel: sport/location shown only when every race agrees.
  const raceContests = races.map((r) => r.contest);
  const sports = [...new Set(raceContests.map((c) => c.sport).filter(Boolean))];
  const locations = [...new Set(raceContests.map((c) => c.location).filter(Boolean))];
  // "Updated" is when results last went up for any of its races (posted from
  // the app, imported, or the race marked finished) — not the latest race on
  // the calendar, which put a date months ahead (the last round's scheduled
  // day) on a league that has only run its first. Races finished before that
  // was recorded fall back to when they finished, then to their race day.
  const sqliteIso = (d) => (d && !/[TZ]/.test(d) ? d.replace(' ', 'T') + 'Z' : d);
  const lastRaceAt = raceContests
    .filter((c) => c.status === 'finished')
    .map((c) => sqliteIso(c.results_at || c.finished_at) || c.start_at)
    .filter(Boolean)
    .reduce((max, d) => (!max || new Date(d) > new Date(max) ? d : max), null);
  const creator = league.created_by
    ? db.prepare('SELECT name, role FROM users WHERE id = ?').get(league.created_by)
    : null;
  const meta = {
    sport: sports.length === 1 ? sports[0] : null,
    location: locations.length === 1 ? locations[0] : null,
    race_count: raceList.length,
    finished_race_count: raceContests.filter((c) => c.status === 'finished').length,
    racer_count: leagueRacerCount(league.id),
    updated_at: lastRaceAt,
    organizer: creator && creator.role !== 'admin' && creator.name ? creator.name : 'VeloGrip',
  };

  if (req.query.format === 'csv') {
    const table = req.query.table === 'team' ? 'team' : 'individual';
    const csv = table === 'team' ? teamCsv(teams, raceList) : individualCsv(individual, raceList);
    return res.type('text/csv; charset=utf-8')
      .set('Content-Disposition', disposition(niceName(leagueAbout(league), table, lastRaceAt || new Date().toISOString(), 'csv'), `league-${league.id}-${table}.csv`))
      .send('﻿' + csv); // BOM so Excel reads Hebrew as UTF-8
  }
  if (req.query.format === 'pdf') {
    try { require('../analytics').recordHit(req, { kind: 'pdf', leagueId: league.id }); } catch { /* never blocks the file */ }
    const table = req.query.table === 'team' ? 'team' : 'individual';
    try {
      const buf = table === 'team'
        ? await leagueTeamPdf(leagueJson(league), teams, raceList)
        : await leagueIndividualPdf(leagueJson(league), individual, raceList);
      return res.type('application/pdf')
        .set('Content-Disposition', disposition(niceName(leagueAbout(league), table, lastRaceAt || new Date().toISOString(), 'pdf'), `league-${league.id}-${table}.pdf`))
        .send(buf);
    } catch (err) {
      return res.status(500).json({ error: 'pdf build failed' });
    }
  }

  // Where each team and rider stood before the latest round with results, so
  // the table can show who moved up or down (▲/▼). Null for a newcomer.
  const lastDone = [...races].reverse().find((r) => r.contest.status === 'finished' && r.results.length);
  if (lastDone) {
    const before = computeLeagueStandings(races.map((r) => (r === lastDone ? { ...r, results: [] } : r)), settings);
    const prevTeam = new Map(before.teams.filter((x) => x.total > 0).map((x, i) => [x.team, i + 1]));
    for (const row of teams) row.prev_place = prevTeam.get(row.team) ?? null;
    const prevRider = new Map();
    for (const g of before.individual) g.rows.forEach((row, i) => prevRider.set(`${g.distance}|${g.gender}|${g.category}|${row.bib}`, i + 1));
    for (const g of individual) for (const row of g.rows) row.prev_place = prevRider.get(`${g.distance}|${g.gender}|${g.category}|${row.bib}`) ?? null;
  }
  res.json({ league: leagueJson(league), races: raceList, individual, teams, meta, roster: leagueRoster(races), star: starView(league, races, individual, req.user) });
});

// ---- one rider's season ("my number") ----
//
// What a runner sees after typing their bib: who they are, where they stand in
// their group and how far from the riders either side, the team, and each
// race in detail (time, places, laps, the riders just ahead and behind) for
// the race report. Public, like the standings it is computed with; a private
// race the viewer may not open shows as under review, with nothing from it.

// "5K" / "10 ק"מ" / "21.1km" -> kilometres, for a pace. MTB labels have none.
function distanceKm(label) {
  const m = String(label || '').match(/(\d+(?:[.,]\d+)?)\s*(?:k|ק)/i);
  const km = m ? Number(m[1].replace(',', '.')) : NaN;
  return km > 0 && km < 400 ? km : null;
}

router.get('/leagues/:id/riders/:bib', (req, res) => {
  const league = getLeague(req.params.id);
  if (!league || !canSeeLeague(league, req.user)) return res.status(404).json({ error: 'league not found' });
  const report = riderReport(league, String(req.params.bib || '').trim(), req.user);
  if (!report) return res.status(404).json({ error: 'no rider with that number in this league' });
  res.json(report);
});

// One rider's season, as "My number" shows it (and as a results notification
// words it): null when the number is on none of the league's start lists.
function riderReport(league, bib, user) {
  const { settings, races, individual, teams } = leagueSeason(league, user);

  // The rider's latest appearance on a start list names them.
  let me = null;
  for (const race of races) {
    const r = race.results.find((x) => String(x.bib || '').trim() === bib && !x.league_no_show);
    if (r) me = r;
  }
  if (!me) return null;
  const groupOf = (r) => `${(r.distance || '').trim()}|${genderLabelG(r.gender)}|${(r.category || '').trim()}`;

  // Season standing in the rider's group, with the neighbours on either side.
  const group = individual.find((g) => g.rows.some((row) => row.bib === bib))
    || individual.find((g) => `${g.distance}|${g.gender}|${g.category}` === groupOf(me));
  const rows = group ? group.rows : [];
  const idx = rows.findIndex((row) => row.bib === bib);
  const brief = (row) => (row ? { bib: row.bib, name: row.name, team: row.team, total: row.total } : null);
  const mine = idx >= 0 ? rows[idx] : null;

  const teamName = String(me.team || '').trim();
  const teamIdx = teamName ? teams.findIndex((t) => t.team === teamName) : -1;

  const raceRows = races.map((race) => {
    const c = race.contest;
    const base = { contest_id: c.id, round: race.round, title: c.title, sport: c.sport, start_at: c.start_at, status: c.status, hidden: c.hidden, external_results: c.external };
    if (c.hidden) return base;
    const r = race.results.find((x) => String(x.bib || '').trim() === bib && !x.league_no_show);
    if (!r) return { ...base, entered: false };
    const out = { ...base, entered: true, result: { status: r.status, distance: r.distance || '', category: r.category || '' } };
    const scored = scoreRace(race.results, settings).riders.find((x) => x.bib === bib);
    if (scored) Object.assign(out.result, { points: scored.points, team_points: scored.team_points, league_place: scored.place });
    out.result.counted = !!(mine && mine.counted_ids.includes(c.id));
    if (r.status !== 'finished') return out;

    // Places among the finishers of the same distance, and of the same group.
    const fin = race.results.filter((x) => x.status === 'finished' && (x.distance || '') === (r.distance || ''));
    const inGroup = fin.filter((x) => groupOf(x) === groupOf(r));
    const gi = inGroup.indexOf(r);
    const neighbour = (x) => (x ? { bib: x.bib, name: x.participant, gap_ms: Math.abs(x.elapsed_ms - r.elapsed_ms) } : null);
    const cum = Array.isArray(r.lap_ms) ? r.lap_ms : [];
    const km = distanceKm(r.distance);
    Object.assign(out.result, {
      elapsed: r.elapsed, elapsed_ms: r.elapsed_ms, laps: r.laps,
      lap_times_ms: cum.map((v, i) => v - (i ? cum[i - 1] : 0)),
      lap_estimated: r.lap_estimated || [],
      category_place: r.category_rank, category_count: inGroup.length,
      distance_place: fin.indexOf(r) + 1, distance_count: fin.length,
      // The overall podium: five deep in cycling, three in running.
      overall_podium: isTimeOnlySport(c.sport) ? 3 : 5,
      ahead: neighbour(inGroup[gi - 1]), behind: neighbour(inGroup[gi + 1]),
      pace_ms_per_km: km ? Math.round(r.elapsed_ms / km) : null,
    });
    return out;
  });

  // Podium chances, and how each race moved them in the league.
  const odds = podiumOdds({ races, individual, settings, bib });
  const moves = racesMovement({ races, settings, bib });
  for (const row of raceRows) if (row.result && moves[row.contest_id]) row.result.league_after = moves[row.contest_id];

  return {
    odds,
    league: { id: league.id, name: league.name, season: league.season, preset: league.preset },
    rider: {
      bib, name: me.participant, team: teamName, distance: (me.distance || '').trim(),
      gender: genderLabelG(me.gender), category: (me.category || '').trim(),
    },
    standing: {
      place: idx >= 0 ? idx + 1 : null, of: rows.length, total: mine ? mine.total : 0,
      counted: mine ? mine.counted_ids.length : 0, best_n: settings.individual_best_n,
      ahead: brief(rows[idx - 1]), behind: idx >= 0 ? brief(rows[idx + 1]) : null, leader: brief(rows[0]),
    },
    team: teamName ? {
      name: teamName, place: teamIdx >= 0 ? teamIdx + 1 : null, of: teams.length,
      total: teamIdx >= 0 ? teams[teamIdx].total : 0,
      mine: raceRows.reduce((s, x) => s + ((x.result && x.result.team_points) || 0), 0),
    } : null,
    races: raceRows,
  };
}

// Everyone on any of the league's start lists, points or not, by bib — so a
// team card can list its riders who have not scored yet. Display fields come
// from the latest race they appear in; `statuses` says how each race went for
// them (finished / DNF / DNS / not_started / on_course).
function leagueRoster(races) {
  const byBib = new Map();
  for (const race of races) {
    for (const r of race.results) {
      const bib = String(r.bib || '').trim();
      if (!bib) continue;
      if (!byBib.has(bib)) byBib.set(bib, { bib, statuses: {} });
      const row = byBib.get(bib);
      Object.assign(row, {
        name: r.participant, team: String(r.team || '').trim(),
        distance: (r.distance || '').trim(), gender: genderLabelG(r.gender), category: (r.category || '').trim(),
      });
      row.statuses[race.contest.id] = r.status;
    }
  }
  return [...byBib.values()];
}

// ---- admin writes ----

router.post('/leagues', requireAuth, (req, res) => {
  // Curated mode (default): only admins organize. Open self-service mode
  // (OPEN_REGISTRATION, dev/tests) lets any registered user create leagues.
  if (req.user.role !== 'admin' && process.env.OPEN_REGISTRATION !== '1') {
    return res.status(403).json({ error: 'only admins can create leagues' });
  }
  const { name, season, settings, preset, is_test } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'name required' });
  let normalized;
  try {
    // An optional preset ('running' | 'mtb') seeds the settings; any explicit
    // settings the caller sends override the preset's values.
    const base = preset ? presetSettings(String(preset)) : {};
    normalized = normalizeSettings({ ...base, ...(settings ?? {}) });
  } catch (err) {
    return res.status(400).json({ error: String(err.message) });
  }
  const info = db.prepare(
    'INSERT INTO leagues (name, season, settings, preset, created_by, is_test) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(String(name).trim(), String(season || '').trim(), JSON.stringify(normalized), preset ? String(preset) : '', req.user.id,
    is_test ? 1 : 0);
  auditLog(req.user.id, 'league.create', 'league', info.lastInsertRowid, name);
  res.status(201).json({ league: leagueJson(getLeague(info.lastInsertRowid)) });
});

router.patch('/leagues/:id', requireAuth, (req, res) => {
  const league = getLeague(req.params.id);
  if (!league) return res.status(404).json({ error: 'league not found' });
  if (!canManageLeague(league, req.user)) return res.status(403).json({ error: 'not your league' });
  const { name, season, status, settings, preset, is_test } = req.body || {};
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'name cannot be empty' });
  if (status !== undefined && !['active', 'finished', 'archived'].includes(status)) {
    return res.status(400).json({ error: 'invalid status' });
  }
  // Switching the league type re-applies that preset's default point tables
  // (standings are recomputed live, so the season table updates immediately).
  // Any explicit settings sent alongside overlay the preset.
  let settingsJson;
  let presetVal;
  if (preset !== undefined) {
    try {
      const base = presetSettings(String(preset));
      settingsJson = JSON.stringify(normalizeSettings({ ...base, ...(settings || {}) }));
      presetVal = String(preset);
    } catch (err) { return res.status(400).json({ error: String(err.message) }); }
  } else if (settings !== undefined) {
    try { settingsJson = JSON.stringify(normalizeSettings(settings)); } catch (err) {
      return res.status(400).json({ error: String(err.message) });
    }
  }
  db.prepare('UPDATE leagues SET name = ?, season = ?, status = ?, settings = ?, preset = ?, is_test = ? WHERE id = ?').run(
    name !== undefined ? String(name).trim() : league.name,
    season !== undefined ? String(season).trim() : league.season,
    status !== undefined ? status : league.status,
    settingsJson !== undefined ? settingsJson : league.settings,
    presetVal !== undefined ? presetVal : league.preset,
    is_test !== undefined ? (is_test ? 1 : 0) : league.is_test,
    league.id
  );
  // Switching the league type moves its races to the matching sport too.
  if (presetVal !== undefined) {
    const updated = getLeague(league.id);
    for (const r of db.prepare('SELECT contest_id FROM league_races WHERE league_id = ?').all(league.id)) {
      alignRaceSport(updated, r.contest_id);
    }
  }
  auditLog(req.user.id, 'league.update', 'league', league.id, '');
  res.json({ league: leagueJson(getLeague(league.id)) });
});

// The outstanding rider: { on } shows or hides it, { bib } picks one of those
// who qualify ('' takes the pick back), { barred: { bib, on } } rules a rider
// out for a disciplinary offence, or back in.
router.patch('/leagues/:id/star', requireAuth, (req, res) => {
  const league = getLeague(req.params.id);
  if (!league || !canSeeLeague(league, req.user)) return res.status(404).json({ error: 'league not found' });
  if (!canManageLeague(league, req.user)) return res.status(403).json({ error: 'not your league' });
  const { on, bib, barred } = req.body || {};
  const { races, individual } = leagueSeason(league, req.user);
  if (on !== undefined) {
    db.prepare('UPDATE leagues SET star_on = ? WHERE id = ?').run(on ? 1 : 0, league.id);
    auditLog(req.user.id, 'league.star', 'league', league.id, on ? 'on' : 'off');
  }
  if (barred !== undefined) {
    const who = String((barred && barred.bib) || '').trim();
    if (!who) return res.status(400).json({ error: 'bib required' });
    let list = [];
    try { list = JSON.parse(league.star_barred || '[]'); } catch { /* start over */ }
    list = list.filter((b) => b !== who);
    if (barred.on) list.push(who);
    db.prepare('UPDATE leagues SET star_barred = ? WHERE id = ?').run(JSON.stringify(list), league.id);
    auditLog(req.user.id, 'league.star', 'league', league.id, `#${who} ${barred.on ? 'out' : 'in'}`);
  }
  if (bib !== undefined) {
    const who = String(bib || '').trim();
    const { over, candidates } = starView(getLeague(league.id), races, individual, req.user);
    if (who && !over) return res.status(409).json({ error: 'the season is not over yet' });
    if (who && !candidates.some((c) => c.bib === who && c.ok && !c.barred)) return res.status(400).json({ error: 'this rider does not qualify' });
    db.prepare('UPDATE leagues SET star_bib = ? WHERE id = ?').run(who, league.id);
    auditLog(req.user.id, 'league.star', 'league', league.id, who ? `#${who}` : '-');
  }
  res.json({ star: starView(getLeague(league.id), races, individual, req.user) });
});

router.delete('/leagues/:id', requireAuth, (req, res) => {
  const league = getLeague(req.params.id);
  if (!league) return res.status(404).json({ error: 'league not found' });
  if (!canManageLeague(league, req.user)) return res.status(403).json({ error: 'not your league' });
  db.prepare('DELETE FROM leagues WHERE id = ?').run(league.id); // league_races cascades
  auditLog(req.user.id, 'league.delete', 'league', league.id, league.name);
  res.json({ ok: true });
});

router.post('/leagues/:id/races', requireAuth, (req, res) => {
  const league = getLeague(req.params.id);
  if (!league) return res.status(404).json({ error: 'league not found' });
  if (!canManageLeague(league, req.user)) return res.status(403).json({ error: 'not your league' });
  const { contest_id, round } = req.body || {};
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(contest_id);
  if (!contest) return res.status(400).json({ error: 'contest not found' });
  if (contest.kind !== 'race') return res.status(400).json({ error: 'only races can join a league' });
  // A non-admin may only add races they organise.
  if (req.user.role !== 'admin' && contest.organizer_id !== req.user.id) {
    return res.status(403).json({ error: 'you can only add your own races' });
  }
  const nextRound = Number.isInteger(round) && round >= 1
    ? round
    : (db.prepare('SELECT COALESCE(MAX(round), 0) + 1 AS r FROM league_races WHERE league_id = ?').get(league.id)).r;
  try {
    db.prepare('INSERT INTO league_races (league_id, contest_id, round) VALUES (?, ?, ?)')
      .run(league.id, contest.id, nextRound);
  } catch (err) {
    if (/UNIQUE|PRIMARY KEY/i.test(String(err.message))) {
      return res.status(409).json({ error: 'race already in this league' });
    }
    throw err;
  }
  alignRaceSport(league, contest.id); // the race takes the league's sport
  auditLog(req.user.id, 'league.attach_race', 'league', league.id, `contest ${contest.id} round ${nextRound}`);
  res.status(201).json({ races: leagueRaces(league.id) });
});

router.patch('/leagues/:id/races/:contestId', requireAuth, (req, res) => {
  const league = getLeague(req.params.id);
  if (!league) return res.status(404).json({ error: 'league not found' });
  if (!canManageLeague(league, req.user)) return res.status(403).json({ error: 'not your league' });
  const { round } = req.body || {};
  if (!Number.isInteger(round) || round < 1) return res.status(400).json({ error: 'round must be an integer >= 1' });
  const info = db.prepare('UPDATE league_races SET round = ? WHERE league_id = ? AND contest_id = ?')
    .run(round, req.params.id, req.params.contestId);
  if (!info.changes) return res.status(404).json({ error: 'race not in league' });
  res.json({ races: leagueRaces(req.params.id) });
});

router.delete('/leagues/:id/races/:contestId', requireAuth, (req, res) => {
  const league = getLeague(req.params.id);
  if (!league) return res.status(404).json({ error: 'league not found' });
  if (!canManageLeague(league, req.user)) return res.status(403).json({ error: 'not your league' });
  const info = db.prepare('DELETE FROM league_races WHERE league_id = ? AND contest_id = ?')
    .run(req.params.id, req.params.contestId);
  if (!info.changes) return res.status(404).json({ error: 'race not in league' });
  auditLog(req.user.id, 'league.detach_race', 'league', Number(req.params.id), `contest ${req.params.contestId}`);
  res.json({ ok: true });
});

// ---- CSV builders ----

const cell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));

function roundHeaders(raceList) {
  return raceList.map((r) => `R${r.round}`);
}

function perRaceCells(row, raceList) {
  return raceList.map((r) => (row.per_race[r.contest_id] !== undefined ? row.per_race[r.contest_id] : ''));
}

function individualCsv(individual, raceList) {
  const lines = [];
  for (const group of individual) {
    const title = [group.distance, group.gender, group.category].filter(Boolean).join(' - ') || 'Overall';
    lines.push(cell(title));
    lines.push(['Place', 'Bib', 'Name', 'Team', ...roundHeaders(raceList), 'Total'].map(cell).join(','));
    group.rows.forEach((row, i) => {
      lines.push([i + 1, row.bib, row.name, row.team, ...perRaceCells(row, raceList), row.total].map(cell).join(','));
    });
    lines.push('');
  }
  return lines.join('\n');
}

function teamCsv(teams, raceList) {
  const lines = [];
  lines.push(['Place', 'Team', ...roundHeaders(raceList), 'Total'].map(cell).join(','));
  teams.forEach((row, i) => {
    lines.push([i + 1, row.team, ...perRaceCells(row, raceList), row.total].map(cell).join(','));
  });
  return lines.join('\n');
}

module.exports = { router, riderReport, getLeague, leagueSeason };
