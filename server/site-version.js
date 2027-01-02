'use strict';

// Which version of the site this server is serving: a hash of the files a page
// is made of. The page carries the one it was opened with (a <meta>) and every
// API answer the current one (X-VGS-Version), so a page left open since before
// a deploy - a phone app on the home screen, for days - can say so.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isStaging } = require('./staging-icon');

const PUB = path.join(__dirname, '..', 'public');
const FILES = ['index.html', 'styles.css', 'i18n.js', 'video.js', 'mybib.js', 'app.js'];

const hash = crypto.createHash('sha256');
for (const f of FILES) hash.update(fs.readFileSync(path.join(PUB, f)));
const VERSION = hash.digest('hex').slice(0, 12);

// What people read in the footer: the deploy (.github/workflows/deploy*.yml)
// writes server/build.json, {number, date}. The same commit has the same number
// on staging and in production. Run from a checkout there is none, and none is shown.
// "3.731": the version, raised by hand when the owner says so, and the build.
const MAJOR = 3;
function readBuild(file = path.join(__dirname, 'build.json')) {
  try {
    const { number, date } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const at = new Date(date);
    if (!Number.isInteger(number) || Number.isNaN(at.getTime())) return '';
    const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'numeric', year: 'numeric' })
      .formatToParts(at).filter((p) => p.type !== 'literal').map((p) => Number(p.value)).join('.');
    return `${MAJOR}.${number} · ${day}`;
  } catch { return ''; }
}
const BUILD = readBuild();

const page = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8')
  .replace('<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta name="vgs-version" content="${VERSION}">${BUILD ? `\n  <meta name="vgs-build" content="${BUILD}"${isStaging() ? ' data-test' : ''}>` : ''}`);

function sendPage(_req, res) {
  res.setHeader('Cache-Control', 'no-cache'); // always revalidate the shell
  res.type('html').send(page);
}

module.exports = { VERSION, BUILD, FILES, readBuild, sendPage };
