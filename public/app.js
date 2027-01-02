'use strict';

/* global t, setLang, fmtDate, fmtRaceDate, LANG */

// ---------- state & helpers ----------

// Base path when hosted under a URL prefix (e.g. /veloscorer): derived from
// this script's own URL so it works at any mount point.
const BASE = new URL('.', document.currentScript.src).pathname.replace(/\/$/, '');

// The sign-in is kept per site path. Production (/veloscorer) and staging
// (/veloscorer-staging) share one domain, so one browser storage: under a
// shared key each picked up the other's sign-in, which the other database
// knows as someone else — signed in as the admin on one, "admin only" on the
// other. A sign-in from before this change ('token') is only taken over once
// the server confirms it is the same person (verifySession below).
const TOKEN_KEY = `token@${BASE || '/'}`;
const USER_KEY = `user@${BASE || '/'}`;
const storedSession = (() => {
  try {
    const own = localStorage.getItem(TOKEN_KEY);
    if (own) return { token: own, user: JSON.parse(localStorage.getItem(USER_KEY) || 'null'), legacy: false };
    const old = localStorage.getItem('token');
    if (old) return { token: old, user: JSON.parse(localStorage.getItem('user') || 'null'), legacy: true };
  } catch { /* storage unavailable or corrupt: signed out */ }
  return { token: null, user: null, legacy: false };
})();
const state = {
  token: storedSession.token,
  user: storedSession.user,
  sse: null,
};

/**
 * Age categories are read by their number: "עד 42", "43-45", "46-50". Sorted
 * as plain text, "עד 42" lands last — Hebrew letters sort after digits — so
 * the youngest group appeared under 50-60. The first number in the label
 * orders them, whatever words surround it; a category with no number at all
 * goes after the numbered ones. Same rule as server/league-scoring.js.
 */
function compareCategories(a, b) {
  const num = (x) => {
    const m = String(x || '').match(/\d+/);
    return m ? Number(m[0]) : Number.POSITIVE_INFINITY;
  };
  return num(a) - num(b)
    || String(a || '').localeCompare(String(b || ''), undefined, { numeric: true });
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Drill-in arrow that points in the reading direction (left in Hebrew RTL).
// A picture for a CSS url('…'): nothing in it can close the quotes.
const cssUrl = (u) => esc(String(u || '').replace(/['"()\\\s]/g, (ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`));
function arrow() { return LANG === 'he' ? '◂' : '▸'; }

// Editing race results is restricted to admin accounts.
function isAdmin() { return !!(state.user && state.user.role === 'admin'); }

// Participant name with the team as a small muted sub-line (shared across the
// results tables so every tab shows the team the same way).
function nameWithTeam(r) {
  return `${esc(r.participant)}${r.team ? `<div class="muted" style="font-size:.78rem">${esc(r.team)}</div>` : ''}`;
}

// Sport is stored as free text (often typed in English, e.g. "Running").
// Translate the common values so cards read in the UI language; anything
// unrecognised falls through unchanged.
const SPORT_KEYS = {
  running: 'sport_running', run: 'sport_running',
  cycling: 'sport_cycling', bike: 'sport_cycling', cycle: 'sport_cycling', biking: 'sport_cycling',
  walking: 'sport_walking', walk: 'sport_walking',
  swimming: 'sport_swimming', swim: 'sport_swimming',
  triathlon: 'sport_triathlon', duathlon: 'sport_duathlon',
  trail: 'sport_trail', 'trail running': 'sport_trail',
  mtb: 'sport_mtb', 'cross-country': 'sport_mtb', 'cross country': 'sport_mtb', xco: 'sport_mtb',
  marathon: 'sport_marathon',
};
// Keyword tokens tried longest-first so a specific one wins (e.g. "trail
// running" before "run"), used to translate free-text sports.
const SPORT_TOKENS = Object.keys(SPORT_KEYS).sort((a, b) => b.length - a.length);
function sportLabel(sport) {
  const raw = String(sport ?? '').trim();
  if (!raw) return t('race_kind');
  const low = raw.toLowerCase();
  if (SPORT_KEYS[low]) return t(SPORT_KEYS[low]); // exact match
  // Free-text values like "MTB — Cross-country (XCO)" — match a known keyword
  // anywhere in the string so bike races read in Hebrew like running does.
  for (const tok of SPORT_TOKENS) if (low.includes(tok)) return t(SPORT_KEYS[tok]);
  return raw;
}

// ISO instant -> value for a <input type="datetime-local"> in the viewer's
// local time (the input has no timezone). new Date(value) reads it back.
function toLocalInput(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function api(path, { method = 'GET', body, form } = {}) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}/api${path}`, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
  // No connection: the service worker (sw.js) answers with the copy it saved,
  // stamped with when — or says it has none.
  if (method === 'GET') offlineNote(res.headers.get('X-VGS-Saved-At'));
  updateNote(res.headers);
  if (res.headers.get('X-VGS-Offline')) throw new Error(t('offline_nothing_saved'));
  const data = await res.json().catch(() => ({}));
  // A 401 while we believed we were signed in means the token expired or was
  // revoked. Clear the stale session (the cached user still drives the admin
  // nav from localStorage) and send the user to log in, instead of leaving
  // authenticated pages stuck on an error.
  if (res.status === 401 && state.token) {
    setSession(null, null);
    if (location.hash !== '#/login') location.hash = '#/login';
    throw new Error(data.error || t('session_expired'));
  }
  if (!res.ok) throw Object.assign(new Error(data.error || t('error_generic')), { status: res.status });
  return data;
}

// Download a file from an authenticated endpoint (sends the Bearer token, which
// a plain <a download> link cannot), then save the blob.
async function downloadAuthed(path, filename) {
  try {
    const res = await fetch(`${BASE}/api${path}`, {
      headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
    });
    if (!res.ok) { toast(t('error_generic'), true); return; }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    // The server names every download for people ("<race> - תוצאות - 18.12.2026.pdf");
    // the name passed in is only the fallback.
    const cd = res.headers.get('content-disposition') || '';
    const star = cd.match(/filename\*=UTF-8''([^;]+)/i);
    let named = '';
    if (star) { try { named = decodeURIComponent(star[1].trim()); } catch { named = ''; } }
    a.download = named || filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  } catch { toast(t('error_generic'), true); }
}

function toast(msg, isError) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  // Success uses var(--text) as the pill (dark in light theme, light in dark
  // theme), so the label must be its opposite to stay readable in both.
  el.style.background = isError ? 'var(--danger)' : 'var(--text)';
  el.style.color = isError ? '#fff' : 'var(--bg)';
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 3500);
}

function setSession(token, user) {
  // Signing out also drops the pages saved for offline use: they were this
  // viewer's, private races included.
  if (!token && state.token) {
    try { navigator.serviceWorker && navigator.serviceWorker.controller && navigator.serviceWorker.controller.postMessage('vgs-clear-data'); } catch { /* no worker */ }
  }
  state.token = token;
  state.user = user;
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    }
  } catch { /* private mode: the session lasts for this page only */ }
  renderChrome();
}

// On load, ask the server who the stored sign-in belongs to. A sign-in this
// site's database does not know, or knows as somebody else (one made on the
// other site of the same domain), is dropped instead of shown as signed in.
async function verifySession() {
  if (!state.token) return;
  try {
    const res = await fetch(`${BASE}/api/users/me`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (res.status === 401 || res.status === 403) { setSession(null, null); route(); return; }
    if (!res.ok) return; // server unreachable: keep the session for now
    const me = await res.json();
    const cached = state.user;
    const same = cached && cached.id === me.id && String(cached.email || '').toLowerCase() === String(me.email || '').toLowerCase();
    if (!same) { setSession(null, null); route(); return; }
    const changed = cached.role !== me.role || storedSession.legacy;
    setSession(state.token, { ...cached, ...me }); // adopts an old-style sign-in under this site's key
    if (changed) route();
    await renewSession();
  } catch { /* offline: keep it */ }
}

// A sign-in lasts 30 days from when it was made. One in use is swapped for a
// new one, once a day at most, so only someone who stays away signs in again.
const DAY_MS = 864e5;
function tokenAge(token) {
  try { return Date.now() - JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).iat * 1000; } catch { return 0; }
}
async function renewSession() {
  const old = state.token;
  if (!old || tokenAge(old) < DAY_MS) return;
  try {
    const res = await fetch(`${BASE}/api/auth/renew`, { method: 'POST', headers: { Authorization: `Bearer ${old}` } });
    if (!res.ok) return;
    const { token } = await res.json();
    if (!token || state.token !== old) return; // signed out, or in again, meanwhile
    state.token = token;
    localStorage.setItem(TOKEN_KEY, token);
  } catch { /* offline: the old one still holds */ }
}

function avatar(url, name) {
  return url
    ? `<img class="avatar" src="${esc(url)}" alt="">`
    : `<span class="avatar" aria-hidden="true" style="display:inline-flex;align-items:center;justify-content:center;font-weight:700">${esc((name || '?')[0].toUpperCase())}</span>`;
}

// The overall podium is five deep in cycling, so 4th and 5th get a medal too;
// in running (and walking) it is three, like a category's.
const MEDALS = { 1: '🥇', 2: '🥈', 3: '🥉', 4: '🏅', 5: '🏅' };
// There is no emoji of a medal with a 4 or a 5 on it: one drawn like the three that exist.
const placeMedal = (n) => `<svg class="medal" viewBox="0 0 24 24" role="img" aria-label="${n}"><path d="M6 1h4l3 8H9z" fill="#3b82f6"/><path d="M18 1h-4l-3 8h4z" fill="#ef4444"/><circle cx="12" cy="15.5" r="8" fill="#4668b8" stroke="#a9c0f2" stroke-width="1.4"/><text x="12" y="19.4" text-anchor="middle" font-size="11" font-weight="800" fill="#fff">${n}</text></svg>`;
const overallPodium = (sport) => (isTimeOnlySport(sport) ? 3 : 5);
// A small badge marking an admin account, shown next to their name.

// ---------- chrome (topbar, auth, bell) ----------

function renderChrome() {
  const authArea = document.getElementById('auth-area');
  // Race management (Start lists) is admin-only; marshals only operate checkpoints.
  document.getElementById('nav-startlists').hidden = !(state.user && state.user.role === 'admin');
  // The Checkpoints nav appears only for users a race has shared a checkpoint
  // with (organizers reach it from the race's Manage tab instead).
  const navCp = document.getElementById('nav-checkpoints');
  if (!state.user) navCp.hidden = true;
  else api('/my/checkpoints').then((r) => { navCp.hidden = !(r.races && r.races.length); }).catch(() => { navCp.hidden = true; });
  document.getElementById('nav-admin').hidden = !(state.user && state.user.role === 'admin');
  document.getElementById('footer-api').hidden = !(state.user && state.user.role === 'admin');
  document.getElementById('bell').hidden = !state.user;
  document.body.classList.toggle('signed-in', !!state.user);
  // The account's menu: ☰ on a phone, the person's own mark on a wide screen.
  document.getElementById('menu-btn').innerHTML = state.user
    ? `<span class="mn-phone">☰</span><span class="mn-wide">${avatar(state.user.avatar_url, state.user.name)} <span aria-hidden="true">▾</span></span>` : '☰';
  closePhoneMenu();
  const footerLogin = document.getElementById('footer-login');
  if (footerLogin) footerLogin.hidden = !!state.user; // a page saved before it existed has none
  const build = document.querySelector('meta[name=vgs-build]'), buildEl = document.getElementById('site-build');
  if (build && buildEl) {
    buildEl.textContent = build.hasAttribute('data-test') ? t('site_build_test', { n: build.content }) : t('site_build', { n: build.content });
    buildEl.hidden = false;
  }
  if (state.user) {
    authArea.innerHTML = `<button class="ghost" id="logout-btn">${t('logout')}</button>`; // pressed from the menu
    document.getElementById('logout-btn').onclick = () => { setSession(null, null); location.hash = '#/'; };
    pollNotifications();
  } else {
    // Competitors have nothing to log in to: the way in for organizers and
    // marshals is the small link in the footer.
    authArea.innerHTML = '';
  }
}

// What only someone signed in needs is behind one button. On a phone, where the
// pages are tabs at the bottom, that is also the way to the organizers' pages,
// which a wide screen has in its header (.mn-phone).
function closePhoneMenu() {
  const menu = document.getElementById('phone-menu');
  if (menu) menu.hidden = true;
  document.getElementById('menu-btn')?.setAttribute('aria-expanded', 'false');
}
function openPhoneMenu() {
  const menu = document.getElementById('phone-menu');
  const nav = [['nav-startlists', '📋'], ['nav-checkpoints', '📍'], ['nav-admin', '⚙️']]
    .map(([id, icon]) => [document.getElementById(id), icon]).filter(([a]) => a && !a.hidden);
  menu.innerHTML = `<a href="#/profile/${state.user.id}">${avatar(state.user.avatar_url, state.user.name)} <span>${t('my_profile')}<small>${esc(state.user.name)}</small></span></a><hr>
    ${nav.map(([a, icon]) => `<a class="mn-phone" href="${a.getAttribute('href')}">${icon} ${esc(a.textContent)}</a>`).join('')}${nav.length ? '<hr class="mn-phone">' : ''}
    <a class="mn-phone" href="#/contact">✉️ ${t('nav_contact')}</a>
    <button data-press="theme-toggle">🌓 ${t('menu_theme')}</button><button data-press="lang-toggle">🌐 ${LANG === 'he' ? 'English' : 'עברית'}</button><hr>
    <button class="out" data-press="logout-btn">↪ ${t('logout')}</button>`;
  menu.hidden = false;
  document.getElementById('menu-btn').setAttribute('aria-expanded', 'true');
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('#menu-btn');
  if (btn) return document.getElementById('phone-menu').hidden ? openPhoneMenu() : closePhoneMenu();
  const press = e.target.closest('#phone-menu [data-press]');
  closePhoneMenu();
  if (press) document.getElementById(press.dataset.press)?.click();
});

// Where a notification should take you when clicked, by type/payload.
function notifHref(n) {
  if (n.type === 'registration') return '#/admin/users';        // a sign-up to approve
  if (n.type === 'account_approved') return '#/';               // your account was approved
  if (n.type === 'checkpoint_access') return '#/checkpoints';   // you can now operate a checkpoint
  if (n.data && n.data.contest_id) return `#/contest/${n.data.contest_id}`;
  return null;
}

// What a notification says, in the language the site is read in. The server
// keeps one English sentence per notification, so the ones already stored are
// read from it too: the race's or entry's name is what stands in its quotes.
function notifText(n) {
  const msg = String(n.message || '');
  const name = (msg.match(/"([\s\S]*)"/) || [])[1];
  if (n.type === 'registration') return t('notif_registration', { who: msg.replace(/^[^:]*:\s*/, '') });
  if (n.type === 'account_approved') return t(/administrator/i.test(msg) ? 'notif_admin' : 'notif_approved');
  if (n.type === 'moderation') return t('notif_moderation');
  const key = { checkpoint_access: 'notif_checkpoint', invite: 'notif_invite', contest_finished: 'notif_finished', comment: 'notif_comment' }[n.type];
  return key && name ? t(key, { name }) : msg;
}

let notifTimer = null;
async function pollNotifications() {
  clearTimeout(notifTimer);
  if (!state.user) return;
  try {
    const { notifications, unread } = await api('/notifications');
    const count = document.getElementById('bell-count');
    count.hidden = unread === 0;
    count.textContent = unread;
    const menu = document.getElementById('bell-menu');
    menu.innerHTML = notifications.length
      ? `<button class="btn small secondary" id="mark-read" style="margin:4px">${t('mark_all_read')}</button>` +
        notifications.map((n) => {
          const href = notifHref(n);
          const label = esc(notifText(n));
          return `<div class="notif ${n.read ? '' : 'unread'}">
            ${href ? `<a href="${href}" class="notif-link">${label}</a>` : label}
            <time>${fmtDate(n.created_at)}</time>
          </div>`;
        }).join('')
      : `<div class="notif">${t('no_notifications')}</div>`;
    // Following a notification closes the bell menu.
    menu.querySelectorAll('.notif-link').forEach((a) => a.addEventListener('click', () => { menu.hidden = true; }));
    const markBtn = document.getElementById('mark-read');
    if (markBtn) markBtn.onclick = async () => { await api('/notifications/read', { method: 'POST', body: {} }); pollNotifications(); };
  } catch { /* not fatal */ }
  notifTimer = setTimeout(pollNotifications, 30000);
}

document.getElementById('bell').addEventListener('click', async () => {
  const menu = document.getElementById('bell-menu');
  const bell = document.getElementById('bell');
  const opening = menu.hidden;
  menu.hidden = !menu.hidden;
  bell.setAttribute('aria-expanded', String(!menu.hidden));
  // Opening the bell counts as "seen": clear the unread badge now and mark them
  // read on the server, so it stays clear until a new notification arrives.
  if (opening) {
    const count = document.getElementById('bell-count');
    if (count && !count.hidden) {
      count.hidden = true;
      try { await api('/notifications/read', { method: 'POST', body: {} }); } catch { /* not fatal */ }
      pollNotifications();
    }
  }
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.bell-wrap')) document.getElementById('bell-menu').hidden = true;
});

document.getElementById('lang-toggle').addEventListener('click', () => {
  setLang(LANG === 'en' ? 'he' : 'en');
  renderChrome();
  route();
});

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('theme', theme);
  const btn = document.getElementById('theme-toggle');
  if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
}
document.getElementById('theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
});
// Sync the toggle icon with the theme set by the no-flash head script.
applyTheme(document.documentElement.getAttribute('data-theme') || 'light');

// ---------- router ----------

const main = document.getElementById('main');

function closeSse() {
  if (state.sse) { state.sse.close(); state.sse = null; }
}

// The Live-results tab polls for newly-started races; stop it on navigation.
let livePollTimer = null;
let liveClockTimer = null;
function stopLivePoll() {
  if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
  if (liveClockTimer) { clearInterval(liveClockTimer); liveClockTimer = null; }
}

// Highlight the top-nav link for the current page (Home / Finished races /
// League / Start lists / Admin), like the standings tabs.
function setActiveNav(page) {
  // A race opened from a list keeps that page lit; a live one, its own (viewPublicResults).
  markNav({ '': 'home', live: 'live', finished: 'finished', results: 'finished', leagues: 'leagues', league: 'leagues', myleagues: 'leagues', me: 'me', contact: 'contact', startlists: 'startlists', checkpoints: 'checkpoints', admin: 'admin' }[page || '']);
}
function markNav(key) {
  document.querySelectorAll('.topnav a, .tabbar a').forEach((a) => {
    const on = !!key && a.getAttribute('href') === (key === 'home' ? '#/' : `#/${key}`);
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
}

// "/me/3/155" → page, argument, sub-page. What follows a "?" is no part of the
// first two: "/me?new" is the "me" page (it used to open the home page). The
// sub-page keeps its own, which a race's results read (full?dist=…).
const routeParts = (hash) => (hash.match(/^\/([^/?]*)\/?([^/?]*)\/?([^/]*)/) || []).slice(1);

// A page with nothing to show says why, and leads somewhere that has something.
function emptyPage({ icon = '🔍', title = '', text = '', href = '#/', label = t('nf_home') }) {
  return `<div class="rp nf"><span aria-hidden="true">${icon}</span>${title ? `<h1>${title}</h1>` : ''}${text ? `<p>${text}</p>` : ''}<a class="btn" href="${href}">${label}</a></div>`;
}
const racePrivate = () => emptyPage({ icon: '🔒', text: t('private_page').replace('🔒 ', ''), href: '#/finished', label: t('nf_races') });
const raceNotFound = () => emptyPage({ title: t('nf_race'), text: t('nf_race_why'), href: '#/finished', label: t('nf_races') });

// A link to another page opens it at its top (not where the last page was
// left). Going back is not a link, and keeps the place.
let linkFollowed = false;
let shownPage = '';
document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('a[href^="#/"]')) linkFollowed = true; });

async function route() {
  closeSse();
  stopLivePoll();
  if (typeof videoTeardown === 'function') videoTeardown(); // eslint-disable-line no-undef
  const hash = location.hash.slice(1) || '/';
  const [page, arg, sub] = routeParts(hash);
  const toTop = linkFollowed && shownPage !== `${page}/${arg}`;
  linkFollowed = false;
  shownPage = `${page}/${arg}`;
  setActiveNav(page);
  trackHit();
  // Await the view so a rejected data fetch renders a visible error card
  // instead of an unhandled rejection that leaves the page blank.
  try {
    if (page === 'login') await viewLogin();
    else if (page === 'live') await viewLiveRaces();
    else if (page === 'finished') await viewFinishedRaces();
    else if (page === 'startlists') await viewStartLists();
    else if (page === 'checkpoints') await viewMyCheckpoints();
    else if (page === 'results') await viewPublicResults(Number(arg), sub || 'winners');
    else if (page === 'leagues') await viewLeagues();
    else if (page === 'me') await viewMe(); // eslint-disable-line no-undef
    else if (page === 'myleagues') await viewMyLeagues();
    else if (page === 'contact') await viewContact();
    else if (page === 'league') await viewLeague(Number(arg), sub || 'teams');
    else if (page === 'contest') await viewContest(Number(arg), sub || '');
    else if (page === 'video') await viewVideo(Number(arg)); // eslint-disable-line no-undef
    else if (page === 'profile') await viewProfile(Number(arg));
    else if (page === 'admin') await viewAdmin(arg || 'leagues');
    else await viewHome();
  } catch (err) {
    if ((location.hash.slice(1) || '/') !== hash) return; // another page is on its way
    const race = ['contest', 'results', 'video'].includes(page);
    main.innerHTML = race && err.status === 404 ? raceNotFound()
      : race && err.status === 403 ? racePrivate()
      : emptyPage({ icon: '⚠️', title: t('error_generic'), text: esc(err.message) });
  }
  if (toTop && (location.hash.slice(1) || '/') === hash) window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

// ---------- the site as a phone app (PWA, phase 1a) ----------
// sw.js keeps the site's files and the pages last seen, for use with no
// signal. Relative to the site's own prefix, so staging is a separate app.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${BASE}/sw.js`, { scope: `${BASE}/` }).catch(() => { /* not on http, or blocked */ });
  });
  // The worker saves only what passes through it, and on the app's first
  // open it is not in charge yet. An iPhone's home-screen app also starts
  // with storage of its own, empty of anything seen in Safari. So once the
  // worker is in charge, fetch the pages a runner is most likely to open at a
  // finish line with no signal, and they are saved without being visited.
  navigator.serviceWorker.addEventListener('controllerchange', () => warmOffline());
  navigator.serviceWorker.ready.then(() => { if (navigator.serviceWorker.controller) warmOffline(); }).catch(() => {});
}
const WARM_KEY = 'vg_offline_warmed';
async function warmOffline() {
  if (!navigator.onLine || !navigator.serviceWorker || !navigator.serviceWorker.controller) return;
  try {
    if (Date.now() - Number(localStorage.getItem(WARM_KEY) || 0) < 10 * 60e3) return; // at most every 10 minutes
    localStorage.setItem(WARM_KEY, String(Date.now()));
  } catch { /* no storage: warm every time, still cheap */ }
  const get = (p) => fetch(`${BASE}/api${p}`, { headers: state.token ? { Authorization: `Bearer ${state.token}` } : {} })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const [finished, leagues] = await Promise.all([get('/contests?status=finished'), get('/leagues'), get('/contests/live')]);
  const paths = [];
  // The latest finished races: their page and results.
  const when = (c) => Date.parse(c.results_at || c.finished_at || c.start_at) || 0;
  for (const c of ((finished && finished.contests) || []).slice().sort((a, b) => when(b) - when(a)).slice(0, 6)) {
    paths.push(`/contests/${c.id}`, `/contests/${c.id}/race-results`);
  }
  for (const l of ((leagues && leagues.leagues) || [])) paths.push(`/leagues/${l.id}/standings`);
  // The numbers this device follows ("My number").
  const mine = typeof myBibs === 'function' ? myBibs() : []; // eslint-disable-line no-undef
  for (const m of mine) paths.push(`/leagues/${m.league_id}/riders/${encodeURIComponent(m.bib)}`);
  for (let i = 0; i < paths.length; i += 3) await Promise.all(paths.slice(i, i + 3).map(get)); // three at a time
}

// "No connection · saved at 09:14" while pages come from the saved copies;
// gone as soon as a fresh answer arrives, and the page reloads its data when
// the connection comes back.
function offlineNote(savedAt) {
  const bar = document.getElementById('offline-bar');
  if (!bar) return;
  if (!savedAt) { bar.hidden = true; return; }
  const d = new Date(savedAt);
  const time = Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(LANG === 'he' ? 'he-IL' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
  const day = Number.isNaN(d.getTime()) || d.toDateString() === new Date().toDateString() ? '' : d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-GB', { day: 'numeric', month: 'numeric' }) + ' ';
  bar.textContent = `📡 ${t('offline_saved_at', { time: day + time })}`;
  bar.hidden = false;
}
window.addEventListener('online', () => {
  const bar = document.getElementById('offline-bar');
  if (bar && !bar.hidden) { bar.hidden = true; route(); }
});

// "There is a new version": a page opened before the last deploy keeps running
// the old one until it is reloaded, and a phone app on the home screen is never
// closed. Any answer from the server tells (server/site-version.js); coming
// back to the page asks. Nothing reloads by itself: someone may be typing.
let updateSkipped = '';
function updateNote(headers) {
  const bar = document.getElementById('update-bar');
  const meta = document.querySelector('meta[name=vgs-version]');
  const now = headers.get('X-VGS-Version');
  if (!bar || !meta || !now || headers.get('X-VGS-Saved-At')) return; // a saved answer tells of the past
  const old = now !== meta.content && now !== updateSkipped;
  if (old && bar.hidden) {
    bar.innerHTML = `<span>✨ ${t('update_ready')}</span><button class="btn small" data-update>${t('update_now')}</button><button class="ib-x" data-skip aria-label="${t('close')}">✕</button>`;
    bar.onclick = (e) => {
      if (e.target.closest('[data-update]')) location.reload();
      else if (e.target.closest('[data-skip]')) { updateSkipped = now; bar.hidden = true; }
    };
  }
  bar.hidden = !old;
}
let updateAskedAt = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || Date.now() - updateAskedAt < 60_000) return;
  updateAskedAt = Date.now();
  fetch(`${BASE}/api/health`, { cache: 'no-store' }).then((r) => updateNote(r.headers)).catch(() => { /* no signal: next time */ });
});

// "Install VeloGrip": Android/Chrome hands us its own install prompt; an
// iPhone has none, so it gets the two steps (Share -> Add to Home Screen).
// Not shown once installed, and a dismissal is remembered for a month.
const INSTALL_SNOOZE = 'vg_install_snoozed';
let installPrompt = null;
const isStandalone = () => (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function installSnoozed() {
  try { return Date.now() - Number(localStorage.getItem(INSTALL_SNOOZE) || 0) < 30 * 864e5; } catch { return false; }
}
function showInstallBar() {
  const bar = document.getElementById('install-bar');
  if (!bar || isStandalone() || installSnoozed() || (!installPrompt && !isIos())) return;
  bar.innerHTML = `<span class="ib-icon" aria-hidden="true">VG</span>
    <span class="ib-text"><strong>${t('install_title')}</strong><small>${t('install_why')}</small></span>
    <button class="btn small" id="ib-go">${t('install_go')}</button>
    <button class="ib-x" id="ib-x" aria-label="${t('close')}">✕</button>`;
  bar.hidden = false;
  bar.querySelector('#ib-x').onclick = () => {
    try { localStorage.setItem(INSTALL_SNOOZE, String(Date.now())); } catch { /* fine */ }
    bar.hidden = true;
  };
  bar.querySelector('#ib-go').onclick = async () => {
    if (installPrompt) {
      installPrompt.prompt();
      try { await installPrompt.userChoice; } catch { /* dismissed */ }
      installPrompt = null;
      bar.hidden = true;
      return;
    }
    openIosInstallSteps();
  };
}
// iPhone: how to add the site to the home screen (Safari has no install button).
function openIosInstallSteps() {
  openModal(t('install_title'), `<ol class="ib-steps">
      <li>${t('install_ios_1')} <span class="ib-share" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg></span></li>
      <li>${t('install_ios_2')}</li>
      <li>${t('install_ios_3')}</li>
    </ol><p class="muted">${t('install_ios_note')}</p>`);
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  showInstallBar();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  const bar = document.getElementById('install-bar');
  if (bar) bar.hidden = true;
});
setTimeout(showInstallBar, 1500); // the iPhone case: no event to wait for

// ---------- home ----------

async function viewHome() {
  main.innerHTML = `
    <div class="hero hero-alive">
      <div class="brand-row">
        <img class="hero-logo" src="${BASE}/velogrip-logo.png" alt="VeloGrip" width="739" height="553">
        <h1>${t('hero_title')}</h1>
      </div>
      <p>${t('hero_sub')}</p>
      <div class="hero-stats" id="hero-stats" hidden></div>
    </div>
    <div id="next-race"></div>
    <form class="rp-search" id="search-form" role="search">
      <input type="search" id="q" placeholder="🔍 ${t('search_placeholder')}" aria-label="${t('search_placeholder')}" autocomplete="off">
    </form>
    <div id="finished-home"></div>`;

  // Searches as it is typed; Enter only closes a phone's keyboard.
  let typed = null;
  document.getElementById('search-form').onsubmit = (e) => { e.preventDefault(); document.getElementById('q').blur(); };
  document.getElementById('q').oninput = () => { clearTimeout(typed); typed = setTimeout(loadRecentFinished, 250); };
  loadRecentFinished();
  loadHomeSummary();
}

const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// A number that counts up to its value as it appears.
function countUp(el, to) {
  if (!el) return;
  if (reduceMotion() || !to) { el.textContent = String(to); return; }
  const t0 = performance.now(), ms = 800;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / ms);
    el.textContent = String(Math.round(to * (1 - Math.pow(1 - k, 3))));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// The season in three numbers under the title, and the next race with a
// countdown. Quietly absent when there is nothing to show.
let nextRaceTimer = null;
async function loadHomeSummary() {
  let d;
  try { d = await api('/home-summary'); } catch { return; }
  const stats = document.getElementById('hero-stats');
  if (stats && d.stats && d.stats.races) {
    const items = [['races', 'home_stat_races'], ['finished', 'home_stat_finished'], ['riders', 'home_stat_riders'], ['leagues', 'home_stat_leagues']].filter(([k]) => d.stats[k]);
    // Each number split by sport, small, when there are both.
    const bs = d.stats.by_sport;
    const split = (k) => (bs && bs.run[k] && bs.ride[k]
      ? `<small class="hs-split"><span title="${t('home_run')}">🏃 ${bs.run[k]}</span><span title="${t('home_ride')}">🚴 ${bs.ride[k]}</span></small>` : '');
    stats.innerHTML = items.map(([k, key]) => `<div><b data-to="${d.stats[k]}">0</b><span>${t(key)}</span>${split(k)}</div>`).join('');
    stats.hidden = false;
    stats.querySelectorAll('b[data-to]').forEach((b) => countUp(b, Number(b.dataset.to)));
  }
  const box = document.getElementById('next-race');
  const n = d.next;
  if (!box || !n) return;
  const at = toInstant(n.start_at);
  const meta = [fmtRaceDate(n.start_at), shortPlace(n.location), (n.distances || []).join(' / ')].filter(Boolean).map((x) => `<bdi>${esc(x)}</bdi>`).join(' · ');
  box.innerHTML = `<a class="next-race" href="#/contest/${n.id}/startlist">
      <span class="nr-label"><i></i> ${t('home_next_race')}</span>
      <h3>${esc(n.title)}${n.league_names ? ` <small>· ${esc(n.league_names)}</small>` : ''}</h3>
      <span class="muted">${meta}${n.entrants ? ` · <bdi>${competitorsLabel(n.sport, n.entrants)}</bdi>` : ''}</span>
      <div class="nr-cd" id="nr-cd"></div>
    </a>`;
  startCountdown('nr-cd', at);
}

// Days, hours and minutes to a start; only days when it has no hour yet.
function startCountdown(id, at) {
  const dateOnly = at.getHours() === 0 && at.getMinutes() === 0;
  const tick = () => {
    const cd = document.getElementById(id);
    if (!cd) { clearInterval(nextRaceTimer); nextRaceTimer = null; return; }
    const ms = at.getTime() - Date.now();
    const day = 864e5;
    if (dateOnly) {
      const days = Math.max(0, Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / day));
      cd.innerHTML = `<div><b>${days}</b><span>${t('home_cd_days')}</span></div>`;
      return;
    }
    const left = Math.max(0, ms);
    const parts = [[Math.floor(left / day), 'home_cd_days'], [Math.floor((left % day) / 36e5), 'home_cd_hours'], [Math.floor((left % 36e5) / 6e4), 'home_cd_minutes']];
    cd.innerHTML = parts.map(([v, key]) => `<div><b>${v}</b><span>${t(key)}</span></div>`).join('');
  };
  clearInterval(nextRaceTimer);
  tick();
  nextRaceTimer = setInterval(tick, 30_000);
}

// The most recently finished races (last 3, or all matches when searching), on
// the same cards as the results page.
async function loadRecentFinished() {
  const box = document.getElementById('finished-home');
  if (!box) return;
  const field = () => (document.getElementById('q')?.value || '').trim();
  const q = field();
  try {
    const params = new URLSearchParams({ status: 'finished' });
    if (q) params.set('q', q);
    const { contests } = await api(`/contests?${params}`);
    if (!box.isConnected || field() !== q) return; // left, or typed on: a later answer is on its way
    // By the day the race was really run (raceDay), newest first.
    const sorted = contests.slice().sort(byRaceDayDesc);
    const list = q ? sorted : sorted.slice(0, 3);
    box.innerHTML = list.length
      ? `<div class="rp"><h2 class="rp-sec"><span>🏁 ${t('recently_finished')}</span> <a href="#/finished">${t('rp_full_link')} ${arrow()}</a></h2>
         <div class="fin-grid">${list.map(finishedCard).join('')}</div></div>`
      : `<p class="muted">${t(q ? 'rp_no_match' : 'no_finished_races')}</p>`;
    wireFinishedCards(box);
  } catch { /* not fatal */ }
}

// ---------- finished races (public results directory) ----------

let finishedFilter = ''; // '' | run | ride | a league's name
async function viewFinishedRaces() {
  const { contests } = await api('/contests?status=finished');
  const races = (contests || []).filter((c) => c.kind === 'race').sort(byRaceDayDesc);
  if (!races.length) {
    main.innerHTML = `<h1 class="fin-h">${t('results_word')}</h1><p class="muted">${t('no_finished_races')}</p>`;
    return;
  }
  const kind = (c) => (isTimeOnlySport(c.sport) ? 'run' : 'ride');
  const leagueOf = (c) => String(c.league_names || '').trim();
  const kinds = new Set(races.map(kind));
  const leagues = [...new Set(races.map(leagueOf).filter(Boolean))].sort();
  const options = [['', t('fin_all')], ...(kinds.size > 1 ? [['run', `🏃 ${t('home_run')}`], ['ride', `🚵 ${t('home_ride')}`]] : []), ...leagues.map((l) => [`l:${l}`, `🏆 ${l}`])];
  if (!options.some(([k]) => k === finishedFilter)) finishedFilter = '';
  const podiums = new Map(); // a card's winners, asked for once however often it is shown
  const draw = () => {
    const shown = races.filter((c) => !finishedFilter || kind(c) === finishedFilter || `l:${leagueOf(c)}` === finishedFilter);
    // By the month the race was really run, newest first.
    const months = new Map();
    for (const c of shown) {
      const d = new Date(raceDay(c));
      const m = d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { month: 'long', year: 'numeric' });
      if (!months.has(m)) months.set(m, []);
      months.get(m).push(c);
    }
    main.innerHTML = `<div class="rp fin">
      <h1 class="fin-h">${t('results_word')} <small>${t('fin_count', { n: shown.length })}</small></h1>
      ${options.length > 2 ? `<div class="rp-chips">${options.map(([k, label]) => `<button data-f="${esc(k)}"${k === finishedFilter ? ' class="on" aria-pressed="true"' : ''}>${esc(label)}</button>`).join('')}</div>` : ''}
      ${[...months].map(([m, list]) => `<h2 class="fin-m">${esc(m)}</h2><div class="fin-grid">${list.map(finishedCard).join('')}</div>`).join('')}</div>`;
    main.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => { finishedFilter = b.dataset.f; draw(); }));
    wireFinishedCards(main, podiums);
  };
  draw();
}

