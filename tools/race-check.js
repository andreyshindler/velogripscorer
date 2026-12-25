'use strict';

// Check one race's results against its raw chip reads. Read-only. Run inside
// the app container (deploy-staging.yml, race_check):
//
//   docker exec -i <app> node - <race id or "latest"> < tools/race-check.js
//
// The laps are counted again here from the reads, by code of its own and not
// by race-results.js, and compared with what the website shows. The log is
// public, so it prints bibs, chips and times and never a name.

const D = require('better-sqlite3');
const db = new D(process.env.DB_PATH || (process.env.DATA_DIR || '/data') + '/velogripscorer.db', { readonly: true, fileMustExist: true });
const id = process.argv[2] === 'latest'
  ? db.prepare("SELECT id FROM contests WHERE kind = 'race' AND status = 'finished' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1").get().id
  : Number(process.argv[2]);
const all = (q, ...a) => db.prepare(q).all(...a);
const show = (title, v) => console.log(`== ${title}\n${typeof v === 'string' ? v : JSON.stringify(v)}`);
const chip = (e) => String(e).replace(/^0+/, '');
const f = (ms) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, '0')}`;

(() => {
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(id);
  if (!c) throw new Error(`no race ${id}`);
  show('race', Object.fromEntries(['id', 'sport', 'status', 'start_at', 'finished_at', 'race_laps', 'lap_targets', 'record_laps',
    'leader_ends_race', 'suppress_secs', 'min_lap_gap_secs', 'live_held'].map((k) => [k, c[k]])));
  const waves = all('SELECT * FROM waves WHERE contest_id = ?', id);
  show('waves', waves.map((w) => ({ id: w.id, gun: w.started_at, off: w.gun_offset_ms })));
  const readers = all('SELECT * FROM readers WHERE contest_id = ?', id);
  show('readers', readers.map((r) => ({ id: r.id, role: r.role, off: r.clock_offset_ms })));
  const tags = all('SELECT * FROM tag_assignments WHERE contest_id = ?', id);
  const riders = new Map();
  for (const t of tags) {
    const k = t.bib || `e:${t.epc}`;
    if (!riders.has(k)) riders.set(k, { bib: k, epcs: [], wave: t.wave_id, status: '', dist: t.distance || '', source: t.source });
    riders.get(k).epcs.push(t.epc);
    if (t.racer_status) riders.get(k).status = t.racer_status;
  }
  const by = (list, k) => list.reduce((o, x) => { o[x[k] || '-'] = (o[x[k] || '-'] || 0) + 1; return o; }, {});
  show('start list', { racers: riders.size, chips: tags.length, status: by([...riders.values()], 'status'), source: by([...riders.values()], 'source') });
  // One person under two bibs scores twice. By name, and by the same words in
  // another order; the bibs are printed, not the name.
  const who = new Map();
  for (const t of tags) {
    const k = String(t.participant).trim().toLowerCase().split(/\s+/).sort().join(' ');
    if (!who.has(k)) who.set(k, new Map());
    who.get(k).set(t.bib, { source: t.source, added: t.created_at, same_team: t.team, category: t.category });
  }
  show('same name under two bibs', [...who.values()].filter((m) => m.size > 1).map((m) => {
    const v = [...m.values()];
    return { bibs: [...m.keys()], same_team: new Set(v.map((x) => String(x.same_team).trim())).size === 1, same_category: new Set(v.map((x) => x.category)).size === 1, source: v.map((x) => x.source || '-') };
  }));
  const leagues = all('SELECT league_id FROM league_races WHERE contest_id = ?', id).map((r) => r.league_id);
  show('leagues', leagues.map((l) => ({ league: l, dnf_scores: !!JSON.parse(db.prepare('SELECT settings FROM leagues WHERE id = ?').get(l).settings || '{}').dnf_scores, races: all(`SELECT lr.contest_id id, c.status, (SELECT COUNT(DISTINCT bib) FROM tag_assignments a WHERE a.contest_id = lr.contest_id) racers
      FROM league_races lr JOIN contests c ON c.id = lr.contest_id WHERE lr.league_id = ?`, l) })));
  show('riders removed from the league lists in the last day', all(`SELECT created_at at, action, target_id race FROM audit_log
      WHERE created_at > datetime('now', '-1 day') AND (action LIKE '%rider%' OR action LIKE '%tag%') ORDER BY id DESC LIMIT 400`)
    .reduce((o, r) => { const k = `${r.at.slice(0, 13)}h ${r.action} race ${r.race}`; o[k] = (o[k] || 0) + 1; return o; }, {}));
  const bibs = new Set(riders.keys());
  show('bibs: here only / on other league lists only / on both', leagues.map((l) => {
    const o = new Set(all(`SELECT DISTINCT TRIM(bib) b FROM tag_assignments WHERE TRIM(bib) != '' AND contest_id != ?
        AND contest_id IN (SELECT contest_id FROM league_races WHERE league_id = ?)`, id, l).map((r) => r.b));
    return [[...bibs].filter((b) => !o.has(b)).join(' '), [...o].filter((b) => !bibs.has(b)).join(' '), [...bibs].filter((b) => o.has(b)).length];
  }));
  show('corrections', all('SELECT bib, elapsed_ms, status FROM result_overrides WHERE contest_id = ?', id));
  show('log', all("SELECT created_at at, action, details FROM audit_log WHERE target_type = 'contest' AND target_id = ? ORDER BY id DESC LIMIT 25", id)
    .map((r) => `${r.at} ${r.action} ${/^[\x20-\x7e]*$/.test(r.details) ? r.details.slice(0, 80) : ''}`).join('\n'));

  const off = new Map(readers.map((r) => [r.id, r.clock_offset_ms || 0]));
  const reads = all('SELECT * FROM tag_reads WHERE contest_id = ? ORDER BY read_at, id', id)
    .map((r) => ({ ...r, at: Date.parse(r.read_at) + (r.source === 'manual' ? 0 : off.get(r.reader_id) || 0) }));
  const owner = new Map(tags.map((t) => [t.epc, t.bib || `e:${t.epc}`]));
  show('reads', { total: reads.length, source: by(reads, 'source'), manual: reads.filter((r) => r.manual).length,
    first: reads[0]?.read_at, last: reads[reads.length - 1]?.read_at,
    chips_not_on_list: [...new Set(reads.filter((r) => !owner.has(r.epc)).map((r) => chip(r.epc)))] });

  // Count again: gun, suppression window, lap gap, lap target, leader rule.
  let targets = {}; try { targets = JSON.parse(c.lap_targets || '{}'); } catch { /* none */ }
  const mine = [];
  for (const r of riders.values()) {
    const w = waves.find((x) => x.id === r.wave);
    const gun = w && w.started_at ? Date.parse(w.started_at) + (w.gun_offset_ms || 0) : null;
    const raw = reads.filter((x) => owner.get(x.epc) === r.bib);
    const target = Number(targets[r.dist]) || c.race_laps || Infinity;
    const laps = [];
    for (const x of raw) {
      if (gun === null || x.at < gun || laps.length >= target) continue;
      if (!x.manual && x.at < gun + c.suppress_secs * 1000) continue;
      if (!x.manual && laps.length && x.at - laps[laps.length - 1] < c.min_lap_gap_secs * 1000) continue;
      laps.push(x.at);
    }
    mine.push({ ...r, gun, raw, target, laps });
  }
  if (c.leader_ends_race && c.record_laps) {
    for (const d of new Set(mine.map((m) => m.dist))) {
      const ends = mine.filter((m) => m.dist === d && !m.status && m.laps.length >= m.target).map((m) => m.laps[m.target - 1]);
      const cut = Math.min(...ends);
      for (const m of mine.filter((x) => x.dist === d)) {
        const i = m.laps.findIndex((at) => at >= cut);
        if (i >= 0) m.laps = m.laps.slice(0, i + 1);
      }
    }
  }
  // The function the results page is drawn from; asked directly, since a
  // private race answers only its organizer over HTTP.
  const web = [].concat(require('/app/server/race-results.js').computeRaceResults(c)).flatMap((x) => x.results || x);
  show('website', { rows: web.length, status: by(web, 'status'), from_other_league_races: web.filter((r) => r.league_no_show).length });

  show('DNF laps on the website', web.filter((r) => r.status === 'DNF').map((r) => `${r.bib}: ${r.laps}/${r.dnf_of ?? '-'} ${(r.lap_splits || []).join(' ')}`));

  const diffs = [];
  console.log('== every rider with reads: place bib laps time | laps as counted here | raw reads since the gun (m manual)');
  const pos = new Map(web.map((r, i) => [r.bib, i]));
  mine.sort((a, b) => (pos.get(a.bib) ?? 1e9) - (pos.get(b.bib) ?? 1e9));
  for (const m of mine) {
    const r = web.find((x) => x.bib === m.bib);
    const last = m.laps[m.laps.length - 1];
    const want = m.status ? m.status : m.laps.length ? 'finished' : (m.gun ? 'DNF' : 'DNS');
    if (!r) diffs.push(`${m.bib}: not on the website`);
    else if (r.status !== want || (want === 'finished' && (r.laps !== m.laps.length || Math.abs(r.elapsed_ms - (last - m.gun)) > 1))) {
      diffs.push(`${m.bib}: website ${r.status} ${r.laps} ${r.elapsed || ''}, counted ${want} ${m.laps.length} ${last ? f(last - m.gun) : ''}`);
    }
    if (m.raw.length) {
      console.log(`${r?.rank ?? '-'}\t#${m.bib}\t${r?.status === 'finished' ? `${r.laps} ${r.elapsed}` : r?.status}\t| ${m.laps.map((t) => f(t - m.gun)).join(' ')}\t| ${m.raw.map((x) => `${m.gun ? f(x.at - m.gun) : x.read_at}${x.manual ? 'm' : ''}/${chip(x.epc)}`).join(' ')}`);
    }
  }
  show('last or slowest lap out of line (1.4x their others)', mine.filter((m) => m.laps.length > 1).map((m) => {
    const l = m.laps.map((t, i) => t - (i ? m.laps[i - 1] : m.gun)); const last = l.pop();
    return last > 1.4 * Math.max(...l) ? `${m.bib}: ${l.map(f).join(' ')} then ${f(last)}` : '';
  }).filter(Boolean));
  show('finished short, last seen before the leader was in', (() => {
    const lead = Math.min(...mine.filter((m) => m.laps.length >= m.target).map((m) => m.laps[m.laps.length - 1]));
    return mine.filter((m) => !m.status && m.laps.length && m.laps.length < m.target && m.laps[m.laps.length - 1] < lead).map((m) => `${m.bib}: ${m.laps.length} laps, ${f(m.laps[m.laps.length - 1] - m.gun)}`);
  })());
  show('riders without a single read', mine.filter((m) => !m.raw.length).map((m) => `${m.bib}${m.status ? `(${m.status})` : ''}`).join(' '));
  const fin = web.filter((r) => r.status === 'finished');
  const bad = fin.filter((r, i) => i && (fin[i - 1].laps < r.laps || (fin[i - 1].laps === r.laps && fin[i - 1].elapsed_ms > r.elapsed_ms)));
  show('order wrong at', bad.map((r) => r.bib));
  show('DIFFERENCES website vs counted here', diffs.length ? diffs.join('\n') : 'none');
})();
