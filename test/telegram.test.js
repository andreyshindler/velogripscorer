'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-tg-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1'; // tests use self-service accounts; approval flow covered in approval.test.js
process.env.TELEGRAM_ALLOWED_USER_IDS = '42'; // only user 42 may talk to the bot

const request = require('supertest');
const { app, seedAdmin } = require('../server/index');
const { createBotCore } = require('../server/telegram');
const { nameFromDisposition } = require('../server/filenames');

seedAdmin();

const past = new Date(Date.now() - 3600_000).toISOString();
const future = new Date(Date.now() + 86400_000).toISOString();

// Collect a binary response body into a Buffer (PDF exports).
const binaryParser = (res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(Buffer.from(c)));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

// supertest-backed API client (same shape the prod fetch client returns):
// PDF requests come back as a Buffer, everything else as json/text.
const api = async (method, p, { token, body } = {}) => {
  let r = request(app)[method.toLowerCase()](`/api${p}`);
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) r = r.send(body);
  // like the real client, it hands back the readable name the server gave the file
  const named = (res) => nameFromDisposition(res.headers['content-disposition']);
  if (/[?&]format=pdf(&|$)/.test(p)) {
    const res = await r.buffer(true).parse(binaryParser);
    return { status: res.status, buffer: res.body, filename: named(res) };
  }
  const res = await r;
  return { status: res.status, json: res.body, text: res.text, filename: named(res) };
};

// collecting fake Telegram transport
function makeSend() {
  // Telegram rejects callback_data over 64 BYTES with BUTTON_DATA_INVALID and
  // drops the whole message. The fake transport used to accept anything, so a
  // wave name long enough in Hebrew (two bytes a character) sailed through here
  // and failed only in the operator's hands, as "Something went wrong".
  const checkButtons = (extra) => {
    const rm = extra && extra.reply_markup;
    for (const row of (rm && (rm.inline_keyboard || rm.keyboard)) || []) {
      for (const b of row) {
        if (!b || b.callback_data === undefined) continue;
        const n = Buffer.byteLength(String(b.callback_data), 'utf8');
        if (n > 64) throw new Error(`callback_data is ${n} bytes > 64: ${b.callback_data}`);
      }
    }
  };
  return {
    calls: [],
    reset() { this.calls.length = 0; },
    last(type) { return [...this.calls].reverse().find((c) => c.type === type); },
    async message(chatId, text, extra) { checkButtons(extra); this.calls.push({ type: 'message', chatId, text, extra }); },
    async editMessage(chatId, messageId, text, extra) { this.calls.push({ type: 'edit', chatId, messageId, text, extra }); },
    async answerCallback(id) { this.calls.push({ type: 'answer', id }); },
    async document(chatId, filename, content, caption) { this.calls.push({ type: 'document', chatId, filename, content, caption }); },
  };
}

const send = makeSend();
const { handleUpdate } = createBotCore({ api, send });

let uid = 0;
const ALLOWED = 42;
const text = (userId, t) => handleUpdate({ update_id: ++uid, message: { from: { id: userId }, chat: { id: userId }, text: t } });
const tap = (userId, data) => handleUpdate({ update_id: ++uid, callback_query: { id: `cq${++uid}`, from: { id: userId }, message: { message_id: uid, chat: { id: userId } }, data } });
const pad = (s) => String(s).padStart(24, '0'); // EPCs are stored as full 24-char ids

let organizer, contestId;

test('setup: a race exists', async () => {
  organizer = (await request(app).post('/api/auth/register').send({ email: 'tg-org@test.co', password: 'password123', name: 'Org' })).body;
  const c = await request(app).post('/api/contests').set({ Authorization: `Bearer ${organizer.token}` })
    .send({ kind: 'race', title: 'Telegram race', start_at: past, end_at: future });
  assert.equal(c.status, 201);
  contestId = c.body.id;
});

test('non-allowlisted users get the runner self-service flow, not the admin bot', async () => {
  send.reset();
  await text(999, '/start');
  // Prompted for a bib (Hebrew), NOT the operator help/keyboard.
  assert.match(send.last('message').text, /Bib|בחזה|החזה/);
  // Admin operations stay closed to them: /races is treated as a (bad) bib, not a race list.
  send.reset();
  await text(999, '/races');
  assert.ok(!/Pick a race/.test(send.last('message').text || ''), 'runner cannot list races like an operator');
});

test('/whoami answers the allowlisted user', async () => {
  send.reset();
  await text(ALLOWED, '/whoami');
  assert.match(send.last('message').text, /42/);
});

test('/races then /use selects the race', async () => {
  send.reset();
  await text(ALLOWED, '/races');
  const listing = send.last('message');
  const flat = JSON.stringify(listing.extra.reply_markup);
  assert.ok(flat.includes(`use:${contestId}`), 'race appears as a button');

  send.reset();
  await tap(ALLOWED, `use:${contestId}`);
  assert.match(send.last('message').text, /Managing/);
});

const CATEGORY_LABELS = ['🏁 Race', '👤 Start list', '⚙️ Setup', '📊 Results'];

test('flat keyboard: /start offers one button per action; group labels still work', async () => {
  send.reset();
  await text(ALLOWED, '/start');
  const kb = send.last('message').extra.reply_markup;
  assert.ok(kb && kb.keyboard, 'a persistent reply keyboard is attached');
  const labels = kb.keyboard.flat().map((b) => b.text);
  // CSV and PDF are on the keyboard itself: at a race they are wanted in one
  // tap, not two behind a group.
  assert.deepEqual(labels,
    ['🏁 Races', '📋 List', '➕ Add', '✏️ Edit', '🔎 Chip', '📄 CSV', '📑 PDF', '🏆 League', '🔗 Link', '🔒 Private', '📈 Stats', '❓ Help']);
  assert.ok(!labels.some((l) => CATEGORY_LABELS.includes(l)), 'no group buttons on the keyboard');

  // A phone still showing the grouped keyboard keeps working: the group labels
  // open their inline sub-menus as before.
  send.reset();
  await text(ALLOWED, '📊 Results');
  const results = JSON.stringify(send.last('message').extra.reply_markup);
  assert.ok(results.includes('go:csv') && results.includes('go:pdf') && results.includes('go:league'));

  send.reset();
  await text(ALLOWED, '⚙️ Setup');
  const setup = JSON.stringify(send.last('message').extra.reply_markup);
  assert.ok(setup.includes('go:laps') && setup.includes('go:operators'), 'Setup offers Laps + Marshals');

  // An inline action runs its command: Switch race → the race picker.
  send.reset();
  await tap(ALLOWED, 'go:races');
  assert.ok(JSON.stringify(send.last('message').extra.reply_markup).includes(`use:${contestId}`));

  // Every keyboard button runs its command directly.
  send.reset();
  await text(ALLOWED, '🏁 Races');
  assert.ok(JSON.stringify(send.last('message').extra.reply_markup).includes(`use:${contestId}`));
  send.reset();
  await text(ALLOWED, '📄 CSV');
  assert.ok(send.last('document'), '📄 CSV sends the results CSV in one tap');
  send.reset();
  await text(ALLOWED, '📑 PDF');
  assert.ok(send.last('document'), '📑 PDF sends the results PDF in one tap');

  // 🔗 Link: the race's public page, to forward to spectators
  const prevUrl = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = 'https://scores.example.test';
  send.reset();
  await text(ALLOWED, '🔗 Link');
  assert.ok(send.last('message').text.includes(`https://scores.example.test/#/results/${contestId}`), 'the link is sent');
  if (prevUrl === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = prevUrl;
});

test('/add (one line) creates a racer with a synthetic chip id', async () => {
  send.reset();
  await text(ALLOWED, '/add bib=101 name=Jane Doe cat=M40 dist=10k gender=F team=Aces');
  assert.match(send.last('message').text, /Added/);

  const { body } = await request(app).get(`/api/contests/${contestId}/tags`).set({ Authorization: `Bearer ${organizer.token}` });
  const r = body.tags.find((x) => x.bib === '101');
  assert.ok(r, 'racer 101 exists');
  assert.equal(r.participant, 'Jane Doe');
  assert.equal(r.category, 'M40');
  assert.equal(r.distance, '10k');
  assert.equal(r.gender, 'Female');
  assert.equal(r.team, 'Aces');
  assert.equal(r.epcs[0], pad('101')); // derived from the bib, padded to 24 chars
});

test('/add guided wizard walks through the steps incl. wave + chip', async () => {
  send.reset();
  await text(ALLOWED, '/add');
  assert.match(send.last('message').text, /chip/i, 'the chip is asked first');
  await text(ALLOWED, '/skip');        // chip -> derived from the bib
  await text(ALLOWED, '202');          // bib
  await text(ALLOWED, 'Sam Runner');   // name
  await text(ALLOWED, 'M30');          // category
  await text(ALLOWED, '5k');           // distance
  await tap(ALLOWED, 'addg:Male');     // gender button
  await text(ALLOWED, 'Solo');         // team
  // Typing is how a NEW wave is created; the buttons only ever offer waves
  // that already exist, and now carry their id rather than their name.
  await text(ALLOWED, 'Sprint');       // wave (created on the fly) -> the last step: creates

  const { body } = await request(app).get(`/api/contests/${contestId}/tags`).set({ Authorization: `Bearer ${organizer.token}` });
  const r = body.tags.find((x) => x.bib === '202');
  assert.ok(r);
  assert.equal(r.participant, 'Sam Runner');
  assert.equal(r.gender, 'Male');
  assert.equal(r.distance, '5k');
  assert.equal(r.wave_name, 'Sprint');
  assert.equal(r.epcs[0], pad('202'));
});

test('/add (one line) accepts an explicit chip id and wave', async () => {
  send.reset();
  await text(ALLOWED, '/add bib=303 name=Wave Rider dist=10k wave=Elite epc=E2801234');
  assert.match(send.last('message').text, /Added/);
  const { body } = await request(app).get(`/api/contests/${contestId}/tags`).set({ Authorization: `Bearer ${organizer.token}` });
  const r = body.tags.find((x) => x.bib === '303');
  assert.ok(r);
  assert.equal(r.epcs[0], pad('E2801234')); // explicit chip, padded to 24 chars
  assert.equal(r.wave_name, 'Elite');
});

test('/edit can change the wave and re-key the chip id', async () => {
  send.reset();
  await text(ALLOWED, '/edit 303 wave=Sport epc=E2809999');
  const { body } = await request(app).get(`/api/contests/${contestId}/tags`).set({ Authorization: `Bearer ${organizer.token}` });
  const r = body.tags.find((x) => x.bib === '303');
  assert.equal(r.wave_name, 'Sport');
  assert.equal(r.epcs[0], pad('E2809999'));                                    // chip changed
  assert.equal(body.tags.some((x) => x.epcs.includes(pad('E2801234'))), false); // old chip removed
});

test('/edit changes a field (one line) and via button value', async () => {
  send.reset();
  await text(ALLOWED, '/edit 101 name=Jane Smith cat=M45');
  const after = (await request(app).get(`/api/contests/${contestId}/tags`).set({ Authorization: `Bearer ${organizer.token}` })).body;
  let r = after.tags.find((x) => x.bib === '101');
  assert.equal(r.participant, 'Jane Smith');
  assert.equal(r.category, 'M45');

  // button flow: pick Status -> DNF
  await tap(ALLOWED, 'ev:101:racer_status:DNF');
  r = (await request(app).get(`/api/contests/${contestId}/tags`).set({ Authorization: `Bearer ${organizer.token}` })).body.tags.find((x) => x.bib === '101');
  assert.equal(r.racer_status, 'DNF');
});

test('/del removes the racer after confirmation', async () => {
  send.reset();
  await text(ALLOWED, '/del 202');
  const confirm = send.last('message');
  assert.ok(JSON.stringify(confirm.extra.reply_markup).includes('delyes:202'));
  await tap(ALLOWED, 'delyes:202');

  const { body } = await request(app).get(`/api/contests/${contestId}/tags`).set({ Authorization: `Bearer ${organizer.token}` });
  assert.equal(body.tags.find((x) => x.bib === '202'), undefined);
});

test('/csv sends a document with a UTF-8 BOM', async () => {
  send.reset();
  await text(ALLOWED, '/csv');
  const doc = send.last('document');
  assert.ok(doc, 'a document was sent');
  assert.match(doc.filename, /^Telegram race - תוצאות - \d{2}\.\d{2}\.\d{4}\.csv$/);
  assert.ok(doc.content.startsWith('﻿'), 'CSV starts with the Excel BOM');
});

test('/league lists leagues, shows standings, and sends CSVs', async () => {
  // an admin creates a league and attaches the race
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const league = (await request(app).post('/api/leagues')
    .set({ Authorization: `Bearer ${admin.token}` })
    .send({ name: 'Bot League', season: '2026' })).body.league;
  await request(app).post(`/api/leagues/${league.id}/races`)
    .set({ Authorization: `Bearer ${admin.token}` })
    .send({ contest_id: contestId });

  // single league -> straight to the standings summary with CSV buttons
  send.reset();
  await text(ALLOWED, '/league');
  const msg = send.last('message');
  assert.ok(msg, 'a standings message was sent');
  assert.match(msg.text, /Bot League/);
  const btns = msg.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes(`lgcsv:${league.id}:individual`));
  assert.ok(btns.includes(`lgcsv:${league.id}:team`));

  // CSV button taps send documents
  send.reset();
  await tap(ALLOWED, `lgcsv:${league.id}:individual`);
  let doc = send.last('document');
  assert.ok(doc, 'individual CSV sent');
  assert.match(doc.filename, /^Bot League 2026 - דירוג אישי - \d{2}\.\d{2}\.\d{4}\.csv$/);
  assert.ok(doc.content.startsWith('﻿'), 'CSV starts with the Excel BOM');

  send.reset();
  await tap(ALLOWED, `lgcsv:${league.id}:team`);
  doc = send.last('document');
  assert.match(doc.filename, /^Bot League 2026 - דירוג קבוצתי - \d{2}\.\d{2}\.\d{4}\.csv$/);
});

