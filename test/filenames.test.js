'use strict';

// Download names a person can read: "<race> - <what> - <date>.<ext>".

const test = require('node:test');
const assert = require('node:assert/strict');
const { niceName, disposition, nameFromDisposition, leagueAbout, dateTag } = require('../server/filenames');

test('race, kind and the race day in Israel', () => {
  assert.equal(niceName('תחרות 2 אמפי פארק נחל ב"ש', 'results', '2026-12-18T05:00:00Z', 'pdf'),
    'תחרות 2 אמפי פארק נחל בש - תוצאות - 18.12.2026.pdf');
  assert.equal(niceName('Race', 'arrivals', '2026-12-18T05:00:00Z', 'pdf'), 'Race - ביב ותוצאה - 18.12.2026.pdf');
  // late evening UTC is already the next day in Israel
  assert.equal(dateTag('2026-12-18T23:30:00Z'), '19.12.2026');
  // a SQLite datetime (no zone) is UTC
  assert.equal(dateTag('2026-12-18 08:32:00'), '18.12.2026');
  assert.equal(niceName('X', 'taps', null, 'csv'), 'X - יומן חציות.csv', 'no date, no dangling dash');
});

test('characters no file system takes are dropped, and long names cut', () => {
  assert.equal(niceName('a/b\\c:d*e?f"g<h>i|j', 'results', null, 'pdf'), 'abcdefghij - תוצאות.pdf');
  const long = niceName('מ'.repeat(300), 'results', '2026-12-18T05:00:00Z', 'pdf');
  assert.ok(long.length <= 102, `${long.length}`);
  assert.ok(long.endsWith(' - תוצאות - 18.12.2026.pdf'));
});

test('a league is named once with its season', () => {
  assert.equal(leagueAbout({ name: 'ליגת ריצה מחוז דרום 2027', season: '2027' }), 'ליגת ריצה מחוז דרום 2027');
  assert.equal(leagueAbout({ name: 'ליגת הנגב', season: '2026' }), 'ליגת הנגב 2026');
});

test('Content-Disposition carries the Hebrew name and an ASCII fallback, and reads back', () => {
  const nice = 'תחרות 2 - תוצאות - 18.12.2026.pdf';
  const h = disposition(nice, 'race-results-40.pdf');
  assert.match(h, /^attachment; filename="race-results-40\.pdf"; filename\*=UTF-8''/);
  assert.equal(nameFromDisposition(h), nice);
  assert.equal(nameFromDisposition('attachment; filename="plain.csv"'), 'plain.csv');
  assert.equal(nameFromDisposition(''), '');
});

test('bib + result sheet: by the result, not by the clock at the line', () => {
  const { bibResultRows } = require('../server/results-pdf');
  const gun10 = '2026-12-18T05:10:43.700Z', gun5 = '2026-12-18T05:10:40.300Z'; // 5K gunned 3.4 s earlier
  const row = (bib, wave, ms, extra = {}) => ({ bib, status: 'finished', laps: 1, elapsed_ms: ms, elapsed: String(ms), wave_started_at: wave, wave_gun_offset_ms: 0, ...extra });
  const results = [
    row('702', gun5, 3094400),  // 51:34.4, at the line first
    row('353', gun10, 3092500), // 51:32.5
    row('312', gun10, 3094200), // 51:34.2
    { bib: '400', status: 'DNF', laps: 0 },
    { bib: '999', status: 'DNS', league_no_show: true },
  ];
  const { rows, finished, out } = bibResultRows({ sport: 'Running' }, results);
  assert.deepEqual(rows.map((r) => r.bib), ['353', '312', '702', '400']);
  assert.deepEqual(rows.map((r) => r.n), [1, 2, 3, '']);
  assert.equal(rows[3].time, 'DNF');
  assert.equal(finished, 3);
  assert.equal(out, 1, 'a league rider who never raced is left out');
});
