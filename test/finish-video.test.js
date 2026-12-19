'use strict';

// Finish camera: the bot's "is it recording?" before the start, and the
// website's video page — where the gun falls in the video, and a time taken
// from the video for a racer the mat missed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-video-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';
process.env.TELEGRAM_ALLOWED_USER_IDS = '42';
delete process.env.CAMERA_REMINDER_MIN;

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { db } = require('../server/db');
const { pendingCameraReminders, sendCameraReminders, cameraReminderMessage } = require('../server/telegram');

seedAdmin();

const auth = (s) => ({ Authorization: `Bearer ${s.token}` });
const pad = (s) => String(s).padStart(24, '0');
let admin, other;

test('setup', async () => {
  admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  other = (await request(app).post('/api/auth/register')
    .send({ email: 'fv-other@test.co', password: 'password123', name: 'Other' })).body;
});

const mkRace = async (title, startInMin) => (await request(app).post('/api/contests').set(auth(admin)).send({
  kind: 'race', title, sport: 'Running',
  start_at: new Date(Date.now() + startInMin * 60_000).toISOString(),
  end_at: new Date(Date.now() + (startInMin + 180) * 60_000).toISOString(),
})).body;

test('the camera reminder goes out once, in the minutes before the start, and not after an answer or a gun', async () => {
  const soon = await mkRace('Camera soon', 8);
  const later = await mkRace('Camera later', 45);
  const answered = await mkRace('Camera answered', 6);
  db.prepare("UPDATE contests SET camera_state = 'none' WHERE id = ?").run(answered.id);
  const gunned = await mkRace('Camera gunned', 5);
  await request(app).post(`/api/contests/${gunned.id}/waves`).set(auth(admin)).send({ name: 'Main' });
  const { waves } = (await request(app).get(`/api/contests/${gunned.id}/waves`).set(auth(admin))).body;
  await request(app).post(`/api/contests/${gunned.id}/waves/${waves[0].id}/start`).set(auth(admin)).send({});

  const due = pendingCameraReminders().map((c) => c.id);
  assert.ok(due.includes(soon.id), '8 minutes out: due');
  assert.ok(!due.includes(later.id), '45 minutes out: not yet');
  assert.ok(!due.includes(answered.id), 'already answered');
  assert.ok(!due.includes(gunned.id), 'gun already fired');

  const sent = [];
  const send = { async message(chatId, text, extra) { sent.push({ chatId, text, extra }); } };
  const r = await sendCameraReminders({ send });
  assert.ok(r.races >= 1);
  const mine = sent.find((m) => m.text.includes('Camera soon'));
  assert.ok(mine, 'sent to the operators');
  assert.equal(mine.chatId, '42');
  assert.match(mine.text, /בדיקת מצלמה — עוד \d+ דקות זינוק/);
  const data = mine.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(data, [`cam:${soon.id}:rec`, `cam:${soon.id}:none`]);
  for (const d of data) assert.ok(Buffer.byteLength(d) <= 64);

  sent.length = 0;
  await sendCameraReminders({ send });
  assert.ok(!sent.some((m) => m.text.includes('Camera soon')), 'never twice');

  process.env.CAMERA_REMINDER_MIN = '0';
  const off = await mkRace('Camera off', 4);
  assert.ok(!pendingCameraReminders().some((c) => c.id === off.id), 'CAMERA_REMINDER_MIN=0 turns it off');
  delete process.env.CAMERA_REMINDER_MIN;
  assert.match(cameraReminderMessage({ title: 'X', start_at: new Date(Date.now() + 10 * 60_000).toISOString() }), /עוד 10 דקות/);
});

