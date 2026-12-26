'use strict';

// Which version of the site this server is serving: a hash of the files a page
// is made of. The page carries the one it was opened with (a <meta>) and every
// API answer the current one (X-VGS-Version), so a page left open since before
// a deploy - a phone app on the home screen, for days - can say so.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PUB = path.join(__dirname, '..', 'public');
const FILES = ['index.html', 'styles.css', 'i18n.js', 'video.js', 'mybib.js', 'app.js'];

const hash = crypto.createHash('sha256');
for (const f of FILES) hash.update(fs.readFileSync(path.join(PUB, f)));
const VERSION = hash.digest('hex').slice(0, 12);

const page = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8')
  .replace('<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta name="vgs-version" content="${VERSION}">`);

function sendPage(_req, res) {
  res.setHeader('Cache-Control', 'no-cache'); // always revalidate the shell
  res.type('html').send(page);
}

module.exports = { VERSION, FILES, sendPage };
