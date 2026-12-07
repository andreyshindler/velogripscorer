'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { isStaging, stagingIcon, stagingManifest } = require('../server/staging-icon');

test('staging is the deployment whose BASE_PATH says so', () => {
  assert.equal(isStaging({ BASE_PATH: '/veloscorer-staging' }), true);
  assert.equal(isStaging({ BASE_PATH: '/veloscorer' }), false);
  assert.equal(isStaging({}), false);
  assert.equal(isStaging({ STAGING: '1' }), true);
});

test('the staging icon is the same icon in blue', () => {
  const svg = fs.readFileSync(path.join(__dirname, '..', 'public', 'icon.svg'), 'utf8');
  const blue = stagingIcon(svg);
  assert.doesNotMatch(blue, /#f5821f|#c2560a|#ffdcbb/i);
  assert.match(blue, /#3f6fd1/);
  // only colours change: the same shapes, the same length of markup
  assert.equal(blue.replace(/#[0-9a-f]{6}/gi, '#'), svg.replace(/#[0-9a-f]{6}/gi, '#'));
});

test('the staging manifest has a blue theme colour and says staging', () => {
  const json = fs.readFileSync(path.join(__dirname, '..', 'public', 'manifest.webmanifest'), 'utf8');
  const m = JSON.parse(stagingManifest(json));
  assert.equal(m.theme_color, '#3f6fd1');
  assert.match(m.name, /staging/i);
});