test('the add wizard offers existing categories and teams (this race + its league), and a new one', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const league = ((await request(app).get('/api/leagues').set({ Authorization: `Bearer ${admin.token}` })).body.leagues || [])
    .find((l) => l.name === 'Bot League');
  assert.ok(league, 'the league from the test above');
  // another round of the same league, whose start list has team Bees / M50
  const sib = (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title: 'Telegram race round 2', start_at: past, end_at: future })).body;
  await request(app).post(`/api/contests/${sib.id}/tags`).set(org)
    .send({ epc: pad(5501), bib: '5501', participant: 'Bee Rider', team: 'Bees', category: 'M50' });
  await request(app).post(`/api/leagues/${league.id}/races`).set({ Authorization: `Bearer ${admin.token}` })
    .send({ contest_id: sib.id });

  await text(ALLOWED, `/use ${contestId}`);
  send.reset();
  await text(ALLOWED, '/add');
  await text(ALLOWED, '/skip');            // chip
  await text(ALLOWED, '404');
  await text(ALLOWED, 'Pick Rider');
  // category: buttons from this race and the league's other round
  let prompt = send.last('message');
  assert.match(prompt.text, /Category\?/);
  let buttons = prompt.extra.reply_markup.inline_keyboard.flat();
  const m50 = buttons.find((b) => b.text === 'M50');
  assert.ok(m50 && /^addc:\d+$/.test(m50.callback_data), 'M50 (from the other round) is a button carrying an index');
  assert.ok(buttons.some((b) => b.text === 'M45'), 'this race’s own category too');
  await tap(ALLOWED, m50.callback_data);
  await text(ALLOWED, '/skip');            // distance
  await tap(ALLOWED, 'addg:');             // gender: skip
  // team: existing teams + ➕ New team
  prompt = send.last('message');
  assert.match(prompt.text, /Team\?/);
  buttons = prompt.extra.reply_markup.inline_keyboard.flat();
  for (const team of ['Aces', 'Bees']) assert.ok(buttons.some((b) => b.text === team), `${team} offered`);
  assert.ok(buttons.some((b) => b.callback_data === 'addnew:'), 'a ➕ New team button');
  await tap(ALLOWED, 'addnew:');
  assert.match(send.last('message').text, /Type the new team/);
  await text(ALLOWED, 'Comets');           // the new team
  await text(ALLOWED, '/skip');            // wave
  await text(ALLOWED, '/skip');            // chip -> create

  let r = (await request(app).get(`/api/contests/${contestId}/tags`).set(org)).body.tags.find((x) => x.bib === '404');
  assert.ok(r, 'racer 404 created');
  assert.equal(r.category, 'M50');
  assert.equal(r.team, 'Comets');

  // Edit -> Team offers the same list (now with Comets) as buttons
  send.reset();
  await tap(ALLOWED, 'ef:404:team');
  buttons = send.last('message').extra.reply_markup.inline_keyboard.flat();
  const bees = buttons.find((b) => b.text === 'Bees');
  assert.ok(bees && /^evo:\d+$/.test(bees.callback_data), 'edit offers teams as index buttons');
  assert.ok(buttons.some((b) => b.text === 'Comets'), 'the team just created is offered');
  await tap(ALLOWED, bees.callback_data);
  r = (await request(app).get(`/api/contests/${contestId}/tags`).set(org)).body.tags.find((x) => x.bib === '404');
  assert.equal(r.team, 'Bees', 'tapping a team saves it');

  // typing a new value at the edit prompt still works
  await tap(ALLOWED, 'ef:404:team');
  await text(ALLOWED, 'Dragons');
  r = (await request(app).get(`/api/contests/${contestId}/tags`).set(org)).body.tags.find((x) => x.bib === '404');
  assert.equal(r.team, 'Dragons');
});

test('/races browses by league first, then lists that league’s races', async () => {
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const league = (await request(app).get('/api/leagues')
    .set({ Authorization: `Bearer ${admin.token}` })).body.leagues[0];

  // /races (no query) now shows leagues, not the flat race list
  send.reset();
  await text(ALLOWED, '/races');
  let btns = send.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes(`rl:${league.id}`), 'a league button is shown');
  assert.ok(!btns.some((d) => d && d.startsWith('use:')), 'no race buttons at the league level');

  // tapping the league lists its races (with a back button)
  send.reset();
  await tap(ALLOWED, `rl:${league.id}`);
  btns = send.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes(`use:${contestId}`), 'the attached race appears');
  assert.ok(btns.includes('racesback'), 'a back-to-leagues button is present');

  // "All races" reaches every race in one list, whatever league it is in — the
  // league-at-a-time view made a bot with many races look like it had one.
  send.reset();
  await text(ALLOWED, '/races');
  btns = send.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes('rl:all'), 'an all-races button is offered');
  send.reset();
  await tap(ALLOWED, 'rl:all');
  const all = send.last('message');
  btns = all.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  const races = (await request(app).get('/api/contests?kind=race')).body.contests || [];
  assert.ok(btns.includes(`use:${contestId}`), 'the league race is in the flat list');
  assert.ok(btns.filter((d) => d && d.startsWith('use:')).length >= Math.min(races.length, 2),
    'every race is reachable, not just the current one');
  assert.match(all.text, /Pick a race \(\d+\)/, 'the list says how many races there are');

  // The 🏁 Race menu button draws the picker itself, so the other races are
  // one tap away rather than hidden behind "Switch race".
  send.reset();
  await text(ALLOWED, '🏁 Race');
  btns = send.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.some((d) => d && (d.startsWith('rl:') || d.startsWith('use:'))),
    'the Race menu lists races without another tap');

  // "/races <text>" still searches every race directly
  send.reset();
  await text(ALLOWED, '/races Telegram');
  btns = send.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes(`use:${contestId}`), 'search still jumps straight to matching races');
});

test('/pdf sends a PDF document', async () => {
  send.reset();
  await text(ALLOWED, '/pdf');
  const doc = send.last('document');
  assert.ok(doc, 'a document was sent');
  assert.match(doc.filename, /^Telegram race - תוצאות - \d{2}\.\d{2}\.\d{4}\.pdf$/);
  assert.ok(Buffer.isBuffer(doc.content), 'PDF content is a Buffer');
  assert.equal(doc.content.subarray(0, 5).toString('latin1'), '%PDF-');

  // the menu offers the general results PDF beside the league ones
  const btns = send.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  for (const d of ['rpdf:results', 'rpdf:teampoints', 'rpdf:individual', 'rpdf:team', `emask:rr:${contestId}:results`]) {
    assert.ok(btns.includes(d), `menu has ${d}`);
  }

  // and the Results PDF button sends the same file again
  send.reset();
  await tap(ALLOWED, 'rpdf:results');
  const again = send.last('document');
  assert.ok(again, 'Results PDF button sent a document');
  assert.match(again.filename, /^Telegram race - תוצאות - \d{2}\.\d{2}\.\d{4}\.pdf$/);
  assert.equal(again.content.subarray(0, 5).toString('latin1'), '%PDF-');

  // and Team points PDF sends this race's team score worked out
  send.reset();
  await tap(ALLOWED, 'rpdf:teampoints');
  const tp = send.last('document');
  assert.ok(tp, 'Team points PDF button sent a document');
  assert.match(tp.filename, /^Telegram race - ניקוד קבוצתי - \d{2}\.\d{2}\.\d{4}\.pdf$/);
  assert.equal(tp.content.subarray(0, 5).toString('latin1'), '%PDF-');
});

