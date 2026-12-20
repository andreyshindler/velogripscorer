'use strict';

// Download names a person can read: "<race> - <what> - <date>.<ext>".

const test = require('node:test');
const assert = require('node:assert/strict');
const { niceName, disposition, nameFromDisposition, leagueAbout, dateTag } = require('../server/filenames');

test('race, kind and the race day in Israel', () => {
  assert.equal(niceName('תחרות 2 אמפי פארק נחל ב"ש', 'results', '2026-12-18T05:00:00Z', 'pdf'),
    'תחרות 2 אמפי פארק נחל בש - תוצאות - 18.12.2026.pdf');
  assert.equal(niceName('Race', 'arrivals', '2026-12-18T05:00:00Z', 'pdf'), 'Race - סדר הגעה - 18.12.2026.pdf');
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
