'use strict';

// Which page an address opens (routeParts in public/app.js), and that every
// link written in the pages opens the page it names.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const app = read('app.js');
const line = app.match(/^const routeParts = .*$/m)[0];
const routeParts = new Function(`${line} return routeParts;`)();

test('a "?" is no part of the page or its argument', () => {
  assert.deepEqual(routeParts('/me?new'), ['me', '', '?new']);
  assert.deepEqual(routeParts('/me/3/155?change'), ['me', '3', '155?change']);
  assert.deepEqual(routeParts('/results/30?dist=5K').slice(0, 2), ['results', '30']);
  assert.deepEqual(routeParts('/results/30/full?dist=5K&cat='), ['results', '30', 'full?dist=5K&cat=']);
  assert.deepEqual(routeParts('/'), ['', '', '']);
  assert.deepEqual(routeParts('/admin/users'), ['admin', 'users', '']);
});

test('every link in the pages names a page the router knows', () => {
  const known = new Set(['', ...[...app.matchAll(/page === '([a-z]+)'\) await/g)].map((m) => m[1])]);
  const links = ['app.js', 'mybib.js', 'video.js', 'index.html'].flatMap((f) => [...read(f).matchAll(/["'`]#(\/[^"'`\s]*)/g)].map((m) => m[1]));
  assert.ok(links.length > 30 && links.includes('/me?new'));
  for (const l of links) if (!l.startsWith('/${')) assert.ok(known.has(routeParts(l)[0]), `#${l}`);
});
