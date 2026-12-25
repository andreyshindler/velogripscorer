'use strict';

// The numbers kept in "My number" (public/mybib.js): the first is the runner's
// own, and the only one notifications are for; the others are followed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/mybib.js'), 'utf8');
const between = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const store = {};
const ctx = vm.createContext({ localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } } });
vm.runInContext(`const mePushSync = () => {};
  ${between('const MYBIB_KEY', '// ---- results notifications')}
  ${between('const meFollows', '// Which notifications')}
  globalThis.page = { myBibs, saveMyBibs, ownBib, withBib, asOwn, meFollows };`, ctx);
const { myBibs, saveMyBibs, ownBib, withBib, asOwn, meFollows } = ctx.page;

const n = (bib, league_id = 1) => ({ league_id, bib: String(bib), name: `R${bib}` });
const save = (list) => { saveMyBibs(list); return Array.from(myBibs(), (x) => (x.follow ? '' : '*') + x.bib); };
const bell = () => Array.from(meFollows(), (x) => x.bib);

test('the first number is mine, each one after it is followed, and only mine rings', () => {
  store.vg_mybibs = '[]';
  assert.deepEqual(bell(), []);
  assert.deepEqual(save(withBib(myBibs(), n(155))), ['*155']);
  assert.deepEqual(save(withBib(myBibs(), n(351))), ['*155', '351']);
  assert.deepEqual(save(withBib(myBibs(), n(12))), ['*155', '12', '351']);
  assert.deepEqual(bell(), ['155']);
});

test('a list saved before this goes by its order', () => {
  store.vg_mybibs = JSON.stringify([n(155), n(351)]);
  assert.equal(ownBib().bib, '155');
  assert.deepEqual(bell(), ['155']);
});

test('removing my number leaves the followed ones quiet; the next one saved is mine', () => {
  store.vg_mybibs = JSON.stringify([n(155), n(351)]);
  assert.deepEqual(save(myBibs().filter((x) => x.bib !== '155')), ['351']);
  assert.deepEqual(bell(), []);
  assert.deepEqual(save(withBib(myBibs(), n(7))), ['*7', '351']);
});

test('a changed number stays what it was, and my own saved again stays mine', () => {
  store.vg_mybibs = JSON.stringify([n(155), n(351), n(12)]);
  assert.deepEqual(save(withBib(myBibs(), n(156), n(155))), ['*156', '351', '12']);
  assert.deepEqual(save(withBib(myBibs(), n(352), n(351))), ['*156', '352', '12']);
  assert.deepEqual(save(withBib(myBibs(), n(156))), ['*156', '352', '12']);
  assert.deepEqual(save(withBib(myBibs(), n(156), n(352))), ['*156', '12']); // no second copy of mine
  assert.deepEqual(save(withBib(myBibs(), n(12), n(156))), ['*12']); // the one I followed was me
  assert.deepEqual(save(withBib(myBibs(), n(12), n(12))), ['*12']);
});

test('"this is my number" moves the bell, and the same bib in another league is another number', () => {
  store.vg_mybibs = JSON.stringify([n(155), n(351)]);
  assert.deepEqual(save(asOwn(myBibs(), n(351))), ['*351', '155']);
  assert.deepEqual(bell(), ['351']);
  assert.deepEqual(save(withBib(myBibs(), n(351, 2))), ['*351', '351', '155']);
});

test('nobody else is spoken of as "you", and each second wording says as much as the first', () => {
  const i18n = fs.readFileSync(path.join(__dirname, '../public/i18n.js'), 'utf8');
  const cut = i18n.indexOf("nav_startlists: 'רשימות");
  const langs = [i18n.slice(0, cut), i18n.slice(cut)].map((part) => Object.fromEntries(
    [...part.matchAll(/\b(me_\w+): '((?:[^'\\]|\\.)*)'/g)].map((m) => [m[1], m[2]])));
  const you = [/\b(you|your|my)\b/i, /(^|[\s־"(])(אתה|שלך|שלי|אותך|לפניך|אחריך|תסיים|תגיע|סיימת|עלית|ירדת|נשארת|שמרת|השתפרת|תרמת)(?=$|[\s.,:"])/];
  const pages = src.slice(src.indexOf('function mePage'));
  const used = [...new Set([...pages.matchAll(/'(me_\w+)'/g)].map((m) => m[1]))];
  const own = /^me_(own|own_confirm|rival_note|rival_note_none|save|follow|add|forget|forget_confirm|change)$/; // about the list itself
  // A wording Hebrew lacks would be shown in English.
  const second = (dict) => Object.keys(dict).filter((k) => k.endsWith('_o'));
  assert.deepEqual(second(langs[0]).filter((k) => !langs[1][k]), []);
  langs.forEach((dict, i) => {
    for (const k of used.filter((x) => dict[x] && !own.test(x))) {
      const said = dict[`${k}_o`] ?? dict[k];
      assert.doesNotMatch(said, you[i], k);
    }
    for (const k of Object.keys(dict).filter((x) => x.endsWith('_o'))) {
      const holes = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
      assert.ok(dict[k.slice(0, -2)], k);
      if (k !== 'me_back_o') assert.equal(holes(dict[k]), holes(dict[k.slice(0, -2)]), k);
    }
  });
});