test('league PDF buttons send PDF documents', async () => {
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const leagues = (await request(app).get('/api/leagues')
    .set({ Authorization: `Bearer ${admin.token}` })).body;
  const league = (leagues.leagues || leagues)[0];
  assert.ok(league && league.id, 'a league exists from the earlier test');

  // the standings message offers PDF buttons alongside the CSV ones
  send.reset();
  await text(ALLOWED, '/league');
  const btns = send.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes(`lgpdf:${league.id}:individual`));
  assert.ok(btns.includes(`lgpdf:${league.id}:team`));

  for (const which of ['individual', 'team']) {
    send.reset();
    await tap(ALLOWED, `lgpdf:${league.id}:${which}`);
    const doc = send.last('document');
    assert.ok(doc, `${which} PDF sent`);
    assert.match(doc.filename, new RegExp(`^Bot League 2026 - ${which === 'team' ? 'דירוג קבוצתי' : 'דירוג אישי'} - \\d{2}\\.\\d{2}\\.\\d{4}\\.pdf$`));
    assert.ok(Buffer.isBuffer(doc.content), 'PDF content is a Buffer');
    assert.equal(doc.content.subarray(0, 5).toString('latin1'), '%PDF-');
  }
});

test('email flow: pick a predefined recipient and the PDF is mailed', async () => {
  // A dedicated core with an injected fake mailer captures what would be sent.
  const mailed = [];
  const fakeMailer = {
    isConfigured: () => true,
    recipients: () => [{ label: 'Race Committee', email: 'committee@club.org' }, { label: 'Coach', email: 'coach@club.org' }],
    sendMail: async (m) => { mailed.push(m); },
  };
  const esend = makeSend();
  const eh = createBotCore({ api, send: esend, mailer: fakeMailer }).handleUpdate;
  const etap = (data) => eh({ update_id: ++uid, callback_query: { id: `cq${++uid}`, from: { id: ALLOWED }, message: { chat: { id: ALLOWED } }, data } });

  // /pdf offers an "Email results" button
  esend.reset();
  await eh({ update_id: ++uid, message: { from: { id: ALLOWED }, chat: { id: ALLOWED }, text: '/pdf' } });
  const offer = esend.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(offer.includes(`emask:rr:${contestId}:results`), 'email-results button present');

  // tapping it lists the predefined recipients as buttons
  esend.reset();
  await etap(`emask:rr:${contestId}:results`);
  const recips = esend.last('message').extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(recips.includes(`emto:rr:${contestId}:results:0`) && recips.includes(`emto:rr:${contestId}:results:1`));

  // tapping a recipient mails the PDF to that address
  esend.reset();
  await etap(`emto:rr:${contestId}:results:0`);
  assert.equal(mailed.length, 1, 'one email sent');
  assert.equal(mailed[0].to, 'committee@club.org');
  assert.match(mailed[0].attachments[0].filename, /^Telegram race - תוצאות - \d{2}\.\d{2}\.\d{4}\.pdf$/);
  assert.ok(Buffer.isBuffer(mailed[0].attachments[0].content), 'PDF attached as a Buffer');
  assert.match(esend.last('message').text, /Sent/);
});

test('email flow: reports when SMTP or recipients are not configured', async () => {
  const esend = makeSend();
  const off = createBotCore({ api, send: esend, mailer: { isConfigured: () => false, recipients: () => [], sendMail: async () => {} } }).handleUpdate;
  await off({ update_id: ++uid, callback_query: { id: `cq${++uid}`, from: { id: ALLOWED }, message: { chat: { id: ALLOWED } }, data: `emask:rr:${contestId}:results` } });
  assert.match(esend.last('message').text, /configured/i);

  const esend2 = makeSend();
  const noRecips = createBotCore({ api, send: esend2, mailer: { isConfigured: () => true, recipients: () => [], sendMail: async () => {} } }).handleUpdate;
  await noRecips({ update_id: ++uid, callback_query: { id: `cq${++uid}`, from: { id: ALLOWED }, message: { chat: { id: ALLOWED } }, data: `emask:lg:1:individual` } });
  assert.match(esend2.last('message').text, /recipient/i);
});

test('/emails adds a recipient (persisted, merged into the picker) and removes it', async () => {
  const mailer = require('../server/mailer');

  send.reset();
  await text(ALLOWED, '/emails');
  assert.match(JSON.stringify(send.last('message').extra.reply_markup), /emadd:/);

  // ➕ Add email -> prompted -> type an address
  send.reset();
  await tap(ALLOWED, 'emadd:');
  assert.match(send.last('message').text, /email address/i);
  send.reset();
  await text(ALLOWED, 'Committee <committee@club.org>');
  const rec = mailer.savedRecipients().find((r) => r.email === 'committee@club.org');
  assert.ok(rec, 'recipient persisted to the DB');
  assert.match(JSON.stringify(send.last('message').extra.reply_markup), new RegExp(`emdel:${rec.id}`));
  assert.ok(mailer.recipients().some((r) => r.email === 'committee@club.org'), 'shows up in the send picker');

  // an invalid address is rejected and the add-flow stays armed until /cancel
  send.reset();
  await tap(ALLOWED, 'emadd:');
  send.reset();
  await text(ALLOWED, 'nope');
  assert.match(send.last('message').text, /valid address/i);
  await text(ALLOWED, '/cancel');

  // 🗑 removes it
  send.reset();
  await tap(ALLOWED, `emdel:${rec.id}`);
  assert.ok(!mailer.savedRecipients().some((r) => r.email === 'committee@club.org'));
});

test('mailer parses EMAIL_RECIPIENTS into label/email pairs', () => {
  const mailer = require('../server/mailer');
  const saved = process.env.EMAIL_RECIPIENTS;
  process.env.EMAIL_RECIPIENTS = 'Race Committee <committee@club.org>, coach@club.org, , not-an-email';
  assert.deepEqual(mailer.recipients(), [
    { label: 'Race Committee', email: 'committee@club.org' },
    { label: 'coach@club.org', email: 'coach@club.org' },
  ]);
  process.env.EMAIL_RECIPIENTS = saved;
});

test('empty allowlist serves nobody (fail-safe)', async () => {
  const saved = process.env.TELEGRAM_ALLOWED_USER_IDS;
  process.env.TELEGRAM_ALLOWED_USER_IDS = '';
  send.reset();
  await text(ALLOWED, '/whoami');
  assert.equal(send.calls.length, 0);
  process.env.TELEGRAM_ALLOWED_USER_IDS = saved;
});

test('/laps binds the lap count to the selected race', async () => {
  await tap(ALLOWED, `use:${contestId}`);
  const getLaps = async () => (await api('GET', `/contests/${contestId}/lap-targets`, { token: organizer.token })).json;
  const distances = (await getLaps()).distances;
  assert.ok(distances.length >= 1, 'race has distances from earlier /add tests');

  // No-arg listing shows the race-wide line and "no limit" (nothing set yet).
  send.reset();
  await text(ALLOWED, '/laps');
  assert.match(send.last('message').text, /whole race/);
  assert.match(send.last('message').text, /no limit/);

  // A bare number sets the whole race — bound to this contest.
  send.reset();
  await text(ALLOWED, '/laps 3');
  assert.match(send.last('message').text, /✅/);
  assert.equal((await getLaps()).race_laps, 3, 'race-wide laps saved on the race');

  // A distance argument sets a per-distance override, leaving race-wide intact.
  send.reset();
  await text(ALLOWED, `/laps ${distances[0]} 5`);
  let laps = await getLaps();
  assert.equal(laps.lap_targets[distances[0]], 5, 'distance override saved');
  assert.equal(laps.race_laps, 3, 'race-wide untouched by an override');

  // Clear the race-wide cap.
  send.reset();
  await text(ALLOWED, '/laps 0');
  laps = await getLaps();
  assert.equal(laps.race_laps, null, 'race-wide cleared');
  assert.equal(laps.lap_targets[distances[0]], 5, 'override preserved');

  // An unknown distance is rejected, not saved.
  send.reset();
  await text(ALLOWED, '/laps NoSuchDistance 4');
  assert.match(send.last('message').text, /Unknown distance/);
});

test('/operators adds a checkpoint marshal and removes via button', async () => {
  await tap(ALLOWED, `use:${contestId}`);
  await request(app).post('/api/auth/register')
    .send({ email: 'tg-marshal@test.co', password: 'password123', username: 'tgmarshal' });
  const collabsOf = async () =>
    (await api('GET', `/contests/${contestId}/collaborators`, { token: organizer.token })).json.collaborators;

  // Add by email.
  send.reset();
  await text(ALLOWED, '/operators tg-marshal@test.co');
  assert.match(send.last('message').text, /Or add by email/); // the refreshed operator list
  let collabs = await collabsOf();
  const row = collabs.find((u) => u.email === 'tg-marshal@test.co');
  assert.ok(row, 'marshal added as an operator');

  // /operators shows them with a remove button.
  send.reset();
  await text(ALLOWED, '/operators');
  const flat = JSON.stringify(send.calls.map((m) => m.extra && m.extra.reply_markup));
  assert.ok(flat.includes(`opdel:${row.id}`), 'a remove button is offered');

  // Remove via the button: it asks first, and only "Yes" removes.
  send.reset();
  await tap(ALLOWED, `opdel:${row.id}`);
  assert.match(send.last('message').text, /Remove .* as a checkpoint operator\?/);
  assert.ok(JSON.stringify(send.last('message').extra.reply_markup).includes(`opdelyes:${row.id}`));
  collabs = await collabsOf();
  assert.ok(collabs.some((u) => u.email === 'tg-marshal@test.co'), 'not removed before the yes');
  await tap(ALLOWED, `opdelyes:${row.id}`);
  collabs = await collabsOf();
  assert.ok(!collabs.some((u) => u.email === 'tg-marshal@test.co'), 'marshal removed');
});