// The cards' league links, and each card's winners as it nears the screen: a
// season is many races. `podiums` keeps what was asked for between redraws.
function wireFinishedCards(root, podiums = new Map()) {
  // The 🏆 league sits inside the card's link, so its click is taken here.
  root.querySelectorAll('.league-link').forEach((el) => {
    const open = (e) => { e.preventDefault(); e.stopPropagation(); location.hash = `#/league/${el.dataset.league}`; };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
  });
  const load = async (el) => {
    const id = el.dataset.pod;
    if (!podiums.has(id)) podiums.set(id, api(`/contests/${id}/podium`).catch(() => null));
    const p = await podiums.get(id);
    if (p && el.isConnected) el.innerHTML = finishedWinners(p);
  };
  const pods = root.querySelectorAll('[data-pod]');
  if (typeof IntersectionObserver !== 'function') { pods.forEach(load); return; }
  const seen = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (e.isIntersecting) { seen.unobserve(e.target); load(e.target); }
  }), { rootMargin: '500px' });
  pods.forEach((el) => seen.observe(el));
}

// The first three, with the rest of a cycling podium (4th and 5th) in one small
// line under them; or, in a race over several distances, the winner of each.
function finishedWinners(p) {
  const row = (label, r) => `<span class="cw-r"><span>${label} ${esc(r.participant)}</span><bdi>${esc(r.elapsed)}</bdi></span>`;
  const top = p.top || [];
  return (p.winners || []).length > 1
    ? p.winners.map((r) => row(`<b class="fc-d">${esc(r.distance)}</b> 🥇`, r)).join('')
    : top.slice(0, 3).map((r, i) => row(MEDALS[i + 1], r)).join('')
      + (top.length > 3 ? `<span class="cw-r fc-more">${top.slice(3).map((r, i) => `<span>${placeMedal(i + 4)} <bdi>${esc(r.participant)}</bdi> <b><bdi>${esc(r.elapsed)}</bdi></b></span>`).join('')}</span>` : '');
}

// "📄 תוצאות חיצוניות": a race whose results came from someone else's timing
// (the server's external_results, see server/external-results.js).
function externalPill(c) {
  return c && c.external_results ? ` <span class="pill external-pill" title="${t('external_note')}">📄 ${t('external_results')}</span>` : '';
}

// A race timed here shows when it really ran: "⏱️ זינוק 07:10:40 · סיום
// 08:31:47" (the first gun, the last finisher; server/race-span.js), and its
// date without the scheduled hour that line replaces.
const clockOf = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(LANG === 'he' ? 'he-IL' : 'en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
};
const hasRealTimes = (c) => !!(c && c.first_gun_at && !c.external_results);
function raceDateOnCard(c) {
  if (!hasRealTimes(c)) return fmtRaceDate(c.start_at);
  const d = new Date(c.start_at);
  return Number.isNaN(d.getTime()) ? fmtRaceDate(c.start_at) : d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { dateStyle: 'medium' });
}
function raceTimesLine(c) {
  if (!hasRealTimes(c)) return '';
  return `<span class="race-times">⏱️ ${t('real_start')} <b><bdi>${clockOf(c.first_gun_at)}</bdi></b>${c.last_finish_at
    ? ` · ${t('real_finish')} <b><bdi>${clockOf(c.last_finish_at)}</bdi></b>` : ''}</span>`;
}
function spanDuration(ms) {
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}

// The day a race was really run: its first gun when it was timed here (a race
// set up for August and run in October sorts in October), else its date (an
// imported race has no gun). Not when it was marked finished: results
// imported weeks later put an old race above newer ones.
const raceDay = (c) => Date.parse(c.first_gun_at || c.start_at) || 0;
const byRaceDayDesc = (a, b) => raceDay(b) - raceDay(a);

function finishedCard(c) {
  const league = String(c.league_names || '').trim();
  const d = new Date(raceDay(c));
  const run = isTimeOnlySport(c.sport);
  return `<a class="fc ${run ? 'is-run' : 'is-ride'}" href="#/results/${c.id}">
      <span class="fc-top">
        <span class="hr-date"><b>${d.getDate()}</b><span>${esc(d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { month: 'short' }))}</span></span>
        <span class="fc-t"><strong>${esc(c.title)}</strong>
          <small>${run ? '🏃' : '🚵'} ${esc(sportLabel(c.sport))}${c.location ? ` · 📍 ${esc(shortPlace(c.location))}` : ''}</small>
          ${league ? (c.league_id
    ? `<small class="league-link" data-league="${c.league_id}" role="link" tabindex="0" title="${t('open_league')}">🏆 ${esc(league)}</small>`
    : `<small>🏆 ${esc(league)}</small>`) : ''}${externalPill(c)}</span>
      </span>
      ${hasRealTimes(c) ? `<span class="fc-when">${raceTimesLine(c)}</span>` : ''}
      <span class="fc-pod" data-pod="${c.id}"></span>
    </a>`;
}

// ---------- live results (active races, auto-refreshing) ----------

const liveView = { dist: {}, key: '', shown: {} }; // the distance looked at in each race
async function viewLiveRaces() {
  Object.assign(liveView, { key: null, shown: {} });
  main.innerHTML = '<div class="rp" id="live-list"></div>';
  document.getElementById('live-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-live-dist]');
    if (!b) return;
    liveView.dist[b.dataset.race] = b.dataset.liveDist;
    loadLiveRaces();
  });
  await loadLiveRaces();
  // Poll so a race that goes live (or finishes) shows up without a reload.
  livePollTimer = setInterval(loadLiveRaces, 15000);
  // The race clocks tick on their own, between polls.
  startRaceClocks();
}

// Offset between this device's clock and the server's, from the live feed. A
// viewer whose phone is minutes off would otherwise see a race clock minutes
// wrong, and the gun time is stamped in server time.
let serverSkewMs = 0;

// Server-time gun of the FIRST wave to start: with a stagger, that is when the
// race itself got under way, which is what the card's clock counts from.
function liveGunMs(c) {
  if (!c.first_wave_start) return null;
  const ms = Date.parse(c.first_wave_start);
  return Number.isNaN(ms) ? null : ms + (c.first_gun_offset_ms || 0);
}

// h:mm:ss / mm:ss — a race clock, so whole seconds (tenths would only flicker).
function fmtRaceClock(ms) {
  const totalS = Math.max(0, Math.floor(ms / 1000));
  const s = totalS % 60, m = Math.floor(totalS / 60) % 60, h = Math.floor(totalS / 3600);
  const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function tickLiveClocks() {
  const now = Date.now() + serverSkewMs;
  for (const el of document.querySelectorAll('.live-clock[data-gun]')) {
    el.textContent = fmtRaceClock(now - Number(el.dataset.gun));
  }
}

// Keep every race clock on the page ticking. route() stops the timer on the way
// out of a view, so each view that renders a clock asks for it again.
function startRaceClocks() {
  if (!liveClockTimer) liveClockTimer = setInterval(tickLiveClocks, 1000);
}

// Earliest wave gun across a result set — when the race itself got under way,
// which is what a race clock on the results page counts from. Null before any
// wave has started.
function firstGunOfResults(results) {
  let best = null;
  for (const r of results || []) {
    if (!r.wave_started_at) continue;
    const ms = Date.parse(r.wave_started_at);
    if (Number.isNaN(ms)) continue;
    const gun = ms + (r.wave_gun_offset_ms || 0);
    if (!best || gun < best.ms) best = { ms: gun, iso: r.wave_started_at };
  }
  return best;
}

// One chip per wave: its name, its own gun time, and its own clock. With a
// stagger the race clock is only right for the first wave, so every wave that
// has started gets the elapsed time its own racers are being scored on; a wave
// still waiting says so rather than showing a clock it has no right to.
function waveChips(waves) {
  const named = (waves || []).filter((w) => String(w.name || '').trim());
  if (!named.length) return ''; // a single unnamed mass start: the note says it all
  return `
        <div class="wave-chips">${named.map((w) => {
    const ms = w.started_at ? Date.parse(w.started_at) : NaN;
    // The wave name alone doesn't say whether it is the 10k or the 5k.
    const dist = w.distance && w.distance !== w.name ? ` <span class="wave-chip-dist">${esc(w.distance)}</span>` : '';
    if (Number.isNaN(ms)) {
      return `<span class="wave-chip pending"><b>${esc(w.name)}</b>${dist} ${t('not_started')}</span>`;
    }
    const gun = ms + (w.gun_offset_ms || 0);
    // Who has won this wave so far, and in what time. The race clock says how
    // long the wave has been running; this says what the wave has produced.
    // The NAME is what gets truncated when the chip runs out of room — the bib
    // and the time never do. A long name was pushing the finish time under the
    // ellipsis, which hid the one number the chip exists to show.
    const leader = w.leader
      ? `<span class="wave-chip-leader">🥇 ${w.leader.bib ? `#${esc(w.leader.bib)}` : ''}
           <span class="wave-chip-name">${esc(w.leader.participant || '')}</span>
           · <b>${esc(w.leader.elapsed)}</b></span>`
      : '';
    return `<span class="wave-chip"><span class="wave-chip-top"><b>${esc(w.name)}</b>${dist} ${fmtTimeOfDay(w.started_at)} ·
              <span class="live-clock wave-clock" data-gun="${gun}">${fmtRaceClock(Date.now() + serverSkewMs - gun)}</span></span>${leader}</span>`;
  }).join('')}</div>`;
}

// The race's waves, as the result rows see them: one entry per wave name, in
// gun order with the un-started ones last.
function wavesOfResults(results) {
  const byName = new Map();
  for (const r of results || []) {
    const name = String(r.wave || '').trim();
    if (!name) continue;
    if (!byName.has(name)) {
      byName.set(name, {
        name, started_at: r.wave_started_at, gun_offset_ms: r.wave_gun_offset_ms || 0, dists: new Set(),
      });
    }
    // Rows arrive ranked, so the first finisher of a wave is its winner.
    const w = byName.get(name);
    if (String(r.distance || '').trim()) w.dists.add(String(r.distance).trim());
    if (!w.leader && r.status === 'finished') {
      w.leader = { bib: r.bib, participant: r.participant, elapsed: r.elapsed };
    }
  }
  // Same summary rule as the server's live feed: two distances read fine, more
  // would crowd the clock out of the chip.
  for (const w of byName.values()) {
    const ds = [...w.dists];
    delete w.dists;
    if (ds.length) w.distance = ds.length <= 2 ? ds.join(' · ') : `${ds[0]} · ${ds[1]} …`;
  }
  return [...byName.values()].sort((a, b) => {
    if (!a.started_at || !b.started_at) return (a.started_at ? 0 : 1) - (b.started_at ? 0 : 1);
    return Date.parse(a.started_at) - Date.parse(b.started_at);
  });
}

// Markup for a running race clock counting up from `gunMs` (server time), with
// a chip per wave under it.
function raceClockBox(gunMs, startedAtIso, waves) {
  const chips = waveChips(waves);
  // Rendered with a value already in place, so the clock never shows blank in
  // the second before the first tick.
  return `
      <div class="live-clock-box">
        <span class="live-clock" data-gun="${gunMs}">${fmtRaceClock(Date.now() + serverSkewMs - gunMs)}</span>
        <span class="live-clock-note">${t('live_clock_label')}${chips ? '' : ` · ${t('live_gun_at', { t: fmtTimeOfDay(startedAtIso) })}`}</span>
        ${chips}
      </div>`;
}

async function loadLiveRaces() {
  const box = document.getElementById('live-list');
  if (!box) { stopLivePoll(); return; }
  try {
    // The server decides what "live" means (started + recently active, not
    // finished) — see GET /contests/live.
    const { contests, now } = await api('/contests/live');
    const races = contests || [];
    const serverNow = now ? Date.parse(now) : NaN;
    if (!Number.isNaN(serverNow)) serverSkewMs = serverNow - Date.now();
    setLiveDot(races.length > 0);
    races.sort((a, b) => new Date(b.start_at) - new Date(a.start_at));
    const data = await Promise.all(races.map((c) => api(`/contests/${c.id}/race-results`).catch(() => null)));
    if (!box.isConnected) return;
    // The page is laid out again only when a race or a gun joins or leaves;
    // between those, just the numbers that moved are written.
    const key = JSON.stringify(races.map((c) => [c.id, c.title, (c.waves || []).map((w) => w.started_at)]));
    if (key !== liveView.key) {
      liveView.key = key;
      liveView.shown = {};
      box.innerHTML = races.length ? races.map((c) => liveRace(c)).join('') : `
        <div class="live-none"><h1 class="fin-h">${t('nav_live')}</h1><p class="muted">${t('no_live_races')}</p></div><div id="next-race"></div>`;
      if (!races.length) loadHomeSummary();
      liveStream(races);
    }
    races.forEach((c, i) => data[i] && liveNumbers({ ...c, started: true }, data[i].results, races.length > 1 ? 5 : 10));
  } catch { /* transient: keep the last render */ }
}

// Reads reach the page as they happen, for the first race; the poll covers the
// rest. A pack crossing together is one refresh, not twenty.
function liveStream(races) {
  closeSse();
  if (!races.length) return;
  let waiting = null;
  const soon = () => { waiting = waiting || setTimeout(() => { waiting = null; if (document.getElementById('live-list')) loadLiveRaces(); }, 700); };
  state.sse = new EventSource(`${BASE}/api/contests/${races[0].id}/stream`);
  for (const ev of ['tag_reads', 'wave_start', 'race_ended']) state.sse.addEventListener(ev, soon);
}

function liveRace(c) {
  const gun = liveGunMs(c);
  const league = String(c.league_names || '').trim();
  return `<section class="live-race">
      ${raceHero(c, {
    live: true,
    note: league ? `🏆 ${esc(league)}` : '',
    facts: `${gun === null ? '' : raceClockBox(gun, c.first_wave_start, (c.waves || []).map((w) => ({ ...w, leader: null })))}<div class="rp-stats" id="lv-stats-${c.id}"></div>`,
  })}
      <div class="live-body"><div id="lv-dists-${c.id}"></div><div id="lv-list-${c.id}"></div></div>
    </section>`;
}

function liveNumbers(c, results, limit) {
  const put = (what, html) => {
    const id = `lv-${what}-${c.id}`, el = document.getElementById(id);
    if (el && liveView.shown[id] !== html) { el.innerHTML = html; liveView.shown[id] = html; }
  };
  raceRanksOnTime = isTimeOnlySport(c.sport);
  put('stats', heroStats(c, results, true));
  const byDist = groupByDistance(results.filter((r) => !r.league_no_show));
  const dists = [...byDist.keys()].sort();
  // The first distance with somebody through the line, until one is chosen.
  let dist = liveView.dist[c.id];
  if (!dists.includes(dist)) dist = dists.find((d) => byDist.get(d).some((r) => r.status === 'finished')) ?? dists[0] ?? '';
  const done = (d) => byDist.get(d).filter((r) => r.status === 'finished' && !stillRiding(c, r)).length;
  put('dists', dists.length < 2 ? '' : `<div class="rp-dists">${dists.map((d) => `<button data-race="${c.id}" data-live-dist="${esc(d)}"${d === dist ? ' class="on" aria-pressed="true"' : ''}>${esc(d || t('overall'))}
      <small>${t('rp_finishers', { n: done(d) })}</small></button>`).join('')}</div>`);
  put('list', `<h2 class="rp-sec">${t('lv_leaders')}${dist ? ` · ${esc(dist)}` : ''} <small>${t('lv_updates')}</small></h2>
    ${liveLeaders(c, byDist.get(dist) || [], limit)}
    <p class="live-all"><a href="#/results/${c.id}/full?dist=${encodeURIComponent(dist)}">${t('rp_full_link')} ${arrow()}</a></p>`);
}

// Who leads a race under way: the most laps first, then the earliest over the
// line. The gap is to the leader at the end of the same lap, so it means the
// same thing to a rider a lap behind; the bar is how much of the race is done.
function liveLeaders(c, rows, limit) {
  const list = rows.filter((r) => r.status === 'finished').sort(byRank);
  if (!list.length) return `<p class="muted rp-note">${t('lv_none')}</p>`;
  const lead = list[0], places = sharedPlaces(list);
  const target = lapTargetOf(c, lead.distance);
  return `<ol class="rr-list lv">${list.slice(0, limit).map((r, i) => {
    const n = (r.lap_ms || []).length;
    const gap = n && (lead.lap_ms || []).length >= n ? r.lap_ms[n - 1] - lead.lap_ms[n - 1] : r.elapsed_ms - lead.elapsed_ms;
    const riding = stillRiding(c, r);
    const state = riding ? t('lv_lap_of', { n: r.laps + 1, m: target })
      : r.laps_down ? `<span class="warn">🏁 ${r.laps_down > 1 ? t('rp_fewer_n', { n: r.laps_down }) : t('rp_fewer_1')}</span>` : `🏁 ${t('status_finished_r')}`;
    return `<li class="rr ${places[i] <= 3 ? `p${places[i]}` : ''}">
        <span class="rr-rk">${places[i]}</span>
        <div class="rr-who"><b>${esc(r.participant)}</b>${r.bib ? ` <span class="rr-bib"><bdi>#${esc(r.bib)}</bdi></span>` : ''}${r.team ? `<small>${esc(r.team)}</small>` : ''}</div>
        <div class="lv-bar" aria-hidden="true">${target > 1 && target <= 12 ? Array.from({ length: target }, (_, k) => `<i${k < r.laps ? ' class="x"' : ''}></i>`).join('') : ''}</div>
        <div class="rr-time"><b><bdi dir="ltr">${i === 0 || gap <= 0 ? esc(r.elapsed) : `+${fmtElapsedMs(gap)}`}</bdi></b></div>
        <div class="rr-gap">${state}</div></li>`;
  }).join('')}</ol>`;
}

// Light the ● on the nav tab whenever a race is live, from any page.
function setLiveDot(on) {
  document.querySelectorAll('#nav-live .live-dot, .tabbar .live-dot').forEach((dot) => { dot.hidden = !on; });
}
async function refreshLiveDot() {
  try {
    const { contests, now } = await api('/contests/live');
    const serverNow = now ? Date.parse(now) : NaN;
    if (!Number.isNaN(serverNow)) serverSkewMs = serverNow - Date.now();
    setLiveDot((contests || []).length > 0);
  } catch { /* ignore */ }
}

// ---------- contact / about ----------

function viewContact() {
  const email = 'velogrip2025@gmail.com';
  const waLink = '972508291600';
  const way = (href, icon, cls, label, note, out = '') => `<a class="item ct-r" href="${href}"${out}><span class="mg-ic ${cls}" aria-hidden="true">${icon}</span>
        <span class="item-t"><b>${label}</b><small>${note}</small></span><span class="muted" aria-hidden="true">${arrow()}</span></a>`;
  main.innerHTML = `<div class="rp ct">
      <header class="rp-hero is-ride"><div class="rp-title"><img src="${BASE}/velogrip-logo.png" alt="VeloGrip" width="739" height="553">
        <div><h1>${t('nav_contact')}</h1><p>${t('contact_tagline')}</p></div></div></header>
      <p class="ct-p">${t('contact_about')}</p>
      <div class="item-grid">${way(`https://wa.me/${waLink}`, '💬', 'wa', t('contact_whatsapp_btn'), t('contact_whatsapp_note'), ' target="_blank" rel="noopener"')}
        ${way(`mailto:${email}`, '✉️', '', t('contact_email_btn'), `<bdi>${email}</bdi>`)}</div>
    </div>`;
}

// The server answers in English. What people meet while logging in or adding an
// operator is said in the site's language; anything else, as it came.
const SERVER_SAYS = {
  'invalid credentials': 'say_login_wrong', 'account is banned': 'say_banned', 'valid email required': 'say_email',
  'password must be at least 8 characters': 'say_password', 'username already taken': 'say_name_taken', 'email already registered': 'say_email_taken',
  'username must be 3–30 letters, digits, or . _ -': 'say_name_bad', 'rate limit exceeded, slow down': 'say_slow',
  'already added': 'say_added', 'no registered user with that email': 'say_no_user', 'the organizer already has access': 'say_is_organizer',
};
const serverSays = (msg) => (SERVER_SAYS[msg] ? t(SERVER_SAYS[msg]) : String(msg || t('error_generic')));

// ---------- auth ----------

function viewLogin() {
  main.innerHTML = `
    <div class="rp lgn">
      <div class="lgn-h"><img src="${BASE}/velogrip-logo.png" alt="" width="739" height="553">
        <h1 id="lgn-t">${t('lgn_login')}</h1><p>${t('lgn_help')}</p></div>
      <div class="rp-seg" role="tablist">
        <button role="tab" aria-selected="true" class="on" id="tab-login">${t('login')}</button>
        <button role="tab" aria-selected="false" id="tab-register">${t('register')}</button>
      </div>
      <form id="auth-form">
        <div id="username-field" hidden>
          <label for="f-username">${t('username')}</label>
          <input id="f-username" autocomplete="username" maxlength="30" placeholder="${t('username_ph')}">
        </div>
        <label for="f-email" id="email-label">${t('email_or_username')}</label>
        <input id="f-email" type="text" required autocomplete="username">
        <label for="f-password">${t('password')}</label>
        <div class="pw-wrap">
          <input id="f-password" type="password" required minlength="8" autocomplete="current-password">
          <button type="button" class="pw-toggle" data-target="f-password" tabindex="-1" aria-label="${t('show_password')}" aria-pressed="false">${eyeSvg(false)}</button>
        </div>
        <button class="btn" type="submit" id="auth-submit">${t('login')}</button>
        <p id="auth-msg" class="auth-msg" role="status" hidden></p>
      </form>
    </div>`;
  const authMsg = document.getElementById('auth-msg');
  const showAuthMsg = (text, kind) => {
    authMsg.textContent = text;
    authMsg.className = `auth-msg ${kind}`;
    authMsg.hidden = !text;
  };
  let mode = 'login';
  const setMode = (m) => {
    mode = m;
    document.getElementById('username-field').hidden = m === 'login';
    // In login you may type an email OR a username; registration takes an email.
    document.getElementById('email-label').textContent = m === 'login' ? t('email_or_username') : t('email');
    document.getElementById('auth-submit').textContent = t(m);
    document.getElementById('lgn-t').textContent = t('lgn_' + m);
    for (const k of ['login', 'register']) {
      const tab = document.getElementById('tab-' + k);
      tab.setAttribute('aria-selected', String(m === k));
      tab.classList.toggle('on', m === k);
    }
    showAuthMsg('', ''); // clear any message when switching tabs
  };
  document.getElementById('tab-login').onclick = () => setMode('login');
  document.getElementById('tab-register').onclick = () => setMode('register');
  wirePasswordToggles(main);
  document.getElementById('auth-form').onsubmit = async (e) => {
    e.preventDefault();
    showAuthMsg('', '');
    const wasRegister = mode === 'register';
    try {
      const body = {
        email: document.getElementById('f-email').value,
        password: document.getElementById('f-password').value,
      };
      if (mode === 'register') {
        const u = document.getElementById('f-username').value.trim();
        if (!u) { showAuthMsg(t('username_required'), 'error'); return; }
        body.username = u; // the username is the display name
      }
      const data = await api(`/auth/${mode}`, { method: 'POST', body });
      if (data.pending) {
        // New registration awaiting admin approval — no session yet.
        setMode('login');
        showAuthMsg(t('registration_pending'), 'notice');
        return;
      }
      setSession(data.token, data.user);
      location.hash = '#/';
    } catch (err) {
      // Show every auth message inline under the button, not as a bottom toast.
      const pending = /pending approval/i.test(err.message || '');
      showAuthMsg(pending ? t('account_pending') : serverSays(err.message), pending && !wasRegister ? 'notice' : 'error');
    }
  };
}

// Eye / eye-off icon (stroke uses currentColor so it stays visible in both
// themes). `shown` = the password is currently visible → show the crossed-out eye.
function eyeSvg(shown) {
  const common = 'viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  return shown
    ? `<svg ${common}><path d="M17.94 17.94A10.5 10.5 0 0 1 12 19c-6.5 0-10-7-10-7a18.5 18.5 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.6 9.6 0 0 1 12 4c6.5 0 10 7 10 7a18.3 18.3 0 0 1-2.16 3.19"/><path d="M1 1l22 22"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>`
    : `<svg ${common}><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>`;
}

// Show/hide toggle for any password field wrapped in .pw-wrap (the eye button
// carries data-target="<input id>"). tabindex=-1 keeps it out of the tab order
// so it never interferes with typing in the field.
function wirePasswordToggles(root) {
  (root || document).querySelectorAll('.pw-toggle').forEach((btn) => {
    btn.onclick = () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.innerHTML = eyeSvg(show);
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', t(show ? 'hide_password' : 'show_password'));
      btn.classList.toggle('on', show);
    };
  });
}

// ---------- my start lists ----------

// Resize an image file down to a JPEG data URL so it fits comfortably in the
// contest record (and the JSON body limit) without a separate upload endpoint.
function fileToResizedDataURL(file, maxDim = 1000, quality = 0.82) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) return resolve('');
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width >= height) { height = Math.round(height * maxDim / width); width = maxDim; }
        else { width = Math.round(width * maxDim / height); height = maxDim; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('could not read image')); };
    img.src = url;
  });
}

const SPORT_OPTIONS = [
  'Running', 'MTB — Cross-country (XCO)', 'MTB — Marathon (XCM)', 'MTB — Enduro',
  'MTB — Downhill', 'MTB — Trail', 'Gravel', 'Road cycling', 'Duathlon', 'Triathlon',
];

// Load Leaflet on demand (only when the organizer opens the map picker).
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  return new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    document.head.appendChild(css);
    const js = document.createElement('script');
    js.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    js.onload = () => resolve(window.L);
    js.onerror = () => reject(new Error('leaflet failed to load'));
    document.head.appendChild(js);
  });
}

// A place as people say it: its own name, and the town it is in when that is
// another — not the districts the map service lists after them.
function placeName(j) {
  const a = (j && j.address) || {};
  const own = String((j && j.display_name) || '').split(',')[0].trim();
  return [...new Set([own, a.city || a.town || a.village || ''].filter(Boolean))].join(', ');
}

// Places picked before that were stored with their districts ("Be'er Sheva,
// Beersheba Subdistrict, South District"): only the place itself is shown. A
// place with no district in it was typed by someone, and stays as typed.
// server/telegram.js carries the same rule.
function shortPlace(loc) {
  const parts = String(loc || '').split(',').map((x) => x.trim()).filter(Boolean);
  return parts.slice(1).some((x) => /(sub-?)?district$/i.test(x) || /^(נפת|מחוז) /.test(x)) ? parts[0] : String(loc || '');
}

// Modal map: click to drop a pin, reverse-geocode to a place name via Nominatim.
async function pickLocationOnMap(onPick) {
  let L;
  try { L = await loadLeaflet(); } catch { toast(t('map_unavailable'), true); return; }
  const root = openModal(`📍 ${t('map_title')}`, `<div class="rp mw">
      <p class="muted rp-note">${t('map_hint')}</p><div id="pickmap"></div>
      <p class="mp-at" aria-live="polite" id="map-at"></p>
      <div class="mp-b"><button class="btn" id="map-set" disabled>${t('set_location')}</button>
        <button class="btn secondary" id="map-cancel">${t('cancel')}</button></div></div>`);
  const map = L.map(root.querySelector('#pickmap')).setView([31.61, 34.76], 12); // Kiryat Gat
  // Basemap providers keep changing what they give away: OpenStreetMap's own
  // servers block apps outright (403, osm.wiki/Blocked) and Carto's keyless
  // tiles are now stamped "API KEY REQUIRED". Esri's canvas basemaps still
  // serve without a key, and a light/dark pair keeps the picker in step with
  // the app's theme. MAP_TILES below is the one place to change this, or to
  // drop in a keyed provider's URL.
  const darkUi = document.documentElement.getAttribute('data-theme') === 'dark';
  const canvas = `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_${darkUi ? 'Dark' : 'Light'}_Gray`;
  const MAP_TILES = {
    // ArcGIS tiles are addressed {z}/{y}/{x} — row before column, unlike OSM.
    url: `${canvas}_Base/MapServer/tile/{z}/{y}/{x}`,
    // The canvas basemaps ship the place names as a SEPARATE reference layer;
    // without it you are picking a venue off unlabelled roads.
    labels: `${canvas}_Reference/MapServer/tile/{z}/{y}/{x}`,
    attribution: 'Tiles © Esri — © OpenStreetMap contributors',
    maxZoom: 16, // the canvas basemaps stop here; ample for picking a venue
  };
  const tiles = L.tileLayer(MAP_TILES.url, {
    attribution: MAP_TILES.attribution, maxZoom: MAP_TILES.maxZoom,
  }).addTo(map);
  if (MAP_TILES.labels) {
    L.tileLayer(MAP_TILES.labels, { maxZoom: MAP_TILES.maxZoom, pane: 'overlayPane' }).addTo(map);
  }
  // If the tiles can't load, say so once rather than leaving a broken grid —
  // clicking the map still picks a location, so the dialog is still usable.
  let tileWarned = false;
  tiles.on('tileerror', () => {
    if (tileWarned) return;
    tileWarned = true;
    const note = document.createElement('div');
    note.textContent = t('map_tiles_failed');
    note.style.cssText = 'position:absolute;inset-inline:8px;top:8px;z-index:500;padding:6px 10px;'
      + 'border-radius:8px;background:var(--surface);color:var(--text);font-size:12.5px;opacity:.95';
    root.querySelector('#pickmap').appendChild(note);
  });
  // The place tapped is named under the map; until the name is in (or if it
  // cannot be had) its coordinates stand for it.
  let marker = null, picked = '', asked = 0;
  const at = root.querySelector('#map-at'), set = root.querySelector('#map-set');
  map.on('click', async (e) => {
    const { lat, lng } = e.latlng, mine = ++asked;
    if (marker) marker.setLatLng(e.latlng); else marker = L.marker(e.latlng).addTo(map);
    const show = (name) => { picked = name; at.textContent = `📍 ${name}`; set.disabled = false; };
    show(`${lat.toFixed(5)}, ${lng.toFixed(5)}`);
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=12&accept-language=${LANG}&lat=${lat}&lon=${lng}`, { headers: { Accept: 'application/json' } });
      const j = await r.json();
      if (mine === asked && placeName(j)) show(placeName(j));
    } catch { /* keep the coordinates */ }
  });
  setTimeout(() => map.invalidateSize(), 200);
  root.querySelector('#map-cancel').onclick = closeModal;
  set.onclick = () => { onPick(picked); closeModal(); };
}

// What is being looked at in the start lists: a search, and which of them.
const startListView = { q: '', kind: '' };
// Still ahead, open (its day has come and it was not closed), or finished.
const startListKind = (r, now = Date.now()) => (r.status === 'finished' ? 'done' : Date.parse(r.start_at) > now ? 'soon' : 'open');
// What is still to be run first, the nearest at the top; then what was, newest first.
function startListOrder(races, now = Date.now()) {
  const at = (r) => Date.parse(r.start_at) || 0, done = (r) => startListKind(r, now) === 'done';
  return [...races].sort((a, b) => done(a) - done(b) || (done(a) ? at(b) - at(a) : at(a) - at(b)));
}

async function viewStartLists() {
  if (!state.user) { location.hash = '#/login'; return; }
  if (state.user.role !== 'admin') { location.hash = '#/'; return; } // admins manage races
  // Leagues the new race can be attached to right away (optional).
  const { leagues: attachLeagues } = await api('/leagues?status=all').catch(() => ({ leagues: [] }));
  const leagueOptions = `<option value="">${t('league_none')}</option>`
    + (attachLeagues || []).map((l) => `<option value="${l.id}">${esc(l.name)}${l.season ? ' · ' + esc(l.season) : ''}</option>`).join('');
  main.innerHTML = `
    <div class="rp">
    <div class="pg-head">
      <h1>${t('my_startlists')} <small id="races-found"></small></h1>
      <button class="btn" id="add-list" aria-expanded="false" aria-controls="new-list-card">➕ ${t('sl_new')}</button>
    </div>

    <div class="card mt" id="new-list-card" hidden>
      <h3 style="margin-top:0">${t('add_new_list')}</h3>
      <form id="new-list-form">
        <label for="l-title">${t('contest_title')}</label>
        <input id="l-title" required maxlength="120">
        <div class="row2">
          <div><label for="l-date">${t('start_date')}</label><input id="l-date" type="date" required></div>
          <div><label for="l-sport">${t('sport')}</label>
            <select id="l-sport">${SPORT_OPTIONS.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select></div>
        </div>
        <label for="l-league">${t('league_optional')}</label>
        <select id="l-league">${leagueOptions}</select>
        <label for="l-organizer">${t('organizer')}</label>
        <input id="l-organizer" value="${esc(state.user && state.user.role !== 'admin' ? state.user.name : 'VeloGrip')}" maxlength="80">
        <label for="l-location">${t('location')}</label>
        <div style="display:flex;gap:8px">
          <input id="l-location" dir="auto" placeholder="${t('location_hint')}" style="flex:1">
          <button type="button" class="btn small secondary" id="l-map" style="white-space:nowrap">📍 ${t('pick_on_map')}</button>
        </div>
        <label for="l-file">${t('startlist_file_label')}</label>
        <input id="l-file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">
        <label for="l-photo">${t('race_photo')}</label>
        <input id="l-photo" type="file" accept="image/*">
        <div class="mt"><button class="btn" type="submit">${t('create')}</button></div>
      </form>
    </div>

    <div class="rp-search"><input type="search" id="sl-q" value="${esc(startListView.q)}" placeholder="🔍 ${t('sl_search')}" aria-label="${t('sl_search')}" autocomplete="off"></div>
    <div class="rp-chips" id="sl-chips"></div>
    <div id="lists-body"></div>
    </div>`;

  const addBtn = document.getElementById('add-list');
  const card = document.getElementById('new-list-card');
  addBtn.onclick = () => { card.hidden = !card.hidden; addBtn.setAttribute('aria-expanded', String(!card.hidden)); if (!card.hidden) document.getElementById('l-title').focus(); };

  document.getElementById('l-map').onclick = () =>
    pickLocationOnMap((name) => { document.getElementById('l-location').value = name; });

  // Default the race title to the uploaded file's name (minus extension).
  document.getElementById('l-file').onchange = (e) => {
    const f = e.target.files[0];
    const titleEl = document.getElementById('l-title');
    if (f && !titleEl.value.trim()) {
      titleEl.value = f.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
    }
  };

  // Picking a league sets the race's sport from the league's type — a running
  // league's races are Running, an MTB league's MTB (the server applies the
  // same rule when the race is attached, so the two can't disagree).
  document.getElementById('l-league').addEventListener('change', (e) => {
    const lg = (attachLeagues || []).find((l) => String(l.id) === e.target.value);
    const sel = document.getElementById('l-sport');
    if (!lg || !sel) return;
    if (lg.preset === 'running' && !/run|walk/i.test(sel.value)) sel.value = 'Running';
    if (lg.preset === 'mtb' && !/^mtb/i.test(sel.value)) sel.value = 'MTB — Cross-country (XCO)';
  });

  document.getElementById('new-list-form').onsubmit = async (e) => {
    e.preventDefault();
    const day = document.getElementById('l-date').value;
    const body = {
      kind: 'race',
      title: document.getElementById('l-title').value,
      sport: document.getElementById('l-sport').value, // follows the league's type (see l-league)
      organizer_name: document.getElementById('l-organizer').value,
      location: document.getElementById('l-location').value,
      category: 'other',
      start_at: new Date(day + 'T00:00').toISOString(),
      end_at: new Date(day + 'T23:59').toISOString(),
    };
    try {
      const photoFile = document.getElementById('l-photo').files[0];
      if (photoFile) body.photo_url = await fileToResizedDataURL(photoFile);
      const contest = await api('/contests', { method: 'POST', body });
      const file = document.getElementById('l-file').files[0];
      if (file) {
        const form = new FormData();
        form.set('file', file);
        const result = await api(`/contests/${contest.id}/startlist-file`, { method: 'POST', form });
        toast(t('import_done', { n: result.imported, s: result.skipped })
          + (result.errors.length ? ' — ' + result.errors[0] : ''), result.errors.length > 0);
      }
      const leagueId = document.getElementById('l-league').value;
      if (leagueId) {
        try {
          await api(`/leagues/${leagueId}/races`, { method: 'POST', body: { contest_id: contest.id } });
          toast(t('league_attached'));
        } catch (err) { toast(err.message, true); }
      }
      location.hash = `#/contest/${contest.id}/manage`;
    } catch (err) { toast(err.message, true); }
  };

  await loadStartLists();
}

