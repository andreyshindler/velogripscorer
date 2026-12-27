'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-traffic-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';
process.env.ADMIN_EMAIL = 'traffic-admin@test.local';
process.env.ADMIN_PASSWORD = 'admin-secret-1';
process.env.TELEGRAM_ALLOWED_USER_IDS = '42';

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');
const analytics = require('../server/analytics');
const { trafficMessage, weeklyTrafficMessage, raceAudienceMessage, sendTrafficReports, pendingAudienceReports } = require('../server/telegram');

seedAdmin();
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36';
const hit = (ua, route, ref = '', ip = '10.0.0.1', token) => {
  let r = request(app).post('/api/hit').set('User-Agent', ua).set('X-Forwarded-For', ip);
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  return r.send({ route, ref });
};
const views = () => db.prepare("SELECT * FROM page_views WHERE kind = 'view' ORDER BY id").all();

let admin, race;

test('setup: an admin and a race', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })).body;
  race = (await request(app).post('/api/contests').set('Authorization', `Bearer ${admin.token}`).send({
    title: 'מרוץ נתיבות', kind: 'race', sport: 'Running',
    start_at: new Date(Date.now() - 3600_000).toISOString(), end_at: new Date(Date.now() + 3600_000).toISOString(),
  })).body;
});

test('a hit is a page view: page, race, source and device; no IP is stored', async () => {
  const r = await hit(PHONE, `/results/${race.id}/winners`, 'https://web.whatsapp.com/');
  assert.equal(r.status, 204);
  const [v] = views();
  assert.equal(v.page, 'results');
  assert.equal(v.contest_id, race.id);
  assert.equal(v.source, 'whatsapp');
  assert.equal(v.device, 'mobile');
  assert.equal(v.day, analytics.dayOf());
  assert.match(v.visitor, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(v).includes('10.0.0.1'), 'the IP is not kept');
});

test('bots, link previews, signed-in admins and admin pages are not counted', async () => {
  const before = views().length;
  await hit('Googlebot/2.1 (+http://www.google.com/bot.html)', '/');
  await hit('WhatsApp/2.23.20.0 A', `/results/${race.id}`);
  await hit('TelegramBot (like TwitterBot)', '/');
  await hit(DESKTOP, '/', '', '10.0.0.9', admin.token);
  await hit(DESKTOP, '/admin/stats', '', '10.0.0.9');
  assert.equal(views().length, before);
});

test('the same person twice in a day is one visitor; a second person is another', async () => {
  await hit(PHONE, '/', '', '10.0.0.1');
  await hit(DESKTOP, '/live', 'https://www.google.com/', '10.0.0.2');
  const s = analytics.rangeStats('today');
  assert.equal(s.views, 3);
  assert.equal(s.visitors, 2);
  const racePage = s.top.find((p) => p.contest_id === race.id);
  assert.equal(racePage.title, 'מרוץ נתיבות');
  assert.equal(racePage.views, 1);
  const src = Object.fromEntries(s.sources.map((x) => [x.key, x.pct]));
  assert.deepEqual(src, { whatsapp: 50, google: 50 }, 'one vote per visitor: how they first came');
});

test('pings count who is watching now, per race, and the minute sample keeps it', async () => {
  const ping = (ua, ip, contest_id) => request(app).post('/api/hit/ping')
    .set('User-Agent', ua).set('X-Forwarded-For', ip).send({ contest_id });
  await ping(PHONE, '10.0.0.1', race.id);
  await ping(DESKTOP, '10.0.0.2', race.id);
  await ping(DESKTOP, '10.0.0.3', null);
  const w = analytics.watchingNow();
  assert.equal(w.total, 3);
  assert.equal(w.byContest.get(race.id), 2);
  analytics.sampleMinute();
  const a = analytics.raceAudience(race.id);
  assert.equal(a.peak.viewers, 2);
  assert.equal(a.hours.length, 1);
});