test('/list paginates a big roster 20 per page, showing category, with working nav', async () => {
  const big = (await api('POST', '/contests',
    { token: organizer.token, body: { kind: 'race', title: 'Big race', start_at: past, end_at: future } })).json;
  for (let i = 1; i <= 70; i++) {
    await api('POST', `/contests/${big.id}/tags`, { token: organizer.token, body: {
      epc: String(i).padStart(24, '0'), bib: String(100 + i),
      participant: 'רוכב מספר ' + i, category: (i % 2 ? 'M40' : 'M50'),
    }});
  }
  await tap(ALLOWED, `use:${big.id}`);

  // Page 1: 20 riders, category shown, a Next button (no Prev), under the limit.
  send.reset();
  await text(ALLOWED, '/list');
  const m1 = send.last('message');
  assert.ok(m1.text.length <= 4096, 'a page fits in one message');
  assert.match(m1.text, /page 1\/4/);
  assert.ok(m1.text.includes('#101') && m1.text.includes('#120') && !m1.text.includes('#121'), 'shows exactly the first 20 bibs');
  assert.match(m1.text, /M40|M50/, 'category is shown on the line');
  const nav1 = JSON.stringify(m1.extra.reply_markup);
  assert.ok(nav1.includes('lp:1') && !nav1.includes('lp:'.concat('-')), 'Next present, no Prev on page 1');

  // Tap Next → edits the message in place to page 2 (bibs 121–140), with Prev + Next.
  send.reset();
  await tap(ALLOWED, 'lp:1');
  const e = send.last('edit');
  assert.ok(e, 'pagination edits the message in place');
  assert.match(e.text, /page 2\/4/);
  assert.ok(e.text.includes('#121') && e.text.includes('#140') && !e.text.includes('#120'), 'page 2 shows the next 20');
  const nav2 = JSON.stringify(e.extra.reply_markup);
  assert.ok(nav2.includes('lp:0') && nav2.includes('lp:2'), 'Prev + Next on a middle page');
});

// ---------------------------------------------------------------------------
// /chip — swapping a chip in the field
// ---------------------------------------------------------------------------

const tagsOf = async () => (await request(app).get(`/api/contests/${contestId}/tags`)
  .set({ Authorization: `Bearer ${organizer.token}` })).body.tags;
const chipsOfBib = async (bib) => {
  const r = (await tagsOf()).find((x) => String(x.bib) === String(bib));
  return r ? (r.epcs || [r.epc]) : null;
};

test('/chip with an id swaps the chip and keeps the racer', async () => {
  // Earlier tests leave their own race selected; pin ours so these stand alone.
  await text(ALLOWED, `/use ${contestId}`);
  await text(ALLOWED, `/add bib=701 name=Swap Target cat=M40 epc=${pad('A1')}`);
  send.reset();
  await text(ALLOWED, `/chip 701 ${pad('B1')}`);
  assert.match(send.last('message').text, /chip replaced/i);
  assert.deepEqual(await chipsOfBib('701'), [pad('B1')]);
});

// The old path upserted the chip onto the new racer, which silently removed
// whoever held it — they simply vanished from the start list.
test('/chip refuses a chip another racer holds, and names them', async () => {
  await text(ALLOWED, `/add bib=702 name=Chip Holder cat=M40 epc=${pad('C1')}`);
  send.reset();
  await text(ALLOWED, `/chip 701 ${pad('C1')}`);
  const msg = send.last('message').text;
  assert.match(msg, /already on/i);
  assert.ok(msg.includes('702') && /Chip Holder/.test(msg), 'says who has it');
  assert.deepEqual(await chipsOfBib('701'), [pad('B1')], 'the swap did not happen');
  assert.deepEqual(await chipsOfBib('702'), [pad('C1')], 'and the holder is untouched');
});

test('/chip2 adds a second chip; either read counts', async () => {
  send.reset();
  await text(ALLOWED, `/chip2 701 ${pad('B2')}`);
  assert.match(send.last('message').text, /chip added/i);
  assert.deepEqual((await chipsOfBib('701')).sort(), [pad('B1'), pad('B2')].sort());
});

// The point of the feature: no 24-character id typed on a phone. The operator
// sends /chip <bib>, waves the chip at the mat, and the read binds itself.
test('/chip with no id binds the next unknown chip seen by the reader', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const reader = (await request(app).post(`/api/contests/${contestId}/readers`).set(auth)
    .send({ name: 'Mat' })).body;
  await text(ALLOWED, `/add bib=703 name=Scan Me cat=M40 epc=${pad('D1')}`);

  // A read BEFORE the prompt must be ignored, or a chip left lying on the mat
  // would be bound instead of the one being presented.
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('EE'), read_at: new Date().toISOString() }] });

  send.reset();
  await text(ALLOWED, '/chip 703');
  assert.match(send.last('message').text, /Hold the new chip/i);

  // Now the mat sees a racer already in the list (must be ignored) and then the
  // new chip being presented.
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('C1'), read_at: new Date().toISOString() }] }); // bib 702, assigned
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('F9'), read_at: new Date().toISOString() }] }); // unknown

  // The scan runs detached; give it a couple of poll cycles.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !/chip replaced/i.test(send.last('message').text || '')) {
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.match(send.last('message').text, /chip replaced/i);
  assert.deepEqual(await chipsOfBib('703'), [pad('F9')], 'bound the new chip, not the stale or assigned one');
  assert.deepEqual(await chipsOfBib('702'), [pad('C1')], 'the assigned racer was left alone');
});

// A real race names its waves in Hebrew, and Hebrew costs two bytes a
// character. "מקצה אליט גברים ונשים אליפות הנגב 2027" as callback_data came to
// 71 bytes, over Telegram's 64, so the API rejected the message carrying the
// wave buttons and the operator saw "⚠️ Something went wrong" in the middle of
// adding a racer — reported from the field.
test('a long Hebrew wave name does not break the add wizard', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const longWave = 'מקצה אליט גברים ונשים אליפות הנגב 2027';
  assert.ok(Buffer.byteLength(`addw:${longWave}`, 'utf8') > 64, 'the name really is over the limit');
  await request(app).post(`/api/contests/${contestId}/waves`).set(auth).send({ name: longWave });

  await text(ALLOWED, `/use ${contestId}`);
  send.reset();
  await text(ALLOWED, '/add');
  await text(ALLOWED, '/skip');            // chip
  await text(ALLOWED, '801');
  await text(ALLOWED, 'Wave Tester');
  await text(ALLOWED, '/skip');            // category
  await text(ALLOWED, '/skip');            // distance
  await tap(ALLOWED, 'addg:Male');
  await text(ALLOWED, 'AudioCodes');       // team -> the wave prompt comes next
  const prompt = send.last('message');
  assert.match(prompt.text, /Wave\?/, 'the wizard reached the wave step instead of failing');

  // Tapping it still has to produce the right wave, now that the button carries
  // an id rather than the name.
  const row = JSON.parse(JSON.stringify(prompt.extra.reply_markup)).inline_keyboard
    .flat().find((b) => b.text.startsWith('מקצה אליט'));
  assert.ok(row, 'the long wave is offered');
  send.reset();
  await tap(ALLOWED, row.callback_data);   // wave -> the last step: finish
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  const made = tags.find((t) => String(t.bib) === '801');
  assert.ok(made, 'the racer was created');
  assert.equal(made.wave_name, longWave, 'and landed in the wave that was tapped');
});

// The edit flow builds the same buttons with an even longer prefix.
test('a long Hebrew wave name does not break /edit wave either', async () => {
  send.reset();
  await text(ALLOWED, '/edit 801');
  await tap(ALLOWED, 'ef:801:wave');
  const prompt = send.last('message');
  assert.match(prompt.text, /Pick a wave/);
});

// Races here are timed with "Live results" OFF, which holds every read on the
// tablet until the operator posts results — so the server sees no reads at all
// and scanning could never work in exactly the mode being used. A sighting is
// not a result, so the device reports those regardless, and /chip binds from
// them.
test('/chip binds by scanning even when no reads are published', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const reader = (await request(app).post(`/api/contests/${contestId}/readers`).set(auth)
    .send({ name: 'Mat2' })).body;
  await text(ALLOWED, `/use ${contestId}`);
  await text(ALLOWED, `/add bib=901 name=No Live cat=M40 epc=${pad('91')}`);

  const readsBefore = (await request(app).get(`/api/contests/${contestId}/reads?limit=1`).set(auth)).body.reads.length;

  send.reset();
  await text(ALLOWED, '/chip 901');
  assert.match(send.last('message').text, /Hold the new chip/i);

  // The device reports what it saw. Note this is NOT /ingest/reads.
  const seen = await request(app).post('/api/ingest/seen').set('X-Reader-Token', reader.token)
    .send({ epcs: [pad('FA')] });
  assert.equal(seen.status, 200);
  assert.equal(seen.body.seen, 1);

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !/chip replaced/i.test(send.last('message').text || '')) {
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.match(send.last('message').text, /chip replaced/i);
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  assert.deepEqual(tags.find((t) => String(t.bib) === '901').epcs, [pad('FA')]);

  // And nothing was published: a sighting must never become a crossing.
  const readsAfter = (await request(app).get(`/api/contests/${contestId}/reads?limit=200`).set(auth)).body.reads;
  assert.ok(!readsAfter.some((x) => x.epc === pad('FA')), 'the sighting did not enter the read log');
  assert.ok(readsAfter.length >= readsBefore, 'and no results were invented');
});

test('a chip already on the start list is not offered as a sighting', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const reader = (await request(app).post(`/api/contests/${contestId}/readers`).set(auth)
    .send({ name: 'Mat3' })).body;
  // pad('FA') now belongs to bib 901 from the previous test.
  const res = await request(app).post('/api/ingest/seen').set('X-Reader-Token', reader.token)
    .send({ epcs: [pad('FA'), 'nothex!', pad('FB')] });
  assert.equal(res.status, 200);
  assert.equal(res.body.seen, 1, 'only the unknown, well-formed chip counted');
  const list = (await request(app).get(`/api/contests/${contestId}/chip-sightings`).set(auth)).body.sightings;
  // (no `within` -> the full hour, so both would show if they qualified)
  const epcs = list.map((s) => s.epc);
  assert.ok(epcs.includes(pad('FB')));
  assert.ok(!epcs.includes(pad('FA')), 'an assigned chip is never a candidate');
});

