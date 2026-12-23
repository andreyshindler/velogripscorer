'use strict';

// "External results": a race whose results were not timed here but came in
// from someone else's timing — the organizer's results file (the results
// import, stored as manual 'import' reads) or a corrected-results sheet
// (result_overrides) — with nothing of our own behind them. Shown as
// "📄 תוצאות חיצוניות" on the race's cards and results page.
//
// Own timing is any crossing from the app (chip reads and checkpoint taps
// both arrive as source 'app') or a reader's own log imported afterwards
// ('import', not manual). Hand edits ('manual', 'video') are corrections,
// not timing, so a file race whose times were fixed by hand stays external,
// and a chip-timed race whose results were corrected from a sheet does not
// become one.

const { db } = require('./db');

// SQL for one row's flag, given the column that holds the contest id.
function externalSql(idCol) {
  return `(
    (EXISTS (SELECT 1 FROM tag_reads xr WHERE xr.contest_id = ${idCol} AND xr.source = 'import' AND xr.manual = 1)
     OR EXISTS (SELECT 1 FROM result_overrides xo WHERE xo.contest_id = ${idCol}))
    AND NOT EXISTS (SELECT 1 FROM tag_reads xo2 WHERE xo2.contest_id = ${idCol}
      AND (xo2.source = 'app' OR (xo2.source = 'import' AND xo2.manual = 0))))`;
}

function isExternal(contestId) {
  const row = db.prepare(`SELECT ${externalSql('c.id')} AS x FROM contests c WHERE c.id = ?`).get(contestId);
  return !!(row && row.x);
}

module.exports = { externalSql, isExternal };