async function loadStartLists(highlightId) {
  // Admins (re)assign a start list to a league right here.
  const [{ races }, { leagues }] = await Promise.all([
    api('/my/races'), api('/leagues?status=all').catch(() => ({ leagues: [] }))]);
  const body = document.getElementById('lists-body');
  if (!body) return; // the page was left meanwhile
  document.getElementById('races-found').textContent = races.length;
  if (highlightId != null) Object.assign(startListView, { q: '', kind: '' }); // a new list must not be filtered away
  const search = document.getElementById('sl-q');
  search.value = startListView.q;
  const draw = () => {
    const kinds = ['', 'soon', 'open', 'done'];
    document.getElementById('sl-chips').innerHTML = kinds.map((k) => `<button data-kind="${k}"${k === startListView.kind ? ' class="on" aria-pressed="true"' : ''}>${t(k ? `sl_${k}` : 'fin_all')} · ${races.filter((r) => !k || startListKind(r) === k).length}</button>`).join('');
    body.innerHTML = startListsHtml(races, leagues || []);
    wireStartLists(body);
  };
  document.getElementById('sl-chips').onclick = (e) => {
    const b = e.target.closest('[data-kind]');
    if (b) { startListView.kind = b.dataset.kind; draw(); }
  };
  search.oninput = () => { startListView.q = search.value; draw(); };
  draw();

  // Highlight a just-created list: scroll it into view and blink it twice.
  const row = highlightId != null && body.querySelector(`[data-row-id="${highlightId}"]`);
  if (row) {
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('row-blink');
    row.addEventListener('animationend', () => row.classList.remove('row-blink'), { once: true });
  }
}

// The start lists, under a header per league. On a phone each opens its own
// controls (⋯); a wide screen has room to show them all.
function startListsHtml(races, leagues) {
  if (!races.length) return `<p class="muted">${t('no_contests')}</p>`;
  const row = (r) => {
    const d = new Date(r.start_at), kind = startListKind(r), run = isTimeOnlySport(r.sport);
    return `<div class="item sla ${run ? 'is-run' : 'is-ride'}" data-row-id="${r.id}">
      <span class="hr-date"><b>${d.getDate()}</b><span>${esc(d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { month: 'short' }))}</span>${d.getFullYear() === new Date().getFullYear() ? '' : `<span>${d.getFullYear()}</span>`}</span>
      <div class="item-t"><a href="#/contest/${r.id}/startlist">${esc(r.title)}</a>
        <small>${run ? '🏃' : '🚵'} ${esc(sportLabel(r.sport))}${r.location ? ` · 📍 ${esc(shortPlace(r.location))}` : ''}</small>
        <small><b>${r.racer_count}</b> ${t(run ? 'runners_count' : 'riders_count')} · <span class="st-word ${kind}">${t(`sl_is_${kind}`)}</span></small></div>
      <button class="more-btn" data-more aria-expanded="false" aria-label="${t('more_actions')}: ${esc(r.title)}">⋯</button>
      <div class="item-a">
        <label>${t('status')}<select class="assign-status" data-id="${r.id}">
          <option value="active"${r.status === 'finished' ? '' : ' selected'}>${t('status_active')}</option>
          <option value="finished"${r.status === 'finished' ? ' selected' : ''}>${t('status_finished')}</option></select></label>
        ${leagues.length ? `<label>${t('nav_leagues')}<select class="assign-league" data-id="${r.id}" data-current="${r.league_id || ''}">
          <option value="">— ${t('league_group_free')}</option>
          ${leagues.map((l) => `<option value="${l.id}"${r.league_id === l.id ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>` : ''}
        <span class="item-b"><a class="btn small secondary" href="#/contest/${r.id}/manage">⚙️ ${t('tab_manage')}</a>
          <button class="btn small secondary list-dup" data-id="${r.id}" data-title="${esc(r.title)}" title="${t('duplicate_race')}">⧉ ${t('duplicate')}</button>
          <button class="btn small outline-danger list-del" data-id="${r.id}" data-title="${esc(r.title)}">🗑 ${t('delete')}</button></span>
      </div></div>`;
  };
  const q = startListView.q.trim().toLowerCase();
  const list = startListOrder(races).filter((r) => (!startListView.kind || startListKind(r) === startListView.kind)
    && (!q || `${r.title} ${r.location || ''}`.toLowerCase().includes(q)));
  if (!list.length) return `<p class="muted rp-note">${t('rp_no_match')}</p>`;
  const byLeague = new Map();
  for (const r of list) {
    const lg = String(r.league_names || '').trim();
    if (!byLeague.has(lg)) byLeague.set(lg, []);
    byLeague.get(lg).push(r);
  }
  const names = [...byLeague.keys()].filter(Boolean).sort();
  if (!names.length) return byLeague.get('').map(row).join(''); // none in a league: one plain list
  return [...names, ''].filter((n) => byLeague.has(n)).map((n) => `<h3 class="rp-sec"><span>${n ? `🏆 ${esc(n)}` : t('league_group_free')}</span> <small>${byLeague.get(n).length}</small></h3>${byLeague.get(n).map(row).join('')}`).join('');
}

// "⋯" on a card shows its actions, and hides them again.
function wireMore(container) {
  container.querySelectorAll('[data-more]').forEach((b) => {
    b.onclick = () => b.setAttribute('aria-expanded', String(b.closest('.item').classList.toggle('open')));
  });
}

function wireStartLists(body) {
  wireMore(body);
  body.querySelectorAll('.assign-league').forEach((sel) => {
    sel.onchange = async () => {
      const raceId = sel.dataset.id;
      const current = sel.dataset.current; // league id it's in now ('' if none)
      const next = sel.value;
      try {
        if (current && current !== next) await api(`/leagues/${current}/races/${raceId}`, { method: 'DELETE' });
        if (next && next !== current) await api(`/leagues/${next}/races`, { method: 'POST', body: { contest_id: Number(raceId) } });
        toast(t('league_saved'));
        loadStartLists();
      } catch (err) { toast(err.message, true); loadStartLists(); }
    };
  });
  body.querySelectorAll('.assign-status').forEach((sel) => {
    sel.onchange = async () => {
      try {
        await api(`/contests/${sel.dataset.id}/status`, { method: 'PATCH', body: { status: sel.value } });
        toast(t('status_saved'));
        loadStartLists();
      } catch (err) { toast(err.message, true); loadStartLists(); }
    };
  });
  body.querySelectorAll('.list-del').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(`${t('delete_race')}: ${btn.dataset.title}?`)) return;
      try {
        await api(`/contests/${btn.dataset.id}`, { method: 'DELETE' });
        toast('✓');
        loadStartLists();
      } catch (err) { toast(err.message, true); }
    };
  });
  body.querySelectorAll('.list-dup').forEach((btn) => {
    btn.onclick = async () => {
      const title = prompt(t('duplicate_race_prompt'), `${btn.dataset.title} ${new Date().getFullYear()}`);
      if (title === null) return;
      try {
        const dup = await api(`/contests/${btn.dataset.id}/duplicate`, { method: 'POST', body: { title: title.trim() } });
        toast(t('duplicated_ok'));
        await loadStartLists(dup.id); // stay here; point at the new list and blink it
      } catch (err) { toast(err.message, true); }
    };
  });
}

// ---------- contest page ----------

let renderGeneration = 0;

async function viewContest(id, tab) {
  const generation = ++renderGeneration;
  const c = await api(`/contests/${id}`);
  if (generation !== renderGeneration) return; // a newer render superseded this one
  const tabs = ['details', 'startlist'];
  if (c.is_organizer) tabs.push('manage');
  tabs.push('results');
  if (!tabs.includes(tab)) tab = 'details';
  const over = c.status === 'finished' || c.timing_ended_at;
  const at = toInstant(c.start_at);
  const ahead = !c.started && !over && at.getTime() > Date.now();
  main.innerHTML = `
    <div class="rp">
    ${raceHero(c, {
    live: !!c.started && !over,
    back: c.is_organizer && isAdmin() ? ['startlists', 'nav_startlists'] : ['', 'nav_home'],
    note: `${c.status === 'finished' ? t('status_finished') : c.timing_ended_at ? t('race_ended') : c.started ? '' : t('not_started_yet')}${over || !c.started ? ' · ' : ''}${t('by')} <a href="#/profile/${c.organizer.id}">${esc(c.organizer.name)}</a>`,
    title: `<h1 id="race-title"><span>${esc(c.title)}</span>
          ${c.is_organizer ? `<button id="title-edit" class="ghost" title="${t('edit')}" aria-label="${t('edit')}">✏️</button>` : ''}</h1>`,
    facts: ahead ? '<div class="rp-stats" id="race-cd"></div>' : `${raceSpanBox(c)}<div class="rp-stats" id="rp-stats"></div>`,
  })}
    <div class="rp-top rp-tabs">
      <div class="rp-seg" role="tablist">
        ${tabs.map((name) => `<button role="tab" aria-selected="${name === tab}" data-tab="${name}"${name === tab ? ' class="on"' : ''}>${t('tab_' + name)}</button>`).join('')}
      </div>
      ${state.user ? `<button class="btn small secondary" id="follow-btn">${c.is_following ? t('unfollow') : t('follow')}</button>` : ''}
    </div>
    </div>
    <div id="tab-content"></div>`;
  if (ahead) startCountdown('race-cd', at);

  main.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.onclick = () => { location.hash = `#/contest/${id}/${btn.dataset.tab}`; };
  });
  const followBtn = document.getElementById('follow-btn');
  if (followBtn) followBtn.onclick = async () => {
    await api(`/contests/${id}/follow`, { method: c.is_following ? 'DELETE' : 'POST' });
    viewContest(id, tab);
  };

  // Inline rename: the ✏️ swaps the heading for an input (organizers only).
  const titleEdit = document.getElementById('title-edit');
  if (titleEdit) titleEdit.onclick = () => {
    const h1 = document.getElementById('race-title');
    h1.innerHTML = `<input id="title-input" value="${esc(c.title)}" maxlength="120"
        style="font-size:0.85rem;min-width:220px;font-weight:700">
      <button id="title-save" class="btn small secondary">${t('save')}</button>
      <button id="title-cancel" class="ghost" aria-label="${t('cancel')}">✕</button>`;
    const input = document.getElementById('title-input');
    input.focus(); input.select();
    const save = async () => {
      const title = input.value.trim();
      if (!title) { input.focus(); return; }
      try {
        await api(`/contests/${id}`, { method: 'PATCH', body: { title } });
        toast(t('saved'));
        viewContest(id, tab); // re-render with the new heading everywhere
      } catch (err) { toast(err.message, true); }
    };
    document.getElementById('title-save').onclick = save;
    document.getElementById('title-cancel').onclick = () => viewContest(id, tab);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      else if (e.key === 'Escape') viewContest(id, tab);
    };
  };

  const box = document.getElementById('tab-content');
  if (tab === 'results') renderRaceResults(box, c);
  else if (tab === 'startlist') renderStartlist(box, c);
  else if (tab === 'details') renderDetails(box, c);
  else if (tab === 'manage') await renderManage(box, c);
}

async function renderDetails(box, c) {
  const generation = renderGeneration;
  // The race-info panel needs the roster (racer count + start type), which the
  // results feed provides; fall back to an empty list if it isn't ready.
  const data = await api(`/contests/${c.id}/race-results`).catch(() => ({ results: [] }));
  if (generation !== renderGeneration) return;
  box.innerHTML = `
    <div class="rp race-details"><aside class="rp-info open">${raceInfoList(c, data.results, true)}</aside></div>`;
}

// ---------- public race views: live results & start list ----------

const RACE_STATUS_LABEL = () => ({
  finished: t('status_finished_r'), on_course: t('status_on_course'),
  not_started: t('status_not_started'), DNS: 'DNS', DNF: 'DNF', DSQ: 'DSQ',
});

// The same list as the race's results page, under the race's own header.
async function renderRaceResults(box, c) {
  const generation = renderGeneration;
  const data = await api(`/contests/${c.id}/race-results`);
  if (generation !== renderGeneration) return;
  const viewId = `contest:${c.id}`;
  if (resView.id !== viewId) Object.assign(resView, { id: viewId, dist: null, cat: '', gender: '', q: '', info: false });
  const live = !!c.started && c.status !== 'finished' && !c.timing_ended_at;
  box.innerHTML = `<div class="rp">
      ${c.external_results ? `<div class="external-note">${externalPill(c)}<div>${t('external_note')}</div></div>` : ''}
      ${c.is_organizer ? `<div class="rp-org"><h2>🔒 ${t('rp_org_tools')}</h2><div>
        <button id="rr-dl-csv">⬇ ${t('export_csv')}</button><button id="rr-dl-taps">⬇ ${t('export_taps')}</button></div></div>` : ''}
      <div id="rr-body"><div id="rp-dists"></div><div id="rp-filters"></div><div id="rp-list"></div></div>
    </div>`;
  if (c.is_organizer) {
    box.querySelector('#rr-dl-csv').onclick = () => downloadAuthed(`/contests/${c.id}/race-results?format=csv`, `race-results-${c.id}.csv`);
    box.querySelector('#rr-dl-taps').onclick = () => downloadAuthed(`/contests/${c.id}/taps`, `taps-${c.id}.csv`);
  }

  let current = data;
  const put = changedOnly();
  const draw = () => {
    raceRanksOnTime = isTimeOnlySport(c.sport);
    put('rp-stats', heroStats(c, current.results, live));
    drawResultsList(put, c, current.results, { live, checkpoints: current.checkpoints || [] });
  };
  const refetch = async () => {
    const fresh = await api(`/contests/${c.id}/race-results`);
    if (generation === renderGeneration) { current = fresh; draw(); }
    return fresh.results;
  };
  draw();
  wireResultsList(document.getElementById('rr-body'), c, { results: () => current.results, draw, refetch });

  closeSse();
  state.sse = new EventSource(`${BASE}/api/contests/${c.id}/stream`);
  state.sse.addEventListener('tag_reads', refetch);
  state.sse.addEventListener('wave_start', refetch);
  state.sse.addEventListener('race_ended', refetch);
}

// Elapsed helpers for the result editor: ms <-> "h:mm:ss" / "m:ss".
// The results editor's times, to the tenth like the results themselves
// (formatElapsed on the server). Whole seconds here used to drop the tenths:
// 54:08.1 could not be typed, and saving a crossing as shown cut 32:33.7 to
// 32:33.0.
function msToClock(ms) {
  if (ms == null || ms < 0) return '';
  const tenths = Math.round(ms / 100), pad = (n) => String(n).padStart(2, '0');
  const h = Math.floor(tenths / 36000), m = Math.floor((tenths % 36000) / 600);
  const sec = Math.floor((tenths % 600) / 10), t = tenths % 10;
  return (h ? `${h}:${pad(m)}` : `${m}`) + `:${pad(sec)}.${t}`;
}
function parseClock(str) {
  const parts = String(str || '').trim().split(':').map((x) => x.trim());
  // Only the seconds may carry a fraction (54:08.1, or 54:08,1).
  if (!parts.length || parts.slice(0, -1).some((p) => !/^\d+$/.test(p))
    || !/^\d+(?:[.,]\d+)?$/.test(parts[parts.length - 1])) return null;
  const n = parts.map((p) => Number(p.replace(',', '.')));
  const s = n.length === 1 ? n[0] : n.length === 2 ? n[0] * 60 + n[1]
    : n.length === 3 ? n[0] * 3600 + n[1] * 60 + n[2] : null;
  return s == null ? null : Math.round(s * 1000);
}

// A racer's crossings as the results took them: which lap each one is, or that
// it was not counted (a second read of the same pass), and who recorded it.
function crossingRows(row, reads, waveStart) {
  const laps = Array.isArray(row.lap_ms) ? row.lap_ms : [];
  const used = new Set();
  return reads.map((x) => {
    const at = waveStart ? Date.parse(x.read_at) - waveStart : null;
    // A corrected result has laps of its own: nothing to match them with.
    const lap = at == null || row.corrected ? -1 : laps.findIndex((ms, i) => !used.has(i) && Math.abs(ms - at) < 100);
    if (lap >= 0) used.add(lap);
    const last = lap >= 0 && lap === laps.length - 1 && row.status === 'finished';
    const by = x.reader_location === 'manual' || x.reader_name === 'Manual entry' ? t('read_by_hand')
      : (x.reader_name === 'Timing app' ? t('read_by_tablet') : `<bdi>${esc(x.reader_name || '')}</bdi>`) + (x.manual ? ` · ${t('read_fixed')}` : '');
    return {
      id: x.id, at,
      name: last ? `🏁 ${t('arrival_finish')}` : lap >= 0 ? `${t('lap')} ${lap + 1}` : t('crossing_word'),
      note: [by, laps.length && !row.corrected && at != null && lap < 0 ? t('crossing_uncounted') : ''].filter(Boolean).join(' · '),
    };
  });
}

// Organizer result editor: results are recomputed from raw crossings + a status
// override, so editing here means (a) setting DNS/DNF/DSQ/auto and (b) adding or
// deleting the racer's crossings (each crossing = a finish or lap). `refetch`
// redraws the results table; after each change we reopen with fresh data.
async function openResultEditor(c, row, refetch) {
  const key = row.bib || ('epc:' + row.epc);
  const { reads } = await api(`/contests/${c.id}/reads?limit=2000`);
  const epcs = row.epcs || [row.epc];
  const mine = reads
    .filter((x) => (row.bib && x.bib === row.bib) || epcs.includes(x.epc))
    .sort((a, b) => Date.parse(a.read_at) - Date.parse(b.read_at));
  // The gun reconciled to server time, as firstGunOfResults and the wave strip
  // already do it. Without the offset the elapsed shown here, and every time
  // typed into this editor, is out by the timing device's clock offset — the
  // times saved from here are in server time, so they have to be measured from
  // the server's idea of the gun.
  const waveStart = row.wave_started_at
    ? Date.parse(row.wave_started_at) + (row.wave_gun_offset_ms || 0)
    : null;
  const canAdd = waveStart && row.bib; // a timed manual crossing needs a wave start + bib

  const rows = crossingRows(row, mine, waveStart);
  const crossRows = rows.map((x, i) => `<div class="re-r">
        <span class="lgr-n">${i + 1}</span>
        <div class="item-t"><b>${x.name}</b><small>${x.note}</small></div>
        ${x.at == null ? '' : `<input class="re-lap" data-readid="${x.id}" value="${esc(msToClock(x.at))}" dir="ltr" inputmode="text" autocomplete="off" aria-label="${t('result_elapsed_col')} ${i + 1}">`}
        <button class="ghost re-del" data-readid="${x.id}" title="${t('result_del_crossing')}" aria-label="${t('result_del_crossing')} ${i + 1}">🗑</button></div>`).join('')
    || `<p class="muted">${t('result_no_crossings')}</p>`;
  const addRow = canAdd
    ? `<div class="re-r add"><span class="lgr-n" aria-hidden="true">＋</span>
         <div class="item-t"><b><label for="re-elapsed">${t('result_add_crossing')}</label></b><small>${t('result_from_start')}</small></div>
         <input id="re-elapsed" placeholder="${t('result_elapsed_ph')}" autocomplete="off">
         <button class="btn small" id="re-add">${t('result_add_btn')}</button></div>`
    : `<p class="muted rp-note">${t('result_need_wave')}</p>`;

  // A corrected result (the uploaded sheet) overrides the chips and the status
  // set here, so say so, and offer to drop it for this racer alone. Any change
  // made in this dialog drops it as well: the latest change wins.
  const corrNote = row.corrected && row.bib
    ? `<div class="re-corr" role="note">
         <span>✏️ ${t('result_corrected_note')} <strong><bdi>${esc(row.status === 'finished' ? (row.elapsed || '') : (row.status || ''))}</bdi></strong>.
         ${t('result_corrected_hint')}</span>
         <button class="btn small" id="re-uncorrect">${t('result_corrected_drop')}</button>
       </div>`
    : '';
  const statuses = ['', 'DNS', 'DNF', 'DSQ'];
  const body = `<div class="rp mw">
    ${corrNote}
    <div class="mw-h"><span class="me-bib">${esc(row.bib || '–')}</span><div class="item-t"><b>${esc(row.team || '')}</b>
      <small>${[esc(row.distance || ''), esc(row.category || ''), row.elapsed && `${t('result_elapsed_col')} <bdi>${esc(row.elapsed)}</bdi>`].filter(Boolean).join(' · ')}</small></div></div>
    <h3 class="rp-sec">${t('result_status')}</h3>
    <div class="rp-seg" id="re-status" role="group" aria-label="${t('result_status')}">${statuses.map((s) => {
    const on = (row.racer_status || '') === s;
    return `<button type="button" data-st="${s}" aria-pressed="${on}"${on ? ' class="on"' : ''}>${s || t('status_ok')}</button>`;
  }).join('')}</div>
    <h3 class="rp-sec">${t('result_crossings')} <small>${rows.length || ''}</small></h3>
    ${crossRows}${addRow}
    ${rows.some((x) => x.at != null) ? `<p class="muted rp-note">${t('result_autosave')}</p>` : ''}</div>`;
  const root = openModal(`✎ ${esc(row.participant || row.bib || '')}`, body);

  const reopen = async () => {
    const results = await refetch();
    // Closed meanwhile (a time saves as its field is left, and ✕ leaves it).
    if (!root.isConnected) return;
    const updated = results.find((r) => (r.bib || ('epc:' + r.epc)) === key);
    if (updated) openResultEditor(c, updated, refetch); else closeModal();
  };

  root.querySelectorAll('[data-st]').forEach((b) => (b.onclick = async () => {
    if (b.classList.contains('on')) return;
    try {
      await api(`/contests/${c.id}/racer-status`, { method: 'PATCH', body: { bib: row.bib || '', epc: row.epc, status: b.dataset.st } });
      toast(t('result_saved')); await reopen();
    } catch (err) { toast(String(err.message || err), true); }
  }));
  root.querySelectorAll('.re-del').forEach((b) => (b.onclick = async () => {
    const shown = root.querySelector(`.re-lap[data-readid="${b.dataset.readid}"]`);
    if (!confirm(t('delete_crossing_confirm', { time: shown ? shown.value : '' }))) return;
    try {
      await api(`/contests/${c.id}/reads/${b.dataset.readid}?replace_correction=1`, { method: 'DELETE' });
      toast(t('result_saved')); await reopen();
    } catch (err) { toast(String(err.message || err), true); }
  }));
  // A time saves as its field is left. What cannot be read as a time is not
  // saved, and the field shows the saved one again.
  const saveLap = async (input) => {
    const ms = parseClock(input.value);
    if (ms == null) { input.value = input.defaultValue; return toast(t('result_bad_elapsed'), true); }
    if (ms === parseClock(input.defaultValue)) return;
    try {
      await api(`/contests/${c.id}/reads/${input.dataset.readid}`, { method: 'PATCH', body: { at: new Date(waveStart + ms).toISOString(), replace_correction: true } });
      toast(t('result_saved')); await reopen();
    } catch (err) { input.value = input.defaultValue; toast(String(err.message || err), true); }
  };
  root.querySelectorAll('.re-lap').forEach((inp) => {
    inp.onchange = () => saveLap(inp);
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } };
  });
  const addBtn = root.querySelector('#re-add');
  if (addBtn) root.querySelector('#re-elapsed').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addBtn.click(); } };
  if (addBtn) addBtn.onclick = async () => {
    const ms = parseClock(root.querySelector('#re-elapsed').value);
    if (ms == null) return toast(t('result_bad_elapsed'), true);
    try {
      await api(`/contests/${c.id}/manual-read`, { method: 'POST', body: { bib: row.bib, at: new Date(waveStart + ms).toISOString(), replace_correction: true } });
      toast(t('result_saved')); await reopen();
    } catch (err) { toast(String(err.message || err), true); }
  };
  const unBtn = root.querySelector('#re-uncorrect');
  if (unBtn) unBtn.onclick = async () => {
    if (!confirm(t('result_corrected_drop_confirm'))) return;
    try {
      await api(`/contests/${c.id}/results-corrections/${encodeURIComponent(row.bib)}`, { method: 'DELETE' });
      toast(t('result_saved')); await reopen();
    } catch (err) { toast(String(err.message || err), true); }
  };
}

// ---------- public results page (the shareable /race-results/<id> link) ----------

// What is being looked at on a race's results page: which distance, which
// group of it, and a search. Kept while moving between the page's tabs and
// while a live race redraws itself; a link may set it (?dist=…&cat=…&gender=…).
const resView = { id: null, dist: null, cat: '', gender: '', q: '', info: false };

// Writes only what changed: a live race sends an update for every read, and the
// podium must not grow again, nor the search lose its cursor, each time.
function changedOnly() {
  const shown = {};
  return (elId, html) => {
    const el = document.getElementById(elId);
    if (!el || shown[elId] === html) return false;
    el.innerHTML = html; shown[elId] = html;
    return true;
  };
}

// The distances to pick from, and the results of the one picked (resView.dist).
function drawResultsDists(put, c, results) {
  // League riders who were not entered here are no part of a distance.
  const byDist = groupByDistance(results.filter((r) => !r.league_no_show));
  const dists = [...byDist.keys()].sort();
  if (!dists.includes(resView.dist)) Object.assign(resView, { dist: dists[0] ?? '', cat: '', gender: '' });
  put('rp-dists', dists.length < 2 ? '' : `<div class="rp-dists">${dists.map((d) => `<button data-dist="${esc(d)}"${d === resView.dist ? ' class="on" aria-pressed="true"' : ''}>${esc(d || t('overall'))}
        <small>${t('rp_finishers', { n: byDist.get(d).filter((r) => r.status === 'finished' && !stillRiding(c, r)).length })}${quitText(c, byDist.get(d)) && ` · <span class="rp-quit">${quitText(c, byDist.get(d))}</span>`}</small></button>`).join('')}</div>`);
  return byDist;
}

// A distance's whole list, with its search and groups.
function drawResultsList(put, c, results, { live, checkpoints }) {
  const byDist = drawResultsDists(put, c, results);
  const rows = byDist.get(resView.dist) || [];
  if (put('rp-filters', rows.length ? resultsFilters(rows) : '') && rows.length) document.getElementById('rp-q').value = resView.q;
  put('rp-list', resultsList(rows, results.filter((r) => r.league_no_show && ((r.distance || '') === resView.dist || !byDist.has(r.distance || ''))), { live, checkpoints, editable: isAdmin(), contest: c }));
}

// The clicks and the search of a results list. Its element stays while what is
// in it is redrawn, so one listener serves it. Admins get ✎ per racer.
function wireResultsList(body, c, { results, draw, refetch }) {
  body.addEventListener('click', (e) => {
    const pick = (sel) => e.target.closest(sel);
    const dist = pick('[data-dist]'), group = pick('[data-group]');
    if (dist) {
      Object.assign(resView, { dist: dist.dataset.dist, cat: '', gender: '' });
      draw();
    } else if (group) {
      const [k, v] = group.dataset.group.split(/:(.*)/s);
      Object.assign(resView, { cat: '', gender: '' }, k ? { [k]: v } : {});
      draw();
    } else if (isAdmin() && pick('.rr-lgdel')) {
      deleteLeagueRider(c, pick('.rr-lgdel').dataset.bib, refetch);
    } else if (isAdmin() && pick('.rr-edit')) {
      const row = results().find((r) => (r.bib || ('epc:' + r.epc)) === pick('.rr-edit').dataset.key);
      if (row) openResultEditor(c, row, refetch);
    }
  });
  body.addEventListener('input', (e) => {
    if (e.target.id !== 'rp-q') return;
    resView.q = e.target.value;
    draw();
  });
}

async function viewPublicResults(id, sub) {
  closeSse();
  let [tab, qs] = String(sub || 'winners').split('?');
  if (qs === undefined && location.hash.includes('?')) qs = location.hash.slice(location.hash.indexOf('?') + 1);
  const opened = resView.id !== id;
  if (opened) Object.assign(resView, { id, dist: null, cat: '', gender: '', q: '', info: false });
  const link = new URLSearchParams(qs || '');
  if (link.has('dist')) {
    Object.assign(resView, { dist: link.get('dist') || '', cat: link.get('cat') || '', gender: link.get('gender') || '', q: '' });
    if (tab === 'live' || tab === 'winners') tab = 'full'; // links from before the list had groups
  }
  if (!['winners', 'full', 'laps', 'arrivals'].includes(tab)) tab = 'winners'; // "top3" and "live" among them
  const asked = location.hash; // a page left while its data was on the way draws nothing
  const c = await api(`/contests/${id}`); // none, or private: route() says which
  if (location.hash !== asked) return;
  const data = await api(`/contests/${id}/race-results`);
  if (location.hash !== asked) return;
  if (tab === 'arrivals' && !c.is_organizer) tab = 'winners';

  const live = !!(c.started && c.status !== 'finished' && !c.timing_ended_at);
  if (live) markNav('live');
  const hasLaps = data.results.some((r) => (r.laps || 0) > 1);
  const liveGun = firstGunOfResults(data.results);
  const run = isTimeOnlySport(c.sport);
  const tabs = [['winners', 'rp_winners'], ['full', 'full_results']];
  if (hasLaps || tab === 'laps') tabs.push(['laps', 'lap_times']);
  main.innerHTML = `
    <div class="rp">
      ${raceHero(c, {
    live,
    back: live ? ['live', 'hero_live'] : ['finished', 'results_word'],
    note: `${c.status === 'finished' ? t('final_results_label') : c.started ? t('results_word') : t('not_started_yet')}<span id="rp-quit"></span>`,
    facts: `${live && liveGun ? raceClockBox(liveGun.ms, liveGun.iso, wavesOfResults(data.results.map((r) => (stillRiding(c, r) ? { ...r, status: 'on_course' } : r)))) : live ? '' : raceSpanBox(c)}
          <div class="rp-stats" id="rp-stats"></div>`,
  })}
      ${c.visibility === 'private' ? `<div class="private-banner">${t('private_banner')}
        ${c.is_organizer ? `<div style="margin-top:8px"><button class="btn small" id="vis-public">🌐 ${t('vis_make_public')}</button>
          <span class="muted" style="font-size:0.8rem;margin-inline-start:6px">${t('private_banner_how')}</span></div>` : ''}</div>` : ''}
      ${c.external_results ? `<div class="external-note">${externalPill(c)}<div>${t('external_note')}</div></div>` : ''}
      <div class="rp-grid">
        <div class="rp-top">
          <nav class="rp-seg" aria-label="${t('results_word')}">${tabs.map(([k, key]) => `<a href="#/results/${id}/${k}"${tab === k ? ' class="on" aria-current="page"' : ''}>${t(key)}</a>`).join('')}</nav>
          <div class="rp-act">
            <button class="rp-info-btn" id="rp-info-btn" aria-expanded="${resView.info}" aria-controls="rp-info">ⓘ ${t('race_info')} <i aria-hidden="true">▾</i></button>
            ${data.results.some((r) => r.status === 'finished') ? `<button id="dl-pdf" title="${t('results_pdf')}">⬇ PDF</button>` : ''}
          </div>
        </div>
        <aside class="rp-info${resView.info ? ' open' : ''}" id="rp-info">${raceInfoList(c, data.results)}</aside>
        <div class="rp-body">
          ${c.is_organizer ? `<div class="rp-org"><h2>🔒 ${t('rp_org_tools')}</h2><div>
            <button id="dl-csv" title="${t('organizer_only')}">⬇ ${t('export_csv')}</button>
            <button id="dl-taps" title="${t('organizer_only')}">⬇ ${t('export_taps')}</button>
            <a href="#/results/${id}/arrivals"${tab === 'arrivals' ? ' class="on" aria-current="page"' : ''}>${t('arrival_times')}</a>
            ${c.visibility !== 'private' ? `<button id="vis-private" title="${t('vis_private_hint')}">🔒 ${t('vis_make_private')}</button>` : ''}</div></div>` : ''}
          <div id="pubbody"><div id="rp-dists"></div><div id="rp-filters"></div><div id="rp-list"></div></div>
        </div>
      </div>
    </div>`;

  if (live && liveGun) startRaceClocks();
  document.getElementById('rp-info-btn').onclick = (e) => {
    resView.info = !resView.info;
    e.currentTarget.setAttribute('aria-expanded', String(resView.info));
    document.getElementById('rp-info').classList.toggle('open', resView.info);
  };

  wireVisibility(c, () => viewPublicResults(id, tab));
  const pdfBtn = document.getElementById('dl-pdf');
  if (pdfBtn) pdfBtn.onclick = () => downloadAuthed(`/contests/${id}/race-results?format=pdf`,
    `${String(c.title || 'results').replace(/[\\/:*?"<>|]+/g, ' ').trim()} - results.pdf`);
  const csvBtn = document.getElementById('dl-csv');
  if (csvBtn) csvBtn.onclick = () => downloadAuthed(`/contests/${id}/race-results?format=csv`, `race-results-${id}.csv`);
  const tapsBtn = document.getElementById('dl-taps');
  if (tapsBtn) tapsBtn.onclick = () => downloadAuthed(`/contests/${id}/taps`, `taps-${id}.csv`);

  let currentResults = data.results;
  let checkpoints = data.checkpoints || [];
  const put = changedOnly();
  const render = (results) => {
    if (!document.getElementById('rp-list')) return;
    currentResults = results;
    raceRanksOnTime = run; // running -> gaps are always times
    put('rp-stats', heroStats(c, results, live));
    put('rp-quit', quitNote(c, results));
    if (tab === 'arrivals') { put('rp-list', arrivalTimesTable(results)); return; }
    if (tab === 'full') { drawResultsList(put, c, results, { live, checkpoints }); return; }
    const rows = drawResultsDists(put, c, results).get(resView.dist) || [];
    put('rp-list', tab === 'laps' ? lapTimesTable(rows) : raceWinners(id, rows, resView.dist, c.status === 'finished' || !!c.timing_ended_at, c.sport, c));
  };
  render(data.results);
  // A race opens at its top; a group's link from the winners, at its list.
  if (opened) window.scrollTo(0, 0);
  else if (link.has('dist')) document.querySelector('.rp-top').scrollIntoView();

  const refetch = async () => {
    const fresh = await api(`/contests/${id}/race-results`);
    if (fresh.checkpoints) checkpoints = fresh.checkpoints;
    render(fresh.results);
    return fresh.results;
  };
  const body = document.getElementById('pubbody');
  wireResultsList(body, c, { results: () => currentResults, draw: () => render(currentResults), refetch });
  body.addEventListener('click', (e) => {
    const arr = e.target.closest('[data-arr]');
    if (!arr) return;
    const [k, v] = arr.dataset.arr.split(':');
    arrivalView[k] = k === 'laps' ? v === '1' : v;
    render(currentResults);
  });

  state.sse = new EventSource(`${BASE}/api/contests/${id}/stream`);
  state.sse.addEventListener('tag_reads', refetch);
  state.sse.addEventListener('wave_start', () => viewPublicResults(id, tab)); // another clock to show
  state.sse.addEventListener('race_ended', () => viewPublicResults(id, tab));
}

// The coloured header of a race: green for cycling, blue for running, with the
// race's own picture behind it when there is one.
function raceHero(c, { live, back, note, facts, title }) {
  const run = isTimeOnlySport(c.sport);
  const sp = c.race_span && !c.external_results ? c.race_span : null;
  return `<header class="rp-hero ${run ? 'is-run' : 'is-ride'}"${c.photo_url ? ` style="--photo:url('${cssUrl(c.photo_url)}')"` : ''}>
      <div class="rp-title">
        ${back ? `<a class="rp-back" href="#/${back[0]}"><span aria-hidden="true">${LANG === 'he' ? '→' : '←'}</span> ${t(back[1])}</a>` : ''}
        <div class="rp-kind">${live ? `<span class="rp-live">${t('hero_live')}</span>` : ''}<span>${run ? '🏃' : '🚵'} ${esc(sportLabel(c.sport))}</span>${c.location ? `<span>📍 ${esc(shortPlace(c.location))}</span>` : ''}</div>
        ${title || `<h1>${esc(c.title)}</h1>`}
        <p>${esc(sp ? raceDateOnCard({ ...c, first_gun_at: sp.first_gun_at }) : fmtRaceDate(c.start_at))}${note ? ` · ${note}` : ''}</p>
      </div>
      <div class="rp-facts">${facts}</div>
    </header>`;
}