// Freshness, not a set of chips already seen. With a set, the retry after a
// timed-out scan could never work: the chip is known by then, so presenting the
// same one again would be ignored — exactly when the operator is trying hardest.
test('a sighting goes stale, and presenting the same chip again is seen afresh', async () => {
  const { db } = require('../server/db');
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const reader = (await request(app).post(`/api/contests/${contestId}/readers`).set(auth)
    .send({ name: 'Mat4' })).body;
  const epc = pad('AC');
  const within = async (secs) => (await request(app)
    .get(`/api/contests/${contestId}/chip-sightings?within=${secs}`).set(auth))
    .body.sightings.map((s) => s.epc);

  await request(app).post('/api/ingest/seen').set('X-Reader-Token', reader.token).send({ epcs: [epc] });
  assert.ok((await within(5)).includes(epc), 'just presented');

  // Age it past the window, as it would be a minute after a failed attempt.
  db.prepare("UPDATE chip_sightings SET seen_at = datetime('now','-30 seconds') WHERE contest_id = ? AND epc = ?")
    .run(contestId, epc);
  assert.ok(!(await within(5)).includes(epc), 'no longer counts as being presented');
  assert.ok((await within(3600)).includes(epc), 'but the row is still there');

  // The retry: the same chip, waved again.
  await request(app).post('/api/ingest/seen').set('X-Reader-Token', reader.token).send({ epcs: [epc] });
  assert.ok((await within(5)).includes(epc), 'seen afresh, so a retry binds');
});

// Reported from the field: adding a NEW racer with an existing racer's chip id
// replaced that racer — and the bot still answered "✅ Added". /add does not go
// through the chips endpoint, so the earlier chip-safety work did not cover it.
test('/add refuses a chip that belongs to someone, instead of replacing them', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  await text(ALLOWED, `/use ${contestId}`);
  await text(ALLOWED, `/add bib=950 name=Original Rider cat=M40 epc=${pad('D5')}`);

  send.reset();
  await text(ALLOWED, `/add bib=951 name=Impostor cat=M40 epc=${pad('D5')}`);
  const msg = send.last('message').text;
  assert.match(msg, /already on/i);
  assert.ok(msg.includes('950') && /Original Rider/.test(msg), 'names who holds it');
  assert.ok(!/Added/.test(msg), 'and does not claim success');

  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  const held = tags.find((t) => (t.epcs || [t.epc]).includes(pad('D5')));
  assert.equal(held.bib, '950', 'the chip stayed with its owner');
  assert.equal(held.participant, 'Original Rider');
  assert.ok(!tags.some((t) => String(t.bib) === '951'), 'and the impostor was not created');
});

// The same disappearance through another door, with no chip id involved: /add
// with a bib that exists derives the SAME synthetic chip from it and collided.
test('/add refuses a bib that already exists', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  await text(ALLOWED, '/add bib=960 name=First Holder cat=M40');
  send.reset();
  await text(ALLOWED, '/add bib=960 name=Second Person cat=M50');
  const msg = send.last('message').text;
  assert.match(msg, /already/i);
  assert.ok(/First Holder/.test(msg), 'names who has the bib');

  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  const row = tags.find((t) => String(t.bib) === '960');
  assert.equal(row.participant, 'First Holder', 'the original is untouched');
  assert.equal(tags.filter((t) => String(t.bib) === '960').length, 1);
});

// Re-saving an existing racer must still work — that is what the web Manage
// tab and a corrected CSV re-import do, and expect_new is not set there.
test('re-saving an existing assignment is still an update, not a collision', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const res = await request(app).post(`/api/contests/${contestId}/tags`).set(auth)
    .send({ epc: pad('D5'), bib: '950', participant: 'Original Rider', category: 'M45' });
  assert.ok(res.status < 300, `re-save should succeed, got ${res.status} ${JSON.stringify(res.body)}`);
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  assert.equal(tags.find((t) => String(t.bib) === '950').category, 'M45', 'the edit landed');
});

// These chips are a short number padded to 24 — 000000000000000000009866 is
// "9866" — so the full form is a wall of zeros around the part that matters.
test('chips are shown short, and the short form is what can be typed back', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  await text(ALLOWED, `/use ${contestId}`);
  await text(ALLOWED, `/add bib=970 name=Short Chip cat=M40 epc=${pad('9866')}`);

  send.reset();
  await text(ALLOWED, '/list 970');
  const listed = send.last('message').text;
  assert.match(listed, /9866/, 'the chip is visible at last');
  assert.ok(!/000000000000000000009866/.test(listed), 'without the padding');

  // And typing that same short form addresses the same chip.
  send.reset();
  await text(ALLOWED, '/chip 970 9867');
  assert.match(send.last('message').text, /chip replaced/i);
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  assert.deepEqual(tags.find((t) => String(t.bib) === '970').epcs, [pad('9867')]);
});

// A chip that is not mostly padding cannot be typed short, so it is shown as a
// tail behind an ellipsis rather than pretending otherwise.
test('a real random EPC is shown as a tail, not as a typeable number', async () => {
  await text(ALLOWED, '/add bib=971 name=Random Chip cat=M40 epc=E28011606000020000A1B2');
  send.reset();
  await text(ALLOWED, '/list 971');
  const listed = send.last('message').text;
  assert.match(listed, /…/, 'marked as not typeable');
  assert.match(listed, /0A1B2/, 'with enough of the tail to recognise it');
});

// The point of the whole thing: bib in, chip out, new number in — two messages.
test('/chip <bib> shows the chip and takes the new number as the next message', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  send.reset();
  await text(ALLOWED, '/chip 970');
  const prompt = send.last('message').text;
  assert.match(prompt, /9867/, 'shows what they carry now');
  assert.ok(!/000000000000000000009867/.test(prompt), 'short, not padded');
  assert.match(prompt, /send its number/i, 'and offers typing as well as waving');

  send.reset();
  await text(ALLOWED, '9912');          // just the number, no command
  assert.match(send.last('message').text, /chip replaced/i);
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  assert.deepEqual(tags.find((t) => String(t.bib) === '970').epcs, [pad('9912')]);
});

// Typing a number must stop the scan that is still running, or it could bind a
// chip afterwards over the one the operator just settled on.
test('a typed number ends the scan instead of racing it', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const reader = (await request(app).post(`/api/contests/${contestId}/readers`).set(auth)
    .send({ name: 'Mat5' })).body;
  await text(ALLOWED, '/chip 970');
  await text(ALLOWED, '9001');           // settled by typing
  send.reset();

  // A chip waved a moment later must NOT overwrite that.
  await request(app).post('/api/ingest/seen').set('X-Reader-Token', reader.token)
    .send({ epcs: [pad('BEEF')] });
  await new Promise((r) => setTimeout(r, 4000));
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  assert.deepEqual(tags.find((t) => String(t.bib) === '970').epcs, [pad('9001')],
    'the typed chip stands');
});

test('a typo keeps the chip prompt open instead of dropping out of it', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  await text(ALLOWED, '/chip 970');
  send.reset();

  await text(ALLOWED, 'ok');  // a fat-fingered reply, not a chip
  const warn = send.last('message').text;
  assert.match(warn, /not a chip number/, 'it says what went wrong');
  assert.doesNotMatch(warn, /✅/, 'and nothing was assigned');

  // Still in the flow: the next message is taken as the chip, with no re-/chip.
  send.reset();
  await text(ALLOWED, '9123');
  assert.match(send.last('message').text, /✅/, 'the retry lands');
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  assert.deepEqual(tags.find((t) => String(t.bib) === '970').epcs, [pad('9123')]);
});

test('/cancel stops the scan, so a later chip is not bound', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const reader = (await request(app).post(`/api/contests/${contestId}/readers`).set(auth)
    .send({ name: 'Mat6' })).body;
  await text(ALLOWED, '/chip 970');
  await text(ALLOWED, '/cancel');
  send.reset();

  await request(app).post('/api/ingest/seen').set('X-Reader-Token', reader.token)
    .send({ epcs: [pad('C0DE')] });
  await new Promise((r) => setTimeout(r, 4000));
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`).set(auth)).body.tags;
  assert.deepEqual(tags.find((t) => String(t.bib) === '970').epcs, [pad('9123')],
    'the cancelled scan bound nothing');
  assert.equal(send.calls.filter((c) => c.type === 'message' && /✅/.test(c.text)).length, 0);
});

test('✏️ Edit asks for the bib, then opens the field picker', async () => {
  send.reset();
  await text(ALLOWED, '✏️ Edit');          // the keyboard button, not /edit 970
  assert.match(send.last('message').text, /bib number/, 'it asks instead of printing usage');

  // A wrong number keeps the prompt: tapping ✏️ again would be the alternative.
  send.reset();
  await text(ALLOWED, '99999');
  assert.match(send.last('message').text, /No racer matches/);
  assert.equal(send.last('message').extra, undefined, 'no picker for a miss');

  send.reset();
  await text(ALLOWED, '970');
  const picker = JSON.stringify(send.last('message').extra.reply_markup);
  assert.ok(picker.includes('ef:970:category'), 'the field picker opens');
  assert.ok(picker.includes('ef:970:epc'), 'including the chip');
});

test('the bib prompt also takes a name, and asks which when several match', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  for (const [bib, name] of [[981, 'Dana Levi'], [982, 'Dana Cohen']]) {
    await request(app).post(`/api/contests/${contestId}/tags`).set(auth)
      .send({ epc: pad(bib), bib: String(bib), participant: name });
  }

  send.reset();
  await text(ALLOWED, '✏️ Edit');
  await text(ALLOWED, 'dana');             // lower case, partial
  const rows = send.last('message').extra.reply_markup.inline_keyboard;
  const data = rows.flat().map((b) => b.callback_data);
  assert.deepEqual(data.sort(), ['eb:981', 'eb:982'], 'both Danas are offered');

  send.reset();
  await tap(ALLOWED, 'eb:982');
  assert.match(send.last('message').text, /Dana Cohen/);
  assert.ok(JSON.stringify(send.last('message').extra.reply_markup).includes('ef:982:category'));

  // A name that is unique skips the picking step entirely.
  send.reset();
  await text(ALLOWED, '✏️ Edit');
  await text(ALLOWED, 'Levi');
  assert.match(send.last('message').text, /Dana Levi/);
  assert.ok(JSON.stringify(send.last('message').extra.reply_markup).includes('ef:981:'));
});

test('the picker comes back after a save, so a second field needs no /edit', async () => {
  send.reset();
  await tap(ALLOWED, 'ef:981:gender');
  await tap(ALLOWED, 'ev:981:gender:Female');
  const msgs = send.calls.filter((c) => c.type === 'message').map((c) => c.text);
  assert.ok(msgs.some((t) => /✅ Saved/.test(t)), 'it saved');
  const last = send.last('message');
  assert.match(last.text, /Still editing/, 'and offers the next field');
  assert.ok(JSON.stringify(last.extra.reply_markup).includes('ef:981:category'));
});

test('the Chip button hands over to /chip instead of asking for 24 characters', async () => {
  send.reset();
  await tap(ALLOWED, 'ef:981:epc');
  const msg = send.last('message').text;
  assert.match(msg, /Hold the new chip to the reader/, 'the scan is offered');
  assert.match(msg, /9866/, 'and the short typed form');
  assert.doesNotMatch(msg, /Send the new Chip/, 'not the old type-it-out prompt');

  // And it is a real /chip flow: the typed short number binds.
  send.reset();
  await text(ALLOWED, '9871');
  assert.match(send.last('message').text, /✅/);
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`)
    .set({ Authorization: `Bearer ${organizer.token}` })).body.tags;
  assert.deepEqual(tags.find((t) => String(t.bib) === '981').epcs, [pad('9871')]);
});

