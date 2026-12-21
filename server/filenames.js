'use strict';

/**
 * Download file names a person can read: what the file is about, what it is,
 * and when — "תחרות 2 אמפי פארק נחל בש - תוצאות - 18.12.2026.pdf" rather than
 * "race-results-40.pdf". The same name reaches the website's downloads, the
 * bot's documents and the emailed attachments, through Content-Disposition.
 *
 * filename* carries the Hebrew (RFC 5987); filename keeps a plain ASCII one
 * for any client that cannot read it.
 */

const KIND = {
  results: 'תוצאות',
  arrivals: 'ביב ותוצאה',
  teampoints: 'ניקוד קבוצתי',
  individual: 'דירוג אישי',
  team: 'דירוג קבוצתי',
  taps: 'יומן חציות',
  correction: 'תוצאות לתיקון',
  startlist: 'רשימת זינוק',
  reads: 'קריאות',
  leaderboard: 'טבלת דירוג',
};

const TZ = process.env.RACE_TZ || 'Asia/Jerusalem';
const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });

/** 18.12.2026 for an ISO date (the race's day in Israel); '' when there is none. */
function dateTag(iso) {
  if (!iso) return '';
  const d = new Date(/[TZ]/.test(String(iso)) ? iso : String(iso).replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '';
  return dayFmt.format(d).replace(/\//g, '.');
}

/** The characters no file system takes, and quotes, out; spaces tidied. */
function clean(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
}

/**
 * "<about> - <kind> - <date>.<ext>". The subject is cut so the whole name
 * stays around 100 characters.
 */
function niceName(about, kind, dateIso, ext) {
  const k = KIND[kind] || clean(kind);
  const date = dateTag(dateIso);
  const tail = ` - ${k}${date ? ` - ${date}` : ''}.${ext}`;
  const head = clean(about).slice(0, Math.max(20, 100 - tail.length)).trim() || 'VeloGrip';
  return head + tail;
}

/** The Content-Disposition value: the readable name, and an ASCII fallback. */
function disposition(nice, ascii) {
  const plain = String(ascii || 'download').replace(/[^\x20-\x7e]|"/g, '');
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(nice)}`;
}

/** The readable name back out of a Content-Disposition header ('' if none). */
function nameFromDisposition(header) {
  const h = String(header || '');
  const star = h.match(/filename\*=UTF-8''([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1].trim()); } catch { /* fall through */ } }
  const plain = h.match(/filename="([^"]+)"/i);
  return plain ? plain[1] : '';
}

/** A league as a file is about it: its name, and the season unless the name says it already. */
function leagueAbout(league) {
  const name = String((league && league.name) || 'League');
  const season = String((league && league.season) || '').trim();
  return season && !name.includes(season) ? `${name} ${season}` : name;
}

module.exports = { leagueAbout, niceName, disposition, nameFromDisposition, dateTag, KIND };