// When a race timed here ran: its first gun, its last finisher, and between.
function raceSpanBox(c) {
  const sp = c.race_span;
  if (!sp || c.external_results || !sp.last_finish_at) return '';
  const hm = (iso) => clockOf(iso).slice(0, 5);
  return `<div class="rp-span">
      <div><b><bdi>${hm(sp.first_gun_at)}</bdi></b>${t('real_start')}</div>
      <div class="rp-line">${t('race_duration')} <bdi>${spanDuration(Date.parse(sp.last_finish_at) - Date.parse(sp.first_gun_at))}</bdi></div>
      <div><b><bdi>${hm(sp.last_finish_at)}</bdi></b>${t('rp_end')}</div></div>`;
}

// The boxes in the page's header: three facts at most.
function heroStats(c, results, live) {
  const entered = results.filter((r) => !r.league_no_show);
  if (!entered.length) return '';
  const fin = entered.filter((r) => r.status === 'finished').sort(byRank);
  const dists = new Set(entered.map((r) => r.distance || '')).size;
  const waves = new Set(entered.map((r) => r.wave).filter(Boolean)).size;
  const laps = dists === 1 ? Math.max(0, ...entered.map((r) => r.lap_target || r.dnf_of || r.laps || 0)) : 0;
  let boxes;
  if (c.status === 'finished') {
    const took = tookPart(entered);
    boxes = [[took || entered.length, took && took < entered.length ? t('rp_took_of', { n: entered.length }) : t('rp_took')]];
    if (dists > 1) boxes.push([dists, t('rp_dists')]);
    else if (laps > 1) boxes.push([laps, t('laps')]);
    if (dists === 1 && fin.length) boxes.push([fin[0].elapsed, t('rp_win_time')]);
    else if (waves > 1) boxes.push([waves, t('waves_start')]);
  } else if (live) {
    const riding = entered.filter((r) => r.status === 'on_course' || stillRiding(c, r)).length;
    boxes = [[fin.filter((r) => !stillRiding(c, r)).length, t('rp_done')], [riding, t('rp_on_course')], [entered.length, t('rp_entered')]];
  } else {
    boxes = [[entered.length, t('rp_entered')]];
    if (dists > 1) boxes.push([dists, t('rp_dists')]);
  }
  return boxes.map(([n, label]) => `<div><b><bdi>${esc(String(n))}</bdi></b>${label}</div>`).join('');
}

// A race under way ranks a rider from their first lap. Until the full distance
// is done — or the leader's finish closed their last lap — they are riding.
function lapTargetOf(c, dist) {
  if (!c.record_laps || isTimeOnlySport(c.sport)) return 0;
  let per = {};
  try { per = JSON.parse(c.lap_targets || '{}') || {}; } catch { /* none set */ }
  return Number(per[dist || '']) || Number(c.race_laps) || 0;
}
function stillRiding(c, r) {
  return !!c.started && c.status !== 'finished' && !c.timing_ended_at
    && r.status === 'finished' && !r.laps_down && (r.laps || 0) < lapTargetOf(c, r.distance);
}

// Who took part, once the race is over: "45 (of 61 entered)". Someone who set
// off and did not finish took part; a DNS did not, nor did a DNF nobody called
// and no reader saw — a finished race's word for an entrant with no crossing
// (startedDnf in league-scoring.js draws the same line).
const quitRace = (r) => r.status === 'DNF' && (r.racer_status === 'DNF' || !!r.corrected || (r.laps || 0) > 0);
const tookPart = (entered) => entered.filter((r) => r.status === 'finished' || r.status === 'DSQ' || quitRace(r)).length;
// "3 did not finish", once nobody can any more; nothing when everyone did.
const quitText = (c, rows) => {
  const n = c.status === 'finished' ? rows.filter((r) => !r.league_no_show && quitRace(r)).length : 0;
  return n ? t(n === 1 ? 'rp_quit_1' : 'rp_quit_n', { n }) : '';
};
function quitNote(c, results) {
  const said = quitText(c, results);
  return said && ` · <b>${said}</b>`;
}
function participantsCell(c, entered) {
  if (c.status !== 'finished') return entered.length;
  const took = tookPart(entered);
  if (!took || took === entered.length) return entered.length;
  return `${took} <span class="muted" style="font-weight:400">${t('racers_of_entered', { n: entered.length })}</span>`;
}

// Everything known about a race, in three groups: when it ran, the race itself,
// and how it was timed.
function raceInfoRows(c, results) {
  const waves = [...new Set(results.map((r) => r.wave).filter(Boolean))];
  const startType = waves.length > 1 ? t('waves_start') : t('mass_start');
  const loc = c.location
    ? `${esc(shortPlace(c.location))} &nbsp;<a href="https://www.google.com/maps/search/${encodeURIComponent(c.location)}" target="_blank" rel="noopener" style="color:var(--primary);font-weight:600">${t('view_on_map')}</a>`
    : '–';
  // Everything about HOW the race was timed is reported by the server from what
  // actually happened, and a line it cannot answer yet is left out rather than
  // guessed. Before the gun this panel is the six facts that are already true:
  // sport, place, start type, entrants, who is running it, who can see it.
  const timing = c.timing || {};
  const readers = timing.readers || [];
  const sources = timing.sources || [];
  const sourceLabel = { app: t('app_label'), manual: t('source_manual'), import: t('source_import') };
  // A chip crossing is what justifies "timed on a tablet, by a chip reader".
  // Checkpoint taps arrive through the same app and the same reader row, so a
  // race scored entirely on taps says only where its reads came from.
  const race = [
    [t('sport'), esc(sportLabel(c.sport))],
    [t('location'), loc],
    [t('start_type'), startType],
    // Entrants on this race's start list: league riders from other rounds'
    // lists, shown here as DNS, were never entered in this race.
    [t('racers'), participantsCell(c, results.filter((r) => !r.league_no_show))],
  ];
    // When it really ran (server/race-span.js): each wave's gun, with the
    // distances that started on it when there are several, then the last
    // finisher and how long the race took from the first gun.
  const times = c.race_span && !c.external_results ? (() => {
      const sp = c.race_span;
      const label = (g) => (g.distances.length ? g.distances.join(', ') : g.wave || '');
      const guns = sp.guns.map((g) => `<bdi>${clockOf(g.at)}</bdi>${sp.guns.length > 1 && label(g) ? ` <span class="muted" style="font-weight:400">(${esc(label(g))})</span>` : ''}`).join('<br>');
      const rows = [[t('real_start_full'), guns]];
      if (sp.last_finish_at) {
        rows.push([t('real_finish_full'), `<bdi>${clockOf(sp.last_finish_at)}</bdi> <span class="muted" style="font-weight:400">(${t('real_finish_last')})</span>`]);
        rows.push([t('race_duration'), `<bdi>${spanDuration(Date.parse(sp.last_finish_at) - Date.parse(sp.first_gun_at))}</bdi>`]);
      }
      return rows;
    })() : [];
    // The protocol comes from the app, which is the only side that knows it. An
    // older build reports none and we fall back to plain "RFID" rather than
    // naming a protocol we are guessing at. A demo run reads no chip at all, so
    // it says so instead of posing as timing hardware.
  const measure = [
    ...(timing.chip_read ? [
      [t('timed_on'), t('timed_on_value')],
      [t('chip_timing'), timing.protocol === 'demo' ? t('protocol_demo')
        : timing.protocol ? `RFID - ${timing.protocol.toUpperCase()}` : 'RFID'],
    ] : []),
    // True of every race timed here; one whose results came from someone
    // else's timing says so instead (external-results.js).
    c.external_results ? [t('measured_by'), `<b>${t('external_measure')}</b>`] : [t('timed_with'), 'VeloGripScorer'],
    ...(readers.length ? [[t('rfid_reader'), esc(readers.map((r) => (r === 'Timing app' ? t('reader_app') : r)).join(', '))]] : []),
    ...(sources.length
      ? [[t('updated_from'), sources.map((s) => sourceLabel[s] || s).join(', ')]]
      : []),
  ];
  const visibility = [t('race_visibility'), c.visibility === 'public' ? t('visibility_public') : t('visibility_private')];
  return { race, times, measure, visibility };
}
const organizerOf = (c) => esc(c.organizer_name || (c.organizer && c.organizer.name) || '');

// The same, beside the results: open on a wide screen, behind a button on a phone.
// `full` (a race's details tab): with its plan and whatever its organizer wrote.
function raceInfoList(c, results, full = false) {
  const { race, times, measure, visibility } = raceInfoRows(c, results);
  const group = (title, rows) => (rows.length ? `<section><h3>${title}</h3><dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl></section>` : '');
  const plan = full ? [[t(times.length ? 'plan_start' : 'starts'), fmtRaceDate(c.start_at)], [t(times.length ? 'plan_end' : 'ends'), fmtRaceDate(c.end_at)],
    [t('status'), c.status === 'finished' ? t('status_finished') : c.timing_ended_at ? t('race_ended') : c.started ? t('hero_live') : t('not_started_yet')],
    ...(c.invite_code ? [[t('invite_code'), `<code>${esc(c.invite_code)}</code>`]] : [])] : [];
  const tags = full ? c.tags || [] : [];
  return `<h2>${t('race_info')}</h2>${c.photo_url ? `<img src="${esc(c.photo_url)}" alt="">` : ''}
    <div class="ri">${group(t('rp_times'), times)}${group(t(times.length ? 'plan' : 'rp_times'), plan)}${group(t('rp_the_race'), [...race, [t('organized_by'), organizerOf(c)]])}${group(t('rp_measure'), [...measure, visibility])}</div>
    ${full && c.description ? `<p class="ri-text">${esc(c.description)}</p>` : ''}${tags.length ? `<p>${tags.map((tag) => `<span class="pill tag">#${esc(tag)}</span>`).join(' ')}</p>` : ''}`;
}

// ---------- private / public, from the website ----------
// The same switch as the bot's 🔒 Private: private hides the race page, its
// results, the live view and its league points from everyone but its
// organizers. Wired wherever the page shows the buttons (#vis-public /
// #vis-private), then the page is drawn again.
function wireVisibility(c, redraw) {
  const flip = async (visibility, ask) => {
    if (!confirm(ask)) return;
    try {
      await api(`/contests/${c.id}`, { method: 'PATCH', body: { visibility } });
      toast(visibility === 'public' ? `🌐 ${t('vis_now_public')}` : `🔒 ${t('vis_now_private')}`);
      redraw();
    } catch (err) { toast(err.message, true); }
  };
  const pub = document.getElementById('vis-public');
  if (pub) pub.onclick = () => flip('public', t('vis_public_confirm'));
  const priv = document.getElementById('vis-private');
  if (priv) priv.onclick = () => flip('private', t('vis_private_confirm'));
}

// ---------- arrival times (organizer only) ----------
// Every finish — and, on request, every lap — in the order it happened, with
// the time of day it crossed the line: what a timer checks against a video,
// a marshal's notes or a phone photo of the clock. The time of day is the
// racer's wave gun plus their elapsed, in the race's time zone.
const arrivalView = { dist: '', laps: false };
const arrivalTod = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function arrivalTimesTable(results) {
  const all = [];
  for (const r of results) {
    if (r.status !== 'finished' || !Array.isArray(r.lap_ms) || !r.wave_started_at) continue;
    const gun = Date.parse(r.wave_started_at) + (r.wave_gun_offset_ms || 0);
    if (Number.isNaN(gun)) continue;
    r.lap_ms.forEach((ms, i) => {
      const finish = i === r.lap_ms.length - 1;
      all.push({ r, at: gun + ms, ms, finish, lap: i + 1, of: r.lap_ms.length });
    });
  }
  const dists = [...new Set(all.map((x) => x.r.distance || ''))].sort();
  if (arrivalView.dist && !dists.includes(arrivalView.dist)) arrivalView.dist = '';
  const rows = all
    .filter((x) => (arrivalView.laps || x.finish) && (!arrivalView.dist || (x.r.distance || '') === arrivalView.dist))
    .sort((a, b) => a.at - b.at);
  const tod = (ms) => `${arrivalTod.format(new Date(ms))}.${Math.floor((((ms % 1000) + 1000) % 1000) / 100)}`;
  const chip = (k, v, label, on) => `<button data-arr="${k}:${esc(v)}" aria-pressed="${!!on}"${on ? ' class="on"' : ''}>${esc(label)}</button>`;
  const multiLap = all.some((x) => x.of > 1);
  const byDist = dists.filter(Boolean);
  return `<p class="muted rp-note">🔒 ${t('arrivals_note')}</p>
    ${byDist.length > 1 ? `<div class="rp-chips">${chip('dist', '', t('video_all'), !arrivalView.dist)}${byDist.map((d) => chip('dist', d, d, arrivalView.dist === d)).join('')}</div>` : ''}
    ${multiLap ? `<div class="rp-chips">${chip('laps', '0', t('arrivals_finish_only'), !arrivalView.laps)}${chip('laps', '1', t('arrivals_with_laps'), arrivalView.laps)}</div>` : ''}
    <ol class="ar-l">${rows.map((x, i) => `<li${x.finish ? ' class="fin"' : ''}><span class="ar-n">${i + 1}</span>
        <b class="ar-t" title="${t('arrival_tod')}"><bdi dir="ltr">${tod(x.at)}</bdi></b>
        <div class="item-t"><b>${esc(x.r.participant || '')}</b> <span class="rr-bib">#${esc(x.r.bib || '')}</span>
          <small>${[byDist.length > 1 && esc(x.r.distance || ''), x.finish ? `🏁 ${t('arrival_finish')}` : `${t('lap')} ${x.lap}/${x.of}`].filter(Boolean).join(' · ')}</small></div>
        <span class="ar-e" title="${t('elapsed_col')}"><bdi dir="ltr">${fmtElapsedMs(x.ms)}</bdi></span></li>`).join('')}</ol>
    ${rows.length ? '' : `<p class="muted">${t('no_results_yet')}</p>`}`;
}

// distance -> ordered category groups (Overall first, then each category)
function groupByDistance(results) {
  const byDist = new Map();
  for (const r of results) {
    const d = r.distance || '';
    if (!byDist.has(d)) byDist.set(d, []);
    byDist.get(d).push(r);
  }
  return byDist;
}

// The same gender vocabulary as server/race-results.js (MALE_WORDS /
// FEMALE_WORDS), duplicated because this file is served raw to the browser and
// cannot require it. Add a spelling in both places or the page and the scoring
// will disagree about who is in which group.
function isFemaleW(g) { g = String(g || '').trim().toLowerCase(); return ['f', 'female', 'woman', 'women', 'girl', 'נ', 'נקבה', 'אישה', 'אשה', 'נשים', 'בת', 'בנות'].includes(g); }
function isMaleW(g) { g = String(g || '').trim().toLowerCase(); return ['m', 'male', 'man', 'men', 'boy', 'ז', 'זכר', 'גבר', 'גברים', 'בן', 'בנים'].includes(g); }

// mm:ss.t / h:mm:ss.t from milliseconds (matches the server's formatElapsed)
function fmtElapsedMs(ms) {
  const units = Math.round(Math.max(0, ms) / 100); // tenths of a second
  const tenths = units % 10, totalS = Math.floor(units / 10);
  const s = totalS % 60, m = Math.floor(totalS / 60) % 60, h = Math.floor(totalS / 3600);
  const head = h > 0 ? `${h}:${String(m).padStart(2, '0')}` : `${m}`;
  return `${head}:${String(s).padStart(2, '0')}.${tenths}`;
}

// Sports scored on a single crossing, ranked on elapsed time alone — a lap
// count there carries no placing. Mirrors the server's rule in race-results.js.
// "103 רצים" / "52 רוכבים": the entrants in the sport's own word.
function competitorsLabel(sport, n) {
  return `${n} ${t(isTimeOnlySport(sport) ? 'runners_count' : 'riders_count')}`;
}
function isTimeOnlySport(sport) {
  return /run|walk/i.test(String(sport || ''));
}
// Mass-start, fixed-lap MTB: the format the leader-ends-race rule exists for.
// Mirrors isXcoSport in server/race-results.js, which decides whether that
// rule actually applies when results are computed.
function isXcoSport(sport) {
  return /xco/i.test(String(sport || ''));
}
// Set from the open race's sport, so the results tables below agree with the
// server about whether laps decide a place.
let raceRanksOnTime = false;

/**
 * Two rows are the same result when the ranking cannot separate them: the same
 * elapsed time, and the same laps unless the sport ranks on time alone, where
 * a lap carries no placing. Mirrors server/race-results.js.
 */
function sameResult(a, b) {
  return !!a && !!b && a.elapsed_ms === b.elapsed_ms
    && (raceRanksOnTime || a.laps === b.laps);
}

/**
 * Competition ranking down a sorted list: a dead heat shares a place and the
 * next one skips it (1, 1, 3). The server sends `rank` and `category_rank`
 * with this rule already applied, but these tables are filtered views — one
 * distance, often one gender — and no server field counts exactly that set.
 * So the rule is applied again here rather than a weaker one invented: it used
 * to compare elapsed time alone, which in a lap race would have joined a rider
 * to someone a lap ahead of them.
 */
function sharedPlaces(rows) {
  const out = [];
  let prev = null, place = 0;
  rows.forEach((r, i) => {
    place = sameResult(prev, r) ? place : i + 1;
    out.push(place);
    prev = r;
  });
  return out;
}

function bibNumW(bib) { const n = parseInt(String(bib || '').replace(/[^0-9]/g, ''), 10); return Number.isNaN(n) ? 1e9 : n; }

// Display a 6-char checkpoint join code as XXX-XXX for readability; the server
// strips the dash when matching, so it stays typo-friendly.
function fmtJoinCode(code) {
  const s = String(code || '');
  return s.length === 6 ? `${s.slice(0, 3)}-${s.slice(3)}` : s;
}

// Build the checkpoint-join QR (a velogrip:// deep link carrying the code + this
// server's URL) as an inline SVG string. '' if the code is empty or the QR lib
// failed to load.
function joinQrSvg(code) {
  if (typeof qrcode !== 'function' || !code) return '';
  try {
    const base = location.origin + BASE;
    const payload = `velogrip://join?code=${code}&base=${encodeURIComponent(base)}`;
    const qr = qrcode(0, 'M');
    qr.addData(payload);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  } catch { return ''; }
}
// Inject the join QR into a container that carries data-code; removes it if the
// QR couldn't be built (so no broken box is shown).
function fillJoinQr(el) {
  if (!el) return;
  const svg = joinQrSvg(el.dataset.code);
  if (!svg) { el.remove(); return; }
  el.innerHTML = svg;
  const s = el.querySelector('svg');
  if (s) { s.style.width = '100%'; s.style.height = '100%'; s.style.display = 'block'; }
}

// The "Checkpoints" page for users a race has shared checkpoint access with:
// each race shows its join code + QR so they can pair a checkpoint phone, plus a
// link to watch the live results.
async function viewMyCheckpoints() {
  if (!state.user) { location.hash = '#/login'; return; }
  const { races } = await api('/my/checkpoints');
  main.innerHTML = `<div class="rp">
      <div class="pg-head"><h1>📍 ${t('nav_checkpoints')} <small>${races.length || ''}</small></h1></div>
      ${races.length ? `<p class="muted rp-note">${t('checkpoints_page_help')}</p>` : ''}
      ${races.length ? `<div class="cpk-l">${races.map((c) => {
    const d = toInstant(c.start_at);
    return `<div class="item cpk">
          <span class="hr-date"><b>${d.getDate()}</b><span>${esc(d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { month: 'short' }))}</span></span>
          <div class="item-t"><b>${esc(c.title)}</b><small>${[c.location && `📍 ${esc(shortPlace(c.location))}`, c.organizer_name && `${t('organizer')}: ${esc(c.organizer_name)}`].filter(Boolean).join(' · ')}</small></div>
          <div class="cpk-b"><div class="cpq" data-code="${esc(c.checkpoint_code || '')}"></div>
            <small>${t('checkpoint_join_code')}</small><code dir="ltr">${esc(fmtJoinCode(c.checkpoint_code))}</code>
            <button class="btn cpq-copy" data-code="${esc(c.checkpoint_code || '')}">⧉ ${t('copy')}</button></div>
          <p class="muted cpk-p">${t('checkpoint_join_help')}</p>
          <a class="btn secondary mw-b" href="#/results/${c.id}/winners">${t('results_word')} ${arrow()}</a></div>`;
  }).join('')}</div>` : emptyPage({ icon: '📍', text: t('no_checkpoints_shared') })}
    </div>`;
  main.querySelectorAll('.cpq').forEach(fillJoinQr);
  main.querySelectorAll('.cpq-copy').forEach((btn) => {
    btn.onclick = async () => {
      try { await navigator.clipboard.writeText(btn.dataset.code); toast(t('copied')); }
      catch { prompt(t('copy'), btn.dataset.code); }
    };
  });
}

const byRank = (a, b) => (a.rank || 1e9) - (b.rank || 1e9);
const lapDurations = (r) => (r.lap_ms || []).map((ms, i) => ms - (i ? r.lap_ms[i - 1] : 0));
// A lap the organizer's corrected sheet marked as an estimate reads "≈".
const lapText = (r, i, ms) => `${(r.lap_estimated || []).includes(i + 1) ? '≈ ' : ''}${fmtElapsedMs(ms)}`;
const lapEstNote = (rows) => (rows.some((r) => (r.lap_estimated || []).length) ? `<p class="muted rp-note">${t('lap_estimated_note')}</p>` : '');

// The groups of a distance: women, men, then its categories. A category named
// like a gender group ("נשים") is that group again, and is listed once.
function resultGroups(rows) {
  const groups = [];
  if (rows.some((r) => isFemaleW(r.gender))) groups.push({ label: t('female'), gender: 'Female', cat: '', rows: rows.filter((r) => isFemaleW(r.gender)) });
  if (rows.some((r) => isMaleW(r.gender))) groups.push({ label: t('male'), gender: 'Male', cat: '', rows: rows.filter((r) => isMaleW(r.gender)) });
  const named = new Set(groups.map((g) => String(g.label).trim().toLowerCase()));
  for (const cat of [...new Set(rows.map((r) => r.category).filter(Boolean))].sort(compareCategories)) {
    if (!named.has(String(cat).trim().toLowerCase())) groups.push({ label: cat, gender: '', cat, rows: rows.filter((r) => r.category === cat) });
  }
  return groups;
}

function resultsFilters(rows) {
  const { cat, gender } = resView;
  const chip = (group, label, on) => `<button data-group="${esc(group)}"${on ? ' class="on" aria-pressed="true"' : ''}>${esc(label)}</button>`;
  return `<div class="rp-search"><input type="search" id="rp-q" placeholder="🔍 ${t('racer_search_ph')}" aria-label="${t('racer_search_ph')}" autocomplete="off"></div>
    <div class="rp-chips">${chip('', t('rp_everyone'), !cat && !gender)}${resultGroups(rows)
    .map((g) => (g.gender ? chip(`gender:${g.gender}`, g.label, gender === g.gender) : chip(`cat:${g.cat}`, g.label, cat === g.cat))).join('')}</div>`;
}

// How far behind the first of the list: a time, or laps for a rider who rode
// fewer. Blank for anyone level with the leader — a joint leader is one too.
function gapText(r, lead) {
  if (!lead || sameResult(r, lead)) return '🏆';
  const down = raceRanksOnTime ? 0 : (lead.laps || 0) - (r.laps || 0);
  if (down > 0) {
    const fewer = down > 1 ? t('rp_fewer_n', { n: down }) : t('rp_fewer_1');
    return `<span class="warn">${r.laps_down ? `<bdi>${r.laps}/${r.lap_target}</bdi> · ` : ''}${fewer}</span>`;
  }
  return r.elapsed_ms < lead.elapsed_ms ? '' : `<bdi dir="ltr">+${fmtElapsedMs(r.elapsed_ms - lead.elapsed_ms)}</bdi>`;
}