test('a scan that finds nothing says WHY: the app never reported to this race', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const made = await request(app).post('/api/contests').set(auth)
    .send({ kind: 'race', title: 'Diagnosis race', start_at: past, end_at: future });
  assert.equal(made.status, 201);
  const fresh = made.body;
  await request(app).post(`/api/contests/${fresh.id}/tags`).set(auth)
    .send({ epc: pad('7001'), bib: '701', participant: 'Nobody Reads' });
  await text(ALLOWED, `/use ${fresh.id}`);

  send.reset();
  await text(ALLOWED, '/chip 701');
  await new Promise((r) => setTimeout(r, 47000));
  const msg = send.last('message').text;
  assert.match(msg, /never<\/b> reported to this race/, 'it names the actual fault');
  assert.doesNotMatch(msg, /gone quiet|reported no chip/, 'and not a fault that does not apply');
});

test('a scan that saw the racer\'s own chip says so instead of blaming the reader', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const made = await request(app).post('/api/contests').set(auth)
    .send({ kind: 'race', title: 'Own chip race', start_at: past, end_at: future });
  assert.equal(made.status, 201);
  const c = made.body;
  const reader = (await request(app).post(`/api/contests/${c.id}/readers`).set(auth)
    .send({ name: 'Mat7' })).body;
  await request(app).post(`/api/contests/${c.id}/tags`).set(auth)
    .send({ epc: pad('8601'), bib: '86', participant: 'Danon Nisan' });
  await text(ALLOWED, `/use ${c.id}`);

  send.reset();
  await text(ALLOWED, '/chip 86');
  // The operator holds up the tag the racer is already wearing.
  await new Promise((r) => setTimeout(r, 3000));
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', reader.token)
    .send({ reads: [{ epc: pad('8601'), read_at: new Date().toISOString() }] });

  await new Promise((r) => setTimeout(r, 45000));
  const msg = send.last('message').text;
  assert.match(msg, /already this racer's own chip/, 'it recognises the tag in hand');
  assert.doesNotMatch(msg, /No reader has joined/);
});

test('the add wizard offers the race\'s distances, and the button is an index', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  const made = await request(app).post('/api/contests').set(auth)
    .send({ kind: 'race', title: 'Distance race', start_at: past, end_at: future });
  assert.equal(made.status, 201);
  const c = made.body;
  // A race knows its distances by using them. Hebrew on purpose: a name in
  // callback_data is two bytes a character and is what broke the wave picker.
  await request(app).post(`/api/contests/${c.id}/tags`).set(auth)
    .send({ epc: pad('5001'), bib: '500', participant: 'Seed', distance: 'מקצה אופני הרים ארוך' });
  await text(ALLOWED, `/use ${c.id}`);

  await text(ALLOWED, '/add');
  await text(ALLOWED, '/skip');          // chip
  await text(ALLOWED, '501');            // bib
  await text(ALLOWED, 'Noa Bar');        // name
  send.reset();
  await text(ALLOWED, 'M40');            // category -> the distance step
  const rows = send.last('message').extra.reply_markup.inline_keyboard;
  const data = rows.flat().map((b) => b.callback_data);
  assert.ok(data.includes('addd:0'), 'the known distance is offered by index');
  assert.ok(!data.some((d) => /מקצה/.test(d)), 'never the name itself');
  assert.match(send.last('message').text, /Tap one, type a new one/);

  send.reset();
  await tap(ALLOWED, 'addd:0');
  await tap(ALLOWED, 'addg:');           // gender skip
  await text(ALLOWED, '/skip');          // team
  await tap(ALLOWED, 'addw:');           // wave skip -> the last step: saved

  const added = send.last('message').text;
  assert.match(added, /✅ Added/);
  assert.match(added, /מקצה אופני הרים ארוך/, 'the picked distance is confirmed back');
  assert.doesNotMatch(added, /no distance/, 'and no warning, since it has one');

  const tags = (await request(app).get(`/api/contests/${c.id}/tags`).set(auth)).body.tags;
  assert.equal(tags.find((t) => String(t.bib) === '501').distance, 'מקצה אופני הרים ארוך');
});

test('a racer saved with no distance is flagged, because no lap target can apply', async () => {
  const auth = { Authorization: `Bearer ${organizer.token}` };
  send.reset();
  await text(ALLOWED, '/add');
  await text(ALLOWED, '/skip');          // chip
  await text(ALLOWED, '502');
  await text(ALLOWED, 'Blank Distance');
  await text(ALLOWED, '/skip');          // category
  await tap(ALLOWED, 'addd:');           // distance: Skip
  await tap(ALLOWED, 'addg:');
  await text(ALLOWED, '/skip');          // team
  await tap(ALLOWED, 'addw:');           // wave -> saved

  const msgs = send.calls.filter((m) => m.type === 'message').map((m) => m.text);
  assert.ok(msgs.some((t) => /✅ Added/.test(t)), 'it still saved — this is a warning, not a refusal');
  const warn = msgs.find((t) => /no distance/.test(t));
  assert.ok(warn, 'the blank is called out at once, not left for the start list');
  assert.match(warn, /no lap target applies/);
  assert.match(warn, /מקצה אופני הרים ארוך/, 'and it lists what the race uses');
});

test('a racer added to a league race can be added to the league races still to come', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const adm = { Authorization: `Bearer ${admin.token}` };
  const league = (await request(app).post('/api/leagues').set(adm).send({ name: 'Carry League', season: '2027' })).body.league;
  const mk = async (title) => (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title, start_at: past, end_at: future })).body.id;
  const r1 = await mk('Carry round 1'), r2 = await mk('Carry round 2'), r3 = await mk('Carry round 3'), r0 = await mk('Carry round 0');
  for (const id of [r0, r1, r2, r3]) {
    await request(app).post(`/api/leagues/${league.id}/races`).set(adm).send({ contest_id: id });
  }
  // round 0 is over: nobody is added to a finished race
  await request(app).patch(`/api/contests/${r0}/status`).set(org).send({ status: 'finished' });
  // round 3 already has bib 7701 (someone else's start list got there first)
  await request(app).post(`/api/contests/${r3}/tags`).set(org)
    .send({ epc: pad(7701), bib: '7701', participant: 'Already There' });

  await text(ALLOWED, `/use ${r1}`);
  send.reset();
  await text(ALLOWED, '/add bib=7701 name=Late Rider cat=M40 dist=XCO gender=F team=Hawks');
  const added = send.calls.find((m) => m.type === 'message' && /✅ Added/.test(m.text));
  assert.ok(added, 'added to round 1');
  assert.match(added.text, /other 2 races still to come/);
  assert.doesNotMatch(added.text, /Carry round 0/, 'the finished round is not offered');
  const btns = added.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(btns, ['lgadd:7701', 'lgno']);

  send.reset();
  await tap(ALLOWED, 'lgadd:7701');
  const done = send.last('message').text;
  assert.match(done, /added to:\n• Carry round 2/);
  assert.match(done, /Carry round 3 — already there/);
  const tags2 = (await request(app).get(`/api/contests/${r2}/tags`).set(org)).body.tags;
  const t = tags2.find((x) => String(x.bib) === '7701');
  assert.ok(t, 'copied into round 2');
  assert.equal(t.participant, 'Late Rider');
  assert.equal(t.category, 'M40');
  assert.equal(t.distance, 'XCO');
  assert.equal(t.team, 'Hawks');
  const tags3 = (await request(app).get(`/api/contests/${r3}/tags`).set(org)).body.tags;
  assert.equal(tags3.filter((x) => String(x.bib) === '7701').length, 1, 'no duplicate in round 3');
  assert.equal(tags3.find((x) => String(x.bib) === '7701').participant, 'Already There');
  const tags0 = (await request(app).get(`/api/contests/${r0}/tags`).set(org)).body.tags;
  assert.ok(!tags0.some((x) => String(x.bib) === '7701'), 'the finished round is left alone');

  // the racer card offers the same for an existing racer
  send.reset();
  await text(ALLOWED, '/edit 7701');
  const card = send.last('message');
  assert.ok(card.extra.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'lgadd:7701'));

  // and so does a /list search that finds just them
  send.reset();
  await text(ALLOWED, '/list 7701');
  const found = send.last('message');
  assert.ok(found.extra.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'lgadd:7701'));
});

