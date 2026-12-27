'use strict';

// Telegram start-list bot.
//
// A thin Telegram front-end over the app's own HTTP API: it lets ONE trusted
// operator (allowlisted by Telegram user id) browse a race's start list and
// add / edit / delete racers and pull the results CSV — the same operations the
// web "Manage" tab performs. All writes go through the organizer-only /api
// endpoints (reusing their validation, two-chip sync and audit logging); the
// bot authenticates as the admin account.
//
// The message-handling core (createBotCore/handleUpdate) is IO-free and unit
// tested by injecting a fake `send` and a supertest-backed `api`. The transport
// (startBot) does the real long-poll loop and only runs when TELEGRAM_BOT_TOKEN
// is set, so tests and default deployments never spin it up.

const { db, auditLog } = require('./db');
const { logActivity } = require('./activity-log');
const { signToken } = require('./auth');
const { getContest, isOrganizer } = require('./routes/contests');
const { computeRaceResults, genderLabelG } = require('./race-results');
const { nameFromDisposition } = require('./filenames');
const { compareCategories } = require('./league-scoring');
const defaultMailer = require('./mailer');

const EPC_RE = /^[0-9A-Fa-f]{4,64}$/;
const FIELD_LABELS = {
  participant: 'Name', bib: 'Bib', category: 'Category', distance: 'Distance',
  team: 'Team', gender: 'Gender', racer_status: 'Status', wave: 'Wave', epc: 'Chip EPC',
};

// ---------- access gate ----------

function allowedIds() {
  return new Set(String(process.env.TELEGRAM_ALLOWED_USER_IDS || '')
    .split(',').map((s) => s.trim()).filter(Boolean));
}
function isAllowed(userId) {
  const ids = allowedIds();
  return ids.size > 0 && ids.has(String(userId));
}

// The bot acts as the admin account (admins are organizers of every race).
function actingUser() {
  const email = (process.env.ADMIN_EMAIL || '').toLowerCase();
  return (email && db.prepare("SELECT * FROM users WHERE email = ? AND role = 'admin'").get(email))
    || db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get()
    || null;
}

// ---------- session store ----------

function getSession(chatId) {
  const row = db.prepare('SELECT * FROM telegram_sessions WHERE chat_id = ?').get(String(chatId));
  return row || { chat_id: String(chatId), active_contest_id: null, state: '' };
}
function saveSession(chatId, { active_contest_id, state }) {
  db.prepare(
    `INSERT INTO telegram_sessions (chat_id, active_contest_id, state, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT (chat_id) DO UPDATE SET active_contest_id = excluded.active_contest_id,
       state = excluded.state, updated_at = excluded.updated_at`
  ).run(String(chatId), active_contest_id ?? null, state || '');
}
function setActive(chatId, contestId) {
  const s = getSession(chatId);
  saveSession(chatId, { active_contest_id: contestId, state: s.state });
}
function setState(chatId, stateObj) {
  const s = getSession(chatId);
  saveSession(chatId, { active_contest_id: s.active_contest_id, state: stateObj ? JSON.stringify(stateObj) : '' });
}
function getState(chatId) {
  const s = getSession(chatId);
  try { return s.state ? JSON.parse(s.state) : null; } catch { return null; }
}

// ---------- runner (self-service, approval-gated) store ----------
//
// A separate identity from telegram_sessions (the operator's per-chat state):
// runners live in the `runners` table so operator-only broadcasts never reach
// them. Status/bib together encode the flow — see db.js.

function getRunner(chatId) {
  return db.prepare('SELECT * FROM runners WHERE chat_id = ?').get(String(chatId)) || null;
}
function upsertRunner(chatId, fields) {
  const cur = getRunner(chatId) || { tg_user_id: '', tg_name: '', name: '', bib: '', league_id: null, status: 'pending' };
  const next = { ...cur, ...fields };
  db.prepare(
    `INSERT INTO runners (chat_id, tg_user_id, tg_name, name, bib, league_id, status)
     VALUES (@chat_id, @tg_user_id, @tg_name, @name, @bib, @league_id, @status)
     ON CONFLICT(chat_id) DO UPDATE SET tg_user_id=excluded.tg_user_id, tg_name=excluded.tg_name,
       name=excluded.name, bib=excluded.bib, league_id=excluded.league_id, status=excluded.status`
  ).run({
    chat_id: String(chatId), tg_user_id: next.tg_user_id || '', tg_name: next.tg_name || '',
    name: next.name || '', bib: next.bib || '', league_id: next.league_id ?? null, status: next.status || 'pending',
  });
  return getRunner(chatId);
}
function setRunnerDecision(chatId, status, leagueId, adminId) {
  db.prepare(`UPDATE runners SET status=?, league_id=?, decided_at=datetime('now'), decided_by=? WHERE chat_id=?`)
    .run(status, leagueId ?? null, String(adminId || ''), String(chatId));
}

// Active leagues whose attached races include this bib -> [{id, name}].
function activeLeagueIdsForBib(bib) {
  return db.prepare(
    `SELECT DISTINCT l.id AS id, l.name AS name
       FROM league_races lr JOIN leagues l ON l.id = lr.league_id
       JOIN tag_assignments t ON t.contest_id = lr.contest_id
      WHERE l.status = 'active' AND TRIM(t.bib) = ?`
  ).all(String(bib).trim());
}
function runnerLeagueId(runner) {
  if (runner.league_id) return runner.league_id;
  const cands = activeLeagueIdsForBib(runner.bib);
  return cands.length ? cands[0].id : null;
}
function leagueRaceRows(leagueId) {
  return db.prepare(
    `SELECT lr.round, c.id AS contest_id, c.title, c.start_at, c.end_at, c.status
       FROM league_races lr JOIN contests c ON c.id = lr.contest_id
      WHERE lr.league_id = ? ORDER BY lr.round, datetime(c.start_at)`
  ).all(leagueId);
}
// The other races of this race's league(s) that are still to come (not
// finished), in date order — where a racer added late should be added too.
function otherLeagueRaces(contestId) {
  return db.prepare(
    `SELECT DISTINCT c.id, c.title, c.start_at
       FROM league_races me
       JOIN league_races lr ON lr.league_id = me.league_id
       JOIN contests c ON c.id = lr.contest_id
      WHERE me.contest_id = ? AND lr.contest_id != ? AND c.status != 'finished'
      ORDER BY datetime(c.start_at), c.id`
  ).all(contestId, contestId);
}
// Riders on any of a league's races who are missing from its races still to
// come — a rider added to one round late, who the later rounds never got.
// Races still to come with no start list at all are reported apart: they are
// not ready yet, and filling them with the whole roster is not this.
function leagueGaps(leagueId) {
  const races = db.prepare(
    `SELECT c.id, c.title, c.status FROM league_races lr JOIN contests c ON c.id = lr.contest_id
      WHERE lr.league_id = ? ORDER BY datetime(c.start_at), c.id`
  ).all(leagueId);
  const bibsOf = new Map();
  const riders = new Map(); // bib -> { bib, name, source } (latest race wins)
  for (const r of races) {
    const rows = db.prepare(
      `SELECT TRIM(bib) AS bib, participant FROM tag_assignments WHERE contest_id = ? AND TRIM(bib) != ''`
    ).all(r.id);
    bibsOf.set(r.id, new Set(rows.map((x) => x.bib)));
    for (const x of rows) riders.set(x.bib, { bib: x.bib, name: x.participant || '', source: r.id });
  }
  const toCome = races.filter((r) => r.status !== 'finished');
  const upcoming = toCome.filter((r) => bibsOf.get(r.id).size > 0);
  const empty = toCome.filter((r) => bibsOf.get(r.id).size === 0);
  const gaps = [];
  for (const rider of riders.values()) {
    const missing = upcoming.filter((u) => !bibsOf.get(u.id).has(rider.bib));
    if (missing.length) gaps.push({ ...rider, missing });
  }
  gaps.sort((a, b) => (Number(a.bib) || 0) - (Number(b.bib) || 0) || a.bib.localeCompare(b.bib));
  return { gaps, upcoming, empty };
}
function leagueName(id) {
  const l = db.prepare('SELECT name FROM leagues WHERE id = ?').get(id);
  return l ? l.name : '';
}
function adminChatIds() { return [...allowedIds()]; }