// One distance's results, a row per racer: the finishers in order, whoever is
// still out, and those who did not finish. Narrowed by the group and the search
// in resView; places are within the group, and a search never changes them.
function resultsList(all, absent, { live, checkpoints, editable, contest }) {
  const { cat, gender } = resView;
  const q = resView.q.trim().toLowerCase().replace(/^#/, '');
  const inGroup = (r) => (!cat || r.category === cat) && (!gender || (gender === 'Male' ? isMaleW : isFemaleW)(r.gender));
  const rows = all.filter(inGroup);
  const riding = rows.filter((r) => stillRiding(contest, r));
  const finished = rows.filter((r) => r.status === 'finished' && !riding.includes(r)).sort(byRank);
  const lead = finished[0] || null;
  const places = sharedPlaces(finished);
  const medals = overallPodium(contest.sport);
  const multi = all.some((r) => (r.lap_ms || []).length > 1);
  const fastest = multi ? Math.min(...[...finished, ...riding].flatMap(lapDurations)) : 0;
  const laps = (r) => {
    const dur = multi || r.dnf_of ? lapDurations(r) : [];
    // Their own best, when there is another to compare it with; the race's
    // fastest keeps its mark alone.
    const own = dur.length > 1 && !dur.includes(fastest) ? dur.indexOf(Math.min(...dur)) : -1;
    const chips = dur.map((ms, i) => `<span${ms === fastest ? ` class="best" title="${t('rp_fastest')}"` : i === own ? ` class="own" title="${t('rp_own_best')}"` : ''}>${ms === fastest ? '⚡ ' : ''}<bdi>${lapText(r, i, ms)}</bdi></span>`);
    if (r.dnf_of && dur.length < r.dnf_of) chips.push('<span class="warn">DNF</span>');
    // The checkpoints passed on the way, by name.
    for (const cp of checkpoints) {
      const s = r.splits && r.splits[cp.id];
      if (s) chips.push(`<span title="${esc(cp.location || '')}">📍 ${esc(cp.name)} <bdi>${esc(s.elapsed)}</bdi></span>`);
    }
    return chips.join('');
  };
  const row = (r, place, cls, time, gap) => `<li class="rr ${cls}">
      <span class="rr-rk">${place}</span>
      <div class="rr-who"><b>${esc(r.participant)}</b>${r.bib ? ` <span class="rr-bib"><bdi>#${esc(r.bib)}</bdi></span>` : ''}
        <small>${esc(r.team || '')}<span class="rr-in">${r.team && r.category ? ' · ' : ''}${esc(r.category || '')}${r.category && r.category_rank && !cat && !gender ? ` (${t('rp_cat_place', { n: r.category_rank })})` : ''}</span></small></div>
      <div class="rr-cat">${esc(r.category || '')}${r.category_rank && !cat && !gender ? `<small>${t('rp_cat_place', { n: r.category_rank })}</small>` : ''}</div>
      <div class="rr-laps">${laps(r)}</div>
      <div class="rr-time">${time}</div><div class="rr-gap">${gap}</div>
      ${editable ? `<button class="rr-edit" data-key="${esc(r.bib || 'epc:' + r.epc)}" title="${t('edit_result')}" aria-label="${t('edit_result')} ${esc(r.participant)}">✎ <span>${t('edit_result')}</span></button>` : ''}</li>`;
  const section = (title, list, html) => (list.length ? `<h3 class="rp-sec">${title} <small>${list.length}</small></h3><ol class="rr-list">${html}</ol>` : '');
  const match = (r) => racerMatches(r, q);
  const chip = (r) => (riding.includes(r) ? `<b><bdi>${esc(r.elapsed)}</bdi></b>`
    : r.status === 'DNF' && !quitRace(r) ? `<span class="rr-st">${t('rp_unseen')}</span>`
    : `<span class="rr-st st-${esc(r.status)}">${RACE_STATUS_LABEL()[r.status] || esc(r.status)}</span>`);
  const lapsOf = (r) => (riding.includes(r) ? `<bdi>${r.laps}/${lapTargetOf(contest, r.distance)}</bdi> ${t('laps')}` : r.dnf_of ? `<bdi>${r.laps}/${r.dnf_of}</bdi> ${t('laps')}` : r.laps ? `${r.laps} ${t('laps')}` : '');

  const finHtml = finished.map((r, i) => (match(r) ? row(r, places[i], places[i] <= medals ? `p${places[i]}` : '', `<b><bdi>${esc(r.elapsed)}</bdi></b>`, gapText(r, lead)) : '')).join('');
  const others = (list) => list.map((r) => row(r, '–', 'out', chip(r), lapsOf(r))).join('');
  const key = multi && [...finished, ...riding, ...rows.filter((r) => r.dnf_of)].some((r) => match(r) && lapDurations(r).length > 1);
  const lastLap = (r) => (r.lap_ms || [])[(r.lap_ms || []).length - 1] || 0;
  const bibOrder = (a, b) => bibNumW(a.bib) - bibNumW(b.bib);
  const out = (s) => rows.filter((r) => r.status === s);
  const onCourse = [...riding, ...out('on_course')].sort((a, b) => (b.laps || 0) - (a.laps || 0) || lastLap(a) - lastLap(b) || bibOrder(a, b));
  const waiting = out('not_started').sort(bibOrder);
  // Those who set off and quit apart from those who never came. A DNF nobody
  // called and no reader saw is one of these, as in the page's header.
  const quit = out('DNF').filter(quitRace).sort((a, b) => (b.laps || 0) - (a.laps || 0) || bibOrder(a, b));
  const dsq = out('DSQ').sort(bibOrder);
  const away = [...out('DNS'), ...out('DNF').filter((r) => !quitRace(r))].sort(bibOrder);
  const tile = (n, label) => `<div><b>${n}</b>${label}</div>`;
  const tiles = live || cat || gender ? `<div class="rp-tiles">${tile(rows.length, t('racers'))}${tile(finished.length, t('rp_done'))}${onCourse.length || live ? tile(onCourse.length, t('rp_on_course')) : ''}
      ${waiting.length ? tile(waiting.length, t('status_not_started')) : ''}${[[quit, 'DNF'], [away, 'DNS'], [dsq, 'DSQ']].filter(([l]) => l.length).map(([l, s]) => tile(l.length, s)).join('')}</div>` : '';
  const absentRows = absent.filter((r) => inGroup(r) && match(r));
  const seen = rows.filter(match).length + absentRows.length;
  return `<div class="${multi || checkpoints.length ? '' : 'no-laps'}${editable ? ' can-edit' : ''}">${tiles}
    ${finHtml ? `<div class="rr rr-head" aria-hidden="true"><span>${t('place')}</span><span>${t('participant')}</span><span>${t('category')}</span><span>${multi ? t('laps') : ''}</span><span>${t('elapsed_col')}</span><span>${t('behind')}</span>${editable ? '<span></span>' : ''}</div>
      <ol class="rr-list">${finHtml}</ol>` : ''}
    ${section(t('rp_on_course'), onCourse.filter(match), others(onCourse.filter(match)))}
    ${section(t('status_not_started'), waiting.filter(match), others(waiting.filter(match)))}
    ${[['rp_not_finished', quit], ['rp_disqualified', dsq], ['rp_not_started', away]].map(([key, l]) => section(t(key), l.filter(match), others(l.filter(match)))).join('')}
    ${seen ? '' : `<p class="muted rp-note">${q ? t('rp_no_match') : t('no_results_yet')}</p>`}
    ${key ? `<p class="muted rp-note rr-key">⚡ ${t('rp_key_fastest')} · <b>${t('rp_key_green')}</b>: ${t(isTimeOnlySport(contest.sport) ? 'rp_key_own_run' : 'rp_key_own')}</p>` : ''}
    ${lapEstNote(finished)}</div>
    ${leagueAbsentHtml(absentRows, editable, !!q)}`;
}

// The lap times of one distance: a column per lap, the fastest of each marked.
// Whoever quit comes after the finishers, with DNF on the lap they stopped on.
function lapTimesTable(rows) {
  const fin = rows.filter((r) => r.status === 'finished' && (r.lap_ms || []).length).sort(byRank);
  const quit = rows.filter((r) => r.dnf_of).sort((a, b) => (b.laps || 0) - (a.laps || 0) || bibNumW(a.bib) - bibNumW(b.bib));
  const list = [...fin, ...quit];
  const n = Math.max(0, ...list.map((r) => (r.lap_ms || []).length));
  if (n < 2) return `<p class="muted rp-note">${t('no_lap_races')}</p>`;
  const cols = Array.from({ length: n }, (_, i) => i);
  const best = cols.map((i) => Math.min(...fin.map((r) => lapDurations(r)[i] ?? Infinity)));
  // The place within this distance: the server's rank counts every distance
  // together, so the 10K's winner read 79th behind the whole 5K field.
  const places = sharedPlaces(fin);
  return `<p class="muted rp-note">⚡ ${t('rp_fast_col')}</p>
    <div class="rp-laps"><table><thead><tr><th>${t('participant')}</th>${cols.map((i) => `<th>${t('lap')} ${i + 1}</th>`).join('')}</tr></thead>
    <tbody>${list.map((r, k) => {
    const dur = lapDurations(r);
    return `<tr><th scope="row"><b>${esc(r.participant)}</b><small>${r.bib ? `<bdi>#${esc(r.bib)}</bdi> · ` : ''}${k < fin.length ? `${t('rp_cat_place', { n: places[k] })} · <bdi>${esc(r.elapsed)}</bdi>` : 'DNF'}</small></th>
      ${cols.map((i) => (i < dur.length ? `<td${k < fin.length && dur[i] === best[i] ? ' class="best"' : ''}><bdi>${lapText(r, i, dur[i])}</bdi></td>`
    : `<td class="${r.dnf_of && i === dur.length ? 'warn' : 'muted'}">${r.dnf_of && i === dur.length ? 'DNF' : '–'}</td>`)).join('')}</tr>`;
  }).join('')}</tbody></table></div>${lapEstNote(fin)}`;
}

// Initials for a winner's medal disc: "קראל לוי" → "קל".
const initialsOf = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('') || '?';

// The winners of one distance: the overall podium (1 in the middle, 2 and 3
// beside it; in cycling 4th and 5th on the outside), then the first three of
// every group, each opening that group's full list.
// While the race is on, only who has reached the finish: a rider still out has
// the time of their last lap, which would read as a finish. `c`: the race.
function raceWinners(id, rows, dist, raceDone, sport, c) {
  if (!rows.length) return `<p class="muted rp-note">${t('no_results_yet')}</p>`;
  const href = (g) => `#/results/${id}/full?dist=${encodeURIComponent(dist)}&cat=${encodeURIComponent(g ? g.cat : '')}&gender=${g ? g.gender : ''}`;
  const out = (r) => !raceDone && !!c && stillRiding(c, r);
  const done = (list) => list.filter((r) => r.status === 'finished' && !out(r)).sort(byRank);
  const fin = done(rows);
  const riding = rows.filter(out).length;
  const col = (r, n) => (r ? `<div class="pod-col pod-${n}">
      <div class="pod-av">${esc(initialsOf(r.participant))}</div>
      <div class="pod-name">${esc(r.participant)}</div>
      ${r.team ? `<div class="pod-team">${esc(r.team)}</div>` : ''}
      <div class="pod-time"><bdi>${esc(r.elapsed)}</bdi></div>
      <div class="pod-blk">${n}</div></div>` : '<div></div>');
  // Five steps where five get a medal (cycling), once a fourth is in.
  const order = overallPodium(sport) > 3 && fin.length > 3 ? [4, 2, 1, 3, 5] : [2, 1, 3];
  const started = raceDone || rows.some((r) => r.wave_started_at);
  const card = (g, i) => {
    const top = done(g.rows), on = g.rows.filter(out).length;
    const places = sharedPlaces(top);
    return `<a class="cat-win" href="${href(g)}" style="animation-delay:${Math.min(i, 10) * 0.05}s">
        <span class="cw-h"><b>${esc(g.label)}</b><em>${t('rp_all_n', { n: g.rows.length })} ${arrow()}</em></span>
        ${top.slice(0, 3).map((r, k) => `<span class="cw-r"><span>${MEDALS[places[k]]} ${esc(r.participant)}</span><bdi>${esc(r.elapsed)}</bdi></span>`).join('')
          || (on ? '' : `<span class="cw-r muted">${started ? '–' : t('not_started_yet')}</span>`)}${on ? `<span class="cw-r muted">${isTimeOnlySport(sport) ? '🏃' : '🚵'} ${t('lv_riding_n', { n: on })}</span>` : ''}</a>`;
  };
  return `<section class="win-dist">
      ${riding ? `<p class="lv-now"><span class="rp-live">${t('hero_live')}</span> <b>${t('rp_finishers', { n: fin.length })}</b><span>${t('lv_riding_n', { n: riding })}. ${t('lv_may_change')}</span></p>` : ''}
      <h3 class="win-h"><span>🏆 ${dist ? `${esc(dist)} · ` : ''}${t('overall')}</span>
        <a class="live-link" href="${href(null)}">${raceDone || !started ? t('rp_full_link') : t('live_race')} ${arrow()}</a></h3>
      ${fin.length ? `<div class="podium${order.length > 3 ? ' podium-5' : ''}">${order.map((n) => col(fin[n - 1], n)).join('')}</div>`
    : riding ? '' : `<p class="muted rp-note">${t('no_results_yet')}</p>`}
      <div class="cat-wins">${resultGroups(rows).map(card).join('')}</div>
    </section>`;
}

// A league rider who is DNS here only because another round's start list has
// them: the organizer can remove that entry from the race(s) it comes from.
function leagueRiderDelBtn(r) {
  return `<button class="btn small secondary rr-lgdel" data-bib="${esc(r.bib || '')}" title="${t('league_rider_del_hint')}">${t('league_rider_del')}</button>`;
}

// The league's riders who are not on this race's start list. A finished round
// carries them as DNS for the season's sake, but in the table itself they read
// as this race's own entries — left over, it seemed, from a list that had just
// been replaced. So: a closed line under it. `open` (a search that matches some
// of them) shows them; otherwise it stays as it was last left.
let leagueAbsentOpen = false;
document.addEventListener('toggle', (e) => {
  if (e.target.matches && e.target.matches('.league-absent:not([data-found])')) leagueAbsentOpen = e.target.open;
}, true); // toggle does not bubble
function leagueAbsentHtml(rows, editable, open) {
  if (!rows.length) return '';
  const sorted = [...rows].sort((a, b) => (Number(a.bib) || 1e9) - (Number(b.bib) || 1e9));
  return `<details class="league-absent"${open ? ' data-found' : ''}${open || leagueAbsentOpen ? ' open' : ''}>
    <summary>${t('league_absent_title')} <strong>(${rows.length})</strong></summary>
    <p class="muted">${t('league_absent_help')}</p>
    <div style="overflow-x:auto"><table class="board"><thead><tr>
      <th>${t('bib')}</th><th>${t('participant')}</th><th>${t('category')}</th><th>${t('distance')}</th>${editable ? '<th></th>' : ''}</tr></thead>
      <tbody>${sorted.map((r) => `<tr><td><strong>${esc(r.bib || '')}</strong></td><td>${nameWithTeam(r)}</td>
        <td>${esc(r.category || '')}</td><td>${esc(r.distance || '')}</td>${editable ? `<td>${leagueRiderDelBtn(r)}</td>` : ''}</tr>`).join('')}</tbody></table></div>
  </details>`;
}
async function deleteLeagueRider(c, bib, refetch) {
  try {
    const info = await api(`/contests/${c.id}/league-rider/${encodeURIComponent(bib)}`);
    const free = info.races.filter((r) => !r.has_reads);
    const held = info.races.filter((r) => r.has_reads);
    if (!free.length) {
      toast(held.length ? t('league_rider_del_has_reads', { races: held.map((r) => r.title).join(', ') }) : t('league_rider_del_none'), true);
      return;
    }
    let ask = t('league_rider_del_confirm', {
      bib, name: info.participant || '', races: free.map((r) => `• ${r.title}`).join('\n'),
    });
    if (held.length) ask += '\n\n' + t('league_rider_del_kept', { races: held.map((r) => r.title).join(', ') });
    if (!confirm(ask)) return;
    const out = await api(`/contests/${c.id}/league-rider/${encodeURIComponent(bib)}`, { method: 'DELETE' });
    toast(t('league_rider_deleted', { n: out.removed.length }));
    await refetch();
  } catch (err) { toast(String(err.message || err), true); }
}

// Search a start list by bib or name: a number matches bibs that start with
// it (10 → 10, 100–109), anything else matches part of the name. Rows that
// don't match are hidden; `countEl` shows "N of M" while a search is on.
function racerSearchHtml(id) {
  return `<div class="racer-search">
    <input type="search" id="${id}" placeholder="${t('racer_search_ph')}" aria-label="${t('racer_search_ph')}" autocomplete="off">
    <span class="muted racer-search-count" aria-live="polite"></span>
  </div>`;
}
function racerMatches(r, q) {
  if (!q) return true;
  const bib = String(r.bib || '').trim().toLowerCase();
  const name = String(r.participant || '').toLowerCase();
  return (/^\d+$/.test(q) && bib.startsWith(q)) || bib === q || name.includes(q);
}
function wireRacerSearch(input, racers, rowOf, countEl) {
  if (!input) return;
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase().replace(/^#/, '');
    let shown = 0;
    racers.forEach((r, i) => {
      const row = rowOf(i);
      if (!row) return;
      const ok = racerMatches(r, q);
      row.style.display = ok ? '' : 'none';
      if (ok) shown++;
    });
    if (countEl) countEl.textContent = q ? t('racer_search_count', { n: shown, total: racers.length }) : '';
  });
}

async function renderStartlist(box, c) {
  const { racers, waves } = await api(`/contests/${c.id}/startlist`);
  const several = (k) => new Set(racers.map((r) => r[k] || '')).size > 1;
  const [dists, waved] = [several('distance'), several('wave')];
  box.innerHTML = `<div class="rp">
      <h2 class="rp-sec">${t('tab_startlist')} <small>${racers.length} ${t('racers_count')}</small></h2>
      ${racers.length > 1 ? racerSearchHtml('sl-search') : ''}
      <ol class="rr-list sl">${racers.map((r, i) => `<li class="rr" id="sl-row-${i}">
        <span class="sl-bib"><bdi>${esc(r.bib || '–')}</bdi></span>
        <div class="rr-who"><b>${esc(r.participant)}</b>${r.team ? `<small>${esc(r.team)}</small>` : ''}</div>
        <div class="sl-cat">${[r.category, dists && r.distance, waved && r.wave !== r.distance && r.wave].filter(Boolean).map((x) => `<bdi>${esc(x)}</bdi>`).join(' · ')}</div>
        ${r.racer_status ? `<span class="rr-st st-${esc(r.racer_status)}">${esc(r.racer_status)}</span>` : ''}</li>`).join('')}</ol>
      ${racers.length ? '' : `<p class="muted rp-note">${t('no_startlist')}</p>`}
      ${waves.length ? `<p class="muted rp-note">${waves.map((w) => `${esc(w.name)}: ${w.started_at ? fmtDate(w.started_at) : t('not_started')}`).join(' · ')}</p>` : ''}
    </div>`;
  wireRacerSearch(box.querySelector('#sl-search'), racers, (i) => box.querySelector(`#sl-row-${i}`), box.querySelector('.racer-search-count'));
}

// ---------- manage tab (organizer): start list, app pairing, settings ----------

// Where each racer came from (tag_assignments.source). The uploaded file is
// the normal case and unmarked; so is '' (added before it was recorded).
const SOURCE_MARK = { bot: '🤖', web: '✍️', copy: '📋', app: '📱' };
function sourceMarkHtml(a) {
  const m = SOURCE_MARK[a.source];
  return m ? `<span title="${esc(t('src_' + a.source))}" style="margin-inline-end:4px">${m}</span>` : '';
}
// "· 📄 59 · 🤖 1" after the start-list count, with the words on hover.
function sourceSummaryHtml(tags) {
  const n = {};
  for (const a of tags) if (a.source) n[a.source] = (n[a.source] || 0) + 1;
  const known = Object.values(n).reduce((x, y) => x + y, 0);
  if (!known) return '';
  const parts = ['file', 'bot', 'web', 'copy', 'app'].filter((k) => n[k])
    .map((k) => `<span title="${esc(t('src_' + k))}">${k === 'file' ? '📄' : SOURCE_MARK[k]} ${n[k]}</span>`);
  if (tags.length > known) parts.push(`<span title="${esc(t('src_earlier'))}">… ${tags.length - known}</span>`);
  return ` <span class="muted" style="font-weight:400;font-size:.85rem">· ${parts.join(' · ')}</span>`;
}

// After a racer is saved, always say so in a popup: what changed, and — when
// the same racer (by bib) is entered in the league's other races — offer to
// make the same change there too (a fix made in round 2 used to come back in
// round 3). The racer as they were (`was`) against what was saved (`now`);
// wave, status and chips (`own`) are each race's own: shown, never copied.
const COPY_FIELDS_WEB = ['bib', 'participant', 'team', 'category', 'distance', 'gender'];
async function offerLeagueCopies(c, was, now, own = {}) {
  const oldBib = String(was.bib || '').trim();
  const genderLabelW = (g) => (isMaleW(g) ? 'Male' : isFemaleW(g) ? 'Female' : '');
  const same = (k) => (k === 'gender'
    ? genderLabelW(was.gender) === genderLabelW(now.gender)
    : String(was[k] || '').trim() === String(now[k] || '').trim());
  const changes = {};
  for (const k of COPY_FIELDS_WEB) if (!same(k)) changes[k] = now[k];
  const copyable = Object.keys(changes).length > 0;
  let races = [];
  if (oldBib && copyable) {
    try { ({ races } = await api(`/contests/${c.id}/league-copies/${encodeURIComponent(oldBib)}`)); } catch { races = []; }
  }
  const label = { bib: t('bib'), participant: t('participant'), team: t('team'), category: t('category'), distance: t('distance'), gender: t('gender_col'), wave: t('wave'), status: t('racer_status'), chips: 'EPC' };
  const show = (k, v) => (k === 'gender' ? (genderLabelW(v) === 'Female' ? t('female') : genderLabelW(v) === 'Male' ? t('male') : '—')
    : k === 'status' ? (v || t('status_ok')) : (v || '—'));
  const arrow = LANG === 'he' ? '←' : '→';
  const lines = Object.keys(changes).map((k) => [k, was[k], changes[k]]);
  if ((own.wave || '') !== (own.wave_new || '')) lines.push(['wave', own.wave, own.wave_new]);
  if ((own.status || '') !== (own.status_new || '')) lines.push(['status', own.status, own.status_new]);
  const list = lines.length || own.chips
    ? `<ul class="copy-changes">${lines.map(([k, o, n]) => `<li><strong>${label[k]}:</strong> <bdi>${esc(show(k, o))}</bdi> ${arrow} <bdi>${esc(show(k, n))}</bdi></li>`).join('')}${own.chips ? `<li><strong>EPC:</strong> ${t('copy_chips_changed')}</li>` : ''}</ul>`
    : `<p class="muted">${t('copy_nothing_changed')}</p>`;
  const who = esc(now.participant || was.participant || '');
  const bibShown = esc(String(now.bib || oldBib || '').trim());

  await new Promise((resolve) => {
    let root;
    if (races.length) {
      root = openModal(t('copy_title', { bib: esc(oldBib) }), `
        <p>✅ ${t('copy_saved_here', { name: who })}</p>
        <p style="margin-bottom:4px">${t('copy_intro')}</p>
        ${list}
        <p style="margin-bottom:6px">${t('copy_where')}</p>
        <div class="copy-races">${races.map((r) => `<label><input type="checkbox" value="${r.id}" checked>
          <span><strong>${esc(r.title)}</strong> <span class="muted">${esc(fmtRaceDate(r.start_at).split(',')[0])}${r.has_reads ? ' · ' + t('copy_has_results') : ''}</span></span></label>`).join('')}</div>
        ${lines.some(([k]) => k === 'wave' || k === 'status') || own.chips ? `<p class="muted" style="font-size:.85rem;margin-top:8px">${t('copy_own_fields')}</p>` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">
          <button class="btn" id="copy-yes">${t('copy_apply')}</button>
          <button class="btn secondary" id="copy-no">${t('copy_only_here')}</button>
        </div>`);
    } else {
      const why = !copyable ? (lines.length || own.chips ? t('copy_own_fields') : '')
        : !oldBib ? '' : t('copy_no_other_races');
      root = openModal(`✅ ${t('copy_saved_title', { bib: bibShown })}`, `
        <p>${t('copy_saved_here', { name: who })}</p>
        ${list}
        ${why ? `<p class="muted" style="font-size:.85rem">${why}</p>` : ''}
        <div style="margin-top:14px"><button class="btn" id="copy-no">${t('copy_ok')}</button></div>`);
    }
    const done = () => { closeModal(); resolve(); };
    root.querySelector('.modal-close').onclick = done;
    root.addEventListener('click', (e) => { if (e.target === root) resolve(); });
    // Escape closes the popup as well, and the page must redraw after it too.
    document.addEventListener('keydown', function onKey(e) {
      if (e.key !== 'Escape') return;
      document.removeEventListener('keydown', onKey);
      resolve();
    });
    root.querySelector('#copy-no').onclick = done;
    const yes = root.querySelector('#copy-yes');
    if (yes) yes.onclick = async () => {
      const ids = [...root.querySelectorAll('.copy-races input:checked')].map((x) => Number(x.value));
      if (!ids.length) return done();
      try {
        const out = await api(`/contests/${c.id}/league-copies/${encodeURIComponent(oldBib)}`, { method: 'POST', body: { changes, contest_ids: ids } });
        const taken = out.skipped.filter((x) => x.reason === 'bib_taken').map((x) => x.title);
        toast(t('copy_done', { n: out.updated.length }) + (taken.length ? ' ' + t('copy_bib_taken', { races: taken.join(', ') }) : ''), !!taken.length);
      } catch (err) { toast(String(err.message || err), true); }
      done();
    };
  });
}

// A start-list file was picked for a race that already has racers: what each way
// of importing it would do (`p` is the server's dry run), and which one. Resolves
// to 'replace', 'merge', or null when nothing should happen.
function askImportMode(p, replaceOnly) {
  const names = (list) => `<ul class="import-names">${list.map((r) => `<li><strong>#${esc(r.bib || '—')}</strong> <bdi>${esc(r.participant)}</bdi></li>`).join('')}</ul>`;
  const n = p.missing.length;
  return new Promise((resolve) => {
    const root = openModal(t('imp_title'), `
      <p>${t('imp_counts', { n: p.existing, m: p.file })}</p>
      ${p.skipped ? `<p class="import-warn">⚠️ ${t('imp_skipped', { s: p.skipped })}${p.errors[0] ? ` <bdi>${esc(p.errors[0])}</bdi>` : ''}</p>` : ''}
      <div class="import-mode">
        <h4>⇄ ${t('imp_replace')}</h4>
        <p>${t('imp_replace_what', { m: p.file })} ${n ? t('imp_replace_gone', { r: n }) : t('imp_replace_none')}</p>
        ${n ? names(p.missing) : ''}
        ${p.statuses ? `<p class="import-warn">⚠️ ${t('imp_statuses', { k: p.statuses })}</p>` : ''}
        <button class="btn" id="imp-replace" ${p.file ? '' : 'disabled'}>${t('imp_replace')}</button>
      </div>
      ${replaceOnly ? '' : `<div class="import-mode">
        <h4>＋ ${t('imp_merge')}</h4>
        <p>${t('imp_merge_what', { a: p.added, t: p.merged_total })}${n ? ' ' + t('imp_merge_stay', { r: n }) : ''}</p>
        ${p.old_chip_kept.length ? `<p class="import-warn">⚠️ ${t('imp_old_chip', { d: p.old_chip_kept.length })}</p>${names(p.old_chip_kept)}` : ''}
        <button class="btn secondary" id="imp-merge">${t('imp_merge')}</button>
      </div>`}
      <p class="muted" style="font-size:.85rem">${t('imp_times_kept')}</p>
      <button class="btn small secondary" id="imp-cancel">${t('cancel')}</button>`);
    const done = (v) => { closeModal(); resolve(v); };
    root.querySelector('.modal-close').onclick = () => done(null);
    root.querySelector('#imp-cancel').onclick = () => done(null);
    root.addEventListener('click', (e) => { if (e.target === root) resolve(null); });
    root.querySelector('#imp-replace').onclick = () => done('replace');
    const m = root.querySelector('#imp-merge');
    if (m) m.onclick = () => done('merge');
  });
}

// Inline "edit every column" form for one racer in the Manage start list.
function racerEditForm(a, waves) {
  const g = a.gender || '';
  const field = (name, label, value, extra = '') => `<label>${label}<input name="${name}" value="${esc(value || '')}"${extra}></label>`;
  const chip = ' pattern="[0-9A-Fa-f]{4,64}"';
  return `<form class="racer-edit fm">
      ${field('participant', t('participant'), a.participant)}
      ${field('bib', t('bib'), a.bib)}
      ${field('distance', t('distance'), a.distance)}
      ${field('category', t('category'), a.category)}
      ${field('team', t('team'), a.team)}
      <label>${t('gender_col')}<select name="gender">
        <option value="" ${!g ? 'selected' : ''}>—</option>
        <option value="Male" ${isMaleW(g) ? 'selected' : ''}>${t('male')}</option>
        <option value="Female" ${isFemaleW(g) ? 'selected' : ''}>${t('female')}</option>
      </select></label>
      <label>${t('wave')}<select name="wave_id">
        <option value="">—</option>
        ${waves.map((w) => `<option value="${w.id}" ${a.wave_id === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
      </select></label>
      <label>${t('racer_status')}<select name="racer_status">
        ${['', 'DNS', 'DNF', 'DSQ'].map((s) => `<option value="${s}" ${a.racer_status === s ? 'selected' : ''}>${s || t('status_ok')}</option>`).join('')}
      </select></label>
      ${field('epc', t('epc_optional'), (a.epcs && a.epcs[0]) || a.epc, chip)}
      ${field('epc2', t('epc2_optional'), a.epcs && a.epcs[1], chip)}
      <div class="fm-end">
        <button type="button" class="btn small racer-save">${t('save')}</button>
        <button type="button" class="btn small secondary racer-cancel">${t('cancel')}</button>
      </div>
  </form>`;
}

const manageView = { id: null, open: new Set() };
async function renderManage(box, c) {
  const generation = renderGeneration;
  const [{ tags }, wavesData, readersData, collabData, marshalData, lapData] = await Promise.all([
    api(`/contests/${c.id}/tags`),
    api(`/contests/${c.id}/waves`),
    api(`/contests/${c.id}/readers`).catch(() => ({ readers: [] })),
    api(`/contests/${c.id}/collaborators`).catch(() => ({ collaborators: [] })),
    api(`/contests/${c.id}/marshal-candidates`).catch(() => ({ marshals: [] })),
    api(`/contests/${c.id}/lap-targets`).catch(() => ({ lap_targets: {}, distances: [] })),
  ]);
  if (generation !== renderGeneration) return;
  const waves = wavesData.waves;
  const checkpoints = (readersData.readers || []).filter((r) => r.role === 'checkpoint');
  const collaborators = collabData.collaborators || [];
  const marshals = marshalData.marshals || [];
  const lapTargets = lapData.lap_targets || {};
  const lapDistances = lapData.distances || [];
  // A blank count is not "no cap" once laps are being recorded — it is a field
  // with no finish line: the server treats it as unlimited laps while the
  // tablet's resolveTarget returns MAX_VALUE, so those riders never finish on
  // either side. So the count is required exactly while record_laps is on. A
  // running race keeps it optional, since there laps are off and meaningless.
  const lapsRequired = c.record_laps !== 0;
  const $ = (sel) => box.querySelector(sel);

  const run = isTimeOnlySport(c.sport);
  // Which sections are open: kept while the page redraws after every save. A
  // race with nobody on its list opens on it, as that is what comes first.
  if (manageView.id !== c.id) Object.assign(manageView, { id: c.id, open: new Set(tags.length ? [] : ['racers']) });
  // A section: what it is, and how things stand in it, without opening it. ⚠️
  // shows on one that has something to fix (flag, below).
  const section = (key, icon, title, sub, body, cls = '') => `<details class="item mg-sec ${cls}" data-sec="${key}"${manageView.open.has(key) ? ' open' : ''}>
      <summary><span class="mg-ic" aria-hidden="true">${icon}</span>
        <span class="item-t"><b>${title}</b><small data-sub>${sub}</small></span>
        <span class="mg-flag" hidden>⚠️</span><span class="mg-arr" aria-hidden="true">▾</span></summary>
      <div class="mg-body">${body}</div></details>`;
  const wavesLine = (laps) => `${waves.length === 1 ? t('mg_wave_1') : t('mg_waves_n', { n: waves.length })} · ${t(laps ? 'mg_laps_on' : 'mg_laps_off')}`;

  box.innerHTML = `<div class="rp mg">
    ${c.status === 'finished' ? `
    <div class="item mg-over"><span class="mg-ic" aria-hidden="true">🏁</span>
      <div class="item-t"><b>${t('race_is_over')}</b><small>${t('reopen_help')}</small></div>
      <button class="btn small secondary" id="reopen-race">↩ ${t('reopen_race')}</button></div>` : ''}
    <h3 class="rp-sec">${t('mg_race')}</h3>
    ${section('racers', '📋', t('tab_startlist'), `${tags.length} ${t(run ? 'runners_count' : 'riders_count')}${sourceSummaryHtml(tags)}`, `
      <div class="mg-files">
          <input type="file" id="csv-file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
          <button class="btn small secondary" id="export-xlsx" title="${t('export_xlsx_hint')}">⬇ ${t('export_xlsx')}</button>
          <button class="btn small" id="import-csv" title="${t('csv_help')}">⬆ ${t('import_csv')}</button>
          <button class="btn small secondary" id="replace-csv" title="${t('replace_csv_hint')}">⇄ ${t('replace_csv')}</button>
          <input type="file" id="results-file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
          <button class="btn small secondary" id="import-results" title="${t('import_results_help')}">🏁 ${t('import_results')}</button>
      </div>
      <p class="muted" style="font-size:0.78rem;margin:2px 0 8px">${t('csv_help')}</p>
      <form id="tag-form" class="fm">
        <input name="participant" placeholder="${t('participant')}" aria-label="${t('participant')}" required>
        <input name="bib" placeholder="${t('bib')}" aria-label="${t('bib')}">
        <input name="category" placeholder="${t('category')}" aria-label="${t('category')}">
        <select name="wave_id" aria-label="${t('wave')}">
          <option value="">${t('wave')} —</option>
          ${waves.map((w) => `<option value="${w.id}">${esc(w.name)}</option>`).join('')}
        </select>
        <input name="epc" placeholder="${t('epc_optional')}" aria-label="${t('epc_optional')}" pattern="[0-9A-Fa-f]{4,64}">
        <input name="epc2" placeholder="${t('epc2_optional')}" aria-label="${t('epc2_optional')}" pattern="[0-9A-Fa-f]{4,64}">
        <button class="btn small">${t('assign')}</button>
      </form>
      ${tags.length > 1 ? `<div class="mt">${racerSearchHtml('tags-search')}</div>` : ''}
      <div id="tags-list" class="mt">
        ${tags.map((a, i) => `
          <div class="mg-racer" id="racer-row-${i}">
            <span class="sl-bib">#${esc(a.bib || '—')}</span>
            <div class="item-t"><b>${sourceMarkHtml(a)}${esc(a.participant)}</b>
              <small>${[a.team, a.distance, a.category].filter(Boolean).map((x) => `<span class="whole">${esc(x)}</span>`).join(' · ')}</small>
              <small>${[a.wave_name && `${t('wave')} ${esc(a.wave_name)}`, `${t('chip_word')} <bdi>${esc((a.epcs || [a.epc]).map((x) => String(x || '').replace(/^0+(?=.)/, '')).join(' + '))}</bdi>`].filter(Boolean).join(' · ')}</small></div>
            <select class="tag-status" data-idx="${i}" aria-label="${t('racer_status')}">
              ${['', 'DNS', 'DNF', 'DSQ'].map((s) => `<option value="${s}" ${a.racer_status === s ? 'selected' : ''}>${s || t('status_ok')}</option>`).join('')}
            </select>
            <button class="ghost tag-edit" data-idx="${i}" title="${t('edit')}" aria-label="${t('edit')} ${esc(a.participant)}">✏️</button>
            <button class="ghost tag-del" data-epc="${esc(a.epc)}" aria-label="${t('delete')} ${esc(a.participant)}">🗑</button>
          </div>`).join('') || `<p class="muted">${t('no_startlist')}</p>`}
      </div>`)}
    ${section('waves', '🌊', t('waves'), wavesLine(c.record_laps !== 0), `
      <form id="timing-settings" class="fm">
        <label>${t('suppress')}<input name="suppress" type="number" min="0" value="${wavesData.suppress_secs}"></label>
        <label>${t('lap_gap')}<input name="lapgap" type="number" min="0" value="${wavesData.min_lap_gap_secs}"></label>
        <label class="sw"><span>${t('record_laps_label')}</span><input name="recordlaps" type="checkbox" role="switch" ${c.record_laps === 0 ? '' : 'checked'}></label>
        ${isXcoSport(c.sport) ? `<label class="sw" title="${t('leader_ends_hint')}"><span>${t('leader_ends_label')}</span><input name="leaderends" type="checkbox" role="switch" ${c.leader_ends_race ? 'checked' : ''}></label>` : ''}
        <button class="btn small">${t('save_settings')}</button>
      </form>
      ${isTimeOnlySport(c.sport) ? `<p id="rl-warn" style="font-size:0.8rem;color:var(--danger);font-weight:600;margin:10px 0 0;
        ${c.record_laps === 0 ? 'display:none' : ''}">⚠️ ${t('record_laps_warn')}</p>` : ''}
      <p class="muted rp-note">${t('waves_help')}</p>
      ${waves.map((w) => `<div class="lgm-r"><span class="mg-ic" aria-hidden="true">🌊</span>
          <div class="item-t"><b>${esc(w.name)}</b><small>${w.racer_count} ${t(run ? 'runners_count' : 'riders_count')} · ${w.started_at ? `${t('started_at')} ${esc(fmtDate(w.started_at))}` : t('not_started')}</small></div>
          <button class="ghost wave-del" data-id="${w.id}" aria-label="${t('delete')} ${esc(w.name)}">🗑</button></div>`).join('')}
      <form id="wave-form" class="fm">
        <input name="name" placeholder="${t('wave')}" aria-label="${t('wave')}" required>
        <button class="btn small secondary">+ ${t('add_wave')}</button>
      </form>
      ${waves.length >= 2 ? `
      <form id="wave-swap" class="fm" title="${t('swap_waves_hint')}">
        <select name="a" aria-label="${t('wave')} 1">${waves.map((w, i) => `<option value="${w.id}" ${i === 0 ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select>
        <span aria-hidden="true">⇄</span>
        <select name="b" aria-label="${t('wave')} 2">${waves.map((w, i) => `<option value="${w.id}" ${i === 1 ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select>
        <button class="btn small secondary">${t('swap_waves')}</button>
        <small class="muted">${t('swap_waves_hint')}</small>
      </form>` : ''}
`)}
    ${section('laps', '🔁', `${t('laps_per_distance')}<span class="lap-req-star" style="color:var(--danger);${lapsRequired ? '' : 'display:none'}"> *</span>`, '', `
      <p id="laps-help" class="muted" style="margin:4px 0;font-size:.82rem">${t(lapsRequired ? 'laps_per_distance_help_required' : 'laps_per_distance_help')}</p>
      ${lapDistances.length ? `
      <form id="lap-targets-form" class="fm">
        ${lapDistances.map((d) => `
          <label>${esc(d)}<span class="lap-req-star" style="color:var(--danger);${lapsRequired ? '' : 'display:none'}"> *</span>
            <input class="lap-target-input" data-distance="${esc(d)}" type="number" min="1" max="999"
                   ${lapsRequired ? 'required' : ''}
                   value="${lapTargets[d] != null ? Number(lapTargets[d]) : ''}"
                   placeholder="—"></label>`).join('')}
        <button class="btn small">${t('save_settings')}</button>
      </form>` : `<p class="muted" style="margin:8px 0 0;font-size:.82rem">${t('laps_no_distances')}</p>`}

      <p id="lap-warn" style="font-size:0.8rem;color:var(--danger);font-weight:600;margin:0 0 8px;display:none"></p>
`)}
    ${section('when', '🗓', t('race_schedule'), `${esc(fmtRaceDate(c.start_at))}${c.location ? ` · ${esc(shortPlace(c.location))}` : ''}`, `
      <form id="schedule-form" class="fm">
        <label>${t('start_date')}<input name="start" type="datetime-local" value="${toLocalInput(c.start_at)}" required></label>
        <label>${t('end_date')}<input name="end" type="datetime-local" value="${toLocalInput(c.end_at)}" required></label>
        <label class="wide">${t('location')}
          <span><input name="location" dir="auto" value="${esc(c.location || '')}" placeholder="${t('location_hint')}">
            <button type="button" class="btn small secondary" id="sched-map">📍 ${t('pick_on_map')}</button></span></label>
        <label class="wide">${t('sport')}
          <select name="sport">
            ${SPORT_OPTIONS.map((s) => `<option value="${esc(s)}" ${String(c.sport || '') === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
            ${SPORT_OPTIONS.includes(String(c.sport || '')) ? '' : `<option value="${esc(c.sport || '')}" selected>${esc(c.sport || '—')}</option>`}
          </select></label>
        <button class="btn small secondary">${t('save_settings')}</button>
      </form>
`)}

    <h3 class="rp-sec">${t('mg_people')}</h3>
    ${section('app', '📱', t('app_pairing'), t('mg_app'), `
      <p class="muted" style="margin:4px 0">${t('app_pairing_help')}</p>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <code style="font-size:0.8rem;overflow-wrap:anywhere">${esc(c.app_token || '')}</code>
        <button class="btn small secondary" id="copy-token">${t('copy')}</button>
      </div>
`)}
    ${section('checkpoints', '📍', t('checkpoints'), [checkpoints.map((cp) => esc(cp.name)).join(', '), c.checkpoint_code && `${t('mg_code')} <bdi>${esc(fmtJoinCode(c.checkpoint_code))}</bdi>`].filter(Boolean).join(' · '), `
      <p class="muted" style="margin:4px 0">${t('checkpoint_help')}</p>
      ${c.checkpoint_code ? `
      <div class="card" style="margin:8px 0;padding:12px;display:flex;gap:14px;align-items:center;flex-wrap:wrap">
        <div id="cp-qr" style="width:132px;height:132px;flex:0 0 auto;background:#fff;border-radius:8px;padding:6px"></div>
        <div style="flex:1;min-width:200px">
          <div class="muted" style="font-size:.8rem">${t('checkpoint_join_code')}</div>
          <div style="display:flex;gap:8px;align-items:center;margin:4px 0">
            <code style="font-size:1.5rem;letter-spacing:2px;font-weight:700">${esc(fmtJoinCode(c.checkpoint_code))}</code>
            <button class="btn small secondary" id="cp-code-copy" data-code="${esc(c.checkpoint_code)}">${t('copy')}</button>
          </div>
          <p class="muted" style="margin:4px 0 0;font-size:.82rem">${t('checkpoint_join_help')}</p>
        </div>
      </div>` : ''}
      <div id="checkpoints-list">
        ${checkpoints.map((cp) => `
          <div class="cp-i">
            <div class="lgm-r"><span class="mg-ic" aria-hidden="true">📍</span>
              <div class="item-t"><b>${esc(cp.name)}</b><small>${[cp.location && esc(cp.location), `${cp.read_count} ${t('reads')}`].filter(Boolean).join(' · ')}</small></div>
              <button class="btn small outline-danger cp-del" data-id="${cp.id}" data-name="${esc(cp.name)}">${t('delete')}</button></div>
            <div class="cp-tok"><code dir="ltr">${esc(cp.token)}</code>
              <button class="btn small secondary cp-copy" data-token="${esc(cp.token)}">${t('copy')}</button></div>
            <div class="cp-tok"><label class="btn small secondary">${t('import_checkpoint_reads')}
                <input type="file" class="cp-import" data-id="${cp.id}" accept=".csv,.xlsx,text/csv" hidden></label>
              <small class="muted">${t('checkpoint_import_help')}</small></div>
          </div>`).join('') || `<p class="muted">${t('no_checkpoints')}</p>`}
      </div>
      <form id="add-checkpoint" class="fm">
        <label>${t('checkpoint_name')}<input id="cp-name" required maxlength="60" placeholder="${t('checkpoint_name_ph')}"></label>
        <label>${t('location')}<input id="cp-location" dir="auto" maxlength="80"></label>
        <button class="btn small">${t('add_checkpoint')}</button>
      </form>

`)}
    ${section('operators', '👥', t('checkpoint_operators'), collaborators.length ? collaborators.map((u) => esc(u.name || u.email)).join(', ') : t('no_operators'), `
      <p class="muted" style="margin:4px 0;font-size:.82rem">${t('checkpoint_operators_help')}</p>
      <div id="collab-list">
        ${collaborators.map((u) => `
          <div class="lgm-r"><span class="avatar mg-av" aria-hidden="true">${esc([...String(u.name || u.email)][0] || '')}</span>
            <div class="item-t"><b>${esc(u.name || u.email)}</b><small><bdi>${esc(u.email)}</bdi></small></div>
            <button class="btn small outline-danger collab-del" data-id="${u.id}" data-name="${esc(u.name || u.email)}">${t('remove')}</button></div>`).join('') || `<p class="muted">${t('no_operators')}</p>`}
      </div>
      ${marshals.length ? `<div class="fm">
        <label class="wide">${t('pick_marshal')}<select id="collab-pick">
            ${marshals.map((m) => `<option value="${m.id}">${esc(m.username || m.name)}${m.email ? ` — ${esc(m.email)}` : ''}</option>`).join('')}
          </select></label>
        <button class="btn small" id="add-collab-pick">${t('add_operator')}</button>
      </div>` : `<p class="muted rp-note">${t('no_marshals')}</p>`}
      <form id="add-collab" class="fm">
        <label class="wide">${t('operator_email')}<input id="collab-email" type="email" maxlength="120" placeholder="${t('operator_email_ph')}"></label>
        <button class="btn small secondary">${t('add_by_email')}</button>
      </form>
`)}

    <h3 class="rp-sec">${t('mg_after')}</h3>
    ${section('visibility', c.visibility === 'private' ? '🔒' : '🌐', t('race_visibility'), t(c.visibility === 'private' ? 'vis_is_private' : 'vis_is_public'), `
      <p class="muted">${t(c.visibility === 'private' ? 'vis_private_help' : 'vis_public_help')}</p>
      ${c.visibility === 'private'
    ? `<button class="btn small" id="vis-public">🌐 ${t('vis_make_public')}</button>`
    : `<button class="btn small secondary" id="vis-private">🔒 ${t('vis_make_private')}</button>`}`)}
    ${section('corrected', '✏️', t('corr_title'), t('mg_corr'), `
      <p class="muted">${t('corr_help')}</p>
        <div class="corr-btns">
          <button class="btn small secondary" id="corr-dl">⬇ ${t('corr_download')}</button>
          <input type="file" id="corr-file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
          <button class="btn small" id="corr-up">⬆ ${t('corr_upload')}</button>
          <button class="btn small secondary" id="corr-clear" hidden></button>
        </div>
      <div id="corr-result"></div>`)}
    ${section('video', '🎥', t('video_title'), t('mg_video'), `
      <p class="muted">${t('video_card_help')}</p>
      <a class="btn small" href="#/video/${c.id}">${t('video_open')}</a>`)}

    ${section('delete', '🗑', t('delete_race'), t('mg_delete'), `
      <p class="muted">${t('delete_race_help')}</p>
      <button class="btn small danger" id="delete-race">🗑 ${t('delete_race')}</button>`, 'mg-danger')}
    </div>`;

  box.querySelectorAll('.mg-sec').forEach((d) => {
    d.addEventListener('toggle', () => { if (d.isConnected) manageView.open[d.open ? 'add' : 'delete'](d.dataset.sec); });
  });
  const subOf = (key) => box.querySelector(`[data-sec="${key}"] [data-sub]`);
  const flag = (key, on) => { box.querySelector(`[data-sec="${key}"] .mg-flag`).hidden = !on; };
  // Redraws the tab where it stands: the same sections open, the same place.
  const redraw = async () => {
    const at = location.hash, y = window.scrollY;
    await viewContest(c.id, 'manage');
    if (location.hash === at) window.scrollTo(0, y);
  };
  // The laps' own line, from what the fields hold now.
  const lapsLine = () => {
    const set = [...box.querySelectorAll('.lap-target-input')].filter((inp) => Number(inp.value) >= 1);
    subOf('laps').textContent = set.length ? set.map((inp) => `${inp.dataset.distance}: ${Number(inp.value)}`).join(' · ')
      : Number(lapData.race_laps) >= 1 ? t('mg_laps_n', { n: lapData.race_laps }) : t('mg_unset');
  };
  lapsLine();

  $('#copy-token').onclick = async () => {
    try { await navigator.clipboard.writeText(c.app_token || ''); toast(t('copied')); }
    catch { prompt(t('copy'), c.app_token || ''); }
  };

  // ---- checkpoints ----
  // Render the join QR (a velogrip:// deep link that opens the app's Join-as-
  // checkpoint screen pre-filled with the code + this server's URL) and wire the
  // code copy button. Falls back silently if the QR lib failed to load.
  if (c.checkpoint_code) {
    const qrBox = $('#cp-qr');
    if (qrBox && typeof qrcode === 'function') {
      try {
        const base = location.origin + BASE;
        const payload = `velogrip://join?code=${c.checkpoint_code}&base=${encodeURIComponent(base)}`;
        const qr = qrcode(0, 'M');
        qr.addData(payload);
        qr.make();
        qrBox.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
        const svg = qrBox.querySelector('svg');
        if (svg) { svg.style.width = '100%'; svg.style.height = '100%'; svg.style.display = 'block'; }
      } catch { qrBox.remove(); }
    } else if (qrBox) { qrBox.remove(); }
    const codeCopy = $('#cp-code-copy');
    if (codeCopy) codeCopy.onclick = async () => {
      try { await navigator.clipboard.writeText(codeCopy.dataset.code); toast(t('copied')); }
      catch { prompt(t('copy'), codeCopy.dataset.code); }
    };
  }
  $('#add-checkpoint').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/contests/${c.id}/readers`, { method: 'POST', body: {
        role: 'checkpoint',
        name: $('#cp-name').value.trim(),
        location: $('#cp-location').value.trim(),
      }});
      toast(t('saved'));
      redraw();
    } catch (err) { toast(err.message, true); }
  };
  const lapForm = $('#lap-targets-form');
  if (lapForm) lapForm.onsubmit = async (e) => {
    e.preventDefault();
    const body = { lap_targets: {} };
    lapForm.querySelectorAll('.lap-target-input').forEach((inp) => {
      const v = parseInt(inp.value, 10);
      if (Number.isInteger(v) && v >= 1) body.lap_targets[inp.dataset.distance] = v;
    });
    try {
      const res = await api(`/contests/${c.id}/lap-targets`, { method: 'PATCH', body });
      // A count of 2+ turns lap recording on (server side); show it here too.
      if (res && res.record_laps_turned_on) {
        c.record_laps = 1;
        const box2 = $('#timing-settings') && $('#timing-settings').recordlaps;
        if (box2) { box2.checked = true; box2.dispatchEvent(new Event('change')); }
        toast(t('record_laps_auto_on'));
      } else toast(t('saved'));
    } catch (err) { toast(err.message, true); }
  };
  box.querySelectorAll('.cp-copy').forEach((btn) => {
    btn.onclick = async () => {
      try { await navigator.clipboard.writeText(btn.dataset.token); toast(t('copied')); }
      catch { prompt(t('copy'), btn.dataset.token); }
    };
  });
  box.querySelectorAll('.cp-del').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(t('delete_checkpoint_confirm', { name: btn.dataset.name }))) return;
      try { await api(`/contests/${c.id}/readers/${btn.dataset.id}`, { method: 'DELETE' }); redraw(); }
      catch (err) { toast(err.message, true); }
    };
  });
  box.querySelectorAll('.cp-import').forEach((input) => {
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      const form = new FormData();
      form.set('file', file);
      try {
        const r = await api(`/contests/${c.id}/readers/${input.dataset.id}/import-reads`, { method: 'POST', form });
        toast(t('reads_merged', { n: r.imported, s: r.skipped }) + (r.errors?.length ? ' — ' + r.errors[0] : ''));
        redraw();
      } catch (err) { toast(err.message, true); }
    };
  });
  // ---- checkpoint operators (share code access with a registered user) ----
  const pickBtn = $('#add-collab-pick');
  if (pickBtn) pickBtn.onclick = async () => {
    const sel = $('#collab-pick');
    if (!sel || !sel.value) return;
    try {
      await api(`/contests/${c.id}/collaborators`, { method: 'POST', body: { user_id: Number(sel.value) } });
      toast(t('operator_added'));
      redraw();
    } catch (err) { toast(serverSays(err.message), true); }
  };
  $('#add-collab').onsubmit = async (e) => {
    e.preventDefault();
    const email = $('#collab-email').value.trim();
    if (!email) return;
    try {
      await api(`/contests/${c.id}/collaborators`, { method: 'POST', body: { email } });
      toast(t('operator_added'));
      redraw();
    } catch (err) { toast(serverSays(err.message), true); }
  };
  box.querySelectorAll('.collab-del').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(t('remove_operator_confirm', { name: btn.dataset.name }))) return;
      try { await api(`/contests/${c.id}/collaborators/${btn.dataset.id}`, { method: 'DELETE' }); redraw(); }
      catch (err) { toast(err.message, true); }
    };
  });

  const reopenBtn = $('#reopen-race');
  if (reopenBtn) reopenBtn.onclick = async () => {
    if (!confirm(t('reopen_confirm'))) return;
    try {
      await api(`/contests/${c.id}/reopen`, { method: 'POST' });
      toast(t('reopened_ok'));
      redraw(); // re-render with the now-active status
    } catch (err) { toast(err.message, true); }
  };

  const schedForm = $('#schedule-form');
  // Same map picker the create form uses, so a race's location can be corrected
  // (or a duplicate pointed at a different venue) without recreating it.
  const schedMap = $('#sched-map');
  if (schedMap) schedMap.onclick = () => pickLocationOnMap((name) => { schedForm.location.value = name; });
  // Picking a start time defaults the end to start + 1.5h; the user can still
  // adjust the end afterwards.
  schedForm.start.addEventListener('change', () => {
    if (!schedForm.start.value) return;
    const s = new Date(schedForm.start.value);
    if (isNaN(s.getTime())) return;
    schedForm.end.value = toLocalInput(new Date(s.getTime() + 90 * 60 * 1000).toISOString());
  });
  schedForm.onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const start = new Date(f.start.value), end = new Date(f.end.value);
    if (isNaN(start) || isNaN(end)) { toast(t('invalid_dates'), true); return; }
    if (end <= start) { toast(t('end_after_start'), true); return; }
    try {
      await api(`/contests/${c.id}`, { method: 'PATCH', body: {
        start_at: start.toISOString(), end_at: end.toISOString(),
        location: f.location.value, sport: f.sport.value,
      } });
      toast(t('saved'));
      redraw(); // re-render with the new times
    } catch (err) { toast(err.message, true); }
  };

  // ---- CSV start-list import ----
  const csvFile = $('#csv-file');
  // Merge keeps whoever is already on the list; replace makes the race match the
  // file exactly, which is what you want after fixing a roster. With racers on
  // the list the choice is made after picking the file, seeing what each does.
  let csvReplace = false;
  $('#import-csv').onclick = () => { csvReplace = false; csvFile.click(); };
  $('#replace-csv').onclick = () => { csvReplace = true; csvFile.click(); };
  csvFile.onchange = async () => {
    const file = csvFile.files[0];
    if (!file) return;
    const send = (fields) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.set(k, v);
      form.set('file', file);
      return api(`/contests/${c.id}/startlist-file`, { method: 'POST', form });
    };
    try {
      let replace = csvReplace;
      if (tags.length) {
        const choice = await askImportMode(await send({ preview: 'true' }), csvReplace);
        if (!choice) return;
        replace = choice === 'replace';
      }
      const result = await send(replace ? { replace: 'true' } : {});
      toast((result.replaced ? t('replace_done', { n: result.imported, r: result.removed })
        : t('import_done', { n: result.imported, s: result.skipped }))
        + (result.errors.length ? ' — ' + result.errors[0] : ''), result.errors.length > 0);
      redraw();
    } catch (err) { toast(err.message, true); } finally {
      csvFile.value = '';
      csvReplace = false;
    }
  };

  // ---- results timed elsewhere (a league round run by someone else) ----
  const resultsFile = $('#results-file');
  $('#import-results').onclick = () => {
    if (!confirm(t('import_results_confirm'))) return;
    resultsFile.click();
  };
  resultsFile.onchange = async () => {
    const file = resultsFile.files[0];
    if (!file) return;
    try {
      const form = new FormData();
      form.set('file', file);
      const r = await api(`/contests/${c.id}/results-file`, { method: 'POST', form });
      toast(t('import_results_done', { f: r.finishers, s: r.statuses })
        + (r.errors.length ? ' — ' + r.errors[0] : ''), r.errors.length > 0);
      redraw();
    } catch (err) { toast(err.message, true); }
    resultsFile.value = '';
  };

  wireVisibility(c, () => redraw());

  // ---- corrected results: download the sheet, fix "Final result", upload ----
  const corrName = `${String(c.title || 'results').replace(/[\\/:*?"<>|]+/g, ' ').trim()} - results for correction.xlsx`;
  $('#corr-dl').onclick = () => downloadAuthed(`/contests/${c.id}/results-correction.xlsx`, corrName);
  const corrFile = $('#corr-file');
  const corrClear = $('#corr-clear');
  const showCorrCount = (n) => {
    corrClear.hidden = !n;
    corrClear.textContent = `↺ ${t('corr_clear', { n })}`;
    subOf('corrected').textContent = n ? t('mg_corr_n', { n }) : t('mg_corr');
  };
  api(`/contests/${c.id}/results-corrections`).then((r) => showCorrCount(r.count)).catch(() => {});
  $('#corr-up').onclick = () => corrFile.click();
  corrFile.onchange = async () => {
    const file = corrFile.files[0];
    if (!file) return;
    try {
      const form = new FormData();
      form.set('file', file);
      const r = await api(`/contests/${c.id}/results-corrections`, { method: 'POST', form });
      const li = (items) => items.map((x) => `<li>${x}</li>`).join('');
      const parts = [`<p class="corr-ok">✓ ${t('corr_done', { c: r.corrected, s: r.statuses, u: r.unchanged })}${r.with_laps ? ' · ' + t('corr_laps', { n: r.with_laps }) : ''}</p>`];
      if (r.conflicts.length) parts.push(`<p class="corr-warn">⚠️ ${t('corr_conflicts')}</p><ul>${li(r.conflicts.map((x) =>
        `#${esc(x.bib)} ${esc(x.name)}: <b dir="ltr">${esc(x.chosen)}</b> <span class="muted">· ${t('corr_instead')} ${x.others.map((o) => `<bdi dir="ltr">${esc(o)}</bdi>`).join(', ')}</span>`))}</ul>`);
      if (r.empty.length) parts.push(`<p class="corr-warn">⚠️ ${t('corr_empty')}: ${r.empty.map((b) => '#' + esc(b)).join(', ')}</p>`);
      if (r.unknown.length) parts.push(`<p class="corr-warn">⚠️ ${t('corr_unknown')}: ${r.unknown.map((b) => '#' + esc(b)).join(', ')}</p>`);
      if (r.errors.length) parts.push(`<p class="corr-warn">⚠️ ${t('corr_bad')}: ${r.errors.map(esc).join(' · ')}</p>`);
      $('#corr-result').innerHTML = `<div class="corr-summary">${parts.join('')}</div>`;
      showCorrCount(r.corrected + r.statuses);
      toast(t('corr_done', { c: r.corrected, s: r.statuses, u: r.unchanged }));
    } catch (err) { toast(err.message, true); }
    corrFile.value = '';
  };
  corrClear.onclick = async () => {
    if (!confirm(t('corr_clear_confirm'))) return;
    try {
      await api(`/contests/${c.id}/results-corrections`, { method: 'DELETE' });
      showCorrCount(0);
      $('#corr-result').innerHTML = '';
      toast(t('corr_cleared'));
    } catch (err) { toast(err.message, true); }
  };

  const exportBtn = $('#export-xlsx');
  if (exportBtn) exportBtn.onclick = () => downloadAuthed(`/contests/${c.id}/startlist.xlsx`,
    `${String(c.title || 'start list').replace(/[\\/:*?"<>|]+/g, ' ').trim()} - start list.xlsx`);

  $('#tag-form').onsubmit = async (e) => {
    e.preventDefault();
    const form = e.target;
    const epc = form.epc.value.trim() || (/^\d{1,10}$/.test(form.bib.value.trim())
      ? 'AA' + form.bib.value.trim().padStart(4, '0') : '');
    try {
      if (!epc) throw new Error(t('epc_or_bib'));
      await api(`/contests/${c.id}/tags`, { method: 'POST', body: {
        epc, epc2: form.epc2.value.trim(), bib: form.bib.value, participant: form.participant.value,
        category: form.category.value, wave_id: form.wave_id.value ? Number(form.wave_id.value) : null,
        source: 'web',
      }});
      redraw();
    } catch (err) { toast(err.message, true); }
  };
  box.querySelectorAll('.tag-del').forEach((btn) => {
    btn.onclick = async () => {
      // Deleting a racer takes their start-list entry (both chips) away.
      const a = tags.find((x) => x.epc === btn.dataset.epc) || {};
      if (!confirm(t('delete_racer_confirm', { bib: a.bib || '', name: a.participant || btn.dataset.epc }))) return;
      try {
        await api(`/contests/${c.id}/tags/${btn.dataset.epc}`, { method: 'DELETE' });
        redraw();
      } catch (err) { toast(err.message, true); }
    };
  });
  box.querySelectorAll('.tag-status').forEach((sel) => {
    sel.onchange = async () => {
      const a = tags[Number(sel.dataset.idx)];
      try {
        await api(`/contests/${c.id}/tags`, { method: 'POST', body: {
          epc: a.epc, bib: a.bib, participant: a.participant, category: a.category,
          distance: a.distance, team: a.team, gender: a.gender,
          wave_id: a.wave_id, racer_status: sel.value,
        }});
        toast('✓');
      } catch (err) { toast(err.message, true); }
    };
  });

  // Full inline edit of a racer (all columns).
  const tagsSearch = box.querySelector('#tags-search');
  wireRacerSearch(tagsSearch, tags, (i) => box.querySelector(`#racer-row-${i}`), tagsSearch && tagsSearch.parentElement.querySelector('.racer-search-count'));
  box.querySelectorAll('.tag-edit').forEach((btn) => {
    btn.onclick = () => {
      const a = tags[Number(btn.dataset.idx)];
      const row = box.querySelector(`#racer-row-${btn.dataset.idx}`);
      row.classList.remove('mg-racer'); // the edit form lays itself out
      row.innerHTML = racerEditForm(a, waves);
      const f = row.querySelector('.racer-edit');
      row.querySelector('.racer-cancel').onclick = () => redraw();
      row.querySelector('.racer-save').onclick = async () => {
        const participant = f.participant.value.trim();
        if (!participant) return toast(t('epc_or_bib'), true);
        const bib = f.bib.value.trim();
        const newEpc = (f.epc.value.trim() || (/^\d{1,10}$/.test(bib) ? 'AA' + bib.padStart(4, '0') : '')).toUpperCase();
        const newEpc2 = f.epc2.value.trim().toUpperCase();
        if (!newEpc) return toast(t('epc_or_bib'), true);
        const oldSet = new Set((a.epcs || [a.epc]).map((x) => x.toUpperCase()));
        const newSet = new Set([newEpc, ...(newEpc2 ? [newEpc2] : [])]);
        const sameChips = oldSet.size === newSet.size && [...oldSet].every((x) => newSet.has(x));
        try {
          // Changing the chip(s) means a new identity: drop the old racer first.
          if (!sameChips) await api(`/contests/${c.id}/tags/${a.epc}`, { method: 'DELETE' });
          const fresh = {
            bib, participant, category: f.category.value.trim(), distance: f.distance.value.trim(),
            team: f.team.value.trim(), gender: f.gender.value,
          };
          await api(`/contests/${c.id}/tags`, { method: 'POST', body: {
            epc: newEpc, epc2: newEpc2, ...fresh,
            wave_id: f.wave_id.value ? Number(f.wave_id.value) : null,
            racer_status: f.racer_status.value,
            // New chips re-create the row: it is still the same racer, from
            // wherever it first came.
            source: a.source || '',
          }});
          await offerLeagueCopies(c, a, fresh, {
            wave: (waves.find((w) => w.id === a.wave_id) || {}).name || '',
            wave_new: (waves.find((w) => String(w.id) === f.wave_id.value) || {}).name || '',
            status: a.racer_status || '', status_new: f.racer_status.value,
            chips: !sameChips,
          });
          redraw();
        } catch (err) { toast(err.message, true); }
      };
    };
  });

  $('#wave-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/contests/${c.id}/waves`, { method: 'POST', body: { name: e.target.name.value } });
      redraw();
    } catch (err) { toast(err.message, true); }
  };
  if ($('#wave-swap')) $('#wave-swap').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const name = (sel) => sel.options[sel.selectedIndex].text;
    if (!confirm(t('swap_waves_confirm', { a: name(f.a), b: name(f.b) }))) return;
    try {
      await api(`/contests/${c.id}/waves/swap`, { method: 'POST', body: { a: Number(f.a.value), b: Number(f.b.value) } });
      toast(t('swap_waves_done'));
      redraw();
    } catch (err) { toast(err.message, true); }
  };
  box.querySelectorAll('.wave-del').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(t('delete') + '?')) return;
      await api(`/contests/${c.id}/waves/${btn.dataset.id}`, { method: 'DELETE' });
      redraw();
    };
  });
  $('#delete-race').onclick = async () => {
    const typed = prompt(t('delete_race_confirm', { title: c.title }));
    if (typed === null) return;
    if (typed.trim() !== c.title) { toast(t('delete_race_mismatch'), true); return; }
    try {
      await api(`/contests/${c.id}`, { method: 'DELETE' });
      toast('🗑 ✓');
      location.hash = '#/';
    } catch (err) { toast(err.message, true); }
  };

  // Show the running-race lap warning the moment the box is ticked, not only
  // after a save — the organizer is deciding right now.
  const rlBox = $('#timing-settings') && $('#timing-settings').recordlaps;
  const rlWarn = $('#rl-warn');
  // The warning is about laps with no end: once every distance has a count
  // (its own, or the race-wide one) a rider stops at it and later reads are
  // ignored — a 5K at 1 lap beside a 10K at 2 is exactly what laps are for —
  // so it only shows while some distance would still count laps without limit.
  const syncRlWarn = () => {
    if (!rlWarn) return;
    const lapsOn = rlBox ? rlBox.checked : c.record_laps !== 0;
    const inputs = [...box.querySelectorAll('.lap-target-input')];
    const counted = Number(lapData.race_laps) >= 1
      || (inputs.length > 0 && inputs.every((inp) => Number(inp.value) >= 1));
    rlWarn.style.display = lapsOn && !counted ? '' : 'none';
    flag('waves', lapsOn && !counted);
  };
  if (rlBox) rlBox.addEventListener('change', syncRlWarn);
  syncRlWarn();
  // Same for the XCO pair, but it depends on two things in different cards —
  // the leader checkbox here and the lap counts further down — so it is kept in
  // step with both. Typing a count clears the warning immediately rather than
  // only after a save, because the lap-targets form does not re-render.
  const leBox = $('#timing-settings') && $('#timing-settings').leaderends;
  const lapWarn = $('#lap-warn');
  // Two ways the lap setup can be wrong, told apart because the fixes differ.
  //
  // A distance with no count of its own, and no race-wide count to fall back
  // on, has no target at all: the server scores it as unlimited laps while the
  // tablet returns MAX_VALUE, so those riders never finish on either side. That
  // is named per distance, because the organizer has to go and fill those in —
  // and it is not XCO-only, it breaks any race that records laps.
  //
  // With no target ANYWHERE there is nothing to name, and if the leader rule is
  // on it is also inert: the cutoff stays Infinity and the rule is skipped.
  // That one needs its own sentence, since the fix may be the race-wide count.
  //
  // Both read the live inputs, so the warning follows what is typed rather than
  // what was last saved.
  const syncLapWarn = () => {
    if (!lapWarn) return;
    const lapsOn = rlBox ? rlBox.checked : c.record_laps !== 0;
    const raceWide = Number(lapData.race_laps) >= 1;
    const inputs = [...box.querySelectorAll('.lap-target-input')];
    const filled = (inp) => Number(inp.value) >= 1;
    const missing = raceWide ? [] : inputs.filter((inp) => !filled(inp)).map((inp) => inp.dataset.distance);
    const leaderOn = leBox ? leBox.checked : !!c.leader_ends_race;

    let msg = '';
    if (lapsOn && missing.length) msg = t('laps_missing_warn', { list: missing.join(', ') });
    else if (lapsOn && leaderOn && !raceWide && !inputs.some(filled)) msg = t('leader_no_laps_warn');
    // textContent, not innerHTML: the distances are whatever the start list said.
    lapWarn.textContent = msg ? `⚠️ ${msg}` : '';
    lapWarn.style.display = msg ? '' : 'none';
    flag('laps', !!msg);
  };
  if (leBox) leBox.addEventListener('change', syncLapWarn);
  // The counts are required only while laps are being recorded, and that box is
  // in another card whose save does not re-render — so follow it live rather
  // than leaving a form that still demands a count for a race that has none.
  const syncLapsRequired = () => {
    const on = rlBox ? rlBox.checked : lapsRequired;
    box.querySelectorAll('.lap-target-input').forEach((inp) => {
      inp.required = on;
      if (!on) inp.setCustomValidity('');
    });
    box.querySelectorAll('.lap-req-star').forEach((el) => { el.style.display = on ? '' : 'none'; });
    const help = $('#laps-help');
    if (help) help.textContent = t(on ? 'laps_per_distance_help_required' : 'laps_per_distance_help');
  };
  if (rlBox) rlBox.addEventListener('change', () => { syncLapsRequired(); syncLapWarn(); });
  box.querySelectorAll('.lap-target-input').forEach((inp) => {
    // The browser's own "please fill out this field" says nothing about which
    // field or why, and this form is a row of identical number boxes.
    inp.addEventListener('invalid', () => inp.setCustomValidity(t('laps_required_msg')));
    inp.addEventListener('input', () => {
      inp.setCustomValidity(''); // or the field stays invalid after it is fixed
      syncLapWarn();
      syncRlWarn();
      lapsLine();
    });
  });
  syncLapWarn();
  $('#timing-settings').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/contests/${c.id}/timing-settings`, { method: 'PATCH', body: {
        suppress_secs: Number(e.target.suppress.value), min_lap_gap_secs: Number(e.target.lapgap.value),
        record_laps: e.target.recordlaps.checked,
        // The leader toggle only renders for XCO races; omit it otherwise.
        ...(e.target.leaderends ? { leader_ends_race: e.target.leaderends.checked } : {}),
      }});
      subOf('waves').textContent = wavesLine(e.target.recordlaps.checked);
      toast('✓');
    } catch (err) { toast(err.message, true); }
  };
}


// ---------- profile ----------

async function viewProfile(id) {
  const isMe = state.user && state.user.id === id;
  const data = await api(`/users/${id}/activity`).catch(async () => ({ user: await api(`/users/${id}`), created_contests: [], joined_contests: [], awards: [], private: true }));
  const u = data.user;
  const created = data.created_contests;
  const madeRow = (c) => {
    const d = toInstant(c.start_at), k = startListKind(c), run = isTimeOnlySport(c.sport), he = LANG === 'he' ? 'he-IL' : 'en-US';
    return `<a class="item pf-race" href="#/contest/${c.id}"><span class="hr-date"><b>${d.getDate()}</b><span>${esc(d.toLocaleDateString(he, { month: 'short' }))}</span>${d.getFullYear() === new Date().getFullYear() ? '' : `<span>${d.getFullYear()}</span>`}</span>
        <span class="item-t"><b>${esc(c.title)}</b><small>${run ? '🏃' : '🚵'} ${esc(sportLabel(c.sport))} · <span class="st-word ${k}">${t('sl_is_' + k)}</span></small></span><span class="muted" aria-hidden="true">${arrow()}</span></a>`;
  };
  const raceRow = (c, end) => `<a class="item pf-row" href="#/contest/${c.id}"><b>${esc(c.title)}</b>${end}</a>`;
  const list = (title, rows) => (rows.length ? `<h3 class="rp-sec">${title} <small>${rows.length}</small></h3><div class="item-grid">${rows.join('')}</div>` : '');
  main.innerHTML = `
    <div class="rp">
    <header class="rp-hero is-league is-run">
      <div class="pf-who">${avatar(u.avatar_url, u.name)}
        <div><h1>${esc(u.name)}</h1>
          <p>${[u.role === 'admin' ? `🛡 ${t('admin_label')}` : '', u.reputation !== undefined ? `⭐ ${u.reputation}` : '', esc(u.bio || '')].filter(Boolean).join(' · ')}</p></div></div>
      ${data.private || !created.length ? '' : `<div class="rp-stats"><div><b>${created.length}</b>${t('league_tab_races')}</div><div><b>${created.filter((c) => c.status === 'finished').length}</b>${t('sl_done')}</div></div>`}
    </header>
    ${isMe ? `<div class="pf-btns"><button class="btn small secondary" id="edit-profile">✏️ ${t('edit')}</button>
      <button class="btn small secondary" id="change-password">🔑 ${t('change_password')}</button>
      <button class="btn small secondary" id="export-data">⬇ ${t('export_my_data')}</button></div>` : ''}
    <div id="edit-box"></div>
    ${data.private ? '' : `${list(t('created_contests'), startListOrder(created).map(madeRow))}
      ${list(t('joined_contests'), data.joined_contests.map((c) => raceRow(c, '')))}
      ${list(t('wins_badges'), data.awards.map((a) => raceRow({ id: a.contest_id, title: a.contest_title }, `${MEDALS[a.rank] || '🎖'} ${esc(a.badge)}`)))}`}
    </div>`;

  const exportBtn = document.getElementById('export-data');
  if (exportBtn) exportBtn.onclick = async () => {
    const res = await fetch(`${BASE}/api/users/me/export`, { headers: { Authorization: `Bearer ${state.token}` } });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = 'my-data.json';
    a.click();
  };
  const pwBtn = document.getElementById('change-password');
  if (pwBtn) pwBtn.onclick = () => {
    document.getElementById('edit-box').innerHTML = `
      <form class="card mt form-narrow" id="password-form">
        <label for="pw-current">${t('current_password')}</label>
        <input id="pw-current" type="password" autocomplete="current-password">
        <label for="pw-new">${t('new_password')}</label>
        <input id="pw-new" type="password" autocomplete="new-password">
        <label for="pw-confirm">${t('confirm_password')}</label>
        <input id="pw-confirm" type="password" autocomplete="new-password">
        <button class="btn mt">${t('save')}</button>
      </form>`;
    document.getElementById('password-form').onsubmit = async (e) => {
      e.preventDefault();
      const current = document.getElementById('pw-current').value;
      const next = document.getElementById('pw-new').value;
      const confirm = document.getElementById('pw-confirm').value;
      if (next !== confirm) return toast(t('passwords_dont_match'), true);
      try {
        const { token } = await api('/users/me/password', { method: 'POST', body: {
          current_password: current, new_password: next,
        }});
        if (token) setSession(token, state.user); // the old one ended with the old password
        document.getElementById('edit-box').innerHTML = '';
        toast(t('password_changed'));
      } catch (err) { toast(err.message, true); }
    };
  };
  const editBtn = document.getElementById('edit-profile');
  if (editBtn) editBtn.onclick = () => {
    document.getElementById('edit-box').innerHTML = `
      <form class="card mt form-narrow" id="profile-form">
        <label for="p-name">${t('display_name')}</label><input id="p-name" value="${esc(u.name)}">
        <label for="p-username">${t('username_optional')}</label><input id="p-username" maxlength="30" value="${esc(u.username || '')}" placeholder="${t('username_ph')}">
        <label for="p-bio">${t('bio')}</label><textarea id="p-bio" rows="3">${esc(u.bio || '')}</textarea>
        <label for="p-avatar">${t('avatar_url')}</label><input id="p-avatar" value="${esc(u.avatar_url || '')}">
        <label><input type="checkbox" id="p-public" style="width:auto" ${u.is_public ? 'checked' : ''}> ${t('profile_public')}</label>
        <button class="btn mt">${t('save')}</button>
      </form>`;
    document.getElementById('profile-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const updated = await api('/users/me', { method: 'PATCH', body: {
          name: document.getElementById('p-name').value,
          username: document.getElementById('p-username').value.trim(),
          bio: document.getElementById('p-bio').value,
          avatar_url: document.getElementById('p-avatar').value,
          is_public: document.getElementById('p-public').checked,
        }});
        setSession(state.token, updated);
        viewProfile(id);
      } catch (err) { toast(err.message, true); }
    };
  };
}

// ---------- league standings ----------

// League management for the signed-in user (their own leagues + own races).
async function viewMyLeagues() {
  if (!state.user) { location.hash = '#/login'; return; }
  if (state.user.role !== 'admin') { location.hash = '#/'; return; } // admins manage leagues
  main.innerHTML = `
    <div class="rp" id="ml-box"></div>`;
  await renderLeagueManager(document.getElementById('ml-box'), 'mine', viewMyLeagues);
}

// Whether a league is a running one: its type says, else its races' sport.
const isRunLeague = (preset, sport) => (preset ? preset === 'running' : isTimeOnlySport(sport));
// The season as a bar: a piece per race, filled once it has been run.
const seasonBar = (cls) => `<span class="lg-segs" aria-hidden="true">${cls.map((c) => `<i${c ? ` class="${c}"` : ''}></i>`).join('')}</span>`;

function leagueCard(l) {
  const run = isRunLeague(l.preset, l.sport);
  const over = l.status === 'finished' || (l.race_count > 0 && l.finished_race_count === l.race_count);
  const kind = l.preset ? t('league_preset_' + l.preset) : l.sport ? sportLabel(l.sport) : '';
  const canDelete = state.user && (state.user.role === 'admin' || l.created_by === state.user.id);
  return `<a class="fc ${run ? 'is-run' : 'is-ride'}${l.is_test ? ' league-test' : ''}" href="#/league/${l.id}">
      <span class="fc-top"><span class="lgc-cup" aria-hidden="true">🏆</span>
        <span class="fc-t"><strong>${esc(l.name)}</strong>
          <small>${[kind && `${run ? '🏃' : '🚵'} ${esc(kind)}`, esc(l.season || ''), l.location && `📍 ${esc(shortPlace(l.location))}`].filter(Boolean).join(' · ')}</small></span>
        <span class="lgc-st${over ? '' : ' on'}">${over ? t('status_finished') : t('status_active')}</span></span>
      <span class="lgc-season">${seasonBar(Array.from({ length: l.race_count }, (_, i) => (i < l.finished_race_count ? 'x' : '')))}
        <small>${t('league_races_finished', { done: l.finished_race_count, total: l.race_count })} · 👥 ${l.racer_count} ${t('racers')}</small></span>
      <span class="fc-pod" data-top="${l.id}"></span>
      <span class="lgc-foot"><small>${t('organized_by')}: ${esc(l.organizer || 'VeloGrip')}</small>${l.is_test ? '' : `<em>${t('lg_full_table')} ${arrow()}</em>`}</span>
      ${canDelete ? `<span class="lgc-tools"><button class="btn small secondary league-manage">${t('league_manage')}</button>
        <button class="btn small danger league-del" data-id="${l.id}" data-name="${esc(l.name)}">${t('delete')}</button></span>` : ''}
      ${l.is_test ? `<span class="league-test-ribbon">🧪 ${t('league_test_pill')}</span>` : ''}
    </a>`;
}

async function viewLeagues() {
  const { leagues } = await api('/leagues');
  // Real leagues first; the test ones in a section of their own below, each
  // card marked (dashed frame, stripes, ribbon) — they used to sit among the
  // real leagues, told apart only by a small pill.
  const real = leagues.filter((l) => !l.is_test);
  const tests = leagues.filter((l) => l.is_test);
  const grid = (list) => `<div class="fin-grid lg-grid">${list.map(leagueCard).join('')}</div>`;
  main.innerHTML = `<div class="rp">
    <h1 class="fin-h">${t('leagues_title')}</h1>
    ${state.user && state.user.role === 'admin' ? `<p class="lg-mine"><a class="btn secondary" href="#/myleagues">➕ ${t('my_leagues_title')}</a></p>` : ''}
    ${real.length ? grid(real) : ''}
    ${tests.length ? `<h3 class="league-test-head">🧪 ${t('league_test_section', { n: tests.length })}</h3>
      <p class="muted league-test-note">${t('league_test_note')}</p>${grid(tests)}` : ''}
    ${leagues.length ? '' : `<p class="muted">${t('league_no_leagues')}</p>`}</div>`;

  // Who leads each: its table's first three teams, once they are in.
  leagues.filter((l) => l.finished_race_count).forEach(async (l) => {
    const data = await api(`/leagues/${l.id}/standings`).catch(() => null);
    const el = main.querySelector(`[data-top="${l.id}"]`);
    if (data && el) {
      el.innerHTML = data.teams.filter((x) => x.total > 0).slice(0, 3)
        .map((x, i) => `<span class="cw-r"><span>${MEDALS[i + 1]} ${esc(x.team)}</span><bdi>${x.total}</bdi></span>`).join('');
    }
  });

  // The manage/delete buttons live inside the card link — intercept their
  // clicks so they act instead of following the card to the standings page.
  main.querySelectorAll('.league-manage').forEach((btn) => {
    btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); location.hash = '#/myleagues'; });
  });
  main.querySelectorAll('.league-del').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault(); e.stopPropagation();
      if (!confirm(t('league_confirm_delete', { name: btn.dataset.name }))) return;
      try { await api(`/leagues/${btn.dataset.id}`, { method: 'DELETE' }); toast(t('league_deleted')); viewLeagues(); }
      catch (err) { toast(err.message, true); }
    });
  });
}

// What is being looked at in a league's own table: which distance, which
// group of it (rosterKeyOf), and a search. Kept while moving between its tabs.
const leagueView = { id: null, dist: null, group: '', q: '', info: false };

// The next race on the league's calendar: the soonest still ahead.
const nextLeagueRace = (races, now = Date.now()) => races
  .filter((r) => r.status !== 'finished' && Date.parse(r.start_at) > now)
  .sort((a, b) => Date.parse(a.start_at) - Date.parse(b.start_at))[0] || null;

async function viewLeague(id, tab) {
  const asked = location.hash; // a page left while its data was on the way draws nothing
  const data = await api(`/leagues/${id}/standings`).catch(() => null);
  if (location.hash !== asked) return;
  if (!data) { main.innerHTML = emptyPage({ title: t('league_not_found'), href: '#/leagues', label: t('nav_leagues') }); return; }
  const { league, races, individual, teams, meta } = data;
  currentLeague = data; // drives the team-members / racer detail modals
  const opened = leagueView.id !== id;
  if (opened) Object.assign(leagueView, { id, dist: null, group: '', q: '', info: false });
  if (!['teams', 'individual', 'races'].includes(tab)) tab = 'teams';
  const next = nextLeagueRace(races);
  const done = races.filter((r) => r.status === 'finished').length;
  const run = isRunLeague(league.preset, meta.sport);
  const canManage = state.user && (state.user.role === 'admin' || league.created_by === state.user.id);
  const kind = league.preset ? t('league_preset_' + league.preset) : meta.sport ? sportLabel(meta.sport) : t('nav_leagues');
  const day = next && new Date(next.start_at);
  const box = (n, label) => `<div><b><bdi>${n}</bdi></b>${label}</div>`;
  const pdf = (table, label) => `<button data-pdf="${table}" title="${t(table === 'team' ? 'team_pdf' : 'individual_pdf')}">⬇ ${label}</button>`;

  main.innerHTML = `
    <div class="rp">
      <header class="rp-hero is-league ${run ? 'is-run' : 'is-ride'}">
        <div class="rp-title">
          <a class="rp-back" href="#/leagues"><span aria-hidden="true">${LANG === 'he' ? '→' : '←'}</span> ${t('leagues_title')}</a>
          <div class="rp-kind"><span>🏆 ${esc(kind)}</span>${meta.location ? `<span>📍 ${esc(shortPlace(meta.location))}</span>` : ''}${league.is_test ? `<span>🧪 ${t('league_test_pill')}</span>` : ''}</div>
          <h1>${esc(league.name)}</h1>
          <p>${[esc(league.season || ''), !races.length ? '' : done === races.length ? t('lg_final') : done ? t('lg_after', { n: done, m: races.length }) : t('lg_not_yet')].filter(Boolean).join(' · ')}</p>
        </div>
        <div class="rp-facts">
          ${races.length ? `<div class="lg-season">${seasonBar(races.map((r) => (r.status === 'finished' ? 'x' : r === next ? 'n' : '')))}
            <div class="lg-rounds">${races.map((r) => `<span${r === next ? ' class="n"' : ''}>R${r.round}</span>`).join('')}</div></div>` : ''}
          <div class="rp-stats">${box(meta.racer_count, t('racers'))}${teams.length ? box(teams.length, t('lg_teams')) : ''}${next ? box(`${day.getDate()}.${day.getMonth() + 1}`, t('lg_next')) : box(races.length, t('league_tab_races'))}</div>
        </div>
      </header>
      <div class="rp-grid">
        <div class="rp-top">
          <nav class="rp-seg" aria-label="${esc(league.name)}">${[['teams', 'league_tab_teams'], ['individual', 'league_tab_individual'], ['races', 'league_tab_races']]
    .map(([k, key]) => `<a href="#/league/${id}/${k}"${tab === k ? ' class="on" aria-current="page"' : ''}>${t(key)}</a>`).join('')}</nav>
          <div class="rp-act">
            <button class="rp-info-btn" id="lg-info-btn" aria-expanded="${leagueView.info}" aria-controls="lg-info">ⓘ ${t('league_info')} <i aria-hidden="true">▾</i></button>
            <span class="lg-pdfs">${tab === 'races' ? pdf('individual', t('individual_pdf')) + pdf('team', t('team_pdf')) : pdf(tab === 'teams' ? 'team' : 'individual', 'PDF')}</span>
          </div>
        </div>
        <aside class="rp-info${leagueView.info ? ' open' : ''}" id="lg-info">${leagueInfoList(league, meta)}</aside>
        <div class="rp-body">
          ${canManage ? `<div class="rp-org"><h2>🔒 ${t('rp_org_tools')}</h2><div><a href="#/myleagues">⚙️ ${t('league_manage')}</a></div></div>` : ''}
          ${tab === 'races' ? '' : `<p class="muted rp-note lg-hint">${t('league_view_hint')}</p>`}
          ${tab === 'individual' && data.star ? '<div id="lg-star"></div>' : ''}
          <div id="lgbody"></div>
        </div>
      </div>
    </div>`;
  if (opened) window.scrollTo(0, 0);
  document.getElementById('lg-info-btn').onclick = (e) => {
    leagueView.info = !leagueView.info;
    e.currentTarget.setAttribute('aria-expanded', String(leagueView.info));
    document.getElementById('lg-info').classList.toggle('open', leagueView.info);
  };
  main.querySelectorAll('[data-pdf]').forEach((b) => {
    b.onclick = () => downloadAuthed(`/leagues/${id}/standings?format=pdf&table=${b.dataset.pdf}`, `league-${id}-${b.dataset.pdf}.pdf`);
  });

  const starBox = document.getElementById('lg-star');
  if (starBox) wireLeagueStar(starBox, id, data.star, run);

  const body = document.getElementById('lgbody');
  if (tab === 'teams') body.innerHTML = leagueTeamsTable(teams, races);
  else if (tab === 'races') {
    body.innerHTML = leagueRacesList(races, teams);
    body.querySelectorAll('.lg-tp').forEach((b) => {
      b.onclick = () => downloadAuthed(`/contests/${b.dataset.id}/race-results?format=pdf&doc=teampoints`, `team-points-${b.dataset.id}.pdf`);
    });
  } else {
    const groups = withUnscored(individual, data.roster);
    body.innerHTML = '<div id="lg-filters"></div><div id="lg-list"></div>';
    const filters = document.getElementById('lg-filters'), list = document.getElementById('lg-list');
    const drawList = () => { list.innerHTML = leagueIndividualList(groups, races); };
    const draw = () => { filters.innerHTML = leagueFilters(groups); drawList(); };
    draw();
    body.addEventListener('click', (e) => {
      const dist = e.target.closest('[data-ldist]'), group = e.target.closest('[data-lgroup]');
      if (dist) Object.assign(leagueView, { dist: dist.dataset.ldist, group: '', q: '' });
      else if (group) Object.assign(leagueView, { group: group.dataset.lgroup, q: '' });
      else return;
      draw();
      // "All 23" sits at a group's end; what it opens starts above it.
      if (group && group.classList.contains('lg-more')) document.querySelector('.rp-top').scrollIntoView();
    });
    // Only the list is redrawn, so the search keeps its cursor.
    body.addEventListener('input', (e) => { leagueView.q = e.target.value; drawList(); });
  }
  wireLeagueLinks(body); // clickable racer / team names -> detail modals
}

// The season's outstanding rider, above the riders' standings (the rulebook's
// terms: server/league-star.js). Everyone sees who qualifies so far, then the
// one picked. The manager alone gets the switch that shows or hides it, and
// once the season is over, the list to pick from.
const STAR_TOP = 3; // of those in the running, before "all of them" is asked for
function leagueStarHtml(star, run, all) {
  const word = (key, c) => t(`star_${key}${run ? '_run' : ''}${c && isFemaleW(c.gender) ? '_f' : ''}`);
  const dists = new Set(star.candidates.map((c) => c.distance || ''));
  const group = (c) => `${dists.size > 1 && c.distance ? `${esc(c.distance)} · ` : ''}<bdi>${esc(leagueGroupName(c))}</bdi>`;
  const team = (c) => (c.team ? `<bdi>${esc(c.team)}</bdi> · ` : '');
  const stats = (c) => `${t(c.wins === 1 ? 'star_win' : 'star_wins', { n: c.wins })} · ${t('star_pts', { n: c.total })}`;
  const won = (c) => `<bdi dir="ltr">${c.wins}/${star.done}</bdi> ${t('star_wins_l')}`;
  const sw = !star.manage ? '' : `<label class="me-kind star-sw"><span><strong>🔒 ${word('show')}</strong><small class="${star.on ? 'on' : ''}">${t(star.on ? 'star_is_on' : 'star_is_off')}</small></span>
    <input type="checkbox" role="switch" data-star-on ${star.on ? 'checked' : ''}></label>`;
  // To pick from: only those who qualify, and why the others do not.
  const free = star.candidates.filter((c) => c.ok && !c.barred);
  const pick = !star.manage || !star.over ? '' : `<section class="star is-org"><h3><span>${word('pick')}</span><small>${t('star_org_only')}</small></h3>
    <p>${t(free.length ? 'star_pick_hint' : 'star_none_fit')}</p>
    <ol>${star.candidates.map((c) => {
    const can = c.ok && !c.barred, name = `star-${esc(c.bib)}`;
    return `<li class="${can ? '' : 'no'}"><input type="radio" name="star" id="${name}" value="${esc(c.bib)}" ${can ? '' : 'disabled'} ${star.winner && star.winner.bib === c.bib ? 'checked' : ''}>
      <label for="${name}"><b>${esc(c.name || c.bib)}</b><small>${group(c)} · ${can ? stats(c) : c.barred ? t('star_barred') : won(c)}</small></label>
      ${c.ok ? `<button data-star-bar="${esc(c.bib)}" data-out="${c.barred ? '' : 1}">${t(c.barred ? 'star_unbar' : 'star_bar')}</button>` : ''}</li>`;
  }).join('')}</ol>
    ${free.length ? `<div class="star-btns"><button class="btn" data-star-save>${t('star_save')}</button>${star.winner ? `<button class="btn secondary" data-star-clear>${t('star_clear')}</button>` : ''}</div>` : ''}</section>`;
  // One more behind the button is no reason for a button.
  const many = free.length > STAR_TOP + 1, shown = many && !all ? free.slice(0, STAR_TOP) : free;
  const w = star.winner;
  const card = !star.on ? '' : w ? `<section class="star is-won"><h3><span>⭐ ${word('season', w)}</span></h3>
      <div class="star-w"><i aria-hidden="true">🏆</i><b>${racerLink(w.bib, w.name || w.bib)}</b><small><bdi>#${esc(w.bib)}</bdi> · ${team(w)}${group(w)}</small></div>
      <div class="star-n"><div><b dir="ltr">${w.wins}/${star.done}</b>${t('star_wins_l')}</div><div><b>${w.total}</b>${t('star_pts_l')}</div></div></section>`
    : `<section class="star"><h3><span>⭐ ${word('cand')}</span>${star.done ? `<small>${t('star_after', { n: star.done, m: star.total })}</small>` : ''}</h3>
      <p>${t('star_rule', { n: star.total })}</p>
      ${free.length ? `<ol>${shown.map((c) => `<li><div><b>${racerLink(c.bib, c.name || c.bib)}</b><small>${group(c)} · ${team(c)}${t('star_pts', { n: c.total })}</small></div>
        <em>✓ ${won(c)}</em></li>`).join('')}</ol>${many ? `<button class="star-all" data-star-all aria-expanded="${!!all}">${all ? t('star_less') : t('star_all', { n: free.length })}</button>` : ''}` : `<p><b>${t(star.done ? 'star_nobody' : 'league_no_scores')}</b></p>`}</section>`;
  return sw + pick + card;
}

function wireLeagueStar(box, id, star, run) {
  let all = false;
  const draw = () => { box.innerHTML = leagueStarHtml(star, run, all); };
  const save = async (body, said) => {
    try {
      ({ star } = await api(`/leagues/${id}/star`, { method: 'PATCH', body }));
      toast(said);
    } catch (err) { toast(err.message, true); }
    draw();
  };
  draw();
  wireLeagueLinks(box);
  box.addEventListener('change', (e) => {
    if (e.target.matches('[data-star-on]')) save({ on: e.target.checked }, t(e.target.checked ? 'star_said_on' : 'star_said_off'));
  });
  box.addEventListener('click', (e) => {
    const bar = e.target.closest('[data-star-bar]');
    if (e.target.closest('[data-star-all]')) {
      all = !all;
      draw();
      box.querySelector('[data-star-all]').focus({ preventScroll: true });
    } else if (bar) save({ barred: { bib: bar.dataset.starBar, on: !!bar.dataset.out } }, t('star_saved'));
    else if (e.target.closest('[data-star-clear]')) save({ bib: '' }, t('star_saved'));
    else if (e.target.closest('[data-star-save]')) {
      const picked = box.querySelector('[name=star]:checked');
      if (!picked) toast(t('star_pick_one'), true);
      else save({ bib: picked.value }, t(star.on ? 'star_said_picked' : 'star_said_kept'));
    }
  });
}

// Everything known about a league, beside its tables: open on a wide screen,
// behind a button on a phone.
function leagueInfoList(league, meta) {
  const bestN = league.settings && league.settings.individual_best_n;
  const rows = [
    ...(meta.sport ? [[t('sport'), esc(sportLabel(meta.sport))]] : []),
    ...(meta.location ? [[t('location'), `${esc(shortPlace(meta.location))} <a href="https://www.google.com/maps/search/${encodeURIComponent(meta.location)}" target="_blank" rel="noopener">${t('view_on_map')}</a>`]] : []),
    [t('series_type'), bestN ? t('series_type_points_n', { n: bestN, m: meta.race_count }) : t('series_type_points')],
    [t('series_races'), meta.race_count],
    [t('completed_races'), meta.finished_race_count],
    [t('racers'), meta.racer_count],
    ...(meta.updated_at ? [[t('updated_label'), fmtDate(meta.updated_at)]] : []),
    [t('organized_by'), esc(meta.organizer || 'VeloGrip')],
  ];
  return `<h2>${t('league_info')}</h2><dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
}

// Riders on a league start list with no points yet: added at the bottom of
// their category (a category of their own if nobody in it has scored), marked
// `unscored` so they render greyed with no place.
function rosterKeyOf(r) { return `${r.distance || ''}|${r.gender || ''}|${r.category || ''}`; }
function unscoredRiders(individual, roster) {
  const scored = new Set();
  for (const g of individual) for (const r of g.rows) scored.add(r.bib);
  return (roster || []).filter((r) => !scored.has(r.bib));
}
function withUnscored(individual, roster) {
  const groups = individual.map((g) => ({ ...g, rows: g.rows.slice() }));
  const byKey = new Map(groups.map((g) => [rosterKeyOf(g), g]));
  const extra = unscoredRiders(individual, roster)
    .sort((a, b) => String(a.bib).localeCompare(String(b.bib), undefined, { numeric: true }));
  if (!extra.length) return groups;
  for (const r of extra) {
    const key = rosterKeyOf(r);
    if (!byKey.has(key)) {
      const g = { distance: r.distance, gender: r.gender, category: r.category, rows: [] };
      byKey.set(key, g); groups.push(g);
    }
    byKey.get(key).rows.push({ bib: r.bib, name: r.name, team: r.team, per_race: {}, counted_ids: [], total: 0, unscored: true });
  }
  groups.sort((a, b) => String(a.distance || '').localeCompare(String(b.distance || ''), undefined, { numeric: true })
    || String(a.gender || '').localeCompare(String(b.gender || ''))
    || compareCategories(a.category, b.category));
  return groups;
}

// A group's name without its distance: "נשים עד 44" already says who it is for,
// "עד 44" needs the gender beside it.
function leagueGroupName(g) {
  const gender = g.gender ? t(isFemaleW(g.gender) ? 'female' : 'male') : '';
  if (!g.category) return gender || t('overall');
  const says = String(g.category).split(/\s+/).some((w) => isFemaleW(w) || isMaleW(w) || /^(נערות|נערים|ילדות|ילדים)$/.test(w));
  return gender && !says ? `${gender} ${g.category}` : g.category;
}

const LEAGUE_GROUP_TOP = 5; // riders shown of each group before one is picked

function leagueFilters(groups) {
  if (!groups.length) return '';
  const dists = [...new Set(groups.map((g) => g.distance || ''))];
  if (!dists.includes(leagueView.dist)) Object.assign(leagueView, { dist: dists[0], group: '' });
  const inDist = (d) => groups.filter((g) => (g.distance || '') === d);
  const count = (d) => inDist(d).reduce((n, g) => n + g.rows.length, 0);
  const on = (yes) => (yes ? ' class="on" aria-pressed="true"' : '');
  return `${dists.length < 2 ? '' : `<div class="rp-dists">${dists.map((d) => `<button data-ldist="${esc(d)}"${on(d === leagueView.dist)}>${esc(d || t('overall'))}<small>${count(d)} ${t('racers')}</small></button>`).join('')}</div>`}
    <div class="rp-search"><input type="search" id="lg-q" value="${esc(leagueView.q)}" placeholder="🔍 ${t('racer_search_ph')}" aria-label="${t('racer_search_ph')}" autocomplete="off"></div>
    <div class="rp-chips"><button data-lgroup=""${on(!leagueView.group)}>${t('rp_everyone')}</button>${inDist(leagueView.dist)
    .map((g) => `<button data-lgroup="${esc(rosterKeyOf(g))}"${on(leagueView.group === rosterKeyOf(g))}><bdi>${esc(leagueGroupName(g))}</bdi></button>`).join('')}</div>`;
}

// The riders' standings, a section per group: the first few of each, or all of
// the one picked. A search looks through every distance and group, and never
// changes a place.
function leagueIndividualList(groups, races) {
  if (!groups.length) return `<p class="muted">${t('league_no_scores')}</p>`;
  const q = leagueView.q.trim().toLowerCase().replace(/^#/, '');
  // Only rounds that have been run: a round still to come is not a score yet.
  const run = races.filter((r) => !r.hidden && r.status === 'finished');
  const row = (r, place) => {
    const counted = new Set(r.counted_ids || []);
    return `<li class="rr ${r.unscored ? 'out' : place <= 3 ? `p${place}` : ''}">
      <span class="rr-rk">${r.unscored ? '–' : place}</span>
      <div class="rr-who"><b>${racerLink(r.bib, r.name || r.bib)}</b>${r.bib ? ` <span class="rr-bib"><bdi>#${esc(r.bib)}</bdi></span>` : ''}<small>${teamLink(r.team)}</small></div>
      <div class="lgi-mv">${r.unscored ? '' : leagueMove(r, place)}</div>
      <div class="lgi-r">${run.map((x) => {
    const pts = (r.per_race || {})[x.contest_id];
    return `<span class="${pts == null ? 'none' : counted.has(x.contest_id) ? '' : 'drop'}" title="${esc(x.title)}"><small>R${x.round}</small> <bdi>${pts ?? '–'}</bdi></span>`;
  }).join('')}</div>
      <b class="lgi-t">${r.unscored ? 0 : r.total}</b></li>`;
  };
  const shown = q ? groups : groups.filter((g) => (g.distance || '') === leagueView.dist && (!leagueView.group || rosterKeyOf(g) === leagueView.group));
  const html = shown.map((g) => {
    const hits = g.rows.map((r, i) => [r, i + 1]).filter(([r]) => racerMatches({ bib: r.bib, participant: r.name }, q));
    if (!hits.length) return '';
    // One more behind the button is no reason for a button.
    const cut = !q && !leagueView.group && hits.length > LEAGUE_GROUP_TOP + 1 ? LEAGUE_GROUP_TOP : hits.length;
    return `<h3 class="rp-sec"><span>${q && g.distance ? `${esc(g.distance)} · ` : ''}<bdi>${esc(leagueGroupName(g))}</bdi></span> <small>${g.rows.length}</small></h3>
      <ol class="rr-list">${hits.slice(0, cut).map(([r, place]) => row(r, place)).join('')}</ol>
      ${cut < hits.length ? `<button class="lg-more" data-lgroup="${esc(rosterKeyOf(g))}">${t('rp_all_n', { n: hits.length })} ${arrow()}</button>` : ''}`;
  }).join('');
  return `<div class="lgi">${html || `<p class="muted rp-note">${t('rp_no_match')}</p>`}
    ${/class="drop"/.test(html) ? `<p class="muted rp-note">${t('league_dropped_note')}</p>` : ''}</div>`;
}

// The team standings as a leaderboard: a medal disc for the top three (👑
// for the leader), each team's move since the round before (▲/▼), its points
// round by round as small bars (a dropped round faded), and the total.
function leagueMove(row, place) {
  if (row.prev_place == null) return row.total ? `<span class="lg-mv new" title="${t('league_move_new')}">●</span>` : '<span class="lg-mv"></span>';
  const d = row.prev_place - place;
  if (d > 0) return `<span class="lg-mv up" title="${t('league_move_up', { n: d })}"><bdi dir="ltr">▲${d}</bdi></span>`;
  if (d < 0) return `<span class="lg-mv dn" title="${t('league_move_down', { n: -d })}"><bdi dir="ltr">▼${-d}</bdi></span>`;
  return '<span class="lg-mv eq">—</span>';
}
function leagueTeamsTable(teams, races) {
  if (!teams.length) return `<p class="muted">${t('league_no_scores')}</p>`;
  const max = Math.max(1, ...teams.flatMap((x) => Object.values(x.per_race || {})));
  // Only rounds that have been run: a round still to come is not a score yet.
  const shown = races.filter((r) => !r.hidden && r.status === 'finished');
  return `<div class="lg-board">${teams.map((row, i) => {
      const place = i + 1;
      const counted = new Set(row.counted_ids || []);
      const bars = shown.map((r) => {
        const v = (row.per_race || {})[r.contest_id];
        const h = v == null ? 3 : Math.max(3, Math.round((v / max) * 26));
        return `<i class="${v == null ? 'none' : counted.has(r.contest_id) ? '' : 'drop'}" style="height:${h}px" title="R${r.round}: ${v ?? '–'}"></i>`;
      }).join('');
      const per = shown.map((r) => `<bdi>R${r.round} ${(row.per_race || {})[r.contest_id] ?? '–'}</bdi>`).join(' · ');
      return `<div class="lg-row ${place <= 3 ? 't' + place : ''}" style="animation-delay:${Math.min(i, 12) * 0.04}s">
        <span class="lg-rk">${place}</span>
        <span class="lg-nm">${teamLink(row.team)}${place === 1 ? ' <span aria-hidden="true">👑</span>' : ''}<small>${per}</small></span>
        ${leagueMove(row, place)}
        <span class="lg-spark" aria-hidden="true">${bars}</span>
        <b class="lg-tot">${row.total}</b>
      </div>`;
    }).join('')}</div>
    <p class="muted" style="font-size:12.5px">${t('league_dropped_note_team')}</p>`;
}

// A league race's live status: finished, active (now within the event window),
// scheduled (before it starts) or awaiting results (window passed, not posted).
function leagueRaceStatus(r) {
  if (r.status === 'finished') return { cls: 'finished', label: t('status_finished') };
  const now = Date.now();
  const start = new Date(r.start_at).getTime();
  const end = r.end_at ? new Date(r.end_at).getTime() : start;
  if (now >= start && now <= end) return { cls: 'live', label: t('league_race_active') };
  if (now < start) return { cls: 'tag', label: t('league_race_scheduled') };
  return { cls: 'awaiting', label: t('league_race_awaiting') };
}

// "Today", "tomorrow", "in 21 days": from the calendar, not from the hour.
function daysAhead(iso, now = new Date()) {
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const n = Math.round((midnight(new Date(iso)) - midnight(now)) / 864e5);
  return n <= 0 ? t('lg_today') : n === 1 ? t('lg_tomorrow') : t('lg_in_days', { n });
}

// The league's rounds down a line: what was run and which team took it, what
// comes next and when.
function leagueRacesList(races, teams) {
  if (!races.length) return `<p class="muted">${t('league_no_races_attached')}</p>`;
  const next = nextLeagueRace(races);
  return `<ol class="lgr">${races.map((r) => {
    const s = leagueRaceStatus(r);
    const done = r.status === 'finished', open = done && !r.hidden;
    const d = new Date(r.start_at);
    const pts = (x) => (x.per_race || {})[r.contest_id];
    const best = open ? Math.max(0, ...teams.map((x) => pts(x) || 0)) : 0;
    const won = best ? teams.filter((x) => pts(x) === best) : []; // level on points: both
    const notes = [done ? '' : esc(fmtRaceDate(r.start_at)), r.private && !r.hidden ? t('private_badge') : '',
      r.external_results && !r.hidden ? `<span title="${t('external_note')}">📄 ${t('external_results')}</span>` : ''].filter(Boolean);
    return `<li class="${done ? 'done' : r === next ? 'next' : ''}"><span class="lgr-n">R${r.round}</span>
      <div class="lgr-c">
        ${Number.isNaN(d.getTime()) ? '<span></span>' : `<span class="hr-date"><b>${d.getDate()}</b><span>${esc(d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { month: 'short' }))}</span></span>`}
        <div class="lgr-t">${r.hidden ? `<b>${esc(r.title)}</b>` : `<a href="#/results/${r.contest_id}">${esc(r.title)}</a>`}
          ${notes.length ? `<small>${notes.join(' · ')}</small>` : ''}
          ${won.length ? `<small class="lgr-won">🥇 ${won.map((x) => `<bdi>${teamLink(x.team)}</bdi>`).join(', ')} · <b>${best}</b> ${t('league_points')}</small>` : ''}</div>
        <div class="lgr-e"><span class="lgr-s ${r.hidden ? '' : s.cls}">${r.hidden ? t('private_review') : r === next && s.cls === 'tag' ? daysAhead(r.start_at) : s.label}</span>
          ${open ? `<button class="lg-tp-btn lg-tp" data-id="${r.contest_id}" title="${t('team_points_pdf_hint')}" aria-label="${t('team_points_pdf')}">⬇ ${t('team_points_col')}</button>` : ''}</div>
      </div></li>`;
  }).join('')}</ol>`;
}

// ---------- league detail modals ----------
// The standings payload already carries every rider (bib/name/team/per_race/
// total) and each team's totals, so team-roster and racer season-card views are
// built entirely client-side from `currentLeague` — no extra API calls.

let currentLeague = null; // {league, races, individual, teams} of the open league page

function racerLink(bib, label) {
  if (!bib) return esc(label || ''); // no bib -> not tracked across the season, not clickable
  return `<a class="lglink" role="button" tabindex="0" data-racer="${esc(bib)}">${esc(label || bib)}</a>`;
}
function teamLink(team) {
  const name = String(team || '').trim();
  if (!name) return '';
  return `<a class="lglink" role="button" tabindex="0" data-team="${esc(name)}">${esc(name)}</a>`;
}

// Delegate clicks/keydowns on racer & team links within a container to the modals.
function wireLeagueLinks(container) {
  container.addEventListener('click', (e) => {
    const el = e.target.closest('[data-racer],[data-team]');
    if (!el) return;
    e.preventDefault();
    if (el.dataset.racer) openRacerModal(el.dataset.racer);
    else openTeamModal(el.dataset.team);
  });
  container.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target.closest('[data-racer],[data-team]');
    if (!el) return;
    e.preventDefault();
    if (el.dataset.racer) openRacerModal(el.dataset.racer);
    else openTeamModal(el.dataset.team);
  });
}

function closeModal() {
  const ex = document.getElementById('modal-root');
  if (ex) ex.remove();
}

// onBack (optional): when the modal was reached by drilling in (racer -> team ->
// racer …), a "back" button in the header returns to the previous card.
function openModal(title, bodyHtml, onBack) {
  closeModal(); // one modal at a time; opening a team from a racer card replaces it
  const backGlyph = LANG === 'he' ? '→' : '←';
  const backBtn = onBack ? `<button class="modal-back" aria-label="${t('back')}">${backGlyph} ${t('back')}</button>` : '';
  const root = document.createElement('div');
  root.id = 'modal-root';
  root.className = 'modal-backdrop';
  root.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head">${backBtn}<h3>${title}</h3>
        <button class="modal-close" aria-label="${t('close')}">✕</button></div>
      <div class="modal-body">${bodyHtml}</div>
    </div>`;
  document.body.appendChild(root);
  root.addEventListener('click', (e) => { if (e.target === root) closeModal(); });
  root.querySelector('.modal-close').onclick = closeModal;
  if (onBack) root.querySelector('.modal-back').onclick = () => onBack();
  // Following a race link navigates away, so drop the modal first.
  root.querySelectorAll('a[href^="#/"]').forEach((a) => a.addEventListener('click', closeModal));
  return root;
}

// Wire the racer/team drill-in links inside a modal, passing `backToSelf` so the
// opened card can return here. (Standings tables use wireLeagueLinks, top-level.)
function wireModalLinks(root, backToSelf) {
  const go = (el) => {
    if (el.dataset.racer) openRacerModal(el.dataset.racer, backToSelf);
    else if (el.dataset.team) openTeamModal(el.dataset.team, backToSelf);
  };
  root.querySelectorAll('[data-racer],[data-team]').forEach((el) => {
    el.addEventListener('click', (e) => { e.preventDefault(); go(el); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(el); } });
  });
}

const modalTiles = (list) => `<div class="rp-tiles">${list.map(([n, label]) => `<div><b><bdi>${n}</bdi></b>${label}</div>`).join('')}</div>`;
const leagueStatuses = (bib) => ((currentLeague.roster || []).find((r) => r.bib === bib) || {}).statuses || {};
const groupLine = (g) => [g.distance && esc(g.distance), esc(leagueGroupName(g))].filter(Boolean).join(' · ');
// How a race went for a rider with no points in it: DNF / DNS / DSQ, or "–"
// (not on its start list).
const noPoints = (st) => (['DNF', 'DNS', 'DSQ'].includes(st) ? st : '–');

// A team: its place and points, then every rider of it with what each finished
// race gave — and those on a league start list who have not scored yet, so it
// is the whole team. `back` (optional): reopen the card we drilled in from.
function openTeamModal(team, back) {
  if (!currentLeague) return;
  const scored = currentLeague.individual
    .flatMap((g) => g.rows.filter((r) => String(r.team || '').trim() === team).map((r) => ({ ...r, group: g })))
    .sort((a, b) => b.total - a.total);
  const unscored = unscoredRiders(currentLeague.individual, currentLeague.roster)
    .filter((r) => r.team === team)
    .sort((a, b) => String(a.bib).localeCompare(String(b.bib), undefined, { numeric: true }))
    .map((r) => ({ ...r, per_race: {}, counted_ids: [], group: r }));
  const raced = currentLeague.races.filter((r) => r.status === 'finished' && !r.hidden);
  const row = currentLeague.teams.find((x) => x.team === team);
  let dropped = false;
  const chip = (m, r) => {
    const pts = m.per_race[r.contest_id];
    const drop = pts !== undefined && !m.counted_ids.includes(r.contest_id);
    if (drop) dropped = true;
    return `<span class="${pts === undefined ? 'none' : drop ? 'drop' : ''}" title="${esc(r.title)}"><small>R${r.round}</small> <bdi>${pts ?? noPoints(leagueStatuses(m.bib)[r.contest_id])}</bdi></span>`;
  };
  const list = (rows, off) => `<ol class="mm-l">${rows.map((m) => `<li${off ? ' class="off"' : ''}><span class="sl-bib">#${esc(m.bib)}</span>
      <div class="item-t"><b>${racerLink(m.bib, m.name || m.bib)}</b><small>${groupLine(m.group)}</small>
        ${raced.length ? `<div class="lgi-r">${raced.map((r) => chip(m, r)).join('')}</div>` : ''}</div>
      <b class="lgi-t">${off ? '–' : m.total}</b></li>`).join('')}</ol>`;
  const html = `<div class="rp mw">
      ${modalTiles([[row ? currentLeague.teams.indexOf(row) + 1 : '–', t('tm_rank')], [row ? row.total : 0, t('league_points')], [scored.length + unscored.length, t('tm_members')]])}
      ${scored.length ? list(scored) : ''}
      ${unscored.length ? `<h3 class="rp-sec">${t('tm_unscored')} <small>${unscored.length}</small></h3>${list(unscored, true)}` : ''}
      ${scored.length || unscored.length ? '' : `<p class="muted">${t('league_no_members')}</p>`}
      ${dropped ? `<p class="muted rp-note">${t('league_dropped_note')}</p>` : ''}</div>`;
  // Always offer Back: to the card we came from, or to the standings (close).
  const root = openModal(`👥 ${esc(team)}`, html, back || closeModal);
  wireModalLinks(root, () => openTeamModal(team, back)); // members -> racer card, back here
}

// A rider's season: their place and points, then every round — what it gave,
// or when it is. `back` (optional): reopen the card we drilled in from.
function openRacerModal(bib, back) {
  if (!currentLeague) return;
  let rider = null, group = null, rank = '–';
  for (const g of currentLeague.individual) {
    const idx = g.rows.findIndex((r) => r.bib === bib);
    if (idx >= 0) { rider = g.rows[idx]; group = g; rank = idx + 1; break; }
  }
  // On a start list but no points yet: the same card, with no place.
  const fromRoster = (currentLeague.roster || []).find((r) => r.bib === bib);
  if (!rider && fromRoster) {
    rider = { ...fromRoster, per_race: {}, counted_ids: [], total: 0 };
    group = fromRoster;
  }
  if (!rider) return;
  const statuses = leagueStatuses(bib);
  const next = nextLeagueRace(currentLeague.races);
  let dropped = false;
  const round = (r) => {
    const pts = rider.per_race[r.contest_id];
    const done = r.status === 'finished';
    const drop = pts !== undefined && !rider.counted_ids.includes(r.contest_id);
    if (drop) dropped = true;
    const end = pts !== undefined ? `<b${drop ? ' class="drop"' : ''}><bdi>${pts}</bdi> <small>${t('pts_short')}</small></b>`
      : done && !r.hidden ? `<span class="st-word done">${noPoints(statuses[r.contest_id])}</span>` : '';
    return `<li class="${done ? 'done' : r === next ? 'next' : ''}"><span class="lgr-n">R${r.round}</span>
        <div class="item-t">${done && !r.hidden ? `<a href="#/results/${r.contest_id}">${esc(r.title)}</a>` : `<span>${esc(r.title)}</span>`}
          ${done ? (r.hidden ? `<small>${t('private_review')}</small>` : '') : `<small>${r === next ? daysAhead(r.start_at) : esc(toInstant(r.start_at).toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { dateStyle: 'medium' }))}</small>`}</div>
        ${end}</li>`;
  };
  const rounds = currentLeague.races.map(round).join('');
  const html = `<div class="rp mw">
      <div class="mw-h"><span class="me-bib">${esc(rider.bib)}</span>
        <div class="item-t">${rider.team ? `<b>${teamLink(rider.team)}</b>` : ''}<small>${groupLine(group)}</small></div></div>
      ${modalTiles([[rank, t('rc_rank')], [rider.total, t('league_points')], [Object.keys(rider.per_race).length, t('rc_races')]])}
      <ol class="mr-l">${rounds}</ol>
      ${dropped ? `<p class="muted rp-note">${t('league_dropped_note')}</p>` : ''}
      <a class="btn secondary mw-b" href="#/me/${currentLeague.league.id}/${encodeURIComponent(rider.bib)}">${t('rc_page')} ${arrow()}</a></div>`;
  // Always offer Back: to the card we came from, or to the standings (close).
  const root = openModal(`🏃 ${esc(rider.name || rider.bib)}`, html, back || closeModal);
  wireModalLinks(root, () => openRacerModal(bib, back)); // team link -> team card, back here
}

// Global dismissals: Esc closes, and any route change tears the modal down.
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
window.addEventListener('hashchange', closeModal);

// ---------- site traffic ----------
// One hit per page shown (server/analytics.js counts it; admins and bots are
// not counted), and a ping every 30 s while the page is open and visible, so
// the site knows how many are watching a race right now.
let trafficRef = document.referrer; // the first page's referrer; after that, our own page
function trafficHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (state.token) h.Authorization = `Bearer ${state.token}`;
  return h;
}
function trackHit() {
  try {
    const route = location.hash.slice(1) || '/';
    const ref = trafficRef;
    trafficRef = location.href;
    fetch(`${BASE}/api/hit`, { method: 'POST', keepalive: true, headers: trafficHeaders(), body: JSON.stringify({ route, ref }) })
      .catch(() => {});
  } catch { /* never in the way of the page */ }
}
setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  const m = location.hash.match(/^#\/results\/(\d+)/);
  fetch(`${BASE}/api/hit/ping`, { method: 'POST', headers: trafficHeaders(), body: JSON.stringify({ contest_id: m ? Number(m[1]) : null }) })
    .catch(() => {});
}, 30_000);

// Admin → Stats: the site's traffic over a range, and the latest races' audience.
let trafficRange = 'month';
const TRAFFIC_SOURCES = () => ({ whatsapp: t('src_whatsapp'), telegram: t('src_telegram'), facebook: t('src_facebook'),
  google: 'Google', direct: t('src_direct'), other: t('src_other') });
const TRAFFIC_DEVICES = () => ({ mobile: t('dev_mobile'), desktop: t('dev_desktop'), tablet: t('dev_tablet') });

function trafficBars(rows) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return rows.length ? rows.map((r) => `<div class="tr-row"><span>${r.label}</span><span class="tr-num">${r.text ?? r.value}</span>
      <div class="tr-bar"><i style="width:${(r.value / max) * 100}%"></i></div></div>`).join('')
    : `<p class="muted" style="margin:0">${t('stats_none')}</p>`;
}