test('🔎 the league view finds riders missing from the races to come, and adds them', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const adm = { Authorization: `Bearer ${admin.token}` };
  const league = ((await request(app).get('/api/leagues').set(adm)).body.leagues || []).find((l) => l.name === 'Carry League');
  assert.ok(league, 'the league from the test above');
  const races = (await request(app).get(`/api/leagues/${league.id}`).set(adm)).body.races
    || (await request(app).get(`/api/leagues/${league.id}/standings`).set(adm)).body.races;
  const byTitle = (t) => races.find((r) => r.title === t);
  const r1 = byTitle('Carry round 1').contest_id || byTitle('Carry round 1').id;
  const r2 = byTitle('Carry round 2').contest_id || byTitle('Carry round 2').id;
  // a rider added to round 1 only, and a round 5 with no start list yet
  await request(app).post(`/api/contests/${r1}/tags`).set(org).send({ epc: pad(7702), bib: '7702', participant: 'Mid Season' });
  const r5 = (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title: 'Carry round 5', start_at: past, end_at: future })).body.id;
  await request(app).post(`/api/leagues/${league.id}/races`).set(adm).send({ contest_id: r5 });

  send.reset();
  await tap(ALLOWED, `lgmiss:${league.id}`);
  const msg = send.last('message');
  assert.match(msg.text, /#7702 Mid Season — missing in: Carry round 2, Carry round 3/);
  assert.doesNotMatch(msg.text, /#7701/, '7701 is on every race to come');
  assert.match(msg.text, /No start list yet \(not checked\): Carry round 5/);
  const btns = msg.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes(`lgfix:${league.id}:7702`));
  assert.ok(btns.includes(`lgfixall:${league.id}`));

  send.reset();
  await tap(ALLOWED, `lgfix:${league.id}:7702`);
  assert.match(send.last('message').text, /added to:\n• Carry round 2\n• Carry round 3/);
  const t2 = (await request(app).get(`/api/contests/${r2}/tags`).set(org)).body.tags;
  assert.ok(t2.some((x) => String(x.bib) === '7702'));
  const t5 = (await request(app).get(`/api/contests/${r5}/tags`).set(org)).body.tags;
  assert.equal(t5.length, 0, 'the race with no start list is not filled');

  send.reset();
  await tap(ALLOWED, `lgmiss:${league.id}`);
  assert.match(send.last('message').text, /Every league rider is on the start lists/);
});

test('each racer remembers where it came from: file, bot, web, copy — and keeps it through edits', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const id = (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title: 'Source race', start_at: past, end_at: future })).body.id;
  const srcOf = async (cid, bib) => ((await request(app).get(`/api/contests/${cid}/tags`).set(org))
    .body.tags.find((x) => String(x.bib) === String(bib)) || {}).source;

  // an earlier racer (no source recorded) stays unknown
  await request(app).post(`/api/contests/${id}/tags`).set(org).send({ epc: pad(8800), bib: '8800', participant: 'Old Timer' });
  assert.equal(await srcOf(id, '8800'), '');
  // the uploaded start list
  const imp = await request(app).post(`/api/contests/${id}/tags/bulk`).set(org)
    .send({ racers: [{ bib: '8801', participant: 'File One' }, { bib: '8802', participant: 'File Two' }] });
  assert.equal(imp.status, 200);
  assert.equal(await srcOf(id, '8801'), 'file');
  // the Manage tab
  await request(app).post(`/api/contests/${id}/tags`).set(org).send({ epc: pad(8803), bib: '8803', participant: 'Web Hand', source: 'web' });
  assert.equal(await srcOf(id, '8803'), 'web');
  // nonsense is not stored
  await request(app).post(`/api/contests/${id}/tags`).set(org).send({ epc: pad(8805), bib: '8805', participant: 'Odd', source: 'hacker' });
  assert.equal(await srcOf(id, '8805'), '');
  // the bot
  await text(ALLOWED, `/use ${id}`);
  await text(ALLOWED, '/add bib=8804 name=Bot Rider cat=M40');
  assert.equal(await srcOf(id, '8804'), 'bot');

  // edits keep the source: a bot edit of a file racer, a web re-save, a chip swap
  await text(ALLOWED, '/edit 8801 name=File One Renamed');
  assert.equal(await srcOf(id, '8801'), 'file');
  await request(app).post(`/api/contests/${id}/tags`).set(org)
    .send({ epc: pad(8804), bib: '8804', participant: 'Bot Rider', racer_status: 'DNS', source: 'web' });
  assert.equal(await srcOf(id, '8804'), 'bot', 'a re-save does not take the racer over');
  await text(ALLOWED, `/chip 8803 ${pad(98803)}`);
  assert.equal(await srcOf(id, '8803'), 'web');

  // /list marks the riders who did not come from the file, and sums it up
  send.reset();
  await text(ALLOWED, '/list');
  const list = send.last('message').text;
  assert.match(list, /🤖 <b>#8804<\/b>/);
  assert.match(list, /✍️ <b>#8803<\/b>/);
  assert.match(list, /(^|\n)<b>#8801<\/b>/, 'a file racer carries no mark');
  assert.match(list, /📄 2 file · 🤖 1 bot · ✍️ 1 web · 2 earlier/);

  // a duplicated race is all copies; adding to it from the bot is the bot's
  const dup = (await request(app).post(`/api/contests/${id}/duplicate`).set(org).send({})).body.id;
  assert.equal(await srcOf(dup, '8801'), 'copy');
  assert.equal(await srcOf(dup, '8804'), 'copy');
  // a re-imported file claims the racers it carries
  await request(app).post(`/api/contests/${id}/tags/bulk`).set(org)
    .send({ racers: [{ bib: '8804', participant: 'Bot Rider', epc: pad(8804) }] });
  assert.equal(await srcOf(id, '8804'), 'file');
});

test('an unexpected failure tells the operator what failed, not only "Something went wrong"', async () => {
  const failing = makeSend();
  const boom = async () => { throw new Error('Bad Request: message is too long'); };
  const { handleUpdate: hu } = createBotCore({ api: boom, send: failing });
  await hu({ update_id: 999001, message: { from: { id: ALLOWED }, chat: { id: ALLOWED }, text: '/list' } });
  const m = failing.last('message');
  assert.ok(m, 'the operator hears back');
  assert.match(m.text, /Something went wrong: <code>Bad Request: message is too long<\/code>/);
});

test('/list finds a racer by the number on their chip, not only by bib', async () => {
  await text(ALLOWED, `/use ${contestId}`);
  await api('POST', `/contests/${contestId}/tags`, { token: organizer.token, body: {
    epc: pad(7642), bib: '410', participant: 'Chip Lookup Rider',
  } });
  send.reset();
  await text(ALLOWED, '/list 7642');
  const msg = send.last('message');
  const m = msg.text;
  assert.match(m, /#410<\/b> Chip Lookup Rider/);
  assert.match(m, /1 racers/);
  // one racer found: the next step is a button away
  const data = msg.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(data.includes('edit:410'));
  send.reset();
  await tap(ALLOWED, 'edit:410');
  assert.match(send.last('message').text, /Chip Lookup Rider/);
  // a search with several hits gets no per-racer buttons
  send.reset();
  await text(ALLOWED, '/list Rider');
  const many = send.last('message');
  const manyData = ((many.extra && many.extra.reply_markup && many.extra.reply_markup.inline_keyboard) || []).flat().map((b) => b.callback_data);
  assert.ok(!manyData.some((d) => /^edit:|^lgadd:/.test(d)));
});

test('invisible direction marks from a Hebrew keyboard do not break a search', async () => {
  await text(ALLOWED, `/use ${contestId}`);
  send.reset();
  await text(ALLOWED, '/list ‏410‎');
  const m = send.last('message').text;
  assert.match(m, /#410<\/b> Chip Lookup Rider/);
});

test('test leagues sit behind one 🧪 button on /races and /league', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const adm = { Authorization: `Bearer ${admin.token}` };
  const mk = async (title) => (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title, start_at: past, end_at: future })).body.id;
  const real = (await request(app).post('/api/leagues').set(adm).send({ name: 'Real Season League' })).body.league;
  const t1 = (await request(app).post('/api/leagues').set(adm).send({ name: 'Trial One', is_test: true })).body.league;
  const t2 = (await request(app).post('/api/leagues').set(adm).send({ name: 'Trial Two', is_test: true })).body.league;
  await request(app).post(`/api/leagues/${real.id}/races`).set(adm).send({ contest_id: await mk('Real round') });
  await request(app).post(`/api/leagues/${t1.id}/races`).set(adm).send({ contest_id: await mk('Trial round 1') });
  await request(app).post(`/api/leagues/${t2.id}/races`).set(adm).send({ contest_id: await mk('Trial round 2') });

  const buttons = (m) => m.extra.reply_markup.inline_keyboard.flat();
  send.reset();
  await text(ALLOWED, '/races');
  let b = buttons(send.last('message'));
  assert.ok(b.some((x) => x.callback_data === `rl:${real.id}`), 'a real league has its own button');
  assert.ok(!b.some((x) => x.callback_data === `rl:${t1.id}` || x.callback_data === `rl:${t2.id}`), 'test leagues are not listed one by one');
  const testBtn = b.find((x) => x.callback_data === 'rltests');
  assert.ok(testBtn && /🧪 Test leagues \(\d+\)/.test(testBtn.text));
  send.reset();
  await tap(ALLOWED, 'rltests');
  b = buttons(send.last('message'));
  assert.ok(b.some((x) => x.callback_data === `rl:${t1.id}`) && b.some((x) => x.callback_data === `rl:${t2.id}`));
  assert.ok(!b.some((x) => x.callback_data === `rl:${real.id}`));
  assert.ok(b.some((x) => x.callback_data === 'racesback'));

  send.reset();
  await text(ALLOWED, '/league');
  b = buttons(send.last('message'));
  assert.ok(b.some((x) => x.callback_data === `lg:${real.id}`));
  assert.ok(!b.some((x) => x.callback_data === `lg:${t1.id}`));
  assert.ok(b.some((x) => x.callback_data === 'lgtests'));
  send.reset();
  await tap(ALLOWED, 'lgtests');
  b = buttons(send.last('message'));
  assert.ok(b.some((x) => x.callback_data === `lg:${t1.id}`) && !b.some((x) => x.callback_data === `lg:${real.id}`));
});