function displayName(from) {
  return [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || String(from.id);
}
function fmtWhen(iso) {
  return new Date(iso).toLocaleString('he-IL',
    { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}
function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('he-IL', { day: 'numeric', month: 'long', year: 'numeric' });
}
function raceStatusLabel(r) {
  if (r.status === 'finished') return 'הסתיים';
  const now = Date.now();
  const s = Date.parse(r.start_at), e = r.end_at ? Date.parse(r.end_at) : s;
  if (now >= s && now <= e) return 'במהלך המרוץ';
  if (now < s) return 'מתוכנן';
  return 'ממתין לתוצאות';
}

// Runner-facing UI (Hebrew).
const RUNNER_LABELS = {
  '🏁 הדירוג שלי': 'ranking', '🎽 המרוץ האחרון': 'last',
  '📋 כל המרוצים': 'races', '🏆 דירוג קבוצתי': 'team',
};
function runnerKeyboard() {
  return {
    keyboard: [
      [{ text: '🏁 הדירוג שלי' }, { text: '🎽 המרוץ האחרון' }],
      [{ text: '📋 כל המרוצים' }, { text: '🏆 דירוג קבוצתי' }],
    ],
    resize_keyboard: true, is_persistent: true,
  };
}
const R_MSG = {
  askBib: 'שלום! 👋\nכדי לצפות בתוצאות ובדירוג שלך, שלח/י את מספר החזה (Bib) שלך:',
  badBib: 'שלח/י מספר חזה תקין (ספרות בלבד).',
  askName: 'מה השם המלא שלך? (כדי שהמארגן יזהה אותך)',
  badName: 'שלח/י את שמך המלא (טקסט).',
  sent: (bib, name) => `✅ תודה, ${esc(name)} (מספר חזה #${esc(bib)}).\n⏳ הבקשה נשלחה למארגן לאישור — תקבל/י הודעה כשהיא תאושר.`,
  waiting: '⏳ בקשתך ממתינה לאישור המארגן.',
  declined: '❌ הבקשה שלך לא אושרה. אפשר לפנות למארגן.',
  approved: '🎉 אושרת! בחר/י פעולה מהתפריט שבתחתית המסך:',
  menuHint: 'בחר/י פעולה מהתפריט למטה:',
  noLeague: 'מספר החזה שלך עדיין לא משויך לליגה פעילה. נסה/י שוב מאוחר יותר.',
  noResults: 'אין עדיין תוצאות במרוץ שהסתיים.',
  noRow: (bib) => `לא נמצאה תוצאה עבור מספר חזה #${esc(bib)} במרוץ האחרון.`,
  noRaces: 'אין עדיין מרוצים בליגה.',
  noTeams: 'אין עדיין דירוג קבוצות בליגה.',
  noTeamHint: 'ℹ️ הקבוצה שלך לא זוהתה לפי מספר החזה — מוצג דירוג כל הקבוצות.',
  loadFail: '⚠️ לא ניתן לטעון את הנתונים כרגע.',
};
const STATUS_HE = { DNS: 'לא זינק (DNS)', DNF: 'לא סיים (DNF)', DSQ: 'נפסל (DSQ)', on_course: 'על המסלול', not_started: 'טרם זינק' };

// Right-to-Left Mark. Runner messages often start a line with an emoji (a
// neutral char), which makes Telegram left-align the whole Hebrew message.
// Prefixing each line with a strong RTL character forces right alignment.
const RLM = '‏';
const rtl = (s) => String(s).split('\n').map((l) => RLM + l).join('\n');
// Right-align every fixed Hebrew string once (functions like `sent` are wrapped
// at their call site).
for (const k of Object.keys(R_MSG)) if (typeof R_MSG[k] === 'string') R_MSG[k] = rtl(R_MSG[k]);

// ---------- small helpers ----------

// A place picked on the map before 26.12.2026 was stored with its districts;
// only the place is said (as on the site: shortPlace in public/app.js).
function shortPlace(loc) {
  const parts = String(loc || '').split(',').map((x) => x.trim()).filter(Boolean);
  return parts.slice(1).some((x) => /(sub-?)?district$/i.test(x) || /^(נפת|מחוז) /.test(x)) ? parts[0] : String(loc || '');
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function kb(rows) { return { inline_keyboard: rows }; }
// Telegram caps callback_data at 64 BYTES and rejects the whole message with
// BUTTON_DATA_INVALID above it — which surfaced to the operator as nothing more
// than "⚠️ Something went wrong." Hebrew costs two bytes a character, so a wave
// name of about thirty characters was enough. Never put free text in here: use
// an id and look the text up. TG_CALLBACK_LIMIT is asserted in the tests.
const TG_CALLBACK_LIMIT = 64;
function btn(text, data) { return { text, callback_data: data }; }

// Group labels. These are no longer ON the keyboard, but a phone that still
// shows the grouped keyboard keeps working: tapping one opens its inline
// sub-menu (see openMenu), and the keyboard refreshes the next time the bot
// sends one (/start, /help, picking a race).
const CATEGORY = {
  '🏁 Race': 'race', '👤 Start list': 'startlist', '⚙️ Setup': 'setup', '📊 Results': 'results',
};
// A persistent reply keyboard so the argument-less commands are one tap away.
// The labels map back to their slash commands in handleText.
const COMMAND_LABELS = {
  '❓ Help': '/help',
  '🏁 Races': '/races', '📋 List': '/list', '➕ Add': '/add', '✏️ Edit': '/edit', '🔁 Laps': '/laps',
  '👥 Marshals': '/operators', '📄 CSV': '/csv', '📑 PDF': '/pdf', '🏆 League': '/league',
  '🔗 Link': '/link', '📈 Stats': '/stats', '🔒 Private': '/private', '🔎 Chip': '/whois',
};
// One button per action. Grouping them behind 🏁 Race / 👤 Start list /
// ⚙️ Setup / 📊 Results tidied the keyboard but put the things reached most
// often at a race — the roster, the CSV, the PDF — two taps deep, which is
// slower exactly when there is least time to spare.
/** A race's sport, short and with its emoji: "🚵 MTB XCO", "🏃 Running". */
function sportShort(sport) {
  const s = String(sport || '').trim();
  if (!s) return '';
  if (/^mtb/i.test(s)) {
    const disc = (s.match(/\(([^)]+)\)/) || [])[1];
    return `🚵 MTB${disc ? ` ${disc}` : ''}`;
  }
  if (/run|ריצה|trail/i.test(s)) return `🏃 ${s}`;
  if (/road|gravel|cycl|bike|אופניים/i.test(s)) return `🚴 ${s}`;
  return `🏅 ${s}`;
}

/** "🔒 " before a private race's name in the bot's race lists. */
function privMark(r) {
  return r && r.visibility === 'private' ? '🔒 ' : '';
}

function mainKeyboard() {
  return {
    keyboard: [
      [{ text: '🏁 Races' }, { text: '📋 List' }],
      [{ text: '➕ Add' }, { text: '✏️ Edit' }, { text: '🔎 Chip' }],
      [{ text: '📄 CSV' }, { text: '📑 PDF' }],
      [{ text: '🏆 League' }, { text: '🔗 Link' }],
      [{ text: '🔒 Private' }, { text: '📈 Stats' }, { text: '❓ Help' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

// Canonical Male/Female from the spellings in race-results.js; anything it
// does not know is passed through as typed, so an operator's own wording is
// never silently discarded.
function normGender(raw) {
  return genderLabelG(raw) || String(raw || '').trim();
}
function normStatus(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return ['DNS', 'DNF', 'DSQ'].includes(s) ? s : '';
}
// The readers emit full 96-bit (24 hex char) EPCs, so every chip id the bot
// stores is left-padded with zeros to that width — a racer added by bib gets
// the bib as a zero-padded EPC (e.g. 101 -> 000000000000000000000101), which is
// exactly what a tag encoded with that number reads back as.
const EPC_LEN = 24;
function padEpc(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return s.length >= EPC_LEN ? s : s.padStart(EPC_LEN, '0');
}
function syntheticEpc(bib) {
  return padEpc(String(bib).trim());
}
/**
 * A chip id as the operator reads it off the band. These chips are a short
 * number zero-padded to 24 — 000000000000000000009866 is "9866" — so printing
 * all 24 is a wall of zeros around the four characters that matter.
 *
 * Stripping the padding is also exactly what can be typed back: padEpc puts
 * the zeros in front again. A chip that is NOT mostly padding cannot be typed
 * short, so it shows as a tail behind an ellipsis to say so.
 */
function shortEpc(epc) {
  const full = String(epc || '').toUpperCase();
  const bare = full.replace(/^0+/, '');
  if (!bare) return '0';
  if (bare.length <= 8) return bare;          // a number chip: type it as-is
  return `…${full.slice(-6)}`;                // a real EPC: shown, not typeable
}

// Parse "bib=101 name=Jane Doe cat=M40 dist=10k team=Aces gender=F" — values may
// contain spaces; a new token starts only at a known "key=".
function parseFields(str) {
  const KEYS = ['bib', 'name', 'participant', 'cat', 'category', 'dist', 'distance', 'team', 'gender', 'epc', 'status', 'wave'];
  const re = new RegExp(`(?:^|\\s)(${KEYS.join('|')})=`, 'gi');
  const toks = [];
  let m;
  while ((m = re.exec(str))) toks.push({ key: m[1].toLowerCase(), vStart: m.index + m[0].length, mStart: m.index });
  const out = {};
  for (let i = 0; i < toks.length; i++) {
    const end = i + 1 < toks.length ? toks[i + 1].mStart : str.length;
    let key = toks[i].key;
    if (key === 'cat') key = 'category';
    if (key === 'dist') key = 'distance';
    if (key === 'name') key = 'participant';
    if (key === 'status') key = 'racer_status';
    out[key] = str.slice(toks[i].vStart, end).trim();
  }
  return out;
}

function racerLine(r) {
  const bits = [`#${esc(r.bib || '?')}`, esc(r.participant)];
  const tail = [r.category, r.distance, r.gender, r.wave_name && `🚩${r.wave_name}`]
    .filter(Boolean).map(esc).join(' · ');
  if (tail) bits.push(`<i>${tail}</i>`);
  // The chip, short. Without it there was nowhere at all to look up what a
  // racer is carrying, which is the first thing asked when one goes wrong.
  const chips = (r.epcs && r.epcs.length ? r.epcs : [r.epc]).filter(Boolean);
  if (chips.length) bits.push(`🏷 ${chips.map((e) => esc(shortEpc(e))).join(' + ')}`);
  if (r.racer_status) bits.push(`[${esc(r.racer_status)}]`);
  if (SOURCE_LABEL[r.source]) bits.push(`${SOURCE_MARK[r.source] || '📄'} from ${SOURCE_LABEL[r.source]}`);
  return bits.join(' — ');
}

// Numeric bib order (non-numeric bibs sort last).
function bibNum(bib) {
  const n = parseInt(String(bib), 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}
// Where a racer came from (tag_assignments.source). A racer from the uploaded
// file is the normal case and carries no mark; '' is a racer added before the
// source was recorded, also unmarked — unknown, not "from the file".
const SOURCE_MARK = { bot: '🤖', web: '✍️', copy: '📋', app: '📱' };
const SOURCE_LABEL = { file: 'file', bot: 'bot', web: 'web', copy: 'copied', app: 'app' };
function sourceMark(r) {
  const m = SOURCE_MARK[r && r.source];
  return m ? `${m} ` : '';
}
/** "📄 59 file · 🤖 1 bot" — '' when no racer has a recorded source. */
function sourceSummary(racers) {
  const n = {};
  for (const r of racers) if (SOURCE_LABEL[r.source]) n[r.source] = (n[r.source] || 0) + 1;
  const order = ['file', 'bot', 'web', 'copy', 'app'];
  const parts = order.filter((k) => n[k]).map((k) => `${k === 'file' ? '📄' : SOURCE_MARK[k]} ${n[k]} ${SOURCE_LABEL[k]}`);
  const unknown = racers.length - Object.values(n).reduce((a, b) => a + b, 0);
  if (!parts.length) return '';
  if (unknown) parts.push(`${unknown} earlier`);
  return parts.join(' · ');
}

// One compact line per rider: bib + name + category (+ status). Everything on a
// single line; full details are one tap away via /edit <bib>.
function racerCompact(r) {
  const cat = r.category ? `  <i>${esc(r.category)}</i>` : '';
  const status = r.racer_status ? ` [${esc(r.racer_status)}]` : '';
  // The chip, short enough to sit on the line: "9866", not the 24 characters
  // it is stored as. /list <bib> is how an operator looks one up at the mat.
  const chips = (r.epcs && r.epcs.length ? r.epcs : [r.epc]).filter(Boolean);
  const tag = chips.length ? `  🏷 ${chips.map((e) => esc(shortEpc(e))).join('+')}` : '';
  return `${sourceMark(r)}<b>#${esc(r.bib || '?')}</b> ${esc(r.participant || '')}${cat}${tag}${status}`;
}
// A one-glance breakdown: riders per distance/category, plus the gender split.
function rosterSummary(racers) {
  const dist = {}, gen = {};
  for (const r of racers) {
    const d = r.distance || r.category || '—';
    dist[d] = (dist[d] || 0) + 1;
    if (r.gender) gen[r.gender] = (gen[r.gender] || 0) + 1;
  }
  const dS = Object.entries(dist).map(([k, v]) => `${esc(k)}: ${v}`).join(' · ');
  const gS = Object.entries(gen).map(([k, v]) => `${esc(k)} ${v}`).join(' · ');
  return [dS, gS].filter(Boolean).join('   —   ');
}

const HELP = [
  '<b>VeloGrip start-list bot</b>',
  '',
  'Use the buttons below — <b>🏁 Races · 📋 List · ➕ Add · 📄 CSV · 📑 PDF · 🏆 League</b> — or type a command:',
  '',
  '/races — browse races by league (or /races &lt;text&gt; to search all)',
  '/list [text] — show racers (optionally filtered)',
  '/add — add a racer (guided), or one line:',
  '   <code>/add bib=101 name=Jane Doe cat=M40 dist=10k gender=F team=Aces wave=Elite epc=E28011</code>',
  '/edit — ✏️ then send a bib, or part of a name',
  '/edit &lt;bib&gt; — edit a racer (buttons: name, bib, category, distance, team, gender, wave, chip, status), or:',
  '   <code>/edit 101 name=New Name cat=M45 wave=Sport epc=E280A1</code>',
  '/chip &lt;bib&gt; &lt;chip&gt; — swap a racer\'s chip (lost or broken)',
  '/chip2 &lt;bib&gt; &lt;chip&gt; — give a racer a SECOND chip; either read counts',
  '/del &lt;bib&gt; — remove a racer',
  '/laps — number of laps per distance (checkpoints cap taps by it):',
  '   <code>/laps 3</code> (all distances) · <code>/laps MTB 4</code> (one) · <code>/laps 0</code> (clear)',
  '/operators — checkpoint marshals: list, pick one to add, or <code>/operators email</code>',
  '/csv — download the results CSV',
  '/pdf — download the results PDF',
  '/league — season league standings + CSV/PDF',
  '/link — the race\'s public link, to forward to spectators (sent by itself when the race goes live)',
  '/arrivals — 🏁 PDF of bib + result, ranked by time, to send to the race organizer',
  '/whois &lt;chip&gt; — 🔎 is this chip registered? To whom, in which races and sports (all races, not just the selected one)',
  '/private — 🔒 hide the race (page, results, league points) until the results are checked, and back to public',
  '/stats — site traffic: visitors, views, who is watching now (a weekly summary comes by itself on Sunday 09:00, and each race\'s audience after it ends)',
  '/emails — manage the email recipients (add / remove)',
  '/whoami — show your Telegram id',
  '/cancel — abort the current step',
].join('\n');

// ---------- core (IO injected) ----------

// When both an operator bot and a runner bot run in one process, cross-bot
// messages must land on the right one: the runner's Approve/Reject prompt goes
// to admins on the OPERATOR bot; the approval welcome goes to the runner on the
// RUNNER bot. startBot registers each bot's sender here. In a single-bot
// deployment the missing side is null and callers fall back to their own send.
const botSenders = { operator: null, runner: null };

// `role` = 'operator' (the full admin bot, also serves runners) or 'runner'
// (a second bot that serves ONLY the runner flow to everyone). `crossSend`
// overrides the registry in tests.
function createBotCore({ api, send, role = 'operator', crossSend, mailer = defaultMailer } = {}) {
  const adminSend = () => (crossSend && crossSend.operator) || botSenders.operator || send;
  const runnerBotSend = () => (crossSend && crossSend.runner) || botSenders.runner || send;
  const token = () => {
    const u = actingUser();
    return u ? signToken(u) : null;
  };
  const A = (method, path, body) => api(method, path, { token: token(), body });

  async function activeContest(chatId) {
    const id = getSession(chatId).active_contest_id;
    if (!id) return null;
    const c = getContest(id);
    if (!c || !isOrganizer(c, actingUser())) return null;
    return c;
  }
  const needRace = async (chatId) => {
    const c = await activeContest(chatId);
    if (!c) { await send.message(chatId, 'No race selected. Use /races to pick one.'); return null; }
    return c;
  };

  async function listRacers(contestId) {
    const res = await A('GET', `/contests/${contestId}/tags`);
    return (res.json && res.json.tags) || [];
  }
  const findRacer = (racers, bib) => racers.find((r) => String(r.bib) === String(bib));

  // Upsert a racer object (must carry epc, and epc2 for two-chip) via the API.
  async function upsertRacer(contestId, r, { expectNew = false } = {}) {
    const body = {
      // Creating, not re-saving: the server must refuse a chip that already
      // belongs to somebody rather than quietly hand it over.
      ...(expectNew ? { expect_new: true } : {}),
      epc: (r.epcs && r.epcs[0]) || r.epc,
      epc2: (r.epcs && r.epcs[1]) || '',
      bib: r.bib || '', participant: r.participant || '',
      category: r.category || '', distance: r.distance || '',
      team: r.team || '', gender: r.gender || '',
      racer_status: r.racer_status || '', wave_id: r.wave_id || null,
      age: r.age || '', email: r.email || '',
      // A racer read back from the server carries its own source and keeps it
      // (an edit that re-creates the row); a new one is the bot's.
      source: r.source !== undefined ? r.source : 'bot',
    };
    return A('POST', `/contests/${contestId}/tags`, body);
  }

  /**
   * Swap or add one chip on a racer. Returns true when the chip is bound.
   * The server does it in a transaction and refuses a chip somebody else holds;
   * this reports either outcome in the terms the operator is standing in — who
   * has the chip, and what to do about it.
   */
  async function applyChip(chatId, contestId, bib, epc, mode) {
    const res = await A('POST', `/contests/${contestId}/chips`, { bib, epc, mode });
    const j = res.json || {};
    if (res.status === 409 && j.held_by_bib) {
      await send.message(chatId, `⚠️ Chip <code>${esc(shortEpc(epc))}</code> is already on `
        + `#${esc(j.held_by_bib)} ${esc(j.held_by || '')}.\n`
        + `Free it first: <code>/chip ${esc(j.held_by_bib)}</code> with a different chip, or /del that racer.`);
      return false;
    }
    if (res.status >= 400) {
      await send.message(chatId, `⚠️ ${esc(j.error || 'chip change failed')}`);
      return false;
    }
    if (j.unchanged) {
      await send.message(chatId, `ℹ️ #${esc(bib)} ${esc(j.participant || '')} already carries that chip.`);
      return true;
    }
    const all = (j.epcs || []).map((e) => `<code>${esc(shortEpc(e))}</code>`).join(' + ');
    await send.message(chatId, `✅ #${esc(bib)} ${esc(j.participant || '')} — `
      + `${mode === 'add' ? 'chip added' : 'chip replaced'}: ${all}`);
    return true;
  }

  // ---- commands ----

  async function cmdRaces(chatId, query) {
    const q = String(query || '').trim().toLowerCase();
    if (q) { // "/races <text>" still searches every race by name
      const rows = db.prepare("SELECT id, title, status, visibility FROM contests WHERE kind = 'race' ORDER BY datetime(start_at) DESC LIMIT 60").all()
        .filter((r) => String(r.title).toLowerCase().includes(q));
      if (!rows.length) { await send.message(chatId, 'No races match.'); return; }
      const buttons = rows.slice(0, 20).map((r) => [btn(`${privMark(r)}${r.title} (${r.status})`.slice(0, 60), `use:${r.id}`)]);
      await send.message(chatId, 'Pick a race:', { reply_markup: kb(buttons) });
      return;
    }
    // No query: browse by league first, then drill into a league's races.
    const leagues = db.prepare(
      `SELECT l.id, l.name, l.season, l.is_test, COUNT(lr.contest_id) AS n
         FROM leagues l JOIN league_races lr ON lr.league_id = l.id
        WHERE l.status != 'archived'
        GROUP BY l.id ORDER BY l.created_at DESC`).all();
    const ungrouped = db.prepare(
      "SELECT COUNT(*) AS n FROM contests WHERE kind = 'race' AND id NOT IN (SELECT contest_id FROM league_races)").get().n;
    if (!leagues.length) return listRacesFlat(chatId, 'all'); // no leagues yet -> flat list
    // The real leagues first, each its own button. The test leagues share one
    // "🧪 Test leagues" button: listed one by one they took as much room as the
    // leagues being raced, on the screen opened most.
    const tests = leagues.filter((l) => l.is_test);
    const rows = leagues.filter((l) => !l.is_test).map((l) => [btn(raceLeagueLabel(l), `rl:${l.id}`)]);
    if (ungrouped) rows.push([btn(`🏁 Races without a league (${ungrouped})`, 'rl:none')]);
    // Every race in one list, newest first. Without it the races are only ever
    // reachable a league at a time, which reads as "the bot has one race".
    const total = db.prepare("SELECT COUNT(*) AS n FROM contests WHERE kind = 'race'").get().n;
    const last = [];
    if (tests.length) last.push(btn(`🧪 Test leagues (${tests.length})`, 'rltests'));
    if (total) last.push(btn(`🏁 All races (${total})`, 'rl:all'));
    if (last.length) rows.push(last);
    await send.message(chatId, 'Pick a league, or browse them all:', { reply_markup: kb(rows) });
  }

  function raceLeagueLabel(l) {
    return `${l.is_test ? '🧪' : '🏆'} ${l.name}${l.season ? ` (${l.season})` : ''} — ${l.n}`.slice(0, 60);
  }

  /** The test leagues behind the one 🧪 button on /races. */
  async function raceTestLeagues(chatId) {
    const tests = db.prepare(
      `SELECT l.id, l.name, l.season, l.is_test, COUNT(lr.contest_id) AS n
         FROM leagues l JOIN league_races lr ON lr.league_id = l.id
        WHERE l.status != 'archived' AND l.is_test = 1
        GROUP BY l.id ORDER BY l.created_at DESC`).all();
    if (!tests.length) { await send.message(chatId, 'No test leagues.'); return; }
    const rows = tests.map((l) => [btn(raceLeagueLabel(l), `rl:${l.id}`)]);
    rows.push([btn('🔙 Leagues', 'racesback')]);
    await send.message(chatId, '🧪 Test leagues — pick one:', { reply_markup: kb(rows) });
  }

  // The races for one league (rl:<id>), the ungrouped ones (rl:none), or all of
  // them (rl:all) — each row a `use:<id>` button.
  const RACE_PAGE = 25;
  async function listRacesFlat(chatId, leagueId) {
    let rows;
    if (leagueId === 'none') {
      rows = db.prepare(
        `SELECT id, title, status, visibility FROM contests
          WHERE kind = 'race' AND id NOT IN (SELECT contest_id FROM league_races)
          ORDER BY datetime(start_at) DESC LIMIT 40`).all().map((r) => ({ ...r, label: `${privMark(r)}${r.title} (${r.status})` }));
    } else if (leagueId && leagueId !== 'all') {
      rows = db.prepare(
        `SELECT c.id, c.title, c.status, c.visibility, lr.round FROM league_races lr JOIN contests c ON c.id = lr.contest_id
          WHERE lr.league_id = ? ORDER BY lr.round, datetime(c.start_at)`).all(leagueId)
        .map((r) => ({ ...r, label: `${privMark(r)}R${r.round} · ${r.title} (${r.status})` }));
    } else {
      rows = db.prepare("SELECT id, title, status, visibility FROM contests WHERE kind = 'race' ORDER BY datetime(start_at) DESC LIMIT 60").all()
        .map((r) => ({ ...r, label: `${privMark(r)}${r.title} (${r.status})` }));
    }
    if (!rows.length) { await send.message(chatId, 'No races here yet.'); return; }
    const buttons = rows.slice(0, RACE_PAGE).map((r) => [btn(r.label.slice(0, 60), `use:${r.id}`)]);
    if (leagueId) buttons.push([btn('🔙 Leagues', 'racesback')]); // back to the league picker
    // Say so when the list is cut off, rather than letting it look complete.
    const more = rows.length > RACE_PAGE
      ? ` — showing the first ${RACE_PAGE} of ${rows.length}, use <code>/races &lt;text&gt;</code> to search`
      : '';
    await send.message(chatId, `Pick a race (${rows.length})${more}:`, { reply_markup: kb(buttons) });
  }

  async function useRace(chatId, id) {
    const c = getContest(id);
    if (!c || !isOrganizer(c, actingUser())) { await send.message(chatId, 'Race not found.'); return; }
    setActive(chatId, c.id);
    const racers = await listRacers(c.id);
    const priv = c.visibility === 'private' ? '\n🔒 <b>Private</b> — hidden from the public. /private to publish it.' : '';
    await send.message(chatId, `✅ Managing <b>${esc(c.title)}</b> — ${racers.length} racer(s).${priv}\nUse the buttons below, or /edit &lt;bib&gt; · /del &lt;bib&gt;.`, { reply_markup: mainKeyboard() });
  }

  // ---- chip lookup: is this chip taken, and by whom? ----
  // Across EVERY race, not just the selected one, and with no race selected at
  // all: the question comes up with a box of bands on the table before any
  // race is set up ("is 9866 free, or is it Dana's from the running league?").
  // It only reads; handing the chip out is still /add or /chip.
  const WHOIS_MAX = 15;
  async function cmdWhois(chatId, arg) {
    const raw = String(arg || '').replace(/\s+/g, '').toUpperCase();
    if (!raw) {
      setState(chatId, { flow: 'whois' });
      await send.message(chatId, '🔎 Send the chip number (the short number on the band, e.g. <code>9866</code>), or /cancel.');
      return;
    }
    if (!/^[0-9A-F]{1,24}$/.test(raw)) {
      setState(chatId, { flow: 'whois' }); // stay in the prompt: a typo is not a new command
      await send.message(chatId, `⚠️ <code>${esc(raw.slice(0, 30))}</code> is not a chip number — digits (and A–F) only, up to 24. Try again, or /cancel.`);
      return;
    }
    const epc = padEpc(raw);
    const rows = db.prepare(
      `SELECT a.bib, a.participant, a.category, a.distance, a.team, a.racer_status, w.name AS wave,
              c.id AS contest_id, c.title, c.start_at, c.status, c.sport, c.visibility,
              (SELECT l.name FROM league_races lr JOIN leagues l ON l.id = lr.league_id
                WHERE lr.contest_id = c.id LIMIT 1) AS league,
              (SELECT l.is_test FROM league_races lr JOIN leagues l ON l.id = lr.league_id
                WHERE lr.contest_id = c.id LIMIT 1) AS is_test
         FROM tag_assignments a
         JOIN contests c ON c.id = a.contest_id
         LEFT JOIN waves w ON w.id = a.wave_id
        WHERE a.epc = ?
        ORDER BY datetime(c.start_at) DESC`).all(epc);
    const chip = `<code>${esc(shortEpc(epc))}</code>`;
    if (!rows.length) {
      await send.message(chatId, `✅ Chip ${chip} is <b>not registered</b> in any race — it is free.`);
      return;
    }
    // Same person everywhere, or has the chip changed hands?
    const who = (r) => `${String(r.participant || '').trim().toLowerCase()}|${String(r.bib || '').trim()}`;
    const people = new Set(rows.map(who));
    const latest = rows[0];
    const sports = [...new Set(rows.map((r) => sportShort(r.sport)).filter(Boolean))];
    const head = [
      `🔎 Chip ${chip} — registered in <b>${rows.length}</b> race${rows.length > 1 ? 's' : ''}`,
      `👤 <b>${esc(latest.participant || '—')}</b>${latest.bib ? ` · #${esc(latest.bib)}` : ''}${people.size > 1 ? ' <i>(latest)</i>' : ''}`,
      ...(sports.length ? [`🏷 ${sports.map(esc).join(' · ')}`] : []),
      ...(people.size > 1 ? [`⚠️ <b>${people.size} different riders</b> have used this chip — see below.`] : []),
    ];
    const blocks = rows.slice(0, WHOIS_MAX).map((r) => {
      const race = `${r.visibility === 'private' ? '🔒 ' : ''}<b>${esc(r.title)}</b> <i>(${esc(fmtDate(r.start_at))} · ${esc(r.status)})</i>`;
      const where = [sportShort(r.sport), r.league ? `${r.is_test ? '🧪' : '🏆'} ${r.league}` : ''].filter(Boolean).map(esc).join(' · ');
      const tags = [r.category, r.distance, r.wave, r.team].filter(Boolean).map(esc).join(' · ');
      const status = r.racer_status ? ` · ${esc(r.racer_status)}` : '';
      return [`🏁 ${race}`, ...(where ? [`   ${where}`] : []),
        `   👤 ${r.bib ? `#${esc(r.bib)} ` : ''}${esc(r.participant || '—')}${tags ? ` — ${tags}` : ''}${status}`].join('\n');
    });
    let text = head.join('\n');
    for (const b of blocks) {
      if (text.length + b.length + 2 > 3500) { text += '\n\n…'; break; }
      text += '\n\n' + b;
    }
    if (rows.length > WHOIS_MAX) text += `\n\n<i>…and ${rows.length - WHOIS_MAX} older race(s).</i>`;
    await send.message(chatId, text);
  }

  // ---- finish camera: the answer to the reminder ----
  async function setCameraState(chatId, id, value) {
    const c = getContest(id);
    if (!c) { await send.message(chatId, 'Race not found.'); return; }
    const state = value === 'rec' ? 'recording' : value === 'none' ? 'none' : null;
    if (!state) return;
    db.prepare('UPDATE contests SET camera_state = ? WHERE id = ?').run(state, c.id);
    await send.message(chatId, state === 'recording'
      ? `✅ 🎥 מצלמה מקליטה — <b>${esc(c.title)}</b>.\nאחרי המרוץ: באתר ← ניהול ← 🎥 סרטון הסיום, לבדיקת הזמנים מול הסרטון.`
      : `🔕 בלי מצלמה — <b>${esc(c.title)}</b>. לא אזכיר שוב במרוץ הזה.`);
  }

  // ---- private race: hidden until the results are checked ----
  // Private hides the race page, its results, the live view and its points in
  // the league table from everyone but its organizers; timing carries on as
  // normal. One button flips it, so it is a habit at the finish: private while
  // the times are checked, public once they are right.
  function privacyMessage(c) {
    const isPriv = c.visibility === 'private';
    const text = isPriv
      ? `🔒 <b>${esc(c.title)}</b> is <b>private</b>.\nOnly you see it: the race page, results, live view and its league points are hidden. Timing works as usual.\n\nMake it public once the results are checked.`
      : `🌐 <b>${esc(c.title)}</b> is <b>public</b>.\nAnyone with the link sees the results.\n\nMake it private to hide it until the results are checked.`;
    const button = isPriv ? btn('🌐 Make public', `vis:${c.id}:public`) : btn('🔒 Make private', `vis:${c.id}:private`);
    return { text, extra: { reply_markup: kb([[button]]) } };
  }

  async function cmdPrivacy(chatId) {
    const c = await needRace(chatId);
    if (!c) return;
    const row = getContest(c.id) || c;
    const { text, extra } = privacyMessage(row);
    return send.message(chatId, text, extra);
  }

  async function setPrivacy(chatId, id, value) {
    const c = getContest(id);
    if (!c || !isOrganizer(c, actingUser())) { await send.message(chatId, 'Race not found.'); return; }
    if (value !== 'public' && value !== 'private') return;
    const res = await A('PATCH', `/contests/${c.id}`, { visibility: value });
    if (!res || res.status >= 400) {
      await send.message(chatId, `⚠️ Could not change it${res && res.json && res.json.error ? `: ${esc(res.json.error)}` : '.'}`);
      return;
    }
    const row = getContest(c.id);
    const { text, extra } = privacyMessage(row);
    await send.message(chatId, (value === 'public' ? '✅ Published.\n\n' : '✅ Hidden.\n\n') + text, extra);
    // Published: the spectators' link, ready to forward.
    if (value === 'public') await send.message(chatId, liveLinkMessage(row, { live: false }));
  }

  // Remembers each chat's active /list filter so page buttons keep it.
  const listQuery = new Map();
  const PAGE_SIZE = 20;

  // Render one page of the roster. editMsgId edits that message in place (used by
  // the Prev/Next buttons); otherwise a fresh message is sent.
  async function cmdList(chatId, query, page = 0, editMsgId = null) {
    const c = await needRace(chatId);
    if (!c) return;
    const q = String(query || '').trim().toLowerCase();
    listQuery.set(chatId, q);
    let racers = await listRacers(c.id);
    // The chip's short number is searchable too: it is the number written on
    // the band, and the one an operator has in hand at the mat — /list 7642
    // found nobody when 7642 was a chip and the bib was 410.
    const chipsOf = (r) => (r.epcs && r.epcs.length ? r.epcs : [r.epc]).filter(Boolean).map(shortEpc).join(' ');
    if (q) racers = racers.filter((r) => `${r.bib} ${r.participant} ${r.category} ${r.team} ${chipsOf(r)}`.toLowerCase().includes(q));

    const out = (text, extra = {}) => (editMsgId ? send.editMessage(chatId, editMsgId, text, extra) : send.message(chatId, text, extra));

    if (!racers.length) {
      return out(q ? 'No matching racers.'
        : '📭 This race has <b>no start list on the server</b> yet. Upload it in the web (Manage → start list), add racers with ➕ / <code>/add</code>, or pair the finish app so it uploads.');
    }

    racers.sort((a, b) => bibNum(a.bib) - bibNum(b.bib));
    const pageCount = Math.ceil(racers.length / PAGE_SIZE);
    const p = Math.max(0, Math.min(page, pageCount - 1));
    const slice = racers.slice(p * PAGE_SIZE, p * PAGE_SIZE + PAGE_SIZE);

    const head = `📋 <b>${racers.length} racers</b>${q ? ` · “${esc(q)}”` : ''}${pageCount > 1 ? ` · page ${p + 1}/${pageCount}` : ''}`;
    const src = sourceSummary(racers);
    const text = [head, rosterSummary(racers), ...(src ? [src] : []), '', ...slice.map(racerCompact),
      '', '<i>edit: /edit &lt;bib&gt; · filter: /list &lt;text&gt;</i>'].join('\n');

    const nav = [];
    if (p > 0) nav.push(btn('◀ Prev', `lp:${p - 1}`));
    if (p < pageCount - 1) nav.push(btn('Next ▶', `lp:${p + 1}`));
    const rows = nav.length ? [nav] : [];
    // A search that lands on one racer is nearly always about that racer:
    // offer what is done next straight away, instead of /edit <bib> typed out.
    const one = q && racers.length === 1 ? racers[0] : null;
    if (one && one.bib) {
      rows.push([btn('✏️ Edit', `edit:${one.bib}`)]);
      if (otherLeagueRaces(c.id).length) rows.push([btn('➕ Add to the other league races', `lgadd:${one.bib}`)]);
    }
    return out(text, rows.length ? { reply_markup: kb(rows) } : {});
  }

  // Number of laps for the selected race — bound to that race. A bare number is
  // the race-wide count (works whether or not the race has distances yet);
  // distance overrides are optional. Checkpoints cap manual bib taps by this.
  //   /laps            → show the race's laps (race-wide + any distance overrides)
  //   /laps 3          → set the whole race to 3 laps
  //   /laps MTB 4      → override one distance
  //   /laps 0 (or MTB 0) → clear (no limit)
  async function cmdLaps(chatId, rest) {
    const c = await needRace(chatId);
    if (!c) return;
    const got = await A('GET', `/contests/${c.id}/lap-targets`);
    const data = (got && got.json) || { lap_targets: {}, distances: [], race_laps: null };
    const distances = data.distances || [];
    const arg = String(rest || '').trim();

    const show = (laps, raceLaps) => {
      const head = `• <b>whole race</b>: ${raceLaps ? `${raceLaps} lap${raceLaps > 1 ? 's' : ''}` : '— (no limit)'}`;
      const perDist = distances
        .filter((d) => laps[d])
        .map((d) => `• <b>${esc(d)}</b>: ${laps[d]} lap${laps[d] > 1 ? 's' : ''} <i>(override)</i>`);
      return [head, ...perDist].join('\n');
    };

    if (!arg) {
      const distHint = distances.length
        ? `\n<code>/laps ${esc(distances[0])} 4</code> — override one distance`
        : '';
      await send.message(chatId,
        `<b>Laps — ${esc(c.title)}</b>\n${show(data.lap_targets || {}, data.race_laps)}\n\n` +
        `Set them:\n<code>/laps 3</code> — the whole race to 3${distHint}\n` +
        `<code>/laps 0</code> — clear (no limit)`);
      return;
    }

    let body;
    let confirm;
    if (/^\d+$/.test(arg)) { // a bare number is the race-wide count — always bound to this race
      body = { race_laps: parseInt(arg, 10) }; // 0 → cleared server-side
      confirm = 'race-wide laps updated';
    } else {
      if (!distances.length) {
        await send.message(chatId, 'This race has no distances to override yet. Use <code>/laps &lt;number&gt;</code> to set the whole race.');
        return;
      }
      const m = arg.match(/^(.*?)[\s=]+(\d+)$/); // "<distance> <n>" or "<distance>=<n>"
      if (!m) { await send.message(chatId, 'Usage: <code>/laps 3</code> (whole race) or <code>/laps MTB 4</code> (one distance).'); return; }
      const real = distances.find((d) => d.toLowerCase() === m[1].trim().toLowerCase());
      if (!real) { await send.message(chatId, `Unknown distance “${esc(m[1].trim())}”. Known: ${distances.map(esc).join(', ')}`); return; }
      body = { lap_targets: { ...(data.lap_targets || {}), [real]: parseInt(m[2], 10) } };
      confirm = `${real} override updated`;
    }

    const patch = await A('PATCH', `/contests/${c.id}/lap-targets`, body);
    if (!patch || patch.status >= 400) {
      await send.message(chatId, `⚠️ ${esc((patch && patch.json && patch.json.error) || 'could not save laps')}`);
      return;
    }
    const j = patch.json || {};
    const turnedOn = j.record_laps_turned_on ? '\n🔁 Lap recording turned on — a distance has 2 or more laps.' : '';
    await send.message(chatId, `✅ ${confirm}.\n${show(j.lap_targets || {}, j.race_laps)}${turnedOn}`);
  }

  // Checkpoint operators (marshals): a registered user the organizer authorizes,
  // who then sees the race's join code in their own account and can pair a
  // checkpoint phone. Mirrors the web Manage tab's "Checkpoint operators".
  //   /operators                 → list current operators + pick a marshal to add
  //   /operators someone@mail.com → add by email
  async function cmdOperators(chatId, rest) {
    const c = await needRace(chatId);
    if (!c) return;
    const arg = String(rest || '').trim();
    if (arg) {
      const res = await A('POST', `/contests/${c.id}/collaborators`, { email: arg.toLowerCase() });
      if (!res || res.status >= 400) {
        await send.message(chatId, `⚠️ ${esc((res && res.json && res.json.error) || 'could not add operator')}`);
        return;
      }
      await send.message(chatId, `✅ Added ${esc(res.json.name || res.json.email)} as a checkpoint operator.`);
    }
    return showOperators(chatId, c);
  }

  async function showOperators(chatId, c) {
    const collabs = ((await A('GET', `/contests/${c.id}/collaborators`)).json || {}).collaborators || [];
    const marshals = ((await A('GET', `/contests/${c.id}/marshal-candidates`)).json || {}).marshals || [];
    if (collabs.length) {
      await send.message(chatId, `<b>Checkpoint operators — ${esc(c.title)}</b>`);
      for (const u of collabs) {
        await send.message(chatId, `👤 ${esc(u.name || u.email)}${u.email ? ` — ${esc(u.email)}` : ''}`, {
          reply_markup: kb([[btn('🗑 Remove', `opdel:${u.id}`)]]),
        });
      }
    } else {
      await send.message(chatId, `No checkpoint operators yet for <b>${esc(c.title)}</b>.`);
    }
    if (marshals.length) {
      const rows = marshals.slice(0, 20).map((m) =>
        [btn(`➕ ${m.username || m.name || m.email}`.slice(0, 60), `opadd:${m.id}`)]);
      await send.message(chatId, 'Add a marshal:', { reply_markup: kb(rows) });
    }
    await send.message(chatId, 'Or add by email: <code>/operators someone@example.com</code>');
  }

  async function addOperator(chatId, userId) {
    const c = await needRace(chatId);
    if (!c) return;
    const res = await A('POST', `/contests/${c.id}/collaborators`, { user_id: Number(userId) });
    if (!res || res.status >= 400) {
      await send.message(chatId, `⚠️ ${esc((res && res.json && res.json.error) || 'could not add operator')}`);
      return;
    }
    await send.message(chatId, `✅ Added ${esc(res.json.name || res.json.email)} as a checkpoint operator.`);
    return showOperators(chatId, c);
  }

  // Every delete asks first: one tap on 🗑 used to take the operator off.
  async function askRemoveOperator(chatId, cid) {
    const c = await needRace(chatId);
    if (!c) return;
    const collabs = ((await A('GET', `/contests/${c.id}/collaborators`)).json || {}).collaborators || [];
    const u = collabs.find((x) => String(x.id) === String(cid));
    await send.message(chatId, `Remove ${esc(u ? (u.name || u.email) : 'this operator')} as a checkpoint operator?`, {
      reply_markup: kb([[btn('🗑 Yes, remove', `opdelyes:${cid}`), btn('Cancel', 'delno')]]),
    });
  }

  async function removeOperator(chatId, cid) {
    const c = await needRace(chatId);
    if (!c) return;
    const res = await A('DELETE', `/contests/${c.id}/collaborators/${cid}`);
    if (!res || res.status >= 400) {
      await send.message(chatId, `⚠️ ${esc((res && res.json && res.json.error) || 'could not remove operator')}`);
      return;
    }
    await send.message(chatId, '✅ Removed.');
    return showOperators(chatId, c);
  }

  // Resolve a wave name to its id for this race, creating it if new (mirrors the
  // start-list import). Empty / "none" clears the wave (returns null).
  const CLEAR_WORDS = ['', 'none', 'clear', '-'];
  async function resolveWaveId(contestId, name) {
    const clean = String(name || '').trim();
    if (CLEAR_WORDS.includes(clean.toLowerCase())) return null;
    const waves = ((await A('GET', `/contests/${contestId}/waves`)).json || {}).waves || [];
    const found = waves.find((w) => String(w.name).toLowerCase() === clean.toLowerCase());
    if (found) return found.id;
    const created = await A('POST', `/contests/${contestId}/waves`, { name: clean });
    return (created.json && created.json.id) || null;
  }

  async function createRacer(chatId, contestId, f) {
    f = { ...f };
    for (const k of ['distance', 'category', 'team']) {
      if (f[k]) f[k] = await canonicalValue(contestId, k, f[k]);
    }
    const bib = String(f.bib || '').trim();
    const participant = String(f.participant || '').trim();
    if (!participant) { await send.message(chatId, '⚠️ A name is required.'); return; }
    let epc = String(f.epc || '').trim();
    if (!epc) {
      if (!bib) { await send.message(chatId, '⚠️ Provide a bib or a chip EPC.'); return; }
      epc = syntheticEpc(bib);
    } else {
      epc = padEpc(epc);
    }
    if (!EPC_RE.test(epc)) { await send.message(chatId, '⚠️ Chip EPC must be 4–64 hex chars (or omit it and give a numeric bib).'); return; }
    const waveName = String(f.wave || '').trim();
    const waveId = waveName ? await resolveWaveId(contestId, waveName) : null;
    const res = await upsertRacer(contestId, {
      epc, bib, participant,
      category: f.category || '', distance: f.distance || '', team: f.team || '',
      gender: normGender(f.gender), racer_status: normStatus(f.racer_status), wave_id: waveId,
    }, { expectNew: true });
    if (res.status === 409 && res.json && res.json.held_by_bib !== undefined) {
      const j = res.json;
      // Two ways in, and they need different advice. Giving an existing chip id
      // is a chip clash; giving an existing BIB with no chip clashes on the id
      // derived from that bib, and the operator never mentioned a chip at all.
      const bibClash = String(j.held_by_bib) === bib;
      await send.message(chatId, bibClash
        ? `⚠️ Bib #${esc(bib)} is already <b>${esc(j.held_by)}</b>. Nothing was changed.\n`
          + `Use another bib, or <code>/edit ${esc(bib)}</code> to change that racer.`
        : `⚠️ Chip <code>${esc(j.epc || epc)}</code> is already on `
          + `#${esc(j.held_by_bib)} <b>${esc(j.held_by)}</b>. Nothing was changed.\n`
          + `Use a different chip, or free it with <code>/chip ${esc(j.held_by_bib)}</code>.`);
      return;
    }
    if (res.status >= 400) { await send.message(chatId, `⚠️ ${esc((res.json && res.json.error) || 'could not add racer')}`); return; }
    // Spell out what was stored. The old line named only the chip, so a field
    // left empty — a skipped distance above all — was invisible until someone
    // opened the start list and noticed a blank cell.
    const distance = String(f.distance || '').trim();
    const parts = [
      f.category && `<i>${esc(f.category)}</i>`,
      distance && esc(distance),
      waveId && `🚩${esc(waveName)}`,
      `🏷 ${esc(shortEpc(epc))}`,
    ].filter(Boolean);
    // A league race: offer, on the same message, to add them to the league's
    // races still to come.
    const others = bib ? otherLeagueRaces(contestId) : [];
    const offer = others.length
      ? `\n\nAdd them to the other ${others.length} race${others.length > 1 ? 's' : ''} still to come `
        + `in this league too?\n${others.map((o) => `• ${esc(o.title)}`).join('\n')}`
      : '';
    await send.message(chatId, `✅ Added <b>#${esc(bib)}</b> ${esc(participant)} — ${parts.join(' · ')}${offer}`,
      others.length ? { reply_markup: kb([[btn('➕ Add to all of them', `lgadd:${bib}`), btn('Only this race', 'lgno')]]) } : undefined);
    // A racer with no distance has no lap target, and the leader-ends-race
    // rule is keyed by distance — so in an XCO race this one cannot be scored.
    if (!distance) {
      const known = await raceDistances(contestId);
      if (known.length) {
        await send.message(chatId, `⚠️ #${esc(bib)} has <b>no distance</b>, so no lap target applies `
          + `to them. This race uses: ${known.map((d) => `<code>${esc(d)}</code>`).join(', ')}.\n`
          + `Set it with <code>/edit ${esc(bib)}</code> → Distance.`);
      }
    }
  }

  /**
   * Copy a racer of the race being managed into every league race still to
   * come: same name, chip(s), category, distance, team and gender; the wave by
   * name when that race has one. A race that already has the bib is left alone
   * (no duplicates), and a chip another rider holds there is reported, not taken.
   */
  async function addToLeagueRaces(chatId, bib) {
    const c = await needRace(chatId);
    if (!c) return;
    const others = otherLeagueRaces(c.id);
    if (!others.length) { await send.message(chatId, 'No other races still to come in this league.'); return; }
    const out = await copyRacer(c.id, bib, others);
    if (!out) { await send.message(chatId, `No racer with bib #${esc(bib)} in this race.`); return; }
    await send.message(chatId, copySummary(out));
  }

  /**
   * Copy the racer with this bib from one race into others: same name, chip(s),
   * category, distance, team and gender; the wave by name where that race has
   * it. A race that already has the bib is left alone (no duplicates), and a
   * chip another rider holds there is reported, not taken. null: no such racer.
   */
  async function copyRacer(srcContestId, bib, targets) {
    const r = findRacer(await listRacers(srcContestId), bib);
    if (!r) return null;
    const added = [], skipped = [];
    for (const o of targets) {
      if (findRacer(await listRacers(o.id), bib)) { skipped.push(`${esc(o.title)} — already there`); continue; }
      let waveId = null;
      if (r.wave_name) {
        const waves = ((await A('GET', `/contests/${o.id}/waves`)).json || {}).waves || [];
        const w = waves.find((x) => String(x.name).toLowerCase() === String(r.wave_name).toLowerCase());
        waveId = w ? w.id : null;
      }
      // Added here by the operator, whatever the source race's copy came from.
      const res = await upsertRacer(o.id, { ...r, racer_status: '', wave_id: waveId, source: 'bot' }, { expectNew: true });
      if (res.status === 409 && res.json && res.json.held_by_bib !== undefined) {
        skipped.push(`${esc(o.title)} — chip already on #${esc(res.json.held_by_bib)} ${esc(res.json.held_by || '')}`);
      } else if (res.status >= 400) {
        skipped.push(`${esc(o.title)} — ${esc((res.json && res.json.error) || 'not added')}`);
      } else {
        added.push(esc(o.title));
      }
    }
    return { racer: r, added, skipped };
  }

  function copySummary({ racer, added, skipped }) {
    const lines = [];
    const who = `<b>#${esc(racer.bib)}</b> ${esc(racer.participant || '')}`;
    if (added.length) lines.push(`✅ ${who} added to:\n${added.map((t) => `• ${t}`).join('\n')}`);
    if (skipped.length) lines.push(`⏭ ${who} not added:\n${skipped.map((t) => `• ${t}`).join('\n')}`);
    return lines.join('\n\n') || `${who}: nothing to do.`;
  }

  /** 🔎 League riders missing from the league's races still to come, with buttons to add them. */
  async function leagueMissing(chatId, leagueId) {
    const { gaps, upcoming, empty } = leagueGaps(Number(leagueId));
    const emptyNote = empty.length
      ? `\n\n⚠️ No start list yet (not checked): ${empty.map((r) => esc(r.title)).join(', ')}`
      : '';
    if (!upcoming.length) {
      await send.message(chatId, `No races still to come with a start list in this league.${emptyNote}`);
      return;
    }
    if (!gaps.length) {
      await send.message(chatId, `✅ Every league rider is on the start lists of the races to come.${emptyNote}`);
      return;
    }
    const lines = [`🔎 <b>Missing from races to come</b> — ${gaps.length} rider${gaps.length > 1 ? 's' : ''}`, ''];
    for (const g of gaps) {
      const line = `#${esc(g.bib)} ${esc(g.name)} — missing in: ${g.missing.map((m) => esc(m.title)).join(', ')}`;
      if (lines.join('\n').length + line.length > 3300) { lines.push('…'); break; }
      lines.push(line);
    }
    const rows = gaps.slice(0, 20).map((g) => [btn(`➕ #${g.bib} ${g.name}`.slice(0, 40), `lgfix:${leagueId}:${g.bib}`)]);
    rows.push([btn(`➕ Add all ${gaps.length}`, `lgfixall:${leagueId}`)]);
    await send.message(chatId, lines.join('\n') + emptyNote, { reply_markup: kb(rows) });
  }

  async function fixLeagueGap(chatId, leagueId, bib) {
    const g = leagueGaps(Number(leagueId)).gaps.find((x) => x.bib === String(bib).trim());
    if (!g) { await send.message(chatId, `#${esc(bib)} is already on every race to come.`); return; }
    const out = await copyRacer(g.source, g.bib, g.missing);
    await send.message(chatId, out ? copySummary(out) : `No racer with bib #${esc(bib)}.`);
  }

  async function fixAllLeagueGaps(chatId, leagueId) {
    const { gaps } = leagueGaps(Number(leagueId));
    if (!gaps.length) { await send.message(chatId, '✅ Nothing missing.'); return; }
    let added = 0;
    const problems = [];
    for (const g of gaps) {
      const out = await copyRacer(g.source, g.bib, g.missing);
      if (!out) continue;
      added += out.added.length;
      for (const sk of out.skipped) problems.push(`#${esc(g.bib)} ${esc(g.name)}: ${sk}`);
    }
    let text = `✅ ${gaps.length} rider${gaps.length > 1 ? 's' : ''} — ${added} start-list entr${added === 1 ? 'y' : 'ies'} added.`;
    if (problems.length) text += `\n\n⏭ Not added:\n${problems.slice(0, 40).map((t) => `• ${t}`).join('\n')}`;
    await send.message(chatId, text);
  }

  async function cmdAdd(chatId, rest) {
    const c = await needRace(chatId);
    if (!c) return;
    if (rest && rest.trim()) { await createRacer(chatId, c.id, parseFields(rest)); return; }
    setState(chatId, { flow: 'add', step: 'epc', data: {} });
    await send.message(chatId, 'Add a racer. Send the <b>chip number</b> as printed on the band '
      + '(e.g. <code>9866</code>), /skip to derive it from the bib, or /cancel:');
  }

  async function cmdEdit(chatId, rest) {
    const c = await needRace(chatId);
    if (!c) return;
    const trimmed = String(rest || '').trim();
    const bib = trimmed.split(/\s+/)[0];
    // No bib: ask for one instead of printing a usage line. That line was a
    // dead end, and ✏️ Edit on the keyboard arrives here with nothing else.
    if (!bib) {
      setState(chatId, { flow: 'editbib' });
      await send.message(chatId, 'Send the <b>bib number</b> of the racer to edit '
        + '(or part of their name), or /cancel:');
      return;
    }
    const racers = await listRacers(c.id);
    const r = findRacer(racers, bib);
    if (!r) { await send.message(chatId, `No racer with bib #${esc(bib)}.`); return; }
    const fields = parseFields(trimmed.slice(bib.length));
    if (Object.keys(fields).length) { await applyEdit(chatId, c.id, r, fields); return; }
    await editPicker(chatId, r);
  }

  /** The field picker for one racer — shown by /edit, and again after a save. */
  async function editPicker(chatId, r, prefix = 'Editing') {
    const bib = String(r.bib || '');
    const rows = [
      [btn('Name', `ef:${bib}:participant`), btn('Bib', `ef:${bib}:bib`)],
      [btn('Category', `ef:${bib}:category`), btn('Distance', `ef:${bib}:distance`)],
      [btn('Team', `ef:${bib}:team`), btn('Gender', `ef:${bib}:gender`)],
      [btn('Wave', `ef:${bib}:wave`), btn('Chip', `ef:${bib}:epc`)],
      [btn('Status', `ef:${bib}:racer_status`), btn('🗑 Delete', `del:${bib}`)],
    ];
    // A racer of a league race: copy them into the league's races still to come.
    const c = await activeContest(chatId);
    if (bib && c && otherLeagueRaces(c.id).length) rows.push([btn('➕ Add to the other league races', `lgadd:${bib}`)]);
    return send.message(chatId, `${prefix} ${racerLine(r)}\nChoose a field:`, { reply_markup: kb(rows) });
  }

  /**
   * Find the racer an operator means, by bib or by name. Bib wins outright, so
   * a race that numbers its riders with words still behaves; a name falls back
   * to a loose match, which may be ambiguous and so returns every hit.
   */
  function resolveRacers(racers, query) {
    const q = String(query || '').trim();
    const exact = findRacer(racers, q);
    if (exact) return [exact];
    const needle = q.toLowerCase();
    if (!needle) return [];
    return racers.filter((r) => String(r.participant || '').toLowerCase().includes(needle));
  }

  // Edit a racer, then — in a league race — offer to make the same change in
  // the league's other races still to come where that racer is entered. The
  // start lists of a season are copies of one another, so a name spelled wrong,
  // a team changed or a chip swapped in one round was wrong in every other one
  // until fixed race by race.
  async function applyEdit(chatId, contestId, racer, fields) {
    const bib = await applyEditHere(chatId, contestId, racer, fields);
    if (bib !== null && bib !== undefined) await offerLeagueUpdate(chatId, contestId, String(racer.bib || ''), bib, fields);
    return bib;
  }

  // Changes waiting for "🔁 Update in the other races", per chat. Edits made
  // one after another to the same racer add up, so one tap carries them all.
  const pendingLeagueUpdates = new Map();
  // A status (DNS/DNF/DSQ) belongs to one race, never to the season.
  const NOT_CARRIED = new Set(['racer_status']);

  async function offerLeagueUpdate(chatId, contestId, oldBib, newBib, fields) {
    const carried = Object.fromEntries(Object.entries(fields).filter(([k]) => !NOT_CARRIED.has(k)));
    if (!Object.keys(carried).length || !oldBib) return;
    let p = pendingLeagueUpdates.get(chatId);
    // Same racer as the changes already waiting (matched by the bib it has
    // now): add to them. Anyone else: start afresh.
    if (!p || p.contestId !== contestId || p.currentBib !== oldBib) {
      p = { contestId, matchBib: oldBib, fields: {} };
    }
    Object.assign(p.fields, carried);
    p.currentBib = String(newBib || oldBib);
    const targets = otherLeagueRaces(contestId);
    if (!targets.length) return;
    const inRaces = targets.filter((o) => db.prepare(
      'SELECT 1 FROM tag_assignments WHERE contest_id = ? AND bib = ? LIMIT 1').get(o.id, p.matchBib));
    if (!inRaces.length) return; // not in any other race: nothing to keep in step
    pendingLeagueUpdates.set(chatId, p);
    const what = Object.keys(p.fields).map((k) => FIELD_LABEL[k] || k).join(', ');
    await send.message(chatId,
      `Make the same change (${esc(what)}) for #${esc(p.matchBib)} in the other `
      + `${inRaces.length} league race${inRaces.length > 1 ? 's' : ''} still to come?\n`
      + inRaces.map((o) => `• ${esc(o.title)}`).join('\n'),
      { reply_markup: kb([[btn('🔁 Update in the other races', 'lgupd'), btn('Only this race', 'lgno')]]) });
  }
  const FIELD_LABEL = { participant: 'name', bib: 'bib', category: 'category', distance: 'distance',
    team: 'team', gender: 'gender', wave: 'wave', epc: 'chip' };

  async function applyLeagueUpdate(chatId) {
    const p = pendingLeagueUpdates.get(chatId);
    if (!p) { await send.message(chatId, 'Nothing waiting to update — make the change again with ✏️ Edit.'); return; }
    pendingLeagueUpdates.delete(chatId);
    const done = [], skipped = [];
    for (const o of otherLeagueRaces(p.contestId)) {
      const r = findRacer(await listRacers(o.id), p.matchBib);
      if (!r) continue; // not entered there: not this button's job (➕ Add to the other races is)
      const res = await saveEditQuiet(o.id, r, p.fields);
      if (res.ok) done.push(`${esc(o.title)}${res.note ? ` — ${esc(res.note)}` : ''}`);
      else skipped.push(`${esc(o.title)} — ${esc(res.error)}`);
    }
    const lines = [];
    if (done.length) lines.push(`✅ Updated #${esc(p.currentBib)} in:\n${done.map((t) => `• ${t}`).join('\n')}`);
    if (skipped.length) lines.push(`⚠️ Not updated:\n${skipped.map((t) => `• ${t}`).join('\n')}`);
    await send.message(chatId, lines.join('\n\n') || 'Nothing to update.');
  }

  /**
   * The same edit as applyEditHere, made without talking to the operator, for
   * another race of the league. A wave is matched by name and never created
   * there: a wave the other race does not have is left as it was, and said so.
   */
  async function saveEditQuiet(contestId, racer, fields) {
    const merged = { ...racer };
    let newEpc = null;
    let note = '';
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'gender') merged.gender = normGender(v);
      else if (k === 'wave') {
        const clean = String(v || '').trim();
        if (!clean || CLEAR_WORDS.includes(clean.toLowerCase())) { merged.wave_id = null; continue; }
        const waves = ((await A('GET', `/contests/${contestId}/waves`)).json || {}).waves || [];
        const w = waves.find((x) => String(x.name).toLowerCase() === clean.toLowerCase());
        if (w) merged.wave_id = w.id; else note = `no wave "${clean}" there, wave left as it was`;
      } else if (k === 'epc') newEpc = padEpc(v);
      else merged[k] = v;
    }
    const oldBib = String(racer.bib || '');
    const newBib = String(merged.bib || '');
    const primaryEpc = (racer.epcs && racer.epcs[0]) || racer.epc;
    const twoChip = !!(racer.epcs && racer.epcs[1]);
    const fail = (res) => {
      const j = (res && res.json) || {};
      return j.held_by_bib !== undefined ? `chip already on #${j.held_by_bib} ${j.held_by || ''}`.trim()
        : (j.error || 'not saved');
    };
    if (newBib !== oldBib && findRacer(await listRacers(contestId), newBib)) {
      return { ok: false, error: `bib #${newBib} is taken there` };
    }
    if (newEpc && newEpc !== primaryEpc) {
      if (!EPC_RE.test(newEpc)) return { ok: false, error: 'not a chip id' };
      const swap = await A('POST', `/contests/${contestId}/chips`, { bib: oldBib, epc: newEpc, mode: 'replace' });
      if (swap.status >= 400) return { ok: false, error: fail(swap) };
      const res = await upsertRacer(contestId, { ...merged, epcs: undefined, epc: newEpc });
      return res.status < 400 ? { ok: true, note } : { ok: false, error: fail(res) };
    }
    if (newBib !== oldBib && primaryEpc === syntheticEpc(oldBib) && !twoChip) {
      const res = await upsertRacer(contestId, { ...merged, epcs: undefined, epc: syntheticEpc(newBib) });
      if (res.status >= 400) return { ok: false, error: fail(res) };
      await A('DELETE', `/contests/${contestId}/tags/${primaryEpc}`);
      return { ok: true, note };
    }
    const res = await upsertRacer(contestId, merged);
    return res.status < 400 ? { ok: true, note } : { ok: false, error: fail(res) };
  }

  // Merge changed fields into the racer and persist. Handles the synthetic-EPC
  // bib rename (the chip id is derived from the bib) the way Manage does.
  async function applyEditHere(chatId, contestId, racer, fields) {
    fields = { ...fields };
    for (const f of ['distance', 'category', 'team']) {
      if (fields[f] !== undefined) fields[f] = await canonicalValue(contestId, f, fields[f]);
    }
    const merged = { ...racer };
    let newEpc = null; // an explicit chip-id change
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'gender') merged.gender = normGender(v);
      else if (k === 'racer_status') merged.racer_status = normStatus(v);
      else if (k === 'wave') { merged.wave_id = await resolveWaveId(contestId, v); merged.wave_name = v; }
      else if (k === 'epc') newEpc = padEpc(v);
      else merged[k] = v;
    }
    const oldBib = String(racer.bib || '');
    const newBib = String(merged.bib || '');
    const primaryEpc = (racer.epcs && racer.epcs[0]) || racer.epc;
    const twoChip = !!(racer.epcs && racer.epcs[1]);

    // Explicit chip-id change goes through the chips endpoint, which swaps the
    // one row inside a transaction. Doing it here as DELETE-then-upsert could
    // leave the racer with no chip at all if the second call failed, silently
    // took a chip that belonged to someone else, and had to refuse a racer with
    // two chips because the delete was bib-wide.
    if (newEpc && newEpc !== primaryEpc) {
      if (!EPC_RE.test(newEpc)) { await send.message(chatId, '⚠️ Chip EPC must be 4–64 hex chars.'); return null; }
      if (!await applyChip(chatId, contestId, oldBib, newEpc, 'replace')) return null;
      // Any other fields in the same command still need saving, and the row is
      // now keyed by the new chip.
      const rest = { ...merged, epcs: undefined, epc: newEpc };
      const res = await upsertRacer(contestId, rest);
      return (await report(chatId, res, rest)) ? String(rest.bib || '') : null;
    }
    // Synthetic-EPC bib rename regenerates the derived chip id, then drops the old row.
    const wasSynthetic = primaryEpc === syntheticEpc(oldBib);
    if (newBib !== oldBib && wasSynthetic && !twoChip) {
      const res = await upsertRacer(contestId, { ...merged, epcs: undefined, epc: syntheticEpc(newBib) });
      if (res.status < 400) await A('DELETE', `/contests/${contestId}/tags/${primaryEpc}`);
      return (await report(chatId, res, merged)) ? newBib : null;
    }
    const res = await upsertRacer(contestId, merged);
    return (await report(chatId, res, merged)) ? newBib : null;
  }

  /**
   * Re-open the picker on the saved racer, so changing a second field does not
   * mean typing /edit <bib> again. The bib is re-read from the server because
   * the edit may have BEEN the bib.
   */
  async function editAgain(chatId, contestId, bib) {
    if (!bib) return;
    const r = findRacer(await listRacers(contestId), bib);
    if (r) await editPicker(chatId, r, 'Still editing');
  }
  async function report(chatId, res, r) {
    if (res.status >= 400) {
      await send.message(chatId, `⚠️ ${esc((res.json && res.json.error) || 'update failed')}`);
      return false;
    }
    await send.message(chatId, `✅ Saved ${racerLine(r)}`);
    return true;
  }

  // How long /chip waits at the mat for a chip to be waved, and how often it
  // looks. Long enough to walk the racer to the reader, short enough that a
  // forgotten one does not sit armed into the race.
  const SCAN_WINDOW_MS = 45_000;
  const SCAN_POLL_MS = 1500;
  // A chip counts as "being presented now" if the reader saw it this recently.
  // Comfortably more than one poll, so a sighting cannot fall between two.
  const SCAN_FRESH_SECS = 5;

  /**
   * /chip <bib>  — wave the new chip at the reader and it is bound
   * /chip <bib> <epc>  — or give the id outright
   * /chip2 … — same, but ADDS a second chip instead of replacing
   *
   * Typing 24 hex characters on a phone, outdoors, is the thing that made a
   * chip swap slow. The reader is already on the mat, so the chip can identify
   * itself: this watches the race's own read feed for an EPC that belongs to
   * nobody and binds that one.
   *
   * It reads the existing feed rather than hooking the ingest path, so nothing
   * new runs between a chip and a recorded crossing. The cost is a stray
   * unassigned read in the log, which belongs to no racer and scores nothing.
   */
  async function cmdChip(chatId, rest, mode) {
    const c = await needRace(chatId);
    if (!c) return;
    const parts = String(rest || '').trim().split(/\s+/).filter(Boolean);
    const bib = parts[0];
    const cmd = mode === 'add' ? '/chip2' : '/chip';
    if (!bib) { await send.message(chatId, `Usage: <code>${cmd} &lt;bib&gt;</code> then wave the chip, or <code>${cmd} &lt;bib&gt; &lt;chip&gt;</code>`); return; }
    const r = findRacer(await listRacers(c.id), bib);
    if (!r) { await send.message(chatId, `No racer with bib #${esc(bib)}.`); return; }
    if (parts[1]) { await applyChip(chatId, c.id, bib, padEpc(parts[1]), mode); return; }

    const have = (r.epcs || [r.epc]).filter(Boolean)
      .map((e) => `<code>${esc(shortEpc(e))}</code>`).join(' + ');
    // Both ways are open at once rather than asked about first: wave the chip,
    // or type its number. Whichever happens first wins.
    setState(chatId, { flow: 'chip', bib, mode });
    await send.message(chatId, `🏷 #${esc(bib)} ${esc(r.participant || '')} — chip ${have}\n`
      + `<b>Hold the new chip to the reader</b>, or send its number `
      + `(e.g. <code>9866</code>). Waiting ${SCAN_WINDOW_MS / 1000}s…`);
    // Detached on purpose: the operator gets the prompt at once and the answer
    // when it happens, instead of this chat going quiet for most of a minute.
    scanForChip(chatId, c.id, bib, mode).catch(() => {});
  }

  // Which scan a chat is on. A new /chip, or a number typed instead of waving,
  // bumps it so the previous loop stops rather than binding a chip later over
  // something the operator has already settled.
  const scanGen = new Map();
  const newScan = (chatId) => {
    const n = (scanGen.get(String(chatId)) || 0) + 1;
    scanGen.set(String(chatId), n);
    return n;
  };
  const scanIsCurrent = (chatId, n) => scanGen.get(String(chatId)) === n;

  /** Watch for a chip that belongs to nobody, then bind it. */
  async function scanForChip(chatId, contestId, bib, mode) {
    const gen = newScan(chatId);
    // Two channels, because the race may be timed either way:
    //  - sightings, which the device reports whatever the "Live results"
    //    setting says, since an unassigned chip is not a result;
    //  - reads, which only arrive with live results on, and cover devices
    //    built before sightings existed.
    // Reads are append-only, so a high-water mark tells new from old. Sightings
    // are not: one row per chip, its time refreshed on each sighting, so
    // freshness is the test. A window rather than a snapshot also keeps the
    // retry working — a chip presented again after a timeout is seen again.
    const since = await latestReadId(contestId);
    // Chips that DID come past but already belong to someone. Holding a tag
    // that is already assigned is the most likely way to get nothing, and
    // without this the timeout could not tell that apart from a dead reader.
    const assigned = new Map();
    const deadline = Date.now() + SCAN_WINDOW_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, SCAN_POLL_MS));
      if (!scanIsCurrent(chatId, gen)) return; // superseded: typed, or a new /chip

      const fresh = await sightedChips(contestId, SCAN_FRESH_SECS);
      if (fresh.length) { await applyChip(chatId, contestId, bib, fresh[0], mode); return; }

      const res = await A('GET', `/contests/${contestId}/reads?limit=50`);
      const reads = (res.json && res.json.reads) || [];
      // Oldest first among the new ones: bind the chip presented first, not
      // whichever happened to land last in a burst.
      const newer = reads.filter((x) => x.id > since).sort((a, b) => a.id - b.id);
      // A racer already in the list has a bib here; only an unknown chip is a
      // candidate, which is also why a race running past the mat cannot trip it.
      const hit = newer.find((x) => !x.bib);
      if (hit) { await applyChip(chatId, contestId, bib, String(hit.epc).toUpperCase(), mode); return; }
      for (const x of newer) {
        if (x.bib) assigned.set(String(x.epc).toUpperCase(), { bib: x.bib, participant: x.participant });
      }
    }
    if (!scanIsCurrent(chatId, gen)) return;
    const st = getState(chatId);
    if (st && st.flow === 'chip' && String(st.bib) === String(bib)) setState(chatId, null);
    const why = await scanDiagnosis(contestId, bib, assigned);
    await send.message(chatId, `⌛ No new chip bound to #${esc(bib)}.\n${why}\n`
      + `Or send the number: <code>${mode === 'add' ? '/chip2' : '/chip'} ${esc(bib)} 9866</code>`);
  }

  // A reader that reported within this long is taken to be alive.
  const READER_ALIVE_MS = 120_000;
  // SQLite's datetime('now') is UTC and carries no zone marker, so saying so
  // is what stops it being read as local time two hours out.
  const readerSeenAt = (ts) => {
    if (!ts) return NaN;
    return Date.parse(/[Zz]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${String(ts).replace(' ', 'T')}Z`);
  };
  const seenRecently = (ts) => {
    const t = readerSeenAt(ts);
    return Number.isFinite(t) && Date.now() - t < READER_ALIVE_MS;
  };
  const agoText = (ts) => {
    const t = readerSeenAt(ts);
    if (!Number.isFinite(t)) return '';
    const mins = Math.round((Date.now() - t) / 60000);
    if (mins < 1) return 'moments ago';
    if (mins < 60) return `${mins} min ago`;
    return `${Math.round(mins / 60)} h ago`;
  };

  /**
   * Why a scan ended with nothing. Three very different faults used to share
   * one line — a tag that is already someone's, a reader that never joined,
   * and an app too old to report chips while "Live results" is off — which
   * left the operator with advice that did not fit what had happened.
   */
  async function scanDiagnosis(contestId, bib, assigned) {
    // One or two known chips came past: that is a tag being held up, not a
    // field crossing the mat, so it is almost certainly the one in hand.
    if (assigned.size && assigned.size <= 2) {
      const [epc, who] = [...assigned.entries()][0];
      if (String(who.bib) === String(bib)) {
        return `<code>${esc(shortEpc(epc))}</code> is already this racer's own chip — nothing to change.`;
      }
      return `The chip I saw (<code>${esc(shortEpc(epc))}</code>) is already on `
        + `#${esc(who.bib)} ${esc(who.participant || '')}. A chip can only be on one racer, so `
        + `free it first: <code>/chip ${esc(who.bib)}</code> with a different chip.`;
    }
    if (assigned.size) {
      return `Only chips belonging to nobody can be bound, and every chip past the reader `
        + `(${assigned.size}) is already on a racer.`;
    }
    const readers = (((await A('GET', `/contests/${contestId}/readers`)).json || {}).readers) || [];
    // Every race carries a "Timing app" reader row from the moment it is
    // listed, so the row existing proves nothing. last_seen is what says
    // whether anything ever actually reported to this race.
    const connected = readers.filter((r) => r.last_seen);
    if (!connected.length) {
      return 'The timing app has <b>never</b> reported to this race — open it and check '
        + 'it is on THIS race, not another one.';
    }
    if (!connected.some((r) => seenRecently(r.last_seen))) {
      const last = connected.map((r) => r.last_seen).sort().pop();
      return `The timing app has gone quiet (last heard ${esc(agoText(last))}) — check it is open `
        + 'and still on this race.';
    }
    return 'The reader is connected but reported no chip. With <b>Live results</b> off, only an app '
      + 'built after the sightings update reports chips — install the latest APK.';
  }

  /** Unassigned chips the reader reported in the last `secs` seconds. */
  async function sightedChips(contestId, secs) {
    const res = await A('GET', `/contests/${contestId}/chip-sightings?within=${secs}`);
    return (((res.json || {}).sightings) || []).map((s) => String(s.epc).toUpperCase());
  }

  async function latestReadId(contestId) {
    const res = await A('GET', `/contests/${contestId}/reads?limit=1`);
    const reads = (res.json && res.json.reads) || [];
    return reads.length ? reads[0].id : 0;
  }

  async function cmdDel(chatId, rest) {
    const c = await needRace(chatId);
    if (!c) return;
    const bib = String(rest || '').trim().split(/\s+/)[0];
    if (!bib) { await send.message(chatId, 'Usage: /del <bib>'); return; }
    const r = findRacer(await listRacers(c.id), bib);
    if (!r) { await send.message(chatId, `No racer with bib #${esc(bib)}.`); return; }
    await send.message(chatId, `Delete ${racerLine(r)}?`, {
      reply_markup: kb([[btn('🗑 Yes, delete', `delyes:${bib}`), btn('Cancel', 'delno')]]),
    });
  }
  async function doDelete(chatId, bib) {
    const c = await needRace(chatId);
    if (!c) return;
    const r = findRacer(await listRacers(c.id), bib);
    if (!r) { await send.message(chatId, `No racer with bib #${esc(bib)}.`); return; }
    const epc = (r.epcs && r.epcs[0]) || r.epc;
    const res = await A('DELETE', `/contests/${c.id}/tags/${epc}`);
    if (res.status >= 400) { await send.message(chatId, '⚠️ Delete failed.'); return; }
    await send.message(chatId, `🗑 Deleted #${esc(bib)} ${esc(r.participant)}.`);
  }

  async function cmdCsv(chatId) {
    const c = await needRace(chatId);
    if (!c) return;
    const res = await A('GET', `/contests/${c.id}/race-results?format=csv`);
    if (res.status >= 400) { await send.message(chatId, '⚠️ Could not build the CSV.'); return; }
    await send.document(chatId, res.filename || `race-results-${c.id}.csv`, res.text, `${c.title} — results`);
  }

  // Site traffic: today / week / month / year, or the most watched races and
  // leagues, with buttons to switch between them.
  async function cmdStats(chatId, view) {
    return send.message(chatId, trafficMessage(view || 'today'), { reply_markup: statsKeyboard() });
  }

  // The current race's public results page, to forward to spectators. The
  // same message the bot sends by itself when the race goes live.
  async function cmdLink(chatId) {
    const c = await needRace(chatId);
    if (!c) return;
    const row = db.prepare('SELECT * FROM contests WHERE id = ?').get(c.id);
    return send.message(chatId, liveLinkMessage(row || c, { live: false }));
  }

  async function cmdPdf(chatId) {
    const c = await needRace(chatId);
    if (!c) return;
    const res = await A('GET', `/contests/${c.id}/race-results?format=pdf`);
    if (res.status >= 400 || !res.buffer) { await send.message(chatId, '⚠️ Could not build the PDF.'); return; }
    await send.document(chatId, res.filename || `race-results-${c.id}.pdf`, res.buffer, `${c.title} — results`);
    // Offer the results PDF again and by email, plus (for a league race) the
    // season PDFs.
    const inLeague = db.prepare('SELECT 1 FROM league_races WHERE contest_id = ?').get(c.id);
    const resultsPdf = btn('📑 Results PDF', 'rpdf:results');
    const emailResults = btn('📧 Email results', `emask:rr:${c.id}:results`);
    // Bib + result in finishing order: the sheet for the race's organizer.
    const arrivals = btn('🏁 Bib + result PDF (by time)', 'rpdf:arrivals');
    const rows = inLeague
      ? [
        [resultsPdf, btn('🧮 Team points PDF', 'rpdf:teampoints')],
        [arrivals],
        [btn('📑 Individual PDF', 'rpdf:individual'), btn('📑 Team PDF', 'rpdf:team')],
        [emailResults],
        [btn('📧 Email Individual', `emask:rr:${c.id}:individual`), btn('📧 Email Team', `emask:rr:${c.id}:team`)],
      ]
      : [[resultsPdf, emailResults], [arrivals]];
    await send.message(chatId, inLeague ? 'Results / league standings:' : 'Results PDF / email:', { reply_markup: kb(rows) });
  }

  async function raceStandingsPdf(chatId, doc) {
    const c = await needRace(chatId);
    if (!c) return;
    if (doc === 'results') {
      const res = await A('GET', `/contests/${c.id}/race-results?format=pdf`);
      if (res.status >= 400 || !res.buffer) { await send.message(chatId, '⚠️ Could not build the PDF.'); return; }
      await send.document(chatId, res.filename || `race-results-${c.id}.pdf`, res.buffer, `${c.title} — results`);
      return;
    }
    if (doc === 'arrivals') {
      const res = await A('GET', `/contests/${c.id}/race-results?format=pdf&doc=arrivals`);
      if (res.status >= 400 || !res.buffer) { await send.message(chatId, '⚠️ Could not build the PDF.'); return; }
      await send.document(chatId, res.filename || `arrival-order-${c.id}.pdf`, res.buffer, `${c.title} — ביב ותוצאה, לפי זמן`);
      return;
    }
    if (doc === 'teampoints') {
      // this race's team score worked out: each rider's place and points
      const res = await A('GET', `/contests/${c.id}/race-results?format=pdf&doc=teampoints`);
      if (res.status >= 400 || !res.buffer) { await send.message(chatId, '⚠️ Could not build the PDF.'); return; }
      await send.document(chatId, res.filename || `team-points-${c.id}.pdf`, res.buffer, `${c.title} — team points`);
      return;
    }
    const which = doc === 'team' ? 'team' : 'individual';
    const res = await A('GET', `/contests/${c.id}/race-results?format=pdf&doc=${which}`);
    if (res.status >= 400 || !res.buffer) { await send.message(chatId, '⚠️ Could not build the PDF.'); return; }
    await send.document(chatId, res.filename || `${which}-standings-${c.id}.pdf`, res.buffer, `${c.title} — ${which} standings`);
  }

  // ---- league standings ----

  // testsOnly: the list behind the one "🧪 Test leagues" button, as on /races.
  async function cmdLeague(chatId, testsOnly = false) {
    const all = db.prepare(
      "SELECT id, name, season, is_test FROM leagues WHERE status != 'archived' ORDER BY created_at DESC LIMIT 20").all();
    if (!all.length) { await send.message(chatId, 'No leagues yet — create one in the web admin.'); return; }
    if (all.length === 1) return showLeague(chatId, all[0].id);
    const label = (l) => `${l.is_test ? '🧪 ' : ''}${l.name}${l.season ? ` (${l.season})` : ''}`.slice(0, 60);
    if (testsOnly) {
      const buttons = all.filter((l) => l.is_test).map((l) => [btn(label(l), `lg:${l.id}`)]);
      buttons.push([btn('🔙 Leagues', 'go:league')]);
      await send.message(chatId, '🧪 Test leagues — pick one:', { reply_markup: kb(buttons) });
      return;
    }
    const real = all.filter((l) => !l.is_test);
    const tests = all.length - real.length;
    if (real.length === 1 && !tests) return showLeague(chatId, real[0].id);
    const buttons = real.map((l) => [btn(label(l), `lg:${l.id}`)]);
    if (tests) buttons.push([btn(`🧪 Test leagues (${tests})`, 'lgtests')]);
    await send.message(chatId, 'Pick a league:', { reply_markup: kb(buttons) });
  }

  async function showLeague(chatId, id) {
    const res = await A('GET', `/leagues/${id}/standings`);
    if (res.status >= 400 || !res.json) { await send.message(chatId, '⚠️ League not found.'); return; }
    const { league, races, individual, teams } = res.json;
    const medals = ['🥇', '🥈', '🥉'];

    const lines = [`<b>${esc(league.name)}</b>${league.season ? ` — ${esc(league.season)}` : ''}`,
      `${races.length} race(s)${races.some((r) => r.status !== 'finished') ? ' · provisional' : ''}`, ''];
    for (const g of individual) {
      const title = [g.distance, g.gender, g.category].filter(Boolean).join(' · ') || 'Overall';
      lines.push(`<b>${esc(title)}</b>`);
      g.rows.slice(0, 3).forEach((r, i) =>
        lines.push(`${medals[i]} ${esc(r.name || '')}${r.team ? ` (${esc(r.team)})` : ''} — ${r.total}`));
      lines.push('');
    }
    if (teams.length) {
      lines.push('<b>🏆 Teams</b>');
      teams.slice(0, 3).forEach((r, i) => lines.push(`${medals[i]} ${esc(r.team)} — ${r.total}`));
    }
    // Telegram caps messages at 4096 chars; trim whole lines to stay under it.
    let text = '';
    for (const line of lines) {
      if (text.length + line.length + 1 > 3500) { text += '\n…'; break; }
      text += (text ? '\n' : '') + line;
    }
    await send.message(chatId, text || 'No scores yet.', {
      reply_markup: kb([
        [btn('📄 Individual CSV', `lgcsv:${id}:individual`), btn('📄 Team CSV', `lgcsv:${id}:team`)],
        [btn('📑 Individual PDF', `lgpdf:${id}:individual`), btn('📑 Team PDF', `lgpdf:${id}:team`)],
        [btn('📧 Email Individual', `emask:lg:${id}:individual`), btn('📧 Email Team', `emask:lg:${id}:team`)],
        [btn('🔎 Missing from races to come', `lgmiss:${id}`)],
      ]),
    });
  }

  async function leagueCsv(chatId, id, table) {
    const which = table === 'team' ? 'team' : 'individual';
    const res = await A('GET', `/leagues/${id}/standings?format=csv&table=${which}`);
    if (res.status >= 400) { await send.message(chatId, '⚠️ Could not build the CSV.'); return; }
    await send.document(chatId, res.filename || `league-${id}-${which}.csv`, res.text, `League standings — ${which}`);
  }

  async function leaguePdf(chatId, id, table) {
    const which = table === 'team' ? 'team' : 'individual';
    const res = await A('GET', `/leagues/${id}/standings?format=pdf&table=${which}`);
    if (res.status >= 400 || !res.buffer) { await send.message(chatId, '⚠️ Could not build the PDF.'); return; }
    await send.document(chatId, res.filename || `league-${id}-${which}.pdf`, res.buffer, `League standings — ${which}`);
  }

  // ---- email a standings/results PDF to a predefined recipient ----

  // A compact spec "<type>:<p1>:<p2>" -> how to build the PDF + its subject.
  // type 'lg' = league standings (p1=league id, p2=table); 'rr' = a race
  // (p1=contest id, p2=results|individual|team).
  function emailDoc(type, p1, p2) {
    if (type === 'lg') {
      const which = p2 === 'team' ? 'team' : 'individual';
      const lg = db.prepare('SELECT name, season FROM leagues WHERE id = ?').get(p1);
      const name = lg ? `${lg.name}${lg.season ? ` — ${lg.season}` : ''}` : `League ${p1}`;
      return { path: `/leagues/${p1}/standings?format=pdf&table=${which}`,
        filename: `league-${p1}-${which}.pdf`, subject: `${name} — ${which} standings` };
    }
    const c = getContest(p1);
    const title = c ? c.title : `Race ${p1}`;
    if (p2 === 'team' || p2 === 'individual') {
      return { path: `/contests/${p1}/race-results?format=pdf&doc=${p2}`,
        filename: `${p2}-standings-${p1}.pdf`, subject: `${title} — ${p2} standings` };
    }
    return { path: `/contests/${p1}/race-results?format=pdf`,
      filename: `race-results-${p1}.pdf`, subject: `${title} — results` };
  }

  // Show the predefined recipients as buttons; `spec` is the "type:p1:p2" tail.
  // An ➕ Add email button lets the operator add a new address on the spot.
  async function emailAsk(chatId, spec) {
    if (!mailer.isConfigured()) {
      return send.message(chatId, '📧 Email isn’t configured on the server (set SMTP_HOST + EMAIL_FROM).');
    }
    const recips = mailer.recipients();
    const rows = recips.map((r, i) => [btn(`📧 ${r.label}`.slice(0, 60), `emto:${spec}:${i}`)]);
    rows.push([btn('➕ Add email', `emadd:${spec}`)]);
    rows.push([btn('Cancel', 'emcancel')]);
    return send.message(chatId, recips.length ? 'Send to which address?' : 'No recipients yet — add one:',
      { reply_markup: kb(rows) });
  }

  // Manage the saved recipient list (/emails): env entries are shown for
  // reference; bot-added ones can be deleted; ➕ adds a new one.
  async function emailList(chatId) {
    const saved = mailer.savedRecipients();
    const envOnly = mailer.recipients().filter((r) => !r.id);
    const lines = ['<b>📧 Email recipients</b>'];
    if (envOnly.length) {
      lines.push('', 'From server config (read-only):');
      envOnly.forEach((r) => lines.push(`• ${esc(r.label)} &lt;${esc(r.email)}&gt;`));
    }
    if (saved.length) lines.push('', 'Added here (tap 🗑 to remove):');
    else if (!envOnly.length) lines.push('', 'None yet.');
    const rows = saved.map((r) => [btn(`🗑 ${r.label} (${r.email})`.slice(0, 60), `emdel:${r.id}`)]);
    rows.push([btn('➕ Add email', 'emadd:')]);
    return send.message(chatId, lines.join('\n'), { reply_markup: kb(rows) });
  }

  // Validate + save a typed recipient. On success re-show the picker (if we came
  // from one, `spec` is set) or the list; on failure keep the add-flow armed.
  async function emailAdd(chatId, entry, spec) {
    const r = mailer.addRecipient(entry);
    if (!r.ok) { await send.message(chatId, `⚠️ ${r.error}. Send a valid address, or /cancel.`); return; }
    setState(chatId, null);
    await send.message(chatId, `📧 Added <b>${esc(r.recipient.label)}</b> (${esc(r.recipient.email)}).`);
    return spec ? emailAsk(chatId, spec) : emailList(chatId);
  }

  async function emailSend(chatId, type, p1, p2, ri) {
    if (!mailer.isConfigured()) return send.message(chatId, '📧 Email isn’t configured on the server.');
    const to = mailer.recipients()[Number(ri)];
    if (!to) return send.message(chatId, '📧 That recipient is no longer available.');
    const doc = emailDoc(type, p1, p2);
    const res = await A('GET', doc.path);
    if (res.status >= 400 || !res.buffer) return send.message(chatId, '⚠️ Could not build the PDF to email.');
    try {
      await mailer.sendMail({
        to: to.email, subject: doc.subject,
        text: `${doc.subject}\n\nSent from VeloGripScorer.`,
        attachments: [{ filename: res.filename || doc.filename, content: res.buffer }],
      });
    } catch (err) {
      return send.message(chatId, `⚠️ Email failed: ${esc(String(err.message || err))}`);
    }
    auditLog(null, 'email.send', 'contest', type === 'rr' ? Number(p1) : null, `${doc.filename} -> ${to.email}`);
    return send.message(chatId, `📧 Sent <b>${esc(doc.filename)}</b> to <b>${esc(to.label)}</b> (${esc(to.email)}).`);
  }

  // ---- wizard (guided /add) ----

  // The chip comes first, and is checked the moment it is typed: it used to be
  // asked last, so a chip already on somebody's band was found out only after
  // the whole racer had been typed in, and all of it had to be done again.
  const ADD_STEPS = ['epc', 'bib', 'participant', 'category', 'distance', 'gender', 'team', 'wave'];
  const ADD_PROMPT = {
    bib: 'Bib number?', participant: 'Name?', category: 'Category? (or /skip)', distance: 'Distance? (or /skip)',
    team: 'Team? (or /skip)',
  };
  const BUTTON_STEPS = new Set(['gender']); // gender is chosen from a button, never typed
  /**
   * Wave buttons carrying the wave's ID. The name used to be the payload, which
   * broke the moment it was long: callback_data is capped at 64 BYTES and
   * Hebrew costs two per character, so a wave named "מקצה אליט גברים ונשים
   * אליפות הנגב 2027" came to 71 and Telegram rejected the whole message. The
   * operator saw only "Something went wrong", mid-wizard, with the racer lost.
   */
  async function waveButtons(chatId, makeData) {
    const c = await activeContest(chatId);
    const waves = c ? (((await A('GET', `/contests/${c.id}/waves`)).json || {}).waves || []) : [];
    const rows = [];
    for (let i = 0; i < waves.length; i += 2) {
      rows.push(waves.slice(i, i + 2).map((w) => btn(w.name.slice(0, 40), makeData(w))));
    }
    return rows;
  }
  /** A wave button's payload back to its name. Only buttons produce these, so
   *  the payload is always an id (or empty, meaning skip/clear). */
  async function waveName(chatId, id) {
    if (!id) return '';
    const c = await activeContest(chatId);
    if (!c) return '';
    const waves = ((await A('GET', `/contests/${c.id}/waves`)).json || {}).waves || [];
    const w = waves.find((x) => String(x.id) === String(id));
    return w ? w.name : '';
  }

  /**
   * The distances this race knows about: the ones already on the start list,
   * plus any that only have a lap target so far. A race defines its distances
   * by using them, so there is no list to read anywhere else.
   */
  /**
   * A typed distance, category or team that is an existing one but for case
   * or spacing ("10k", "10 K" for "10K") is taken as that one. Each spelling
   * is a separate distance to the scoring — its own lap count, its own
   * results — so a stray lowercase k split a race in two.
   */
  async function canonicalValue(contestId, field, value) {
    const v = String(value ?? '').trim();
    if (!v) return v;
    const known = field === 'distance' ? await raceDistances(contestId)
      : (field === 'category' || field === 'team') ? existingValues(contestId, field) : [];
    const key = (s) => String(s).toLowerCase().replace(/\s+/g, '');
    return known.find((k) => key(k) === key(v)) || v;
  }

  async function raceDistances(contestId) {
    const j = (await A('GET', `/contests/${contestId}/lap-targets`)).json || {};
    const all = new Set([...(j.distances || []), ...Object.keys(j.lap_targets || {})]);
    return [...all].map((d) => String(d).trim()).filter(Boolean).sort();
  }

  /**
   * The categories / teams already in use: on this race's start list and on
   * the other races of its league, so a new round's empty start list still
   * offers the season's teams — and a team spelled once is picked, not
   * retyped (a typo splits a team in two and halves its score).
   */
  const CHOICE_FIELDS = { category: 'category', team: 'team' }; // column names, never from input
  function existingValues(contestId, field) {
    const col = CHOICE_FIELDS[field];
    if (!col) return [];
    const rows = db.prepare(
      `SELECT DISTINCT TRIM(${col}) AS v FROM tag_assignments
        WHERE TRIM(${col}) != ''
          AND contest_id IN (SELECT ? UNION
                SELECT lr2.contest_id FROM league_races lr1
                  JOIN league_races lr2 ON lr2.league_id = lr1.league_id
                 WHERE lr1.contest_id = ?)`).all(contestId, contestId);
    const vals = rows.map((r) => r.v);
    return field === 'category' ? vals.sort(compareCategories) : vals.sort((a, b) => a.localeCompare(b, 'he'));
  }
  // Up to 30 choices, two per row; each button carries only its index in the
  // list kept on the chat state (callback_data is capped at 64 bytes).
  const MAX_CHOICES = 30;
  function choiceRows(vals, prefix) {
    const rows = [];
    const shown = vals.slice(0, MAX_CHOICES);
    for (let i = 0; i < shown.length; i += 2) {
      rows.push(shown.slice(i, i + 2).map((v, j) => btn(v.slice(0, 30), `${prefix}:${i + j}`)));
    }
    return rows;
  }

  async function promptStep(chatId, st, step) {
    if (step === 'category' || step === 'team') {
      const c = await activeContest(chatId);
      const vals = c ? existingValues(c.id, step) : [];
      if (!vals.length) return send.message(chatId, ADD_PROMPT[step]);
      st.opts = vals;
      setState(chatId, st);
      const rows = choiceRows(vals, step === 'team' ? 'addt' : 'addc');
      rows.push([btn(step === 'team' ? '➕ New team' : '➕ New category', 'addnew:'), btn('Skip', step === 'team' ? 'addt:' : 'addc:')]);
      const what = step === 'team' ? 'Team' : 'Category';
      return send.message(chatId, `${what}? Tap one, tap ➕ to add a new one, or /skip.`, { reply_markup: kb(rows) });
    }
    if (step === 'gender') {
      return send.message(chatId, 'Gender?', {
        reply_markup: kb([[btn('Male', 'addg:Male'), btn('Female', 'addg:Female'), btn('Skip', 'addg:')]]),
      });
    }
    if (step === 'wave') {
      const rows = await waveButtons(chatId, (w) => `addw:${w.id}`);
      rows.push([btn('Skip', 'addw:')]);
      return send.message(chatId, 'Wave? Tap one, type a new name, or /skip.', { reply_markup: kb(rows) });
    }
    if (step === 'distance') {
      const c = await activeContest(chatId);
      const dists = c ? await raceDistances(c.id) : [];
      if (!dists.length) return send.message(chatId, ADD_PROMPT.distance);
      // The offered list is kept on the wizard state and the button carries
      // its index: a distance is free text, and free text in callback_data is
      // what broke the wave picker (64 bytes, two per Hebrew character).
      st.dists = dists;
      setState(chatId, st);
      const rows = dists.slice(0, 12).map((d, i) => [btn(d.slice(0, 40), `addd:${i}`)]);
      rows.push([btn('Skip', 'addd:')]);
      return send.message(chatId, 'Distance? Tap one, type a new one, or /skip.',
        { reply_markup: kb(rows) });
    }
    // With a chip the bib may be left out; without one it is what the chip id is made from.
    if (step === 'bib') return send.message(chatId, st.data.epc ? 'Bib number? (or /skip)' : 'Bib number?');
    return send.message(chatId, ADD_PROMPT[step]);
  }
  /**
   * The chip and the bib are checked as they are typed, against this race's
   * start list, and a clash asks again on the same step — nothing typed so far
   * is lost. createRacer still checks both when it saves.
   */
  async function checkAddStep(chatId, st, step, value) {
    const c = await activeContest(chatId);
    if (!c) return true; // finishAdd reports a lost race
    if (step === 'epc' && value) {
      if (!/^[0-9A-Fa-f]{1,24}$/.test(value)) {
        await send.message(chatId, `⚠️ <code>${esc(value)}</code> is not a chip number. `
          + 'Send the digits as printed (e.g. <code>9866</code>), /skip, or /cancel.');
        return false;
      }
      const held = db.prepare('SELECT bib, participant FROM tag_assignments WHERE contest_id = ? AND epc = ?')
        .get(c.id, padEpc(value));
      if (held) {
        await send.message(chatId, `⚠️ Chip <code>${esc(shortEpc(padEpc(value)))}</code> is already on `
          + `#${esc(held.bib)} <b>${esc(held.participant)}</b>.\nSend another chip, /skip, or /cancel.`);
        return false;
      }
    }
    if (step === 'bib') {
      if (!value && !st.data.epc) {
        await send.message(chatId, '⚠️ With no chip, the bib is what the chip id is made from. '
          + 'Send the <b>bib number</b>, or /cancel.');
        return false;
      }
      if (value) {
        const taken = db.prepare('SELECT participant FROM tag_assignments WHERE contest_id = ? AND bib = ? LIMIT 1')
          .get(c.id, value);
        if (taken) {
          await send.message(chatId, `⚠️ Bib #${esc(value)} is already <b>${esc(taken.participant)}</b>.\n`
            + 'Send another bib number, or /cancel.');
          return false;
        }
      }
    }
    return true;
  }

  async function wizardStep(chatId, st, value) {
    const step = st.step;
    if ((step === 'epc' || step === 'bib') && !(await checkAddStep(chatId, st, step, String(value || '').trim()))) return;
    if (!BUTTON_STEPS.has(step)) st.data[step] = value; // button steps store via the callback
    const next = ADD_STEPS[ADD_STEPS.indexOf(step) + 1];
    if (!next) return finishAdd(chatId, st);
    st.step = next;
    setState(chatId, st);
    return promptStep(chatId, st, next);
  }
  async function finishAdd(chatId, st) {
    setState(chatId, null);
    const c = await activeContest(chatId);
    if (!c) { await send.message(chatId, 'Race no longer selected. Use /races.'); return; }
    await createRacer(chatId, c.id, st.data);
  }

  // ---- routing ----

  // ---- grouped menu ----

  // Every menu screen leads with the race in context, so the buttons below it
  // always have something to act on (or a nudge to pick a race).
  async function raceHeader(chatId) {
    const c = await activeContest(chatId);
    if (!c) return '⚠️ No race selected — tap 🏁 Race to choose one.';
    return `📍 Managing: <b>${esc(c.title)}</b>`;
  }

  // A group button → an inline sub-menu of just that group's actions.
  async function openMenu(chatId, category) {
    const header = await raceHeader(chatId);
    if (category === 'race') {
      // Draw the picker here instead of hiding every other race behind a
      // "Switch race" tap — that made a bot managing one race look like a bot
      // that only HAS one race.
      await send.message(chatId, `${header}\n\nPick or switch the race you're managing.`);
      return cmdRaces(chatId, '');
    }
    if (category === 'startlist') {
      // Render the roster right here (this path already drew the menu reliably),
      // then offer Add — no extra tap, and the empty state is unmistakable.
      await send.message(chatId,
        `${header}\n\nAdd a racer with ➕ or <code>/add</code>. Edit / remove: <code>/edit &lt;bib&gt;</code> · <code>/del &lt;bib&gt;</code>.`,
        { reply_markup: kb([[btn('➕ Add', 'go:add'), btn('✏️ Edit', 'go:edit')]]) });
      const c = await activeContest(chatId);
      if (c) return cmdList(chatId, '');
      return undefined;
    }
    if (category === 'setup') {
      return send.message(chatId, `${header}\n\nRace setup.`,
        { reply_markup: kb([[btn('🔁 Laps', 'go:laps'), btn('👥 Marshals', 'go:operators')], [btn('✉️ Emails', 'go:emails')]]) });
    }
    if (category === 'results') {
      return send.message(chatId, `${header}\n\nResults &amp; exports.`,
        { reply_markup: kb([[btn('📄 CSV', 'go:csv'), btn('📑 PDF', 'go:pdf')], [btn('🏆 League', 'go:league')]]) });
    }
  }

  // An inline action button runs the matching command (with no arguments).
  // Awaited + guarded so a failure surfaces as a message instead of silence.
  async function runMenuAction(chatId, action) {
    try {
      switch (action) {
        case 'races': return await cmdRaces(chatId, '');
        case 'list': return await cmdList(chatId, '');
        case 'add': return await cmdAdd(chatId, '');
        case 'edit': return await cmdEdit(chatId, '');
        case 'laps': return await cmdLaps(chatId, '');
        case 'operators': return await cmdOperators(chatId, '');
        case 'emails': return await emailList(chatId);
        case 'csv': return await cmdCsv(chatId);
        case 'pdf': return await cmdPdf(chatId);
        case 'link': return await cmdLink(chatId);
        case 'league': return await cmdLeague(chatId);
        default: return await send.message(chatId, 'Unknown menu action.');
      }
    } catch (err) {
      return send.message(chatId, `⚠️ ${esc(String((err && err.message) || err))}`);
    }
  }

  async function handleText(chatId, text) {
    // A phone typing in Hebrew slips invisible direction marks into the text
    // (U+200E/U+200F and the embedding/isolate controls), and a no-break space
    // for a space. "/list 410" then searched for "\u200F410" and found nobody,
    // and a bib or chip typed in the wizard could carry one into the start list.
    text = String(text).replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ').trim();
    text = COMMAND_LABELS[text] || text; // a reply-keyboard tap arrives as its label
    const st = getState(chatId);
    if (text === '/cancel') {
      setState(chatId, null);
      newScan(chatId); // a cancelled /chip must not bind a chip a minute later
      await send.message(chatId, 'Cancelled.');
      return;
    }
    // A group button opens its sub-menu (and interrupts any half-finished wizard).
    if (CATEGORY[text]) { if (st) setState(chatId, null); return openMenu(chatId, CATEGORY[text]); }
    if (st && st.flow === 'add' && text === '/skip') { await wizardStep(chatId, st, ''); return; }
    // In a wizard and the user typed a value (not a new command)
    if (st && st.flow === 'add' && !text.startsWith('/')) { await wizardStep(chatId, st, text); return; }
    if (st && st.flow === 'email_add' && !text.startsWith('/')) { await emailAdd(chatId, text, st.spec); return; }
    if (st && st.flow === 'whois' && !text.startsWith('/')) { setState(chatId, null); await cmdWhois(chatId, text); return; }
    if (st && st.flow === 'editbib' && !text.startsWith('/')) {
      const c = await activeContest(chatId);
      if (!c) { setState(chatId, null); await send.message(chatId, 'Race no longer selected.'); return; }
      const hits = resolveRacers(await listRacers(c.id), text);
      // Nothing matched: stay in the prompt rather than make them tap ✏️ again.
      if (!hits.length) {
        await send.message(chatId, `⚠️ No racer matches <code>${esc(text.trim())}</code>. `
          + `Send a bib number or part of a name, or /cancel.`);
        return;
      }
      setState(chatId, null);
      if (hits.length === 1) { await editPicker(chatId, hits[0]); return; }
      // Several people match the name, so the operator picks which one.
      const rows = hits.slice(0, 12).map((r) => [btn(
        `#${r.bib || '?'} ${String(r.participant || '').slice(0, 40)}`, `eb:${r.bib}`)]);
      await send.message(chatId, `${hits.length} racers match — pick one:`,
        { reply_markup: kb(rows) });
      return;
    }
    if (st && st.flow === 'chip' && !text.startsWith('/')) {
      const v = text.trim();
      // A typo must not throw the operator out of the flow: the reader is
      // still being watched, and /chip <bib> would have to be typed again.
      if (!/^[0-9A-Fa-f]{1,24}$/.test(v)) {
        await send.message(chatId, `⚠️ <code>${esc(v)}</code> is not a chip number. `
          + `Send the digits as printed (e.g. <code>9866</code>), or /cancel.`);
        return;
      }
      const c = await activeContest(chatId);
      setState(chatId, null);
      newScan(chatId); // the typed value wins; stop the scan still running
      if (!c) { await send.message(chatId, 'Race no longer selected.'); return; }
      await applyChip(chatId, c.id, st.bib, padEpc(v), st.mode);
      return;
    }
    if (st && st.flow === 'editval' && !text.startsWith('/')) {
      const c = await activeContest(chatId);
      setState(chatId, null);
      if (!c) { await send.message(chatId, 'Race no longer selected.'); return; }
      const r = findRacer(await listRacers(c.id), st.bib);
      if (!r) { await send.message(chatId, `No racer with bib #${esc(st.bib)}.`); return; }
      await editAgain(chatId, c.id, await applyEdit(chatId, c.id, r, { [st.field]: text }));
      return;
    }
    if (st) setState(chatId, null); // a fresh command interrupts a half-finished wizard

    const [cmdRaw, ...restParts] = text.split(/\s+/);
    const cmd = cmdRaw.toLowerCase().replace(/@.*$/, ''); // strip @botname
    const rest = text.slice(cmdRaw.length).trim();
    switch (cmd) {
      case '/start':
      case '/help': return send.message(chatId, HELP, { reply_markup: mainKeyboard() });
      case '/whoami': return; // handled earlier with sender id; see handleUpdate
      case '/races': return cmdRaces(chatId, rest);
      case '/use': return useRace(chatId, restParts[0]);
      case '/list': return cmdList(chatId, rest);
      case '/add': return cmdAdd(chatId, rest);
      case '/edit': return cmdEdit(chatId, rest);
      case '/chip': return cmdChip(chatId, rest, 'replace');
      case '/chip2': return cmdChip(chatId, rest, 'add');
      case '/del':
      case '/delete': return cmdDel(chatId, rest);
      case '/laps': return cmdLaps(chatId, rest);
      case '/operators':
      case '/marshals': return cmdOperators(chatId, rest);
      case '/csv': return cmdCsv(chatId);
      case '/pdf': return cmdPdf(chatId);
      case '/league': return cmdLeague(chatId);
      case '/link': return cmdLink(chatId);
      case '/private': return cmdPrivacy(chatId);
      case '/arrivals': return raceStandingsPdf(chatId, 'arrivals');
      case '/whois':
      case '/chipinfo': return cmdWhois(chatId, rest);
      case '/stats': return cmdStats(chatId, 'today');
      case '/emails': return emailList(chatId);
      default:
        return send.message(chatId, 'Unknown command. /help for the list.');
    }
  }

  async function handleCallback(chatId, cq) {
    const data = String(cq.data || '');
    await send.answerCallback(cq.id);
    const [tag, a, b] = data.split(':');
    if (tag === 'rappr') return approveRunner(chatId, a, b, cq.from);
    if (tag === 'rrej') return rejectRunner(chatId, a, cq.from);
    if (tag === 'use') return useRace(chatId, a);
    if (tag === 'vis') return setPrivacy(chatId, a, b);
    if (tag === 'cam') return setCameraState(chatId, a, b);
    if (tag === 'go') return runMenuAction(chatId, a);
    if (tag === 'lp') return cmdList(chatId, listQuery.get(chatId) || '', Number(a) || 0, cq.message && cq.message.message_id);
    if (tag === 'opadd') return addOperator(chatId, a);
    if (tag === 'opdel') return askRemoveOperator(chatId, a);
    if (tag === 'opdelyes') return removeOperator(chatId, a);
    if (tag === 'rl') return listRacesFlat(chatId, a === 'none' ? 'none' : a);
    if (tag === 'racesback') return cmdRaces(chatId, '');
    if (tag === 'rltests') return raceTestLeagues(chatId);
    if (tag === 'lgtests') return cmdLeague(chatId, true);
    if (tag === 'lg') return showLeague(chatId, a);
    if (tag === 'lgcsv') return leagueCsv(chatId, a, b);
    if (tag === 'lgpdf') return leaguePdf(chatId, a, b);
    if (tag === 'rpdf') return raceStandingsPdf(chatId, a);
    if (tag === 'st') return cmdStats(chatId, a);
    if (tag === 'emask') return emailAsk(chatId, data.split(':').slice(1).join(':'));
    if (tag === 'emto') { const p = data.split(':'); return emailSend(chatId, p[1], p[2], p[3], p[4]); }
    if (tag === 'emadd') {
      const spec = data.split(':').slice(1).join(':'); // '' when opened from /emails
      setState(chatId, { flow: 'email_add', spec });
      return send.message(chatId, 'Send an email address (or <code>Name &lt;a@b.com&gt;</code>). /cancel to abort.');
    }
    if (tag === 'emdel') {
      const removed = mailer.removeRecipient(Number(a));
      await send.message(chatId, removed ? '🗑 Removed.' : 'Not found.');
      return emailList(chatId);
    }
    if (tag === 'emcancel') return send.message(chatId, 'Cancelled.');
    if (tag === 'edit') return cmdEdit(chatId, a);
    if (tag === 'del') return cmdDel(chatId, a);
    if (tag === 'delyes') return doDelete(chatId, a);
    if (tag === 'lgadd') return addToLeagueRaces(chatId, a);
    if (tag === 'lgmiss') return leagueMissing(chatId, a);
    if (tag === 'lgfix') return fixLeagueGap(chatId, a, b);
    if (tag === 'lgfixall') return fixAllLeagueGaps(chatId, a);
    if (tag === 'lgno') { pendingLeagueUpdates.delete(chatId); return send.message(chatId, 'OK — only this race.'); }
    if (tag === 'lgupd') return applyLeagueUpdate(chatId);
    if (tag === 'delno') return send.message(chatId, 'Cancelled.');
    if (tag === 'eb') { // a racer picked from a name search
      const c = await activeContest(chatId);
      if (!c) return send.message(chatId, 'Race no longer selected.');
      const r = findRacer(await listRacers(c.id), a);
      if (!r) return send.message(chatId, `No racer with bib #${esc(a)}.`);
      return editPicker(chatId, r);
    }
    if (tag === 'ef') { // pick a field to edit
      const bib = a; const field = b;
      if (field === 'gender') {
        return send.message(chatId, 'Gender?', { reply_markup: kb([[
          btn('Male', `ev:${bib}:gender:Male`), btn('Female', `ev:${bib}:gender:Female`), btn('Clear', `ev:${bib}:gender:`)]]) });
      }
      if (field === 'racer_status') {
        return send.message(chatId, 'Status?', { reply_markup: kb([[
          btn('OK', `ev:${bib}:racer_status:`), btn('DNS', `ev:${bib}:racer_status:DNS`),
          btn('DNF', `ev:${bib}:racer_status:DNF`), btn('DSQ', `ev:${bib}:racer_status:DSQ`)]]) });
      }
      if (field === 'wave') {
        const c = await activeContest(chatId);
        const waves = c ? (((await A('GET', `/contests/${c.id}/waves`)).json || {}).waves || []) : [];
        const rows = await waveButtons(chatId, (w) => `ev:${bib}:wave:${w.id}`);
        rows.push([btn('Clear', `ev:${bib}:wave:`)]);
        return send.message(chatId, waves.length
          ? `Pick a wave (or type a new one: <code>/edit ${esc(bib)} wave=NAME</code>):`
          : `No waves yet — create one with <code>/edit ${esc(bib)} wave=NAME</code>.`,
        waves.length ? { reply_markup: kb(rows) } : undefined);
      }
      // The chip has its own flow — hold the tag to the reader, or send the
      // short number — so the button hands over to it instead of asking for 24
      // characters to be typed, which is what this used to do.
      if (field === 'epc') return cmdChip(chatId, bib, 'replace');
      if (field === 'category' || field === 'team' || field === 'distance') {
        const c = await activeContest(chatId);
        // The distance too: typed by hand, "10k" became a fourth distance
        // beside "10K", with no lap count of its own.
        const vals = c ? (field === 'distance' ? await raceDistances(c.id) : existingValues(c.id, field)) : [];
        if (vals.length) {
          // typing a new value still works: the editval text path takes it
          setState(chatId, { flow: 'editval', bib, field, opts: vals });
          const rows = choiceRows(vals, 'evo');
          rows.push([btn('🧹 Clear', 'evo:')]);
          return send.message(chatId,
            `Pick the ${FIELD_LABELS[field].toLowerCase()} for #${esc(bib)}, or type a new one:`, { reply_markup: kb(rows) });
        }
      }
      setState(chatId, { flow: 'editval', bib, field });
      return send.message(chatId, `Send the new ${FIELD_LABELS[field] || field} for #${esc(bib)}:`);
    }
    if (tag === 'ev') { // field value chosen from buttons
      const bib = a; const field = b; let value = data.split(':').slice(3).join(':');
      const c = await activeContest(chatId);
      if (!c) return send.message(chatId, 'Race no longer selected.');
      const r = findRacer(await listRacers(c.id), bib);
      if (!r) return send.message(chatId, `No racer with bib #${esc(bib)}.`);
      // The wave button carries an id, for the same byte limit as above.
      if (field === 'wave') value = await waveName(chatId, value);
      return editAgain(chatId, c.id, await applyEdit(chatId, c.id, r, { [field]: value }));
    }
    if (tag === 'addg') { // gender chosen during the add wizard
      const st = getState(chatId);
      if (st && st.flow === 'add' && st.step === 'gender') { st.data.gender = a || ''; return wizardStep(chatId, st, a || ''); }
      return undefined;
    }
    if (tag === 'addd') { // distance chosen during the add wizard
      const st = getState(chatId);
      if (st && st.flow === 'add' && st.step === 'distance') {
        const i = Number(a);
        const picked = a !== '' && Number.isInteger(i) ? (st.dists || [])[i] || '' : '';
        return wizardStep(chatId, st, picked);
      }
      return undefined;
    }
    if (tag === 'addc' || tag === 'addt') { // category / team chosen during the add wizard
      const st = getState(chatId);
      const step = tag === 'addt' ? 'team' : 'category';
      if (st && st.flow === 'add' && st.step === step) {
        const i = Number(a);
        const picked = a !== '' && Number.isInteger(i) ? (st.opts || [])[i] || '' : '';
        return wizardStep(chatId, st, picked);
      }
      return undefined;
    }
    if (tag === 'addnew') { // "➕ New …": the step stays open for the typed name
      const st = getState(chatId);
      if (st && st.flow === 'add' && (st.step === 'team' || st.step === 'category')) {
        return send.message(chatId, `Type the new ${st.step} name:`);
      }
      return undefined;
    }
    if (tag === 'evo') { // category / team picked while editing a racer
      const st = getState(chatId);
      if (!st || st.flow !== 'editval' || !st.opts) return send.message(chatId, 'That choice has expired — open Edit again.');
      setState(chatId, null);
      const i = Number(a);
      const value = a !== '' && Number.isInteger(i) ? st.opts[i] || '' : '';
      const c = await activeContest(chatId);
      if (!c) return send.message(chatId, 'Race no longer selected.');
      const r = findRacer(await listRacers(c.id), st.bib);
      if (!r) return send.message(chatId, `No racer with bib #${esc(st.bib)}.`);
      return editAgain(chatId, c.id, await applyEdit(chatId, c.id, r, { [st.field]: value }));
    }
    if (tag === 'addw') { // wave chosen during the add wizard
      const st = getState(chatId);
      if (st && st.flow === 'add' && st.step === 'wave') return wizardStep(chatId, st, await waveName(chatId, data.split(':').slice(1).join(':')));
      return undefined;
    }
    return undefined;
  }

  // ---- runner self-service flow (non-allowlisted users) ----

  async function notifyAdminsOfRunner(runnerChatId, name, tgName, bib, cands) {
    const admins = adminChatIds();
    if (!admins.length) return;
    const leagueLine = cands.length === 0 ? 'League: — (bib not in any active league)'
      : cands.length === 1 ? `League: ${esc(cands[0].name)}`
        : `Leagues: ${cands.map((c) => esc(c.name)).join(', ')}`;
    const text = ['🏃 <b>Runner access request</b>', `Name: <b>${esc(name)}</b>`,
      `Telegram: ${esc(tgName)}`, `Bib: <b>${esc(bib)}</b>`, leagueLine].join('\n');
    let rows;
    if (cands.length <= 1) {
      rows = [[btn('✅ Approve', `rappr:${runnerChatId}:${cands[0] ? cands[0].id : ''}`), btn('❌ Reject', `rrej:${runnerChatId}`)]];
    } else {
      rows = cands.map((c) => [btn(`✅ Approve — ${c.name}`.slice(0, 60), `rappr:${runnerChatId}:${c.id}`)]);
      rows.push([btn('❌ Reject', `rrej:${runnerChatId}`)]);
    }
    const asend = adminSend(); // admins get the prompt on the operator bot
    for (const admin of admins) {
      try { await asend.message(admin, text, { reply_markup: kb(rows) }); } catch { /* admin hasn't opened the bot */ }
    }
  }

  async function approveRunner(adminChatId, runnerChatId, leagueIdStr, adminFrom) {
    const runner = getRunner(runnerChatId);
    if (!runner) return send.message(adminChatId, 'Runner not found.');
    if (runner.status !== 'pending') return send.message(adminChatId, `Already ${runner.status}.`);
    let lid = leagueIdStr ? Number(leagueIdStr) : (runner.league_id || null);
    if (!lid) { const cands = activeLeagueIdsForBib(runner.bib); lid = cands.length ? cands[0].id : null; }
    setRunnerDecision(runnerChatId, 'approved', lid, adminFrom.id);
    auditLog(null, 'runner.approve', 'runner', null, `chat ${runner.chat_id} bib ${runner.bib} league ${lid || '-'} by tg ${adminFrom.id}`);
    await send.message(adminChatId, `✅ Approved ${esc(runner.name || runner.tg_name)} (bib ${esc(runner.bib)}).`);
    try { await runnerBotSend().message(runner.chat_id, R_MSG.approved, { reply_markup: runnerKeyboard() }); } catch { /* ignore */ }
    return undefined;
  }

  async function rejectRunner(adminChatId, runnerChatId, adminFrom) {
    const runner = getRunner(runnerChatId);
    if (!runner) return send.message(adminChatId, 'Runner not found.');
    if (runner.status !== 'pending') return send.message(adminChatId, `Already ${runner.status}.`);
    setRunnerDecision(runnerChatId, 'rejected', runner.league_id || null, adminFrom.id);
    auditLog(null, 'runner.reject', 'runner', null, `chat ${runner.chat_id} bib ${runner.bib} by tg ${adminFrom.id}`);
    await send.message(adminChatId, `❌ Rejected ${esc(runner.name || runner.tg_name)}.`);
    try { await runnerBotSend().message(runner.chat_id, R_MSG.declined); } catch { /* ignore */ }
    return undefined;
  }

  async function runnerMyRanking(chatId, runner) {
    const lid = runnerLeagueId(runner);
    if (!lid) return send.message(chatId, R_MSG.noLeague, { reply_markup: runnerKeyboard() });
    const finished = leagueRaceRows(lid).filter((r) => r.status === 'finished');
    if (!finished.length) return send.message(chatId, R_MSG.noResults, { reply_markup: runnerKeyboard() });
    const bib = String(runner.bib).trim();
    const blocks = [];
    for (const r of finished) {
      const contest = getContest(r.contest_id);
      if (!contest || contest.visibility === 'private') continue; // results still being checked
      const mine = computeRaceResults(contest).find((x) => String(x.bib).trim() === bib);
      if (!mine) continue; // the runner wasn't in this race's start list
      const head = `<b>R${r.round} · ${esc(contest.title)}</b> <i>(${esc(fmtDate(contest.start_at))})</i>`;
      if (mine.status === 'finished') {
        const cat = mine.category ? ` · ${esc(mine.category)} #${mine.category_rank}` : '';
        blocks.push(`${head}\n🏅 מקום ${mine.rank}${cat} · ⏱ ${esc(mine.elapsed)}`);
      } else {
        blocks.push(`${head}\n${esc(STATUS_HE[mine.status] || mine.status)}`);
      }
    }
    if (!blocks.length) return send.message(chatId, R_MSG.noRow(runner.bib), { reply_markup: runnerKeyboard() });
    const header = `🏁 <b>הדירוג שלי — ${esc(leagueName(lid))}</b> · ${blocks.length} מרוצים`;
    // Stay under Telegram's 4096-char cap by trimming whole race blocks.
    let text = header;
    for (const b of blocks) {
      if (text.length + b.length + 2 > 3500) { text += '\n\n…'; break; }
      text += '\n\n' + b;
    }
    return send.message(chatId, rtl(text), { reply_markup: runnerKeyboard() });
  }

  // Full detail of the runner's most recent finished race.
  async function runnerLastRace(chatId, runner) {
    const lid = runnerLeagueId(runner);
    if (!lid) return send.message(chatId, R_MSG.noLeague, { reply_markup: runnerKeyboard() });
    const bib = String(runner.bib).trim();
    const finished = leagueRaceRows(lid).filter((r) => r.status === 'finished')
      .sort((a, b) => (b.round - a.round) || (Date.parse(b.start_at) - Date.parse(a.start_at)));
    let contest = null, mine = null;
    for (const r of finished) {
      const c = getContest(r.contest_id);
      if (!c || c.visibility === 'private') continue; // results still being checked
      const row = computeRaceResults(c).find((x) => String(x.bib).trim() === bib);
      if (row) { contest = c; mine = row; break; }
    }
    if (!contest) return send.message(chatId, R_MSG.noResults, { reply_markup: runnerKeyboard() });
    const lines = [`🏁 <b>${esc(contest.title)}</b>`, `🗓 ${esc(fmtWhen(contest.start_at))}`];
    if (contest.location) lines.push(`📍 ${esc(shortPlace(contest.location))}`);
    lines.push('', `👤 <b>${esc(mine.participant || runner.name || ('#' + bib))}</b> — #${esc(mine.bib)}`);
    const tags = [mine.category, mine.distance].filter(Boolean).map(esc).join(' · ');
    if (tags) lines.push(`🏷 ${tags}`);
    if (mine.team) lines.push(`👥 קבוצה: ${esc(mine.team)}`);
    if (mine.status === 'finished') {
      lines.push(`🏅 מקום כללי: <b>${mine.rank}</b>`);
      if (mine.category) lines.push(`📊 מקום בקטגוריה: <b>${mine.category_rank}</b>`);
      lines.push(`⏱ זמן: <b>${esc(mine.elapsed)}</b>`);
      if (mine.behind) lines.push(`⛳ פער מהמוביל: ${esc(mine.behind)}`);
      if (mine.laps > 1) {
        lines.push(`🔁 הקפות: ${mine.laps}`);
        if (Array.isArray(mine.lap_splits) && mine.lap_splits.length) lines.push(`⏲ ${mine.lap_splits.map(esc).join(' · ')}`);
      }
    } else {
      lines.push(`סטטוס: ${esc(STATUS_HE[mine.status] || mine.status)}`);
    }
    return send.message(chatId, rtl(lines.join('\n')), { reply_markup: runnerKeyboard() });
  }

  async function runnerAllRaces(chatId, runner) {
    const lid = runnerLeagueId(runner);
    if (!lid) return send.message(chatId, R_MSG.noLeague, { reply_markup: runnerKeyboard() });
    const rows = leagueRaceRows(lid);
    if (!rows.length) return send.message(chatId, R_MSG.noRaces, { reply_markup: runnerKeyboard() });
    // The next planned race = the soonest race still in the future; bold it.
    const now = Date.now();
    const upcoming = rows.filter((x) => Date.parse(x.start_at) > now);
    const nextId = upcoming.length
      ? upcoming.reduce((a, b) => (Date.parse(a.start_at) <= Date.parse(b.start_at) ? a : b)).contest_id
      : null;
    const lines = [`📋 <b>מרוצי הליגה — ${esc(leagueName(lid))}</b>`, ''];
    for (const x of rows) {
      const line = `R${x.round} · ${esc(x.title)} · ${esc(fmtDate(x.start_at))} · ${esc(raceStatusLabel(x))}`;
      lines.push(x.contest_id === nextId ? `➡️ <b>${line}</b>` : line);
    }
    return send.message(chatId, rtl(lines.join('\n')), { reply_markup: runnerKeyboard() });
  }

  async function runnerMyTeam(chatId, runner) {
    const lid = runnerLeagueId(runner);
    if (!lid) return send.message(chatId, R_MSG.noLeague, { reply_markup: runnerKeyboard() });
    const res = await A('GET', `/leagues/${lid}/standings`);
    if (res.status >= 400 || !res.json) return send.message(chatId, R_MSG.loadFail, { reply_markup: runnerKeyboard() });
    const { individual, teams } = res.json;
    if (!teams.length) return send.message(chatId, R_MSG.noTeams, { reply_markup: runnerKeyboard() });
    // The runner's own team, matched by their bib in the individual standings.
    let myTeam = '';
    for (const g of individual) {
      const row = g.rows.find((x) => String(x.bib).trim() === String(runner.bib).trim());
      if (row) { myTeam = row.team || ''; break; }
    }
    // Full teams ranking (already sorted by total desc), the runner's team bold.
    const medals = ['🥇', '🥈', '🥉'];
    const lines = [`🏆 <b>${esc(leagueName(lid))} — דירוג קבוצות</b>`, ''];
    teams.forEach((t, i) => {
      const mark = medals[i] || `${i + 1}.`;
      const line = `${mark} ${esc(t.team)} — ${t.total}`;
      lines.push(myTeam && t.team === myTeam ? `➡️ <b>${line}</b>` : line);
    });
    if (!myTeam) lines.push('', R_MSG.noTeamHint);
    // Stay under Telegram's 4096-char cap by trimming whole lines.
    let text = '';
    for (const line of lines) {
      if (text.length + line.length + 1 > 3500) { text += '\n…'; break; }
      text += (text ? '\n' : '') + line;
    }
    return send.message(chatId, rtl(text), { reply_markup: runnerKeyboard() });
  }

  async function handleRunner(chatId, from, text) {
    const cmd = text.toLowerCase().replace(/@.*$/, '');
    let runner = getRunner(chatId);

    // Approved -> the three-button menu.
    if (runner && runner.status === 'approved') {
      const action = RUNNER_LABELS[text];
      if (action === 'ranking') return runnerMyRanking(chatId, runner);
      if (action === 'last') return runnerLastRace(chatId, runner);
      if (action === 'races') return runnerAllRaces(chatId, runner);
      if (action === 'team') return runnerMyTeam(chatId, runner);
      return send.message(chatId, R_MSG.menuHint, { reply_markup: runnerKeyboard() });
    }
    if (runner && runner.status === 'rejected') return send.message(chatId, R_MSG.declined);

    // Onboarding step 1 — the bib (brand new, or pending with no bib yet).
    if (!runner || runner.bib === '') {
      if (!runner) runner = upsertRunner(chatId, { tg_user_id: String(from.id), tg_name: displayName(from), status: 'pending', bib: '' });
      if (cmd === '/start' || cmd === '/help') return send.message(chatId, R_MSG.askBib);
      const bib = text.trim();
      if (!/^\d{1,10}$/.test(bib)) return send.message(chatId, R_MSG.badBib);
      upsertRunner(chatId, {
        tg_user_id: String(from.id), tg_name: displayName(from), bib,
        league_id: cands0(bib), status: 'pending',
      });
      return send.message(chatId, R_MSG.askName); // step 2: the name
    }

    // Onboarding step 2 — the self-declared name; then notify the admin.
    if (runner.name === '') {
      if (cmd === '/start' || cmd === '/help') return send.message(chatId, R_MSG.askName);
      const name = text.trim().slice(0, 80);
      if (!name) return send.message(chatId, R_MSG.badName);
      upsertRunner(chatId, { name });
      const cands = activeLeagueIdsForBib(runner.bib);
      await notifyAdminsOfRunner(chatId, name, displayName(from), runner.bib, cands);
      return send.message(chatId, rtl(R_MSG.sent(runner.bib, name)));
    }

    // Bib + name captured -> waiting on the admin.
    return send.message(chatId, R_MSG.waiting);
  }

  // Provisional league for a bib at bib-entry time (single active league or none).
  function cands0(bib) { const c = activeLeagueIdsForBib(bib); return c.length === 1 ? c[0].id : null; }

  async function handleUpdate(update) {
    const msg = update.message || update.edited_message;
    const cq = update.callback_query;
    const from = (msg && msg.from) || (cq && cq.from);
    const chat = (msg && msg.chat) || (cq && cq.message && cq.message.chat);
    if (!from || !chat) return;
    // Fail-safe: with no configured operators the bot does nothing at all —
    // neither admin actions nor the runner self-service flow (which needs an
    // admin to approve). This also keeps a misconfigured bot silent.
    if (allowedIds().size === 0) return;
    const chatId = chat.id;
    // Activity log: what the user sent (a command/text or a button tap).
    logActivity('bot', from.id, cq ? `tap ${cq.data}` : (msg && msg.text ? msg.text : '(non-text)'),
      role === 'runner' || !isAllowed(from.id) ? 'runner' : 'operator');
    try {
      // The runner bot serves ONLY the runner flow, to everyone — even an
      // allowlisted operator messaging it is treated as a runner. It never
      // handles admin actions or approval callbacks.
      const asRunner = role === 'runner' || !isAllowed(from.id);
      if (!asRunner) {
        // Operator bot, trusted user: the existing admin flow.
        if (cq) return await handleCallback(chatId, cq);
        if (!msg.text) return;
        const t = msg.text.trim();
        if (t.toLowerCase().replace(/@.*$/, '') === '/whoami') {
          return await send.message(chatId, `Your Telegram id: <code>${esc(from.id)}</code>`);
        }
        return await handleText(chatId, t);
      }
      // Runner self-service flow (approval-gated).
      if (cq) { await send.answerCallback(cq.id); return undefined; } // runners have no inline buttons
      if (!msg || !msg.text) return undefined;
      const t = msg.text.trim();
      if (t.toLowerCase().replace(/@.*$/, '') === '/whoami') {
        return await send.message(chatId, `Your Telegram id: <code>${esc(from.id)}</code>`);
      }
      return await handleRunner(chatId, from, t);
    } catch (err) {
      console.error('telegram handleUpdate error:', err);
      // Say what failed. "Something went wrong" alone could not be traced: the
      // server log is not where the operator is, and the step that broke (the
      // save, or Telegram refusing the reply) is different every time.
      const reason = String((err && (err.description || err.message)) || err || '').replace(/\s+/g, ' ').slice(0, 200);
      try { logActivity('bot', from.id, 'error', reason); } catch { /* ignore */ }
      try {
        await send.message(chatId, `⚠️ Something went wrong${reason ? `: <code>${esc(reason)}</code>` : '.'}\nSend a screenshot of this to the developer.`);
      } catch { /* ignore */ }
    }
    return undefined;
  }

  return { handleUpdate };
}

// ---------- transport (real IO; only when enabled) ----------

// Content type for an uploaded document, inferred from its extension so PDF and
// CSV both send correctly through the one helper.
function mimeFor(filename) {
  const n = String(filename || '').toLowerCase();
  if (n.endsWith('.pdf')) return 'application/pdf';
  if (n.endsWith('.csv')) return 'text/csv; charset=utf-8';
  return 'application/octet-stream';
}

// A connection that drops ("fetch failed": reset, refused, DNS, connect
// timeout) is retried a couple of times before the operator hears about it.
// Twice in one afternoon an operator adding racers got "Something went wrong:
// fetch failed" mid-wizard, from a single blip on the server's network. Not
// retried: a reply that timed out (the request may well have been handled)
// or any HTTP answer at all — those are real outcomes, not a lost connection.
const CONNECT_CODES = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH']);
const DROP_CODES = new Set([...CONNECT_CODES, 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
function netCode(err) {
  return (err && err.cause && (err.cause.code || (err.cause.cause && err.cause.cause.code))) || '';
}
function isNetDrop(err, connectOnly) {
  if (!err || err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  const code = netCode(err);
  if (code) return (connectOnly ? CONNECT_CODES : DROP_CODES).has(code);
  return !connectOnly && /fetch failed/i.test(String(err.message));
}
/**
 * fetch with retries on a dropped connection. makeInit builds a fresh request
 * each try (a timeout signal or a form body cannot be reused). connectOnly
 * retries only when the connection was never made, for a call that must not
 * run twice. The error that finally escapes names the host and the code.
 */
async function fetchRetry(url, makeInit, { tries = 3, connectOnly = false, waitMs = 500 } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fetch(url, makeInit());
    } catch (err) {
      if (i < tries && isNetDrop(err, connectOnly)) {
        await new Promise((r) => setTimeout(r, waitMs * i));
        continue;
      }
      const code = netCode(err);
      let host = '';
      try { host = new URL(url).host.replace(/^api\.telegram\.org$/, 'Telegram'); } catch { /* ignore */ }
      if (code || host) err.message = `${err.message}${code ? ` (${code})` : ''}${host ? ` — ${host}` : ''}${i > 1 ? `, after ${i} tries` : ''}`;
      throw err;
    }
  }
}

function tgSender(botToken) {
  const base = `https://api.telegram.org/bot${botToken}`;
  const call = async (method, params) => {
    const res = await fetchRetry(`${base}/${method}`, () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(35000),
    }));
    const json = await res.json().catch(() => ({}));
    // Telegram returns 200 with {ok:false} on API errors — log so a rejected
    // send (e.g. "message is too long") isn't a silent no-op.
    if (json && json.ok === false) console.warn(`telegram ${method} failed: ${json.description || res.status}`);
    return json;
  };
  return {
    call,
    message: (chatId, text, extra = {}) => call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra }),
    editMessage: (chatId, messageId, text, extra = {}) => call('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra }),
    answerCallback: (id, text) => call('answerCallbackQuery', { callback_query_id: id, text: text || undefined }),
    async document(chatId, filename, content, caption) {
      // content is a CSV string or a PDF Buffer; Blob accepts both.
      const makeForm = () => {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        if (caption) form.append('caption', caption);
        form.append('document', new Blob([content], { type: mimeFor(filename) }), filename);
        return form;
      };
      const res = await fetchRetry(`${base}/sendDocument`,
        () => ({ method: 'POST', body: makeForm(), signal: AbortSignal.timeout(35000) }));
      return res.json().catch(() => ({}));
    },
  };
}