// Under a race's name: live and peak are the race day's, the rest is until now.
const raceAudienceLine = (a, fmtN) => [
  a.live === null ? t('stats_race_no_gun') : t('stats_race_live', { n: fmtN(a.live) }),
  ...(a.peak ? [t('stats_race_peak', { n: fmtN(a.peak.viewers) })] : []),
  t('stats_race_seen', { n: fmtN(a.visitors) }), t('stats_race_pdfs', { n: fmtN(a.pdfs) })].join(' · ');

// An area chart of `values`, drawn to the box's real size.
function trafficChart(el, values, labels, note) {
  const draw = () => {
    const W = el.clientWidth, H = el.clientHeight, axis = 40, edge = 22, top = 16, b = 22;
    if (!W || !H) return;
    const max = Math.max(1, ...values);
    // Time runs right to left in Hebrew, with the value axis on the right.
    const rtl = LANG === 'he';
    const x0 = rtl ? edge : axis, x1 = rtl ? W - axis : W - edge; // the plot area
    const x = (i) => { const f = values.length > 1 ? i / (values.length - 1) : 0.5; return rtl ? x1 - f * (x1 - x0) : x0 + f * (x1 - x0); };
    const y = (v) => top + (1 - v / max) * (H - top - b);
    const pts = values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
    const ticks = [0, Math.round(max / 2), max].map((v) => `<line x1="${x0}" x2="${x1}" y1="${y(v)}" y2="${y(v)}" stroke="var(--border)"/>
      <text x="${rtl ? W - 4 : axis - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`).join('');
    const step = Math.max(1, Math.ceil(labels.length / (W < 520 ? 4 : 7)));
    const lab = labels.map((txt, i) => (i % step === 0) ? `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(txt)}</text>` : '').join('');
    const pk = values.indexOf(max);
    const mark = note && max > 0 ? `<circle cx="${x(pk)}" cy="${y(max)}" r="4" fill="var(--primary)"/>
      <text x="${x(pk)}" y="${Math.max(12, y(max) - 8)}" text-anchor="middle" class="tr-note">${esc(note)}</text>` : '';
    el.innerHTML = `<svg width="${W}" height="${H}" direction="ltr">${ticks}
      <polygon points="${x(0)},${y(0)} ${pts} ${x(values.length - 1)},${y(0)}" fill="color-mix(in srgb, var(--primary) 22%, transparent)"/>
      <polyline points="${pts}" fill="none" stroke="var(--primary)" stroke-width="2.5" stroke-linejoin="round"/>${mark}${lab}</svg>`;
  };
  const ro = new ResizeObserver(draw);
  ro.observe(el);
}