test("a race's audience is its race day's: hours in order, none skipped, later evenings left out", () => {
  const add = (start, gun, end) => {
    const id = db.prepare(`INSERT INTO contests (organizer_id, title, kind, start_at, end_at, timing_ended_at) SELECT id, 'R', 'race', ?, ?, ? FROM users LIMIT 1`)
      .run(start, end, end).lastInsertRowid;
    db.prepare("INSERT INTO waves (contest_id, name, started_at) VALUES (?, 'w', ?)").run(id, gun);
    return id;
  };
  const watch = (id, minute, n) => db.prepare('INSERT INTO presence_minutes (contest_id, minute, viewers) VALUES (?,?,?)').run(id, minute, n);
  const view = (id, ts, who) => db.prepare("INSERT INTO page_views (ts, day, visitor, page, contest_id, source, device, kind) VALUES (?,?,?,'results',?,'direct','mobile','view')").run(ts, ts.slice(0, 10), who, id);
  // Winter: Israel is UTC+2. Gun 08:00, over by 11:00.
  const id = add('2025-01-10T06:00:00.000Z', '2025-01-10T06:00:00.000Z', '2025-01-10T09:00:00.000Z');
  watch(id, '2025-01-10T06:10:00.000Z', 2); watch(id, '2025-01-10T06:40:00.000Z', 4); watch(id, '2025-01-10T08:05:00.000Z', 3);
  watch(id, '2025-01-09T18:00:00.000Z', 7); watch(id, '2025-01-10T22:30:00.000Z', 8); watch(id, '2025-01-13T10:00:00.000Z', 9); // the evening before, after midnight, days later
  view(id, '2025-01-10T06:30:00.000Z', 'a'); view(id, '2025-01-10T10:30:00.000Z', 'b'); view(id, '2025-01-13T10:00:00.000Z', 'c');
  const a = analytics.raceAudience(id);
  assert.deepEqual(a.hours, [{ hour: 8, viewers: 4 }, { hour: 9, viewers: 0 }, { hour: 10, viewers: 3 }]);
  assert.deepEqual(a.peak, { viewers: 4, at: '2025-01-10T06:40:00.000Z' });
  assert.deepEqual([a.live, a.visitors], [1, 3]);

  // No gun: "live" is unknown, not zero; the day is the scheduled one.
  const none = add('2025-01-10T06:00:00.000Z', null, '2025-01-10T09:00:00.000Z');
  watch(none, '2025-01-10T07:00:00.000Z', 5); view(none, '2025-01-10T07:00:00.000Z', 'a');
  const b = analytics.raceAudience(none);
  assert.equal(b.live, null);
  assert.deepEqual(b.hours, [{ hour: 9, viewers: 5 }]);
  assert.match(raceAudienceMessage(b), /צפו בלייב: אין שעת זינוק/);

  // A night race runs on past midnight, in the order it was run.
  const night = add('2025-01-10T20:00:00.000Z', '2025-01-10T20:00:00.000Z', '2025-01-10T23:30:00.000Z');
  watch(night, '2025-01-10T21:00:00.000Z', 2); watch(night, '2025-01-10T22:15:00.000Z', 6); watch(night, '2025-01-11T08:00:00.000Z', 9);
  assert.deepEqual(analytics.raceAudience(night).hours, [{ hour: 23, viewers: 2 }, { hour: 0, viewers: 6 }]);

  // Only looked at later: no race-day chart, but still an audience.
  const later = add('2025-01-10T06:00:00.000Z', null, '2025-01-10T09:00:00.000Z');
  watch(later, '2025-01-14T07:00:00.000Z', 5);
  assert.deepEqual([analytics.raceAudience(later).hours, analytics.raceAudience(later).peak], [[], null]);

  // The card shows the last race held, not one to come that someone looked up.
  const coming = add(new Date(Date.now() + 9 * 864e5).toISOString(), null, new Date(Date.now() + 9.1 * 864e5).toISOString());
  watch(coming, new Date().toISOString(), 3); view(coming, new Date().toISOString(), 'a');
  assert.equal(analytics.latestRaces(3)[0], race.id);
  assert.deepEqual(analytics.latestRaces(99).sort(), [race.id, id, none].sort());
  db.prepare('DELETE FROM page_views WHERE contest_id = ?').run(coming);
  db.prepare('DELETE FROM presence_minutes WHERE contest_id = ?').run(coming);
  db.prepare('DELETE FROM page_views WHERE contest_id IN (?,?,?,?)').run(id, none, night, later);
  db.prepare('DELETE FROM presence_minutes WHERE contest_id IN (?,?,?,?)').run(id, none, night, later);
});

