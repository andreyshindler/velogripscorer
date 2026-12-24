'use strict';

// Lap counts changed on the timing device reach the website (set_laps). A race
// copied with 2 laps and timed over 3 used to publish another winner than the
// tablet showed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vgs-devlaps-'));
process.env.DISABLE_RATE_LIMIT = '1';
process.env.OPEN_REGISTRATION = '1';

const request = require('supertest');
const { app } = require('../server/index');
const { db } = require('../server/db');

const iso = (secs) => new Date(Date.now() + secs * 1000).toISOString();

test('laps set on the timing device win over the website, laps it merely has do not', async () => {
  const reg = await request(app).post('/api/auth/register')
    .send({ email: `laps-${Date.now()}@test.co`, password: 'password123', name: 'Laps' });
  const auth = { Authorization: `Bearer ${reg.body.token}` };
  const { id, app_token: token } = (await request(app).post('/api/contests').set(auth).send({
    title: 'Copied', kind: 'race', sport: 'MTB — Cross-country (XCO)', start_at: iso(-3600), end_at: iso(3600),
  })).body;
  await request(app).post(`/api/contests/${id}/tags/bulk`).set(auth).send({ racers: [
    { bib: '40', participant: 'Quick start', distance: 'MTB', wave: 'w', epc: '0040' },
    { bib: '62', participant: 'Winner', distance: 'MTB', wave: 'w', epc: '0062' }] });
  await request(app).patch(`/api/contests/${id}/lap-targets`).set(auth).send({ lap_targets: { MTB: 2 } });
  const push = (body) => request(app).post('/api/ingest/lap-targets').set('X-Reader-Token', token).send(body);
  const laps = () => { const r = db.prepare('SELECT lap_targets, race_laps FROM contests WHERE id = ?').get(id); return [JSON.parse(r.lap_targets), r.race_laps]; };

  await request(app).post('/api/ingest/wave-start').set('X-Reader-Token', token).send({ name: 'w', started_at: iso(-3000) });
  const at = (epc, ...s) => s.map((x) => ({ epc, read_at: iso(-3000 + x) }));
  await request(app).post('/api/ingest/reads').set('X-Reader-Token', token)
    .send({ reads: [...at('0040', 60, 120, 400), ...at('0062', 61, 121, 390)] });
  const winner = async () => (await request(app).get(`/api/contests/${id}/race-results`)).body.results.find((r) => r.rank === 1).bib;

  await push({ lap_targets: { MTB: 3, XCM: 5 } });
  assert.deepEqual(laps(), [{ MTB: 2, XCM: 5 }, null], 'a count it merely has only fills a gap');
  assert.equal(await winner(), '40');

  await push({ lap_targets: { MTB: 3 }, set_laps: { MTB: 3 } });
  assert.deepEqual(laps(), [{ MTB: 3, XCM: 5 }, null]);
  assert.equal(await winner(), '62', 'and the race is ranked over it at once');

  await push({ set_laps: { '': 4 } });
  assert.equal(laps()[1], 4, 'a list without distances is the race-wide count');
  for (const bad of [{ MTB: 0 }, { MTB: '7' }, { MTB: null }, { MTB: 1.5 }, [9], 'x', null]) await push({ set_laps: bad });
  assert.deepEqual(laps(), [{ MTB: 3, XCM: 5 }, 4], 'nonsense changes nothing');
});