async function renderTrafficStats(box, range) {
  const s = await api(`/admin/stats?range=${range}`);
  const fmtN = (n) => Number(n || 0).toLocaleString(LANG === 'he' ? 'he-IL' : 'en-US');
  const change = (p) => (p === null || p === undefined ? ''
    : `<div class="tr-change ${p < 0 ? 'down' : ''}">${p < 0 ? '▼' : '▲'} ${Math.abs(p)}% ${t('stats_vs_prev')}</div>`);
  const shortDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-GB', { day: 'numeric', month: 'short' });
  const src = TRAFFIC_SOURCES(), dev = TRAFFIC_DEVICES();
  const live = s.live && s.live.length ? `${esc(s.live[0].title)}${s.live.length > 1 ? ` +${s.live.length - 1}` : ''}` : t('stats_no_live');
  box.innerHTML = `
    <div class="tr">
      <div class="pg-head"><h1>${t('stats_title')}</h1>
        <div class="rp-seg">${['today', 'week', 'month', 'year'].map((r) => `<button data-range="${r}" class="${r === range ? 'on' : ''}">${t('stats_' + r)}</button>`).join('')}</div>
      </div>
      <div class="tr-kpis">
        <div class="tr-kpi live"><div class="tr-l"><span class="live-dot"></span>${t('stats_now')}</div><div class="tr-v">${fmtN(s.now)}</div><div class="tr-l">${live}</div></div>
        <div class="tr-kpi"><div class="tr-l">${t('stats_visitors')}</div><div class="tr-v">${fmtN(s.visitors)}</div>${change(s.change.visitors)}</div>
        <div class="tr-kpi"><div class="tr-l">${t('stats_views')}</div><div class="tr-v">${fmtN(s.views)}</div>${change(s.change.views)}</div>
        <div class="tr-kpi"><div class="tr-l">${t('stats_peak_day')}</div><div class="tr-v">${fmtN(s.peak ? s.peak.visitors : 0)}</div><div class="tr-l">${s.peak ? shortDay(s.peak.day) : ''}</div></div>
        <div class="tr-kpi"><div class="tr-l">${t('stats_pdfs')}</div><div class="tr-v">${fmtN(s.pdfs)}</div></div>
      </div>
      <div class="tr-grid">
        <div class="tr-panel"><h4>${t('stats_by_day')}</h4><div class="tr-fig" id="tr-days"></div></div>
        <div class="tr-panel"><h4>${t('stats_top')}</h4>${trafficBars(s.top.slice(0, 8).map((p) => ({
          label: p.contest_id ? `<a href="#/results/${p.contest_id}">${esc(p.title)}</a>` : p.league_id ? `<a href="#/league/${p.league_id}">${esc(p.title)}</a>` : esc(t('page_' + p.page) === 'page_' + p.page ? p.page : t('page_' + p.page)),
          value: p.views, text: fmtN(p.views) })))}</div>
      </div>
      <div class="tr-three">
        <div class="tr-panel"><h4>${t('stats_sources')}</h4>${trafficBars(s.sources.map((r) => ({ label: esc(src[r.key] || r.key), value: r.pct, text: `${r.pct}%` })))}</div>
        <div class="tr-panel"><h4>${t('stats_devices')}</h4>${trafficBars(s.devices.map((r) => ({ label: esc(dev[r.key] || r.key), value: r.pct, text: `${r.pct}%` })))}</div>
        ${(s.races || []).slice(0, 1).map((a) => `<div class="tr-panel"><h4>${t('stats_race_hours', { race: esc(a.title) })}</h4>
          <p class="muted" style="margin:0 0 6px;font-size:13px">${raceAudienceLine(a, fmtN)}</p>
          ${a.hours.length ? '<div class="tr-fig" id="tr-race" style="min-height:140px"></div>' : `<p class="muted" style="margin:0">${t('stats_race_quiet')}</p>`}</div>`).join('')
          || `<div class="tr-panel"><h4>${t('stats_race_hours', { race: '' })}</h4><p class="muted" style="margin:0">${t('stats_no_race')}</p></div>`}
      </div>
      <p class="muted rp-note">${t('stats_privacy')}</p>
    </div>`;
  box.querySelectorAll('[data-range]').forEach((b) => {
    b.onclick = () => { trafficRange = b.dataset.range; renderTrafficStats(box, trafficRange); };
  });
  const days = s.days || [];
  trafficChart(box.querySelector('#tr-days'), days.map((d) => d.visitors), days.map((d) => shortDay(d.day)),
    s.peak && s.peak.visitors ? `${s.peak.visitors}` : '');
  const race = (s.races || [])[0];
  const raceBox = box.querySelector('#tr-race');
  if (race && raceBox && race.hours.length) {
    trafficChart(raceBox, race.hours.map((h) => h.viewers), race.hours.map((h) => String(h.hour).padStart(2, '0')),
      race.peak ? `${race.peak.viewers}` : '');
  }
}