test('admin stats API: admin only', async () => {
  assert.equal((await request(app).get('/api/admin/stats')).status, 401);
  const r = await request(app).get('/api/admin/stats?range=week').set('Authorization', `Bearer ${admin.token}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.range, 'week');
  assert.equal(r.body.days.length, 7);
  assert.equal(r.body.now, 3);
  assert.equal(r.body.races[0].id, race.id);
});

test('a PDF download is counted against its race', async () => {
  await request(app).get(`/api/contests/${race.id}/race-results?format=pdf&doc=teampoints`)
    .set('User-Agent', PHONE).set('X-Forwarded-For', '10.0.0.5');
  const n = db.prepare("SELECT COUNT(*) AS n FROM page_views WHERE kind = 'pdf' AND contest_id = ?").get(race.id).n;
  assert.equal(n, 1);
  assert.equal(analytics.rangeStats('today').views, 3, 'a download is not a page view');
});

test('bot: /stats text, the weekly summary and the race audience report', () => {
  const today = trafficMessage('today');
  assert.match(today, /צופים עכשיו: <b>3<\/b>/);
  assert.match(today, /מבקרים: <b>2<\/b>/);
  assert.match(trafficMessage('week'), /<pre>/, 'a week has a bar chart');
  assert.match(trafficMessage('races'), /מרוץ נתיבות: 1 צפיות · 1 מבקרים · שיא 2 בלייב/);
  // The Sunday after today: covers the week that includes today.
  let sunday = Date.now();
  while (analytics.weekdayOf(sunday) !== 0 || analytics.dayOf(sunday) === analytics.dayOf()) sunday += 3600_000;
  sunday += 10 * 3600_000; // safely past 09:00 local
  const weekly = weeklyTrafficMessage(sunday);
  assert.match(weekly, /סיכום שבועי/);
  const audience = raceAudienceMessage(analytics.raceAudience(race.id));
  assert.match(audience, /שיא בו-זמנית: <b>2<\/b>/);
  assert.match(audience, /הורדות PDF: <b>1<\/b>/);
});

test('reports go out once: Sunday summary from 09:00, a race 30 minutes after its results', async () => {
  const sent = [];
  const send = { message: async (chatId, text) => { sent.push({ chatId, text }); } };
  // A Sunday 09:30 in Israel.
  let at = Date.now();
  while (!(analytics.weekdayOf(at) === 0 && analytics.hourOf(at) === 9)) at += 15 * 60_000;
  await sendTrafficReports({ send, now: new Date(at) });
  await sendTrafficReports({ send, now: new Date(at + 60_000) });
  assert.equal(sent.filter((m) => /סיכום שבועי/.test(m.text)).length, 1, 'one weekly summary');
  assert.equal(sent[0].chatId, '42', 'to the admin chats');

  // The race finishes; its audience goes 30 minutes after the results.
  const fin = new Date(Date.now() - 45 * 60_000).toISOString().replace('T', ' ').slice(0, 19);
  db.prepare("UPDATE contests SET status = 'finished', results_at = ? WHERE id = ?").run(fin, race.id);
  assert.deepEqual(pendingAudienceReports(), [race.id]);
  sent.length = 0;
  await sendTrafficReports({ send, now: new Date() });
  await sendTrafficReports({ send, now: new Date() });
  assert.equal(sent.filter((m) => /הקהל/.test(m.text)).length, 1, 'one audience report per race');
});
