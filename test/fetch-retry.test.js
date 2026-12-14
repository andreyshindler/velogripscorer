'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchRetry } = require('../server/telegram');

const drop = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

function withFetch(script, fn) {
  const saved = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    const step = script[calls++];
    if (step instanceof Error) throw step;
    return step;
  };
  return fn(() => calls).finally(() => { global.fetch = saved; });
}

test('a dropped connection is retried, and the call then goes through', () =>
  withFetch([drop('ECONNRESET'), drop('ECONNRESET'), { ok: true }], async (calls) => {
    const res = await fetchRetry('https://api.telegram.org/botX/sendMessage', () => ({}), { waitMs: 1 });
    assert.deepEqual(res, { ok: true });
    assert.equal(calls(), 3);
  }));

test('it gives up after three tries and says which host and why', () =>
  withFetch([drop('ECONNRESET'), drop('ECONNRESET'), drop('ECONNRESET')], async (calls) => {
    await assert.rejects(
      fetchRetry('https://api.telegram.org/botX/sendMessage', () => ({}), { waitMs: 1 }),
      /fetch failed \(ECONNRESET\) — Telegram, after 3 tries/);
    assert.equal(calls(), 3);
  }));

test('a write is retried only when the connection was never made', async () => {
  await withFetch([drop('ECONNRESET')], async (calls) => {
    await assert.rejects(fetchRetry('http://127.0.0.1:3000/api/x', () => ({}), { waitMs: 1, connectOnly: true }), /ECONNRESET/);
    assert.equal(calls(), 1, 'a reset mid-request could mean it was saved: not sent again');
  });
  await withFetch([drop('ECONNREFUSED'), { status: 201 }], async (calls) => {
    const res = await fetchRetry('http://127.0.0.1:3000/api/x', () => ({}), { waitMs: 1, connectOnly: true });
    assert.equal(res.status, 201);
    assert.equal(calls(), 2);
  });
});

test('a timeout is not retried: the request may have been handled', () =>
  withFetch([Object.assign(new Error('timed out'), { name: 'TimeoutError' })], async (calls) => {
    await assert.rejects(fetchRetry('https://api.telegram.org/botX/sendMessage', () => ({}), { waitMs: 1 }));
    assert.equal(calls(), 1);
  }));