let race;
test('setup: a race with a gun and a finisher', async () => {
  race = await mkRace('Video race', -60);
  await request(app).post(`/api/contests/${race.id}/tags/bulk`).set(auth(admin)).send({ racers: [
    { bib: '7', participant: 'Seen Runner', epc: pad('7007'), wave: 'Main', distance: '10K' },
    { bib: '8', participant: 'Missed Runner', epc: pad('8008'), wave: 'Main', distance: '10K' },
  ] });
  const { waves } = (await request(app).get(`/api/contests/${race.id}/waves`).set(auth(admin))).body;
  race.gun = new Date(Date.now() - 50 * 60_000);
  await request(app).post(`/api/contests/${race.id}/waves/${waves[0].id}/start`).set(auth(admin)).send({ at: race.gun.toISOString() });
  const reader = (await request(app).post(`/api/contests/${race.id}/readers`).set(auth(admin)).send({ name: 'Finish' })).body;
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('7007'), read_at: new Date(race.gun.getTime() + 36 * 60_000).toISOString() }] });
});

test('where the gun falls in the video is kept on the race, for its organizers only', async () => {
  const url = `/api/contests/${race.id}/video-sync`;
  assert.deepEqual((await request(app).get(url).set(auth(admin))).body.sync, null);
  assert.equal((await request(app).get(url).set(auth(other))).status, 403);
  assert.equal((await request(app).put(url).set(auth(other)).send({ wave: 'Main', video_s: 134 })).status, 403);

  assert.equal((await request(app).put(url).set(auth(admin)).send({ wave: 'Nope', video_s: 134 })).status, 400, 'a wave with no gun');
  assert.equal((await request(app).put(url).set(auth(admin)).send({ wave: 'Main', video_s: 'x' })).status, 400);
  assert.equal((await request(app).put(url).set(auth(admin)).send({ wave: 'Main', video_s: 49 * 3600 })).status, 400);

  // Camera switched on five minutes after the gun, lined up on racers seen
  // crossing: the gun sits before the video's start.
  const late = await request(app).put(url).set(auth(admin)).send({ wave: 'Main', video_s: -298.4, by: 'riders', n: 3 });
  assert.equal(late.status, 200);
  assert.deepEqual(late.body.sync, { wave: 'Main', video_s: -298.4, file: '', by: 'riders', n: 3 });

  const r = await request(app).put(url).set(auth(admin)).send({ wave: 'Main', video_s: 134.25, file: 'GX010123.MP4' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.sync, { wave: 'Main', video_s: 134.25, file: 'GX010123.MP4', by: 'gun' });
  assert.deepEqual((await request(app).get(url).set(auth(admin))).body.sync, r.body.sync, 'kept');

  await request(app).put(url).set(auth(admin)).send({ sync: null });
  assert.equal((await request(app).get(url).set(auth(admin))).body.sync, null, 'cleared');
});

test('a time taken from the video scores like a manual time and is marked as from the video', async () => {
  const at = new Date(race.gun.getTime() + (38 * 60 + 2.5) * 1000).toISOString();
  const r = await request(app).post(`/api/contests/${race.id}/manual-read`).set(auth(admin))
    .send({ bib: '8', at, source: 'video' });
  assert.equal(r.status, 201);
  const row = db.prepare("SELECT source, manual FROM tag_reads WHERE contest_id = ? AND epc = ?").get(race.id, pad('8008'));
  assert.equal(row.source, 'video');
  assert.equal(row.manual, 1);
  const results = (await request(app).get(`/api/contests/${race.id}/race-results`).set(auth(admin))).body.results;
  const missed = results.find((x) => x.bib === '8');
  assert.equal(missed.status, 'finished');
  assert.equal(missed.elapsed, '38:02.5');
  // the page lines crossings up from these: every finisher carries its gun and lap times
  assert.ok(missed.wave_started_at && Array.isArray(missed.lap_ms));

  // any other value is an ordinary manual time
  await request(app).post(`/api/contests/${race.id}/manual-read`).set(auth(admin))
    .send({ bib: '7', at: new Date().toISOString(), source: 'hack' });
  const srcs = db.prepare("SELECT source FROM tag_reads WHERE contest_id = ? AND epc = ? AND manual = 1").all(race.id, pad('7007')).map((x) => x.source);
  assert.deepEqual(srcs, ['manual']);
});