test('/add asks for the chip first and turns away a taken chip or bib at once, keeping the rest', async () => {
  await text(ALLOWED, `/use ${contestId}`);
  await api('POST', `/contests/${contestId}/tags`, { token: organizer.token, body: {
    epc: pad(5551), bib: '555', participant: 'Already Here' } });
  send.reset();
  await text(ALLOWED, '/add');
  assert.match(send.last('message').text, /chip number/);
  await text(ALLOWED, '5551');               // taken
  assert.match(send.last('message').text, /already on #555 <b>Already Here<\/b>/);
  await text(ALLOWED, 'zz9');                 // not a chip
  assert.match(send.last('message').text, /not a chip number/);
  await text(ALLOWED, '5552');               // free -> on to the bib
  assert.match(send.last('message').text, /Bib number\? \(or \/skip\)/);
  await text(ALLOWED, '555');                // taken bib
  assert.match(send.last('message').text, /Bib #555 is already <b>Already Here<\/b>/);
  await text(ALLOWED, '556');
  assert.match(send.last('message').text, /Name\?/);
  await text(ALLOWED, 'Chip First');
  await text(ALLOWED, '/skip');              // category
  await text(ALLOWED, '/skip');              // distance
  await tap(ALLOWED, 'addg:');
  await text(ALLOWED, '/skip');              // team
  await text(ALLOWED, '/skip');              // wave -> saved
  const tags = (await request(app).get(`/api/contests/${contestId}/tags`)
    .set({ Authorization: `Bearer ${organizer.token}` })).body.tags;
  const made = tags.find((t) => String(t.bib) === '556');
  assert.ok(made, 'saved');
  assert.deepEqual(made.epcs, [pad(5552)]);

  // no chip: the bib is required
  send.reset();
  await text(ALLOWED, '/add');
  await text(ALLOWED, '/skip');              // no chip
  assert.match(send.last('message').text, /^Bib number\?$/);
  await text(ALLOWED, '/skip');              // and no bib either
  assert.match(send.last('message').text, /Send the <b>bib number<\/b>/);
  await text(ALLOWED, '/cancel');
});

test('an edit in a league race can be carried to the same racer in the races still to come', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const admin = (await request(app).post('/api/auth/login')
    .send({ email: 'admin@velogripscorer.local', password: 'change-me-please' })).body;
  const adm = { Authorization: `Bearer ${admin.token}` };
  const league = (await request(app).post('/api/leagues').set(adm).send({ name: 'Carry Edits League' })).body.league;
  const mk = async (title) => (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title, start_at: past, end_at: future })).body.id;
  const r1 = await mk('Edit round 1'), r2 = await mk('Edit round 2'), r3 = await mk('Edit round 3');
  for (const id of [r1, r2, r3]) await request(app).post(`/api/leagues/${league.id}/races`).set(adm).send({ contest_id: id });
  for (const id of [r1, r2]) {
    await request(app).post(`/api/contests/${id}/tags/bulk`).set(org)
      .send({ racers: [{ bib: '7801', participant: 'Dani Kohn', team: 'Old Team', epc: pad(7801) }] });
  }
  // round 3 does not have him: nothing to update there
  const racerIn = async (id) => (await request(app).get(`/api/contests/${id}/tags`).set(org)).body.tags
    .find((t) => String(t.bib) === '7801');

  await text(ALLOWED, `/use ${r1}`);
  send.reset();
  await text(ALLOWED, '/edit 7801 name=Dani Cohen team=New Team');
  const offer = send.calls.find((m) => m.type === 'message' && /Make the same change/.test(m.text));
  assert.ok(offer, 'offered');
  assert.match(offer.text, /name, team/);
  assert.match(offer.text, /other 1 league race/);
  assert.match(offer.text, /Edit round 2/);
  assert.doesNotMatch(offer.text, /Edit round 3/, 'only where he is entered');
  assert.deepEqual(offer.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['lgupd', 'lgno']);

  // a second change to the same racer adds to the first
  await text(ALLOWED, '/edit 7801 cat=M50');
  send.reset();
  await tap(ALLOWED, 'lgupd');
  assert.match(send.last('message').text, /Updated #7801 in:\n• Edit round 2/);
  const there = await racerIn(r2);
  assert.equal(there.participant, 'Dani Cohen');
  assert.equal(there.team, 'New Team');
  assert.equal(there.category, 'M50');
  assert.equal(await racerIn(r3), undefined, 'round 3 untouched');

  // a status is this race's alone: no offer
  send.reset();
  await text(ALLOWED, '/edit 7801 status=DNS');
  assert.ok(!send.calls.some((m) => m.type === 'message' && /Make the same change/.test(m.text)));
  assert.equal((await racerIn(r2)).racer_status, '');
});

test('editing a distance offers the race\'s distances, and "10k" typed is the existing "10K"', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const id = (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title: 'Distance canon', start_at: past, end_at: future })).body.id;
  await request(app).post(`/api/contests/${id}/tags/bulk`).set(org).send({ racers: [
    { bib: '901', participant: 'Five K', distance: '5K', epc: pad(9901), team: 'Rotem Amfert' },
    { bib: '902', participant: 'Ten K', distance: '10K', epc: pad(9902) },
    { bib: '903', participant: 'Also Five K', distance: '5K', epc: pad(9903) },
  ] });
  await text(ALLOWED, `/use ${id}`);
  send.reset();
  await tap(ALLOWED, 'ef:901:distance');
  const pick = send.last('message');
  const labels = pick.extra.reply_markup.inline_keyboard.flat().map((b) => b.text);
  assert.ok(labels.includes('10K') && labels.includes('5K'), 'the race distances are buttons');
  await text(ALLOWED, '10k');               // typed by hand instead
  const dist = async (bib) => (await request(app).get(`/api/contests/${id}/tags`).set(org)).body.tags
    .find((t) => String(t.bib) === bib).distance;
  assert.equal(await dist('901'), '10K', 'taken as the existing spelling, not a new distance');

  await text(ALLOWED, '/edit 902 dist=5 k team=rotem amfert');
  const r902 = (await request(app).get(`/api/contests/${id}/tags`).set(org)).body.tags.find((t) => t.bib === '902');
  assert.equal(r902.distance, '5K');
  assert.equal(r902.team, 'Rotem Amfert');
  // a genuinely new one is still allowed
  await text(ALLOWED, '/edit 902 dist=21K');
  assert.equal(await dist('902'), '21K');
});

test('🔒 Private hides the race until it is published again, from the bot', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const id = (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title: 'Hush race', start_at: past, end_at: future })).body.id;
  await text(ALLOWED, `/use ${id}`);
  const vis = async () => (await request(app).get(`/api/contests/${id}`).set(org)).body.visibility;

  send.reset();
  await text(ALLOWED, '🔒 Private');
  let m = send.last('message');
  assert.match(m.text, /is <b>public<\/b>/);
  const hide = m.extra.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === `vis:${id}:private`);
  assert.ok(hide, 'offers to make it private');

  await tap(ALLOWED, hide.callback_data);
  assert.equal(await vis(), 'private');
  assert.equal((await request(app).get(`/api/contests/${id}/race-results`)).status, 403, 'the public is shut out');
  m = send.last('message');
  assert.match(m.text, /is <b>private<\/b>/);
  assert.ok(m.extra.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `vis:${id}:public`));

  // marked in the race lists and when picked
  send.reset();
  await text(ALLOWED, '/races Hush');
  assert.ok(send.last('message').extra.reply_markup.inline_keyboard.flat().some((b) => b.text.startsWith('🔒 Hush race')));
  await text(ALLOWED, `/use ${id}`);
  assert.match(send.last('message').text, /🔒 <b>Private<\/b>/);

  send.reset();
  await tap(ALLOWED, `vis:${id}:public`);
  assert.equal(await vis(), 'public');
  assert.equal((await request(app).get(`/api/contests/${id}/race-results`)).status, 200);
  assert.ok(send.calls.some((c) => c.type === 'message' && /Published/.test(c.text)));
  assert.ok(send.calls.some((c) => c.type === 'message' && /קישור לצופים/.test(c.text)), 'the link follows, ready to forward');
});

test('🔎 Chip says whether a chip is taken, by whom, in which races and sports — across all races', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const mk = async (title, sport) => (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title, sport, start_at: past, end_at: future })).body.id;
  const run = await mk('Night Run', 'Running');
  const mtb = await mk('Forest XCO', 'MTB — Cross-country (XCO)');
  await request(app).post(`/api/contests/${run}/tags/bulk`).set(org)
    .send({ racers: [{ bib: '310', participant: 'Dana Lookup', distance: '10K', epc: pad('7731') }] });
  await request(app).post(`/api/contests/${mtb}/tags/bulk`).set(org)
    .send({ racers: [{ bib: '44', participant: 'Omer Other', category: 'M40', epc: pad('7731') }] });

  // the button asks for the number, then answers — no race needs to be selected
  send.reset();
  await text(ALLOWED, '🔎 Chip');
  assert.match(send.last('message').text, /Send the chip number/);
  await text(ALLOWED, '7731');
  let m = send.last('message').text;
  assert.match(m, /Chip <code>7731<\/code> — registered in <b>2<\/b> races/);
  assert.match(m, /Night Run/);
  assert.match(m, /Forest XCO/);
  assert.match(m, /🏃 Running/);
  assert.match(m, /🚵 MTB XCO/);
  assert.match(m, /#310 Dana Lookup — 10K/);
  assert.match(m, /#44 Omer Other — M40/);
  assert.match(m, /2 different riders/);

  // typed in one go, with the full 24-character id too
  send.reset();
  await text(ALLOWED, `/whois ${pad('7731')}`);
  assert.match(send.last('message').text, /registered in <b>2<\/b> races/);

  send.reset();
  await text(ALLOWED, '/whois 99887');
  assert.match(send.last('message').text, /<b>not registered<\/b> in any race — it is free/);

  // a typo keeps the prompt open rather than dropping it
  send.reset();
  await text(ALLOWED, '/whois 12x4');
  assert.match(send.last('message').text, /not a chip number/);
  await text(ALLOWED, '99887');
  assert.match(send.last('message').text, /not registered/);
});

test('the camera reminder\'s buttons keep the answer on the race', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const id = (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title: 'Camera answer race', start_at: past, end_at: future })).body.id;
  const { db } = require('../server/db');
  const state = () => db.prepare('SELECT camera_state FROM contests WHERE id = ?').get(id).camera_state;
  assert.equal(state(), '');
  send.reset();
  await tap(ALLOWED, `cam:${id}:rec`);
  assert.equal(state(), 'recording');
  assert.match(send.last('message').text, /מצלמה מקליטה/);
  assert.match(send.last('message').text, /סרטון הסיום/, 'points at the video page for afterwards');
  await tap(ALLOWED, `cam:${id}:none`);
  assert.equal(state(), 'none');
  assert.match(send.last('message').text, /לא אזכיר שוב/);
});

test('/arrivals sends the arrival-order PDF of the selected race', async () => {
  const org = { Authorization: `Bearer ${organizer.token}` };
  const id = (await request(app).post('/api/contests').set(org)
    .send({ kind: 'race', title: 'Arrivals race', start_at: past, end_at: future })).body.id;
  await text(ALLOWED, `/use ${id}`);
  send.reset();
  await text(ALLOWED, '/arrivals');
  const doc = send.last('document');
  assert.ok(doc, 'a document was sent');
  assert.match(doc.filename, /^Arrivals race - ביב ותוצאה - \d{2}\.\d{2}\.\d{4}\.pdf$/, 'named for people');
  assert.match(doc.caption, /ביב ותוצאה/);
});