function localApi(apiBase) {
  return async (method, path, { token, body } = {}) => {
    // A read is retried on any dropped connection; a write only when the
    // connection was never made, so a racer is not saved twice.
    const res = await fetchRetry(`${apiBase}${path}`, () => ({
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    }), { connectOnly: method !== 'GET' });
    // Binary responses (PDF) come back as a Buffer; text/JSON keep their path.
    const ctype = res.headers.get('content-type') || '';
    // The readable file name the server gave the download ("<race> - תוצאות -
    // 18.12.2026.pdf"), so a document sent from the bot is named the same.
    const filename = nameFromDisposition(res.headers.get('content-disposition'));
    if (/application\/pdf|application\/octet-stream/.test(ctype)) {
      const buffer = Buffer.from(await res.arrayBuffer());
      return { status: res.status, buffer, filename };
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { /* non-JSON (CSV) */ }
    return { status: res.status, json, text, filename };
  };
}

const OPERATOR_COMMANDS = [
  { command: 'races', description: 'Pick a race to manage' },
  { command: 'list', description: 'Show racers' },
  { command: 'add', description: 'Add a racer' },
  { command: 'edit', description: 'Edit a racer: /edit <bib>' },
  { command: 'del', description: 'Delete a racer: /del <bib>' },
  { command: 'laps', description: 'Laps per race: /laps 3, /laps MTB 4' },
  { command: 'operators', description: 'Checkpoint marshals: add / remove' },
  { command: 'csv', description: 'Download the results CSV' },
  { command: 'pdf', description: 'Download the results PDF' },
  { command: 'league', description: 'Season league standings' },
  { command: 'link', description: 'Public link of the race, for spectators' },
  { command: 'arrivals', description: 'PDF: bib + result, by time (for the organizer)' },
  { command: 'whois', description: 'Is a chip registered, and to whom (all races)' },
  { command: 'private', description: 'Hide the race until results are checked (on/off)' },
  { command: 'stats', description: 'Site traffic: visitors, views, who is watching' },
  { command: 'whoami', description: 'Show your Telegram id' },
  { command: 'help', description: 'Show help' },
];
const RUNNER_COMMANDS = [
  { command: 'start', description: 'Start / show my results menu' },
  { command: 'help', description: 'How this works' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollLoop(label, send, core, commands) {
  await send.call('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
  await send.call('setMyCommands', { commands }).catch(() => {});
  console.log(`Telegram ${label} bot started (long polling).`);
  let offset = 0;
  for (;;) {
    try {
      const r = await send.call('getUpdates', { offset, timeout: 30 });
      for (const u of (r && r.result) || []) {
        offset = u.update_id + 1;
        core.handleUpdate(u).catch((e) => console.error(`telegram ${label} update error:`, e));
      }
    } catch {
      await sleep(3000); // network hiccup; back off and retry
    }
  }
}

const startedRoles = new Set();
function startBot({ port, basePath } = {}) {
  const apiBase = `http://127.0.0.1:${port || process.env.PORT || 3000}${basePath || ''}/api`;
  const api = localApi(apiBase);
  const operatorToken = process.env.TELEGRAM_BOT_TOKEN;
  const runnerToken = process.env.TELEGRAM_RUNNER_BOT_TOKEN;

  // Operator bot: full admin flow (and serves runners too when no runner bot).
  if (operatorToken && !startedRoles.has('operator')) {
    startedRoles.add('operator');
    if (allowedIds().size === 0) {
      console.warn('Telegram bot: TELEGRAM_ALLOWED_USER_IDS is empty — the bot will ignore every message until it is set.');
    }
    const send = tgSender(operatorToken);
    botSenders.operator = send;
    const core = createBotCore({ api, send, role: 'operator' });
    // Race-day reminders run once, on the operator bot only.
    const runReminders = () => sendRaceReminders({ send, now: new Date() })
      .then((r) => { if (r.races) console.log(`Race-day reminders: ${r.races} race(s), ${r.messages} message(s).`); })
      .catch((err) => console.error('race reminder sweep failed:', err.message));
    setInterval(runReminders, 60 * 60 * 1000).unref();
    setTimeout(runReminders, 10_000).unref();
    // The race's public link, sent the moment a race goes live (first gun).
    const runLiveLinks = () => sendLiveLinks({ send, now: new Date() })
      .then((r) => { if (r.races) console.log(`Live links: ${r.races} race(s), ${r.messages} message(s).`); })
      .catch((err) => console.error('live link sweep failed:', err.message));
    setInterval(runLiveLinks, 60 * 1000).unref();
    // "Is the finish camera recording?" a few minutes before each start.
    const runCamera = () => sendCameraReminders({ send, now: new Date() })
      .then((r) => { if (r.races) console.log(`Camera reminders: ${r.races} race(s), ${r.messages} message(s).`); })
      .catch((err) => console.error('camera reminder sweep failed:', err.message));
    setInterval(runCamera, 60 * 1000).unref();
    // Traffic: the Sunday 09:00 summary and each race's audience after it ends.
    // BOT_TRAFFIC_REPORTS=off silences both (/stats still answers).
    if (String(process.env.BOT_TRAFFIC_REPORTS || '').toLowerCase() !== 'off') {
      const runTraffic = () => sendTrafficReports({ send, now: new Date() })
        .then((r) => { if (r.messages) console.log(`Traffic reports: ${r.messages} message(s).`); })
        .catch((err) => console.error('traffic report sweep failed:', err.message));
      setInterval(runTraffic, 5 * 60 * 1000).unref();
    }
    pollLoop('operator', send, core, OPERATOR_COMMANDS);
  }

  // Runner bot: a second bot that serves ONLY the runner flow, to everyone.
  if (runnerToken && runnerToken !== operatorToken && !startedRoles.has('runner')) {
    startedRoles.add('runner');
    const send = tgSender(runnerToken);
    botSenders.runner = send;
    const core = createBotCore({ api, send, role: 'runner' });
    pollLoop('runner', send, core, RUNNER_COMMANDS);
  }
}

// ---------- race-day reminders ----------
//
// A day before a race, ping every chat that has talked to the bot (the
// allowlisted organizers) so nobody forgets to set up timing. Fires at most
// once per race, tracked by contests.reminder_sent_at.

// Active races starting within the next 24h that haven't been reminded yet.
function pendingRaceReminders(nowMs = Date.now()) {
  const now = new Date(nowMs).toISOString();
  const soon = new Date(nowMs + 24 * 3600 * 1000).toISOString();
  return db.prepare(
    `SELECT * FROM contests
      WHERE kind = 'race' AND status = 'active' AND reminder_sent_at IS NULL
        AND datetime(start_at) > datetime(?) AND datetime(start_at) <= datetime(?)
      ORDER BY datetime(start_at)`
  ).all(now, soon);
}

function raceReminderMessage(c) {
  const when = new Date(c.start_at).toLocaleString('he-IL', {
    weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const lines = [
    '⏰ <b>תזכורת: מחר יוצאים לדרך!</b>',
    '',
    `🏁 <b>${esc(c.title)}</b>`,
    `🗓 ${esc(when)}`,
  ];
  if (c.location) lines.push(`📍 ${esc(shortPlace(c.location))}`);
  const url = publicRaceUrl(c.id);
  if (url) lines.push('', `🔗 ${url}`);
  return lines.join('\n');
}

// Send the reminder for each race that's a day out to every known chat, then
// mark it reminded. Best-effort per chat: a failed send skips that chat but
// still marks the race so it isn't retried in a loop.
async function sendRaceReminders({ send, now = new Date() } = {}) {
  const due = pendingRaceReminders(now.getTime());
  if (!due.length) return { races: 0, messages: 0 };
  const chats = db.prepare('SELECT chat_id FROM telegram_sessions').all().map((r) => r.chat_id);
  const mark = db.prepare('UPDATE contests SET reminder_sent_at = ? WHERE id = ?');
  let messages = 0;
  for (const c of due) {
    const text = raceReminderMessage(c);
    for (const chatId of chats) {
      try { await send.message(chatId, text); messages++; }
      catch (err) { console.error(`race reminder to ${chatId} failed:`, err.message); }
    }
    mark.run(now.toISOString(), c.id);
  }
  return { races: due.length, messages };
}

// ---------- live link ----------
//
// The moment a race goes live — its first wave gun is fired, which is what puts
// it on the site's Live tab — the operators get its public results link to
// forward to spectators. Once per race, tracked by contests.live_link_sent_at.

/** The site's public address: PUBLIC_BASE_URL, else https://DOMAIN/BASE_PATH. */
function publicBaseUrl() {
  const explicit = String(process.env.PUBLIC_BASE_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  // DOMAIN is a bare host for Caddy (scores.example.com), but a .env may
  // hold it with its scheme (https://host/) — taken either way, or the link
  // came out as https://https://host.
  const raw = String(process.env.DOMAIN || '').trim();
  const m = raw.match(/^(https?):\/\//i);
  const scheme = m ? m[1].toLowerCase() : 'https';
  const domain = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!domain) return '';
  const base = String(process.env.BASE_PATH || '').trim().replace(/\/+$/, '');
  return `${scheme}://${domain}${base && !base.startsWith('/') ? '/' : ''}${base}`;
}
function publicRaceUrl(id) {
  const base = publicBaseUrl();
  return base ? `${base}/#/results/${id}` : '';
}

// Recently live: a gun older than this is a race that started before the bot
// was watching (e.g. a deploy mid-afternoon) — not announced as "just started".
const LIVE_LINK_WINDOW_MS = 3 * 3600 * 1000;

function pendingLiveLinks(nowMs = Date.now()) {
  const since = new Date(nowMs - LIVE_LINK_WINDOW_MS).toISOString();
  return db.prepare(
    `SELECT c.*, MIN(w.started_at) AS first_gun FROM contests c JOIN waves w ON w.contest_id = c.id
      WHERE c.kind = 'race' AND c.status = 'active' AND c.live_link_sent_at IS NULL AND c.timing_ended_at IS NULL
        AND w.started_at IS NOT NULL
      GROUP BY c.id
     HAVING datetime(first_gun) >= datetime(?)
      ORDER BY first_gun`
  ).all(since);
}

function liveLinkMessage(c, { live = true } = {}) {
  const url = publicRaceUrl(c.id);
  const lines = [live ? '🔴 <b>הלייב התחיל!</b>' : '🔗 <b>קישור לצופים</b>', `🏁 <b>${esc(c.title)}</b>`];
  if (url) {
    lines.push(`🔗 ${url}`, '', 'אפשר להעביר את הקישור לצופים.');
  } else {
    lines.push('', '⚠️ כתובת האתר לא מוגדרת בשרת (PUBLIC_BASE_URL), אז אין קישור לשלוח.');
  }
  // Viewers can't open it: say so rather than let a forwarded link fail.
  const inTestLeague = db.prepare(
    `SELECT 1 FROM league_races lr JOIN leagues l ON l.id = lr.league_id
      WHERE lr.contest_id = ? AND l.is_test = 1`).get(c.id);
  if (inTestLeague) lines.push('🧪 המרוץ בליגת בדיקה — צופים לא יוכלו לפתוח אותו.');
  else if (c.visibility === 'private') lines.push('🔒 המרוץ פרטי — צופים לא יוכלו לפתוח אותו.');
  return lines.join('\n');
}

// Send each newly-live race's link to the operators, then mark it sent.
// Best-effort per chat, like the reminders: a failed send doesn't re-queue.
async function sendLiveLinks({ send, now = new Date() } = {}) {
  const due = pendingLiveLinks(now.getTime());
  if (!due.length) return { races: 0, messages: 0 };
  const chats = adminChatIds();
  const mark = db.prepare('UPDATE contests SET live_link_sent_at = ? WHERE id = ?');
  let messages = 0;
  for (const c of due) {
    mark.run(now.toISOString(), c.id); // first, so an overlapping sweep can't send it twice
    const text = liveLinkMessage(c);
    for (const chatId of chats) {
      try { await send.message(chatId, text); messages++; }
      catch (err) { console.error(`live link to ${chatId} failed:`, err.message); }
    }
  }
  return { races: due.length, messages };
}

// ---------- finish camera ----------
//
// A few minutes before the scheduled start (CAMERA_REMINDER_MIN, default 10;
// 0 = off) the operators are asked whether the finish camera is recording.
// Once per race, and not for a race whose gun has already fired or whose
// operator already answered. The answer is kept on the race (camera_state).

function cameraReminderMinutes() {
  const raw = process.env.CAMERA_REMINDER_MIN;
  if (raw === undefined || String(raw).trim() === '') return 10;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 180) : 0;
}

function pendingCameraReminders(nowMs = Date.now(), minutes = cameraReminderMinutes()) {
  if (!minutes) return [];
  const now = new Date(nowMs).toISOString();
  const soon = new Date(nowMs + minutes * 60 * 1000).toISOString();
  return db.prepare(
    `SELECT * FROM contests c
      WHERE c.kind = 'race' AND c.status = 'active' AND c.camera_reminder_sent_at IS NULL
        AND c.camera_state = '' AND c.timing_ended_at IS NULL
        AND datetime(c.start_at) > datetime(?) AND datetime(c.start_at) <= datetime(?)
        AND NOT EXISTS (SELECT 1 FROM waves w WHERE w.contest_id = c.id AND w.started_at IS NOT NULL)
      ORDER BY datetime(c.start_at)`
  ).all(now, soon);
}

function cameraReminderMessage(c, nowMs = Date.now()) {
  const mins = Math.max(1, Math.round((Date.parse(c.start_at) - nowMs) / 60000));
  const at = new Date(c.start_at).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', hour12: false });
  return [
    `🎥 <b>בדיקת מצלמה — עוד ${mins} דקות זינוק</b>`,
    `🏁 ${esc(c.title)} · ${esc(at)}`,
    '',
    'הדלק את ה-GoPro והתחל להקליט לפני היריה.',
  ].join('\n');
}

function cameraReminderKeyboard(id) {
  return kb([[btn('✓ מקליטה', `cam:${id}:rec`), btn('🔕 אין מצלמה במרוץ הזה', `cam:${id}:none`)]]);
}

async function sendCameraReminders({ send, now = new Date() } = {}) {
  const due = pendingCameraReminders(now.getTime());
  if (!due.length) return { races: 0, messages: 0 };
  const chats = adminChatIds();
  const mark = db.prepare('UPDATE contests SET camera_reminder_sent_at = ? WHERE id = ?');
  let messages = 0;
  for (const c of due) {
    mark.run(now.toISOString(), c.id); // first, so an overlapping sweep can't send it twice
    const text = cameraReminderMessage(c, now.getTime());
    for (const chatId of chats) {
      try { await send.message(chatId, text, { reply_markup: cameraReminderKeyboard(c.id) }); messages++; }
      catch (err) { console.error(`camera reminder to ${chatId} failed:`, err.message); }
    }
  }
  return { races: due.length, messages };
}

// ---------- site traffic ----------
//
// Counted by server/analytics.js. Charts are rows of block characters in a
// <pre>, which every Telegram client draws the same way — no image needed.

const analytics = require('./analytics');
const HE_DAY = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];
const SRC_HE = { whatsapp: 'וואטסאפ', telegram: 'טלגרם', facebook: 'פייסבוק', google: 'Google', direct: 'ישיר', other: 'אחר' };
const DEV_HE = { mobile: 'טלפון', desktop: 'מחשב', tablet: 'טאבלט' };
const RANGE_HE = { today: 'היום', week: '7 ימים', month: '30 יום', year: '12 חודשים' };

const n = (v) => Number(v || 0).toLocaleString('en-US');
function blocks(v, max, cells = 8) {
  const k = max > 0 ? Math.round((v / max) * cells) : 0;
  return '▇'.repeat(Math.max(v > 0 ? 1 : 0, k)) + '▁'.repeat(cells - Math.max(v > 0 ? 1 : 0, k));
}
/** Rows of [label, value] as an aligned bar chart in a <pre>. */
function barChart(rows, mark) {
  if (!rows.length) return '';
  const max = Math.max(...rows.map((r) => r[1]));
  const w = Math.max(...rows.map((r) => n(r[1]).length));
  const lw = Math.max(...rows.map((r) => r[0].length));
  return `<pre>${rows.map(([label, v]) => `${esc(label.padEnd(lw))} ${blocks(v, max)} ${n(v).padStart(w)}${mark && v === max && v > 0 ? ` ${mark}` : ''}`).join('\n')}</pre>`;
}
function shares(list, names) {
  return list.slice(0, 3).map((s) => `${names[s.key] || s.key} ${s.pct}%`).join(' · ');
}
const changeHe = (p) => (p === null || p === undefined ? '' : ` (${p < 0 ? '▼' : '▲'} ${Math.abs(p)}%)`);
const dmy = (day) => `${Number(day.slice(8, 10))}/${Number(day.slice(5, 7))}`;

/** Group days into at most `max` rows: one a day, else a week or a month each. */
function dayRows(days) {
  if (days.length <= 7) {
    return days.map((d) => [HE_DAY[new Date(`${d.day}T12:00:00Z`).getUTCDay()], d.visitors]);
  }
  if (days.length <= 35) {
    const rows = [];
    for (let i = days.length; i > 0; i -= 7) {
      const part = days.slice(Math.max(0, i - 7), i);
      rows.unshift([`${dmy(part[0].day)}–${dmy(part[part.length - 1].day)}`, part.reduce((s, d) => s + d.visitors, 0)]);
    }
    return rows;
  }
  const byMonth = new Map();
  for (const d of days) byMonth.set(d.day.slice(0, 7), (byMonth.get(d.day.slice(0, 7)) || 0) + d.visitors);
  return [...byMonth.entries()].map(([m, v]) => [`${Number(m.slice(5))}/${m.slice(2, 4)}`, v]);
}

const PAGE_HE = { home: 'דף הבית', live: 'תוצאות בזמן אמת', finished: 'מרוצים שהסתיימו', leagues: 'ליגות', contact: 'צור קשר', results: 'תוצאות', league: 'ליגה' };
const pageTitle = (p) => (p.contest_id || p.league_id ? p.title : PAGE_HE[p.page] || p.page);
function topLines(top, k = 3) {
  return top.slice(0, k).map((p, i) => `${i + 1}. ${esc(pageTitle(p))}: ${n(p.views)}`).join('\n');
}

function statsKeyboard() {
  return kb([
    [btn('היום', 'st:today'), btn('שבוע', 'st:week'), btn('חודש', 'st:month')],
    [btn('שנה', 'st:year'), btn('מרוצים', 'st:races'), btn('ליגות', 'st:leagues')],
  ]);
}

/** The /stats answer for one view. */
function trafficMessage(view = 'today', nowMs = Date.now()) {
  if (view === 'races' || view === 'leagues') {
    const s = analytics.rangeStats('month', nowMs);
    const kind = view === 'races' ? 'contest_id' : 'league_id';
    const top = s.top.filter((p) => p[kind]);
    const lines = [`<b>${view === 'races' ? '🏁 המרוצים הנצפים' : '🏆 הליגות הנצפות'} · 30 יום</b>`];
    if (!top.length) return `${lines[0]}\nעוד אין צפיות.`;
    for (const [i, p] of top.slice(0, 8).entries()) {
      let line = `${i + 1}. ${esc(p.title)}: ${n(p.views)} צפיות · ${n(p.visitors)} מבקרים`;
      if (view === 'races') {
        const a = analytics.raceAudience(p.contest_id);
        if (a && a.peak) line += ` · שיא ${a.peak.viewers} בלייב`;
      }
      lines.push(line);
    }
    return lines.join('\n');
  }
  const s = analytics.rangeStats(analytics.RANGES[view] ? view : 'today', nowMs);
  const lines = [`<b>📈 תעבורה · ${RANGE_HE[s.range]}</b>`];
  lines.push(`🟢 צופים עכשיו: <b>${n(s.now)}</b>${s.live.length ? ` (${esc(s.live[0].title)})` : ''}`);
  lines.push(`👥 מבקרים: <b>${n(s.visitors)}</b>${changeHe(s.change.visitors)}`);
  lines.push(`📄 צפיות: <b>${n(s.views)}</b>  ·  📥 PDF: <b>${n(s.pdfs)}</b>`);
  if (s.range !== 'today' && s.visitors) lines.push('', barChart(dayRows(s.days), '🏁'));
  if (s.top.length) lines.push('', '🔝 <b>נצפים:</b>', topLines(s.top));
  if (s.devices.length) lines.push('', `📱 ${shares(s.devices, DEV_HE)}`);
  if (s.sources.length) lines.push(`📲 הגיעו מ: ${shares(s.sources, SRC_HE)}`);
  return lines.join('\n');
}

/** Sunday 09:00: the week that ended yesterday (Sunday to Saturday). */
function weeklyTrafficMessage(nowMs = Date.now()) {
  const to = analytics.addDays(analytics.dayOf(nowMs), -1);
  const from = analytics.addDays(to, -6);
  const cur = analytics.periodStats(from, to);
  const prev = analytics.periodStats(analytics.addDays(from, -7), analytics.addDays(from, -1));
  const pct = prev.visitors ? Math.round((cur.visitors - prev.visitors) / prev.visitors * 100) : null;
  const lines = [`<b>📊 סיכום שבועי · ${dmy(from)}–${dmy(to)}</b>`,
    `👥 מבקרים: <b>${n(cur.visitors)}</b>${changeHe(pct)}`,
    `📄 צפיות: <b>${n(cur.views)}</b>  ·  📥 PDF: <b>${n(cur.pdfs)}</b>`];
  if (cur.visitors) lines.push('', barChart(dayRows(cur.days), '🏁'));
  if (cur.top.length) lines.push('', '🔝 <b>נצפים:</b>', topLines(cur.top));
  if (cur.sources.length) lines.push('', `📲 הגיעו מ: ${shares(cur.sources, SRC_HE)}`);
  return lines.join('\n');
}

/** After a race: how many watched, the peak, by hour, PDFs, where from. */
function raceAudienceMessage(a) {
  const hhmm = (iso) => new Date(iso).toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hour12: false });
  const lines = [`<b>🏁 ${esc(a.title)}: הקהל</b>`,
    a.live === null ? '👀 צפו בלייב: אין שעת זינוק' : `👀 צפו בלייב: <b>${n(a.live)}</b> מבקרים`];
  if (a.peak) lines.push(`🔺 שיא בו-זמנית: <b>${n(a.peak.viewers)}</b> (${hhmm(a.peak.at)})`);
  lines.push(`👥 סך הכל צפו בתוצאות: <b>${n(a.visitors)}</b>`, `📥 הורדות PDF: <b>${n(a.pdfs)}</b>`);
  if (a.hours.length) lines.push('', barChart(a.hours.map((h) => [String(h.hour).padStart(2, '0'), h.viewers])));
  if (a.sources.length) lines.push('', `📲 הגיעו מ: ${shares(a.sources, SRC_HE)}`);
  return lines.join('\n');
}

// Races whose results went up between 30 minutes and 2 days ago, that had an
// audience and have not been reported: the wait lets the after-race visitors in.
function pendingAudienceReports(nowMs = Date.now()) {
  const newest = new Date(nowMs - 30 * 60_000).toISOString().replace('T', ' ').slice(0, 19);
  const oldest = new Date(nowMs - 2 * 86400_000).toISOString().replace('T', ' ').slice(0, 19);
  return db.prepare(
    `SELECT id FROM contests WHERE kind = 'race' AND status = 'finished' AND audience_sent_at IS NULL
       AND COALESCE(results_at, finished_at) BETWEEN ? AND ?
       AND EXISTS (SELECT 1 FROM page_views v WHERE v.contest_id = contests.id AND v.kind = 'view')`
  ).all(oldest, newest).map((r) => r.id);
}

/** The Sunday summary (once a week, from 09:00 Israel time) and race audiences. */
async function sendTrafficReports({ send, now = new Date() } = {}) {
  const chats = adminChatIds();
  const out = async (text) => {
    let sent = 0;
    for (const chatId of chats) {
      try { await send.message(chatId, text); sent++; } catch (err) { console.error(`traffic report to ${chatId} failed:`, err.message); }
    }
    return sent;
  };
  let messages = 0;
  const ms = now.getTime();
  if (analytics.weekdayOf(ms) === 0 && analytics.hourOf(ms) >= 9) {
    const key = `weekly:${analytics.dayOf(ms)}`;
    const fresh = db.prepare('INSERT OR IGNORE INTO bot_reports (key, sent_at) VALUES (?, ?)').run(key, now.toISOString()).changes;
    if (fresh) messages += await out(weeklyTrafficMessage(ms));
  }
  for (const id of pendingAudienceReports(ms)) {
    db.prepare('UPDATE contests SET audience_sent_at = ? WHERE id = ?').run(now.toISOString(), id); // first: never twice
    const a = analytics.raceAudience(id);
    if (a) messages += await out(raceAudienceMessage(a));
  }
  return { messages };
}

module.exports = {
  trafficMessage, weeklyTrafficMessage, raceAudienceMessage, sendTrafficReports, pendingAudienceReports,
  startBot, createBotCore,
  pendingRaceReminders, raceReminderMessage, sendRaceReminders,
  pendingLiveLinks, liveLinkMessage, sendLiveLinks, publicRaceUrl,
  pendingCameraReminders, cameraReminderMessage, sendCameraReminders,
  fetchRetry,
};
