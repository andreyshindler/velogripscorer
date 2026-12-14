'use strict';

/**
 * Staging wears blue in the browser tab so it can't be mistaken for production:
 * the same icon and manifest, with the VeloGrip green swapped for blue. Staging is the
 * deployment whose BASE_PATH says so (/veloscorer-staging, enforced by the
 * staging deploy), or one started with STAGING=1.
 */

const BLUE = {
  '#84d444': '#3f6fd1', // gradient top
  '#2e7d32': '#1f3f9a', // gradient bottom (and the hub)
  '#e3f7cf': '#d6e2ff', // the needle's tint
};

function isStaging(env = process.env) {
  return /staging/i.test(env.BASE_PATH || '') || env.STAGING === '1';
}

/** public/icon.svg recoloured blue; shapes untouched. */
function stagingIcon(svg) {
  return svg.replace(/#(84d444|2e7d32|e3f7cf)\b/gi, (m) => BLUE[m.toLowerCase()] || m);
}

/** The web manifest with a blue theme colour (address bar, installed app). */
function stagingManifest(json) {
  const m = JSON.parse(json);
  m.theme_color = '#3f6fd1';
  if (m.name && !/staging/i.test(m.name)) m.name = `${m.name} (staging)`;
  return JSON.stringify(m, null, 2);
}

module.exports = { isStaging, stagingIcon, stagingManifest };