// ---------- admin ----------

async function viewAdmin(section) {
  if (!state.user || state.user.role !== 'admin') { main.innerHTML = `<div class="card">${t('need_login')}</div>`; return; }
  main.innerHTML = `
    <div class="rp">
      <nav class="rp-seg pg-seg" aria-label="${t('nav_admin')}">${['leagues', 'stats', 'users', 'audit'].map((k) => `<a href="#/admin/${k}"${k === section ? ' class="on" aria-current="page"' : ''}>${t('admin_' + k)}</a>`).join('')}</nav>
      <div id="admin-box"></div>
    </div>`;
  const box = document.getElementById('admin-box');

  if (section === 'users') {
    const usersData = await api('/admin/users');
    const users = usersData.users;
    const pending = users.filter((u) => !u.approved);
    box.innerHTML = `${pending.length ? `<section class="us-wait"><h2>⏳ ${t('us_waiting')} <b>${pending.length}</b></h2>
        ${pending.map((u) => `<div class="us-new">${avatar('', u.name)}<div class="item-t"><b>${esc(u.name)}</b><small><bdi>${esc(u.email)}</bdi></small><small>${fmtDate(u.created_at)}</small></div>
          <div class="item-b"><button class="btn small" data-approve="${u.id}">✓ ${t('approve')}</button>
            <button class="btn small outline-danger" data-reject="${u.id}" data-name="${esc(u.name)}">${t('reject')}</button></div></div>`).join('')}</section>`
    : `<p class="muted rp-note">✓ ${t('no_pending_registrations')}</p>`}
      <div class="rp-search"><input type="search" id="us-q" placeholder="🔍 ${t('us_search')}" aria-label="${t('us_search')}" autocomplete="off"></div>
      <h3 class="rp-sec"><span>${t('admin_users')}</span> <small>${users.length - pending.length}</small></h3>
      <div class="item-grid">${users.filter((u) => u.approved).map((u) => userCard(u, u.id === state.user.id)).join('')}</div>
      <p class="muted rp-note" id="us-none" hidden>${t('rp_no_match')}</p>`
      + (usersData.reset_enabled ? `<div class="card mt" style="border-color:var(--danger)">
          <h3 style="margin-top:0;color:var(--danger)">${t('reset_test_data')}</h3>
          <p class="muted" style="font-size:.85rem">${t('reset_test_help')}</p>
          <button class="btn small danger" id="reset-test-data">🗑 ${t('reset_test_data')}</button>
        </div>` : '');
    wireMore(box);
    document.getElementById('us-q').oninput = (e) => {
      const q = e.target.value.trim().toLowerCase();
      const cards = [...box.querySelectorAll('[data-find]')];
      cards.forEach((el) => { el.hidden = !el.dataset.find.includes(q); });
      document.getElementById('us-none').hidden = cards.some((el) => !el.hidden);
    };
    box.querySelectorAll('[data-approve]').forEach((btn) => {
      btn.onclick = async () => {
        try { await api(`/admin/users/${btn.dataset.approve}/approve`, { method: 'POST' }); toast(t('user_approved')); viewAdmin('users'); }
        catch (err) { toast(err.message, true); }
      };
    });
    box.querySelectorAll('[data-reject]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm(t('reject_confirm', { name: btn.dataset.name }))) return;
        try { await api(`/admin/users/${btn.dataset.reject}/reject`, { method: 'POST' }); viewAdmin('users'); }
        catch (err) { toast(err.message, true); }
      };
    });
    box.querySelectorAll('[data-ban]').forEach((btn) => {
      btn.onclick = async () => {
        await api(`/admin/users/${btn.dataset.ban}/ban`, { method: 'POST', body: { banned: btn.dataset.to === '1' } });
        viewAdmin('users');
      };
    });
    box.querySelectorAll('[data-del]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm(t('delete_user_confirm', { name: btn.dataset.name }))) return;
        try { await api(`/admin/users/${btn.dataset.del}`, { method: 'DELETE' }); toast(t('user_deleted')); viewAdmin('users'); }
        catch (err) { toast(err.message, true); }
      };
    });
    box.querySelectorAll('[data-role]').forEach((btn) => {
      btn.onclick = async () => {
        const to = btn.dataset.to;
        if (!confirm(t(to === 'admin' ? 'make_admin_confirm' : 'remove_admin_confirm', { name: btn.dataset.name }))) return;
        try { await api(`/admin/users/${btn.dataset.role}/role`, { method: 'POST', body: { role: to } }); toast(t('role_changed')); viewAdmin('users'); }
        catch (err) { toast(err.message, true); }
      };
    });
    const resetBtn = box.querySelector('#reset-test-data');
    if (resetBtn) resetBtn.onclick = async () => {
      if (prompt(t('reset_confirm_prompt')) !== 'RESET') return;
      try { await api('/admin/reset-test-data', { method: 'POST', body: { confirm: 'RESET' } }); toast(t('reset_done')); viewAdmin('users'); }
      catch (err) { toast(err.message, true); }
    };
  } else if (section === 'leagues') {
    await renderLeagueManager(box, 'admin', () => viewAdmin('leagues'));
  } else if (section === 'stats') {
    await renderTrafficStats(box, trafficRange);
  } else {
    const { audit_log } = await api('/admin/audit-log');
    box.innerHTML = `<div id="au-logs"></div><div class="rp-search"><input type="search" id="au-q" placeholder="🔍 ${t('au_search')}" aria-label="${t('au_search')}" autocomplete="off"></div><div id="au-list"></div>`;
    const draw = (q) => { document.getElementById('au-list').innerHTML = auditHtml(audit_log, q); };
    document.getElementById('au-q').oninput = (e) => draw(e.target.value);
    draw('');
    await renderLogAccess(document.getElementById('au-logs'));
  }
}

// Who may read the site's logs from outside: a switch, and the key to do it with.
async function renderLogAccess(el, shown) {
  const a = shown || await api('/admin/log-access');
  el.innerHTML = logAccessHtml(a);
  const act = (fn) => async () => { try { await renderLogAccess(el, await fn()); } catch (err) { toast(err.message, true); } };
  el.querySelector('#la-on').onchange = (e) => act(() => api('/admin/log-access', { method: 'PATCH', body: { enabled: e.target.checked } }))();
  const make = el.querySelector('#la-key');
  if (make) make.onclick = () => { if (confirm(t('la_key_confirm'))) act(() => api('/admin/log-access/key', { method: 'POST' }))(); };
  const copy = el.querySelector('#la-copy');
  if (copy) copy.onclick = async () => { try { await navigator.clipboard.writeText(a.key); toast(t('la_copied')); } catch { el.querySelector('#la-val').select(); } };
}
function logAccessHtml(a) {
  return `<div class="card la"><label class="sw la-row"><span><b>🩺 ${t('la_title')}</b><small>${t('la_help')}</small></span>
      <input type="checkbox" role="switch" id="la-on" ${a.enabled ? 'checked' : ''}></label>
    ${a.enabled ? `<small class="muted">${a.last_used_at ? t('la_used', { at: esc(fmtDate(a.last_used_at)) }) : t('la_unused')}</small>` : ''}
    ${a.key ? `<p>${t('la_key_once')}</p><div class="la-k"><input id="la-val" readonly dir="ltr" value="${esc(a.key)}" aria-label="${t('la_title')}"><button class="btn small" id="la-copy">${t('la_copy')}</button></div>`
    : a.enabled ? `<button class="btn small secondary" id="la-key">🔑 ${t('la_key')}</button>` : ''}</div>`;
}

// A user: who they are, and behind "⋯" what an admin can do about it. Not to
// one's own account, but for the ban (as it always was).
function userCard(u, me) {
  const role = u.is_banned ? t('us_banned') : t(`role_${u.role}`);
  return `<div class="item us${u.is_banned ? ' off' : ''}" data-find="${esc(`${u.name} ${u.email}`.toLowerCase())}">${avatar(u.avatar_url, u.name)}
      <div class="item-t"><b>${esc(u.name)}</b>${me ? ` <span class="muted">(${t('us_me')})</span>` : ''}<small><bdi>${esc(u.email)}</bdi></small></div>
      <span class="us-role ${u.is_banned ? 'banned' : esc(u.role)}">${role}</span>
      <button class="more-btn" data-more aria-expanded="false" aria-label="${t('more_actions')}: ${esc(u.name)}">⋯</button>
      <div class="item-a"><small class="muted">${t('us_meta', { id: u.id, rep: u.reputation })}</small>
        <span class="item-b">${me ? '' : `<button class="btn small secondary" data-role="${u.id}" data-to="${u.role === 'admin' ? 'marshal' : 'admin'}" data-name="${esc(u.name)}">${t(u.role === 'admin' ? 'remove_admin' : 'make_admin')}</button>`}
          <button class="btn small ${u.is_banned ? 'secondary' : 'outline-danger'}" data-ban="${u.id}" data-to="${u.is_banned ? 0 : 1}">${t(u.is_banned ? 'us_unban' : 'ban_user')}</button>
          ${u.role === 'admin' ? '' : `<button class="btn small outline-danger" data-del="${u.id}" data-name="${esc(u.name)}">🗑 ${t('delete_user')}</button>`}</span></div></div>`;
}

// The audit log, under a header per day.
// What an entry says, in the reader's words: "user.login" is au_user_login. One
// with no words yet shows as it is stored, and the stored entry is always there
// on hover.
const AUDIT_ICONS = { 'user.login': '🔑', 'contest.create': '➕', 'contest.duplicate': '⧉', 'contest.delete': '🗑', 'contest.finish': '🏁', 'race.ended': '🏁', 'contest.lap-targets': '🔁', 'wave.start': '🚦', 'wave.start_sync': '🚦', 'racer.status': '🚩', 'contest.visibility': '👁', 'league.delete': '🗑', 'league.star': '⭐', 'race.reset': '↺' };
const AUDIT_KINDS = { user: '👤', admin: '🛡', contest: '✏️', race: '📄', results: '✏️', wave: '🌊', tag: '📋', chip: '📋', racer: '🚩', read: '⏱️', reader: '📍', collaborator: '👥', league: '🏆', runner: '🏃', video: '🎥', email: '✉️', webhook: '🔗', logs: '🩺' };
function auditEntry(a) {
  const key = 'au_' + a.action.replace(/[.-]/g, '_'), said = t(key);
  const target = a.target_name || (a.target_id == null || a.target_type === 'user' ? '' : `${a.target_type} ${a.target_id}`);
  const details = String(a.details || '')
    .replace(/^\{"race_laps":(\d+)\}$/, (m, n) => t('mg_laps_n', { n }))
    .replace(/^(\d+) racers\b/, (m, n) => `${n} ${t('racers')}`)
    .replace(/ ?via reader \d+$/, '')
    .replace(/ @ \d{4}-\d\d-\d\dT[\d:.]+Z/, '');
  return {
    icon: AUDIT_ICONS[a.action] || AUDIT_KINDS[a.action.split('.')[0]] || '•',
    what: said === key ? a.action : said,
    // Logging in, or changing one's own details, is not about someone else.
    about: [a.target_type === 'user' && a.target_id === a.user_id ? '' : target, details === target ? '' : details].filter(Boolean).join(' · '),
    who: a.user_name || t('au_by_app'),
    stored: `${a.action} · ${a.target_type} ${a.target_id ?? ''}${a.details ? ` · ${a.details}` : ''}`,
  };
}
function auditHtml(log, query) {
  const q = String(query || '').trim().toLowerCase();
  const rows = log.map((a) => ({ a, e: auditEntry(a) })).filter(({ e }) => !q || `${e.who} ${e.what} ${e.about} ${e.stored}`.toLowerCase().includes(q));
  if (!rows.length) return `<p class="muted rp-note">${t('rp_no_match')}</p>`;
  let day = '';
  return rows.map(({ a, e }) => {
    const d = toInstant(a.created_at);
    const on = d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' });
    const head = on === day ? '' : `<h3 class="rp-sec">${esc(on)}</h3>`;
    day = on;
    return `${head}<div class="item au" title="${esc(e.stored)}"><span class="mg-ic" aria-hidden="true">${e.icon}</span>
      <div class="item-t"><b>${esc(e.what)}</b>${e.about ? `<small>${esc(e.about)}</small>` : ''}</div>
      <span class="au-e"><b>${esc(e.who)}</b><time>${clockOf(d.toISOString()).slice(0, 5)}</time></span></div>`;
  }).join('');
}

// Which leagues are open in the manager, kept while it redraws after a change.
const leaguesOpen = new Set();

// League manager — create leagues, attach races as rounds, tune scoring rules.
// scope 'admin' manages every league and can attach any race; scope 'mine'
// manages only the current user's leagues and offers only their own races.
// refresh() re-renders after a mutation.
async function renderLeagueManager(box, scope, redraw) {
  const mine = scope === 'mine';
  // Redraws where it stands: the same leagues open, the same place.
  const refresh = async () => {
    const at = location.hash, y = window.scrollY;
    await redraw();
    if (location.hash === at) window.scrollTo(0, y);
  };

  // Render the create form up front, before any network call. If a data fetch
  // below fails (e.g. an expired session 401s /my/races), the organizer still
  // gets a usable page with a clear error instead of a blank screen.
  box.innerHTML = `
    <div class="pg-head"><h1>${t(mine ? 'my_leagues_title' : 'admin_leagues')} <small id="lg-count"></small></h1>
      <button class="btn" id="lg-add" aria-expanded="false" aria-controls="lg-new-card">➕ ${t('lgm_new')}</button></div>
    <div class="card form-narrow" id="lg-new-card" hidden>
      <form id="lg-new">
        <label>${t('league_name')}<input id="lg-name" required></label>
        <label>${t('league_season')}<input id="lg-season" placeholder="2026"></label>
        <label>${t('league_preset')}<select id="lg-preset">
          <option value="running">${t('league_preset_running')}</option>
          <option value="mtb">${t('league_preset_mtb')}</option>
        </select></label>
        <label><input type="checkbox" id="lg-test" style="width:auto"> ${t('league_test_label')}</label>
        <button class="btn">${t('league_create')}</button>
      </form>
    </div>
    <div id="lg-list"></div>`;
  document.getElementById('lg-add').onclick = (e) => {
    const card = document.getElementById('lg-new-card');
    card.hidden = !card.hidden;
    e.currentTarget.setAttribute('aria-expanded', String(!card.hidden));
    if (!card.hidden) document.getElementById('lg-name').focus();
  };

  let allLeagues; let racesResp;
  try {
    [{ leagues: allLeagues }, racesResp] = await Promise.all([
      api('/leagues?status=all'), // admin sees archived leagues too
      mine ? api('/my/races') : api('/contests'),
    ]);
  } catch (err) {
    document.getElementById('lg-list').innerHTML =
      `<div class="card mt"><p class="muted">${t('league_load_failed')} ${esc(err.message)}</p>
        <button class="btn small secondary" id="lg-retry">${t('league_retry')}</button></div>`;
    const retry = document.getElementById('lg-retry');
    if (retry) retry.onclick = () => renderLeagueManager(box, scope, redraw);
    return;
  }
  const leagues = mine ? allLeagues.filter((l) => l.created_by === state.user.id) : allLeagues;
  const allRaces = mine ? (racesResp.races || []) : (racesResp.contests || []).filter((c) => c.kind === 'race');

  document.getElementById('lg-new').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const made = await api('/leagues', { method: 'POST', body: {
        name: document.getElementById('lg-name').value,
        season: document.getElementById('lg-season').value,
        preset: document.getElementById('lg-preset').value,
        is_test: document.getElementById('lg-test').checked,
      }});
      if (made && made.league) leaguesOpen.add(made.league.id);
      toast(t('league_saved'));
      refresh();
    } catch (err) { toast(err.message, true); }
  };

  const list = document.getElementById('lg-list');
  document.getElementById('lg-count').textContent = leagues.length || '';
  if (!leagues.length) { list.innerHTML = `<p class="muted mt">${t('league_no_leagues')}</p>`; return; }

  // Fetch every league's races once, and collect the contest ids attached to
  // ANY league so the attach dropdown only offers races not yet in a league.
  let details;
  try {
    details = await Promise.all(leagues.map((row) => api(`/leagues/${row.id}`)));
    // test leagues after the real ones, as on the Leagues page
    details.sort((a, b) => (a.league.is_test ? 1 : 0) - (b.league.is_test ? 1 : 0));
  } catch (err) {
    list.innerHTML = `<div class="card mt"><p class="muted">${t('league_load_failed')} ${esc(err.message)}</p>
      <button class="btn small secondary" id="lg-retry2">${t('league_retry')}</button></div>`;
    const retry = document.getElementById('lg-retry2');
    if (retry) retry.onclick = () => renderLeagueManager(box, scope, redraw);
    return;
  }
  const attachedAnywhere = new Set(details.flatMap((d) => d.races.map((r) => r.contest_id)));
  // contest_id -> which league it's in (for the grouped attach picker).
  const membership = new Map();
  for (const d of details) for (const r of d.races) {
    membership.set(r.contest_id, { leagueId: d.league.id, leagueName: d.league.name, round: r.round });
  }

  for (const { league, races } of details) {
    const attachable = allRaces.filter((c) => !attachedAnywhere.has(c.id));
    // Grouped <select>: free start lists (selectable) first, then a disabled
    // group per OTHER league showing where each taken race already went.
    const freeOpts = attachable.length
      ? attachable.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join('')
      : `<option value="" disabled>${t('league_no_attachable')}</option>`;
    const takenByLeague = new Map();
    for (const [cid, m] of membership) {
      if (m.leagueId === league.id) continue; // its own races are in the rounds table above
      const race = allRaces.find((c) => c.id === cid);
      if (!race) continue;
      if (!takenByLeague.has(m.leagueName)) takenByLeague.set(m.leagueName, []);
      takenByLeague.get(m.leagueName).push(
        `<option value="${cid}" disabled>${esc(race.title)} · R${m.round}</option>`);
    }
    const takenGroups = [...takenByLeague.entries()].map(([name, opts]) =>
      `<optgroup label="${esc(t('league_group_in') + ' ' + name)}">${opts.join('')}</optgroup>`).join('');
    const contestOptions = `<optgroup label="${esc(t('league_group_free'))}">${freeOpts}</optgroup>${takenGroups}`;
    const s = league.settings;
    const presetVal = league.preset || 'running';
    const card = document.createElement('details');
    card.className = `item lgm ${presetVal === 'running' ? 'is-run' : 'is-ride'}${league.is_test ? ' league-test' : ''}`;
    card.open = leaguesOpen.has(league.id);
    card.addEventListener('toggle', () => leaguesOpen[card.open ? 'add' : 'delete'](league.id));
    const statusWord = (st) => t(st === 'archived' ? 'lgm_archived' : `status_${st}`);
    card.innerHTML = `
      <summary><span class="lgc-cup" aria-hidden="true">🏆</span>
        <span class="item-t"><b data-show="name">${esc(league.name)}</b>
          <small>${t('league_preset_' + presetVal)} · <span data-show="season">${esc(league.season || '—')}</span> · ${races.length === 1 ? t('lgm_one_race') : t('fin_count', { n: races.length })} · <span class="st-word ${league.status === 'active' ? 'open' : 'done'}" data-show="status">${statusWord(league.status)}</span></small></span>
        <span class="mg-arr" aria-hidden="true">▾</span></summary>
      <div class="mg-body">
      <div class="lgm-f">
        <label>${t('league_name')}<input data-f="name" value="${esc(league.name)}" maxlength="80"></label>
        <label>${t('league_season')}<input data-f="season" value="${esc(league.season || '')}" placeholder="2026"></label>
        <label>${t('league_preset')}<select data-f="preset">
          <option value="running" ${presetVal === 'running' ? 'selected' : ''}>${t('league_preset_running')}</option>
          <option value="mtb" ${presetVal === 'mtb' ? 'selected' : ''}>${t('league_preset_mtb')}</option>
        </select></label>
        <label>${t('status')}<select data-f="status">
          ${['active', 'finished', 'archived'].map((st) => `<option value="${st}" ${league.status === st ? 'selected' : ''}>${statusWord(st)}</option>`).join('')}
        </select></label>
      </div>
      <label class="lgm-test"><input type="checkbox" data-f="is_test" ${league.is_test ? 'checked' : ''}> ${t('league_test_label')}</label>

      <h3 class="rp-sec"><span>${t('league_tab_races')}</span> <small>${races.length}</small></h3>
      ${races.map((r) => `<div class="lgm-r"><input type="number" min="1" value="${r.round}" data-round="${r.contest_id}" aria-label="${t('league_round_col')}: ${esc(r.title)}">
        <span class="item-t"><b>${esc(r.title)}</b><small>${r.status === 'finished' ? `✓ ${t('sl_is_done')}` : t('sl_is_open')}${r.visibility !== 'public' ? ` · 🔒 ${t('visibility_private')}` : ''}</small></span>
        <button class="btn small outline-danger" data-detach="${r.contest_id}">${t('league_detach')}</button></div>`).join('')
        || `<p class="muted">${t('league_no_races_attached')}</p>`}

      <form data-form="attach" class="mt" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <select data-f="contest">${contestOptions}</select>
        <button class="btn small" ${attachable.length ? '' : 'disabled'}>${t('league_attach')}</button>
        <span class="muted" style="font-size:12px">${t('league_attach_hint')}</span>
      </form>

      <details class="mt"><summary>${t('league_settings')}</summary>
        <form data-form="settings" class="mt" style="display:grid;gap:6px;max-width:460px">
          <label>${t('league_ind_points')}<input data-f="individual_points" value="${s.individual_points.join(', ')}"></label>
          <label>${t('league_ind_other_points')}<input data-f="individual_other_points" type="number" min="0" value="${s.individual_other_points}"></label>
          <label>${t('league_ind_best_n')}<input data-f="individual_best_n" type="number" min="1" value="${s.individual_best_n}"></label>
          <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" data-f="dnf_scores" style="width:auto" ${s.dnf_scores ? 'checked' : ''}>${t('league_dnf_scores')}</label>
          <label>${t('league_team_mode')}<select data-f="team_scoring_mode">
            ${['category', 'overall'].map((m) => `<option value="${m}" ${s.team_scoring_mode === m ? 'selected' : ''}>${t('league_team_mode_' + m)}</option>`).join('')}
          </select></label>
          <label data-mode-field="category">${t('league_team_points')}<input data-f="team_points" value="${s.team_points.join(', ')}"></label>
          <label data-mode-field="overall">${t('league_team_overall_start')}<input data-f="team_overall_start" type="number" min="1" value="${s.team_overall_start}"></label>
          <label><span data-otherpoints-label>${t('league_team_other_points')}</span><input data-f="team_other_points" type="number" min="0" value="${s.team_other_points}"></label>
          <label><span data-toprunners-label>${t('league_team_top_runners')}</span><input data-f="team_top_runners" type="number" min="1" value="${s.team_top_runners}"></label>
          <label>${t('league_team_best_n')}<input data-f="team_best_n" type="number" min="1" value="${s.team_best_n}"></label>
          <span class="muted" style="font-size:12px">${t('league_team_mode_hint')}</span>
          <button class="btn small">${t('save')}</button>
        </form>
      </details>
      <div class="lgm-end"><a href="#/league/${league.id}" class="btn small secondary">↗ ${t('lgm_open')}</a>
        <button class="btn small outline-danger" data-act="delete">🗑 ${t('delete')}</button></div>
      </div>`;
    const show = (k, text) => { card.querySelector(`[data-show="${k}"]`).textContent = text; };

    card.querySelector('[data-f="is_test"]').onchange = async (e) => {
      try {
        await api(`/leagues/${league.id}`, { method: 'PATCH', body: { is_test: e.target.checked } });
        card.classList.toggle('league-test', e.target.checked);
        toast(t('league_saved'));
      }
      catch (err) { e.target.checked = !e.target.checked; toast(err.message, true); }
    };
    card.querySelector('[data-f="status"]').onchange = async (e) => {
      try { await api(`/leagues/${league.id}`, { method: 'PATCH', body: { status: e.target.value } }); show('status', statusWord(e.target.value)); card.querySelector('[data-show="status"]').className = `st-word ${e.target.value === 'active' ? 'open' : 'done'}`; toast(t('league_saved')); }
      catch (err) { toast(err.message, true); }
    };
    // Switching the league type re-applies that type's default points and
    // recomputes the standings. Confirm first — it overwrites custom scoring.
    card.querySelector('[data-f="preset"]').onchange = async (e) => {
      const val = e.target.value;
      if (!confirm(t('league_confirm_preset', { type: t('league_preset_' + val) }))) {
        e.target.value = league.preset || 'running';
        return;
      }
      try {
        await api(`/leagues/${league.id}`, { method: 'PATCH', body: { preset: val } });
        toast(t('league_saved'));
        refresh(); // re-render so the scoring editor shows the new point tables
      } catch (err) { toast(err.message, true); e.target.value = league.preset || 'running'; }
    };
    // Rename / re-season: save on blur; an empty name reverts.
    const nameInp = card.querySelector('[data-f="name"]');
    const seasonInp = card.querySelector('[data-f="season"]');
    const saveMeta = async () => {
      const name = nameInp.value.trim();
      if (!name) { nameInp.value = league.name; return; }
      if (name === league.name && seasonInp.value.trim() === (league.season || '')) return;
      try {
        await api(`/leagues/${league.id}`, { method: 'PATCH', body: { name, season: seasonInp.value.trim() } });
        league.name = name; league.season = seasonInp.value.trim();
        show('name', name); show('season', league.season || '—');
        toast(t('league_saved'));
      } catch (err) { toast(err.message, true); }
    };
    nameInp.onchange = saveMeta;
    seasonInp.onchange = saveMeta;
    card.querySelector('[data-act="delete"]').onclick = async () => {
      if (!confirm(t('league_confirm_delete', { name: league.name }))) return;
      try { await api(`/leagues/${league.id}`, { method: 'DELETE' }); toast(t('league_deleted')); refresh(); }
      catch (err) { toast(err.message, true); }
    };
    card.querySelectorAll('[data-detach]').forEach((btn) => {
      btn.onclick = async () => {
        const title = (races.find((r) => String(r.contest_id) === btn.dataset.detach) || {}).title || '';
        if (!confirm(t('league_detach_confirm', { race: title }))) return;
        try { await api(`/leagues/${league.id}/races/${btn.dataset.detach}`, { method: 'DELETE' }); refresh(); }
        catch (err) { toast(err.message, true); }
      };
    });
    card.querySelectorAll('[data-round]').forEach((inp) => {
      inp.onchange = async () => {
        try {
          await api(`/leagues/${league.id}/races/${inp.dataset.round}`, { method: 'PATCH', body: { round: Number(inp.value) } });
          toast(t('league_saved'));
        } catch (err) { toast(err.message, true); }
      };
    });
    const attachForm = card.querySelector('[data-form="attach"]');
    if (attachForm) attachForm.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api(`/leagues/${league.id}/races`, { method: 'POST',
          body: { contest_id: Number(attachForm.querySelector('[data-f="contest"]').value) } });
        refresh();
      } catch (err) { toast(err.message, true); }
    };
    // Show only the team-points field that applies to the selected mode.
    const settingsForm = card.querySelector('[data-form="settings"]');
    const modeSel = settingsForm.querySelector('[data-f="team_scoring_mode"]');
    const topLabel = settingsForm.querySelector('[data-toprunners-label]');
    const otherLabel = settingsForm.querySelector('[data-otherpoints-label]');
    const applyMode = () => {
      settingsForm.querySelectorAll('[data-mode-field]').forEach((el) => {
        el.style.display = el.dataset.modeField === modeSel.value ? '' : 'none';
      });
      // Overall mode is the MTB model — count "riders"; category mode counts "runners".
      if (topLabel) topLabel.textContent = t(modeSel.value === 'overall' ? 'league_team_top_riders' : 'league_team_top_runners');
      // In overall mode team_other_points is the floor; in category mode it's the
      // fallback for finishers placed beyond the ranked list.
      if (otherLabel) otherLabel.textContent = t(modeSel.value === 'overall' ? 'league_team_other_points_overall' : 'league_team_other_points');
    };
    modeSel.onchange = applyMode;
    applyMode();

    settingsForm.onsubmit = async (e) => {
      e.preventDefault();
      const f = (name) => e.target.querySelector(`[data-f="${name}"]`).value;
      const nums = (v) => v.split(',').map((x) => Number(x.trim())).filter((x) => !Number.isNaN(x));
      try {
        await api(`/leagues/${league.id}`, { method: 'PATCH', body: { settings: {
          individual_points: nums(f('individual_points')),
          individual_other_points: Number(f('individual_other_points')),
          individual_best_n: Number(f('individual_best_n')),
          dnf_scores: e.target.querySelector('[data-f="dnf_scores"]').checked,
          team_scoring_mode: f('team_scoring_mode'),
          team_points: nums(f('team_points')),
          team_overall_start: Number(f('team_overall_start')),
          team_other_points: Number(f('team_other_points')),
          team_top_runners: Number(f('team_top_runners')),
          team_best_n: Number(f('team_best_n')),
        }}});
        toast(t('league_saved'));
      } catch (err) { toast(err.message, true); }
    };
    list.appendChild(card);
  }
}

// An error nobody would tell us about: the first few of a page go to the
// server's log (server/ops-log.js). No signal is not an error.
let errorsSent = 0;
function reportError(message, stack) {
  if (errorsSent >= 5 || !message || /failed to fetch|load failed|networkerror|^script error/i.test(message)) return;
  errorsSent++;
  const meta = document.querySelector('meta[name=vgs-version]');
  fetch(`${BASE}/api/client-error`, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, stack, page: location.hash, version: meta ? meta.content : '' }) }).catch(() => {});
}
window.addEventListener('error', (e) => reportError(e.message, e.error && e.error.stack));
// A refusal the server explained (api() puts its status on it) is an answer, not a fault.
window.addEventListener('unhandledrejection', (e) => { const r = e.reason; if (!r || !r.status) reportError(String((r && r.message) || r), r && r.stack); });

// ---------- boot ----------

// Public results deep link: /race-results/<id> -> the spectator results view.
const rr = location.pathname.match(/\/race-results\/(\d+)/);
if (rr) {
  history.replaceState(null, '', BASE + '/#/results/' + rr[1]);
}

setLang(LANG);
renderChrome();
route();
verifySession();
// The phone app stays open for days: coming back to it counts as a visit.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') renewSession(); });
// Keep the nav's live ● in sync from any page (the Live tab drives its own
// refresh while open; this covers everywhere else).
refreshLiveDot();
setInterval(() => { if (!livePollTimer) refreshLiveDot(); }, 30000);
