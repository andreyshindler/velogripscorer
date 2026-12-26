'use strict';

/* global api, esc, t, fmtDate, main, LANG */

// "My number": a runner types their bib once and gets their own page in a
// league (standing, the riders either side, the team, every race) and a report
// for each race (time, pace, places, laps, who was just ahead and behind).
//
//   #/me                       saved number -> its page; none saved -> the form
//   #/me/<league>/<bib>        a rider's page (a link anyone can open)
//   #/me/<league>/<bib>/<race> that rider's report for one race
//
// No account: the numbers this viewer follows are kept in this browser only.
// Everything shown is already public in the results and the standings.

const MYBIB_KEY = 'vg_mybibs';
// The first number saved is the runner's own; every other one is somebody they
// follow ({follow: true}). A list from before that was marked goes by its order.
function myBibs() {
  try {
    const v = JSON.parse(localStorage.getItem(MYBIB_KEY) || '[]');
    if (!Array.isArray(v)) return [];
    return v.filter((x) => x && x.league_id && x.bib).map((x, i) => ({ ...x, follow: x.follow ?? i > 0 }));
  } catch { return []; }
}
const sameBib = (a, b) => String(a.league_id) === String(b.league_id) && String(a.bib) === String(b.bib);
const ownBib = (list = myBibs()) => list.find((x) => !x.follow) || null;
// The list with a number saved in it: in place of `current` (a mistyped one,
// kept as what it was), or as the runner's own when there is none yet, else as
// one more to follow. Saving one's own number again never turns it into a rival.
function withBib(list, entry, current = null) {
  const own = ownBib(list);
  const old = current && list.find((x) => sameBib(x, current));
  if (own && sameBib(own, entry)) return list.filter((x) => x === own || x !== old);
  const rest = list.filter((x) => !sameBib(x, entry) || x === old);
  if (old) return rest.map((x) => (x === old ? { ...entry, follow: old.follow } : x));
  return own ? [own, { ...entry, follow: true }, ...rest.filter((x) => x !== own)] : [{ ...entry, follow: false }, ...rest];
}
// "This one is me": the number that was theirs until now is followed instead.
const asOwn = (list, entry) => [{ ...entry, follow: false }, ...list.filter((x) => !sameBib(x, entry)).map((x) => ({ ...x, follow: true }))];
function saveMyBibs(list) {
  try { localStorage.setItem(MYBIB_KEY, JSON.stringify(list.slice(0, 8))); } catch { /* private window: nothing kept */ }
  mePushSync(); // notifications go by the runner's own number
}

// ---- results notifications (Web Push), for the runner's own number only ----
const mePushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
async function mePushReg() {
  if (!mePushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg || null;
}
async function mePushSub() {
  const reg = await mePushReg().catch(() => null);
  return reg ? reg.pushManager.getSubscription().catch(() => null) : null;
}
function meKeyBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
const meFollows = () => [ownBib()].filter(Boolean).map((x) => ({ league_id: x.league_id, bib: x.bib, name: x.name || '' }));
// Which notifications this device wants: four switches, all on to start with.
const ME_KINDS = ['finish', 'reminder', 'passed', 'report'];
const ME_KINDS_KEY = 'vg_push_kinds';
function meKinds() {
  let v = {};
  try { v = JSON.parse(localStorage.getItem(ME_KINDS_KEY) || '{}') || {}; } catch { v = {}; }
  return Object.fromEntries(ME_KINDS.map((k) => [k, v[k] !== false]));
}
function saveMeKinds(k) { try { localStorage.setItem(ME_KINDS_KEY, JSON.stringify(k)); } catch { /* fine */ } }
async function mePushSync() {
  try {
    const sub = await mePushSub();
    if (!sub) return;
    const follows = meFollows();
    if (!follows.length) { await sub.unsubscribe(); await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); return; }
    await api('/push/follows', { method: 'POST', body: { endpoint: sub.endpoint, follows, kinds: meKinds() } })
      .catch(() => api('/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), follows, lang: LANG, kinds: meKinds() } }));
  } catch { /* offline: next time */ }
}
async function mePushEnable() {
  const reg = await mePushReg();
  if (!reg) throw new Error(t('me_push_unsupported'));
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return false;
  const { key } = await api('/push/key');
  const sub = (await reg.pushManager.getSubscription())
    || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: meKeyBytes(key) });
  await api('/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), follows: meFollows(), lang: LANG, kinds: meKinds(), test: true } });
  return true;
}
async function mePushDisable() {
  const sub = await mePushSub();
  if (!sub) return;
  try { await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); } catch { /* the server forgets it on the next failed send */ }
  await sub.unsubscribe();
}
// The bell card: what notifications would bring, and the one button that fits
// where this device stands (iPhone outside the home-screen app, blocked, on, off).
async function meRenderPush(box) {
  if (!box) return;
  const names = meFollows().map((x) => `#${esc(x.bib)}`).join(', ');
  const card = (text, btn, note) => { box.innerHTML = `<div class="me-push-row"><p>${text}</p>${btn || ''}</div>${note ? `<small>${note}</small>` : ''}`; };
  if (!mePushSupported() || !(await mePushReg().catch(() => null))) {
    if (isIos() && !isStandalone()) {
      card(`🔔 ${t('me_push_ios')}`, `<button class="btn small" id="me-push-how">${t('me_push_ios_how')}</button>`);
      box.querySelector('#me-push-how').onclick = () => openIosInstallSteps();
    } else card(`🔕 ${t('me_push_unsupported')}`);
    return;
  }
  if (Notification.permission === 'denied') return card(`🔕 ${t('me_push_blocked')}`);
  const sub = await mePushSub();
  if (sub) {
    const kinds = meKinds();
    card(`🔔 ${t('me_push_on', { names })}`, `<button class="btn small secondary" id="me-push-off">${t('me_push_off_btn')}</button>`);
    box.insertAdjacentHTML('beforeend', `<div class="me-kinds">${ME_KINDS.map((k) => `
      <label class="me-kind"><span><strong>${t('me_kind_' + k)}</strong><small>${t('me_kind_' + k + '_hint')}</small></span>
        <input type="checkbox" role="switch" data-kind="${k}" ${kinds[k] ? 'checked' : ''}></label>`).join('')}</div>`);
    box.querySelector('#me-push-off').onclick = async () => { await mePushDisable(); meRenderPush(box); };
    box.querySelectorAll('[data-kind]').forEach((cb) => (cb.onchange = async () => {
      const k = meKinds();
      k[cb.dataset.kind] = cb.checked;
      saveMeKinds(k);
      try { await api('/push/follows', { method: 'POST', body: { endpoint: sub.endpoint, follows: meFollows(), kinds: k } }); }
      catch { mePushSync(); }
    }));
    return;
  }
  card(`🔔 <strong>${t('me_push_title')}</strong><br><span class="muted">${t('me_push_what')}</span>`,
    `<button class="btn small" id="me-push-on">${t('me_push_on_btn')}</button>`);
  box.querySelector('#me-push-on').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const ok = await mePushEnable();
      if (ok) toast(t('me_push_done'));
    } catch (err) { toast(String(err.message || err), true); }
    meRenderPush(box);
  };
}

// 1:02:03.4 / 21:51.5, like the results.
function meTime(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  const tn = Math.round(ms / 100);
  const h = Math.floor(tn / 36000), m = Math.floor((tn % 36000) / 600), s = Math.floor((tn % 600) / 10), d = tn % 10;
  const p = (n) => String(n).padStart(2, '0');
  return (h ? `${h}:${p(m)}` : `${m}`) + `:${p(s)}.${d}`;
}
// A gap: "12.3 שניות" under a minute, else 1:02.4.
function meGap(ms) {
  if (ms < 60000) return t('me_seconds', { n: (Math.round(ms / 100) / 10).toFixed(1) });
  return meTime(ms);
}
function mePace(msPerKm) {
  const s = Math.round(msPerKm / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
const bdi = (s) => `<bdi>${esc(s)}</bdi>`;
// "5K · גברים 45-49": the gender only when the category doesn't already say it.
function meGroup(r) {
  const cat = r.category || '';
  const says = /גבר|נש|\bmen\b|women|male|female/i.test(cat);
  const g = !says && r.gender ? t(r.gender === 'Female' ? 'female' : 'male') : '';
  return [r.distance, g, cat].filter(Boolean).join(' · ');
}
// "לא סיים" for DNF and so on; an unknown status as it is.
function meStatus(st) {
  const k = 'me_status_' + String(st || '').toLowerCase();
  const txt = t(k);
  return txt === k ? esc(st || '') : txt;
}

async function viewMe() {
  const parts = location.hash.replace(/^#\/?/, '').split('?')[0].split('/'); // me, league, bib, race
  const [, leagueId, bib, raceId] = parts;
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  if (!leagueId || !bib) {
    const saved = myBibs();
    if (saved.length && !query.has('new')) { const x = ownBib(saved) || saved[0]; location.replace(`#/me/${x.league_id}/${encodeURIComponent(x.bib)}`); return; }
    return meSetup(null);
  }
  if (query.has('change')) return meSetup({ league_id: leagueId, bib });
  let data;
  try { data = await api(`/leagues/${leagueId}/riders/${encodeURIComponent(bib)}`); } catch (err) {
    main.innerHTML = err.status === 404
      ? emptyPage({ icon: '🎽', title: t('me_missing'), text: t('me_missing_why'), href: '#/me?new', label: t('me_try_other') })
      : emptyPage({ icon: '⚠️', title: t('error_generic'), text: esc(err.message), href: '#/me?new', label: t('me_try_other') });
    return;
  }
  if (raceId) return meReport(data, Number(raceId));
  return mePage(data);
}

// The coloured header of these pages, as a race's and a league's page have it.
function meHero({ run = true, league = true, back = '', kind = [], title, sub, acts = '', facts = '' }) {
  return `<header class="rp-hero ${league ? 'is-league ' : ''}${run ? 'is-run' : 'is-ride'}${facts ? '' : ' me-bare'}">
      <div class="rp-title">${back}${kind.length ? `<div class="rp-kind">${kind.map((k) => `<span>${k}</span>`).join('')}</div>` : ''}
        ${title}<p>${sub}</p>${acts ? `<div class="me-acts">${acts}</div>` : ''}</div>
      ${facts ? `<div class="rp-facts">${facts}</div>` : ''}</header>`;
}
const meTitle = (bib, text) => `<div class="me-t"><span class="me-bib">${esc(bib)}</span><h1>${text}</h1></div>`;
const meStatBoxes = (list) => `<div class="rp-stats">${list.map(([n, label]) => `<div><b><bdi>${n}</bdi></b>${label}</div>`).join('')}</div>`;
// Facts one under the other, each behind its icon: [icon, html].
const meFacts = (list) => (list.length ? `<ul class="me-f">${list.map(([icon, html]) => `<li><span aria-hidden="true">${icon}</span><div>${html}</div></li>`).join('')}</ul>` : '');

// ---- the form: league, number, then "is this you?" ----
async function meSetup(current) {
  // Somebody else's number, once the runner's own is saved: other words, and
  // no notifications for it.
  const was = current && myBibs().find((x) => sameBib(x, current));
  const rival = was ? was.follow : !!ownBib();
  const { leagues } = await api('/leagues');
  const list = leagues.filter((l) => l.race_count > 0);
  const preferred = current ? String(current.league_id)
    : String((list.find((l) => l.finished_race_count > 0) || list[0] || {}).id || '');
  main.innerHTML = `<div class="rp me-n">
    ${meHero({ title: `<h1>🎽 ${t(current ? 'me_change_title' : rival ? 'me_add_title' : 'me_setup_title')}</h1>`,
    sub: t(rival ? 'me_add_hint' : current ? 'me_change_hint' : 'me_setup_hint') })}
    <div class="me-setup">
      <form id="me-form">
        <label for="me-league">${t('nav_leagues')}</label>
        <select id="me-league">${list.map((l) => `<option value="${l.id}" ${String(l.id) === preferred ? 'selected' : ''}>${esc(l.name)}${l.season && !String(l.name).includes(l.season) ? ' ' + esc(l.season) : ''}</option>`).join('')}</select>
        <label for="me-bib">${t('me_bib_label')}</label>
        <input id="me-bib" inputmode="numeric" autocomplete="off" maxlength="10" value="${esc(current ? current.bib : '')}" placeholder="156">
        <button class="btn" type="submit">${t('me_find')}</button>
      </form>
      <div id="me-who"></div>
      ${current ? `<p class="me-note">${t('me_change_note')}</p>` : ''}
    </div></div>`;
  if (!list.length) { document.getElementById('me-form').innerHTML = `<p class="muted">${t('league_no_scores')}</p>`; return; }
  const form = document.getElementById('me-form');
  const who = document.getElementById('me-who');
  // An answer belongs to the league and number it was asked for.
  document.getElementById('me-league').addEventListener('change', () => { who.innerHTML = ''; });
  document.getElementById('me-bib').addEventListener('input', () => { who.innerHTML = ''; });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const lid = document.getElementById('me-league').value;
    const b = document.getElementById('me-bib').value.trim();
    if (!b) return;
    who.innerHTML = `<p class="muted">${t('me_loading')}</p>`;
    let d;
    try { d = await api(`/leagues/${lid}/riders/${encodeURIComponent(b)}`); } catch {
      // In the league's own word: a runner in a running league, else a rider.
      const sport = (list.find((l) => String(l.id) === String(lid)) || {}).sport;
      who.innerHTML = `<p class="me-miss">${t(isTimeOnlySport(sport) ? 'me_not_found_run' : 'me_not_found', { bib: esc(b) })}</p>`;
      return;
    }
    const r = d.rider;
    who.innerHTML = `
      <div class="me-who">
        <div><strong>${bdi(r.name)}</strong> <span class="muted">#${esc(r.bib)}</span><br>
          <span class="muted">${esc([r.team, meGroup(r)].filter(Boolean).join(' · '))}</span></div>
        <div class="me-who-btns">
          <button class="btn" id="me-yes">${t(rival ? 'me_follow_yes' : 'me_its_me')}</button>
          <button class="btn secondary" id="me-no">${t(rival ? 'me_follow_no' : 'me_not_me')}</button>
        </div>
      </div>`;
    document.getElementById('me-no').onclick = () => { who.innerHTML = ''; document.getElementById('me-bib').select(); };
    document.getElementById('me-yes').onclick = () => {
      const entry = { league_id: Number(lid), bib: r.bib, name: r.name };
      saveMyBibs(withBib(myBibs(), entry, current));
      location.hash = `#/me/${lid}/${encodeURIComponent(r.bib)}`;
    };
  };
}

// ---- the rider's page ----
// The pages speak to the runner about their own number ("you lead by 4"), and
// of anyone else's in the third person: those sentences have a second wording,
// under the same name with "_o".
let meRival = false;
function tm(key, vars) {
  const other = meRival ? t(key + '_o', vars) : key + '_o';
  return other === key + '_o' ? t(key, vars) : other;
}
function mePage(d) {
  const { rider, standing: st, team, races, league } = d;
  const saved = myBibs();
  const here = { league_id: league.id, bib: rider.bib };
  const isSaved = saved.some((x) => sameBib(x, here));
  const own = ownBib(saved);
  const isOwn = !!own && sameBib(own, here);
  meRival = !isOwn;
  const finished = races.filter((r) => r.result && r.result.status === 'finished');
  const raced = races.filter((r) => r.result && ['finished', 'DNF'].includes(r.result.status)).length;

  // Where they stand, in words: the gap to the riders either side.
  let gapLine = '';
  if (st.place === 1 && st.behind) gapLine = tm('me_leading', { n: st.total - st.behind.total, name: bdi(st.behind.name), pts: st.behind.total });
  else if (st.place === 1) gapLine = tm('me_leading_alone');
  else if (st.place && st.ahead) {
    gapLine = tm('me_behind', { n: st.ahead.total - st.total, name: bdi(st.ahead.name), place: st.place - 1 });
    if (st.behind) gapLine += ' ' + tm('me_ahead_of', { n: st.total - st.behind.total, name: bdi(st.behind.name) });
  } else if (!st.place) gapLine = tm('me_no_points');

  // The last two finishes over the same distance: faster or slower.
  const lastTwo = finished.slice(-2);
  let trend = '';
  if (lastTwo.length === 2 && lastTwo[0].result.distance === lastTwo[1].result.distance) {
    const diff = lastTwo[0].result.elapsed_ms - lastTwo[1].result.elapsed_ms;
    trend = diff > 0 ? tm('me_faster', { gap: meGap(diff) }) : diff < 0 ? tm('me_slower', { gap: meGap(-diff) }) : '';
  }
  const last = finished[finished.length - 1];
  const pace = last && last.result.pace_ms_per_km ? tm('me_pace', { pace: mePace(last.result.pace_ms_per_km) }) : '';

  const others = saved.filter((x) => !sameBib(x, here));
  const mark = (x) => (own && sameBib(x, own) ? '👤 ' : '');
  // "My races" down a line, as the league's page lists them: each with its
  // result or how it was missed, and the next one marked with its countdown.
  const isOver = (r) => r.status === 'finished' && !r.hidden;
  // The next race is the soonest one not yet over (by date: rounds are not
  // always run in order).
  let nextIdx = -1;
  races.forEach((r, i) => {
    if (isOver(r) || r.hidden) return;
    const at = r.start_at ? toInstant(r.start_at).getTime() : Infinity;
    const best = nextIdx >= 0 && races[nextIdx].start_at ? toInstant(races[nextIdx].start_at).getTime() : Infinity;
    if (nextIdx < 0 || at < best) nextIdx = i;
  });
  const dayMs = 864e5;
  const dayOf = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
  const countdown = (iso) => {
    if (!iso) return '';
    const days = Math.round((dayOf(toInstant(iso)) - dayOf(Date.now())) / dayMs);
    if (days < 0) return tm('me_awaiting');
    if (days === 0) return tm('me_today');
    if (days === 1) return tm('me_tomorrow');
    if (days === 2) return tm('me_in_2days');
    if (days < 14) return tm('me_in_days', { n: days });
    return tm('me_in_weeks', { n: Math.round(days / 7) });
  };
  const startTime = (iso) => {
    if (!iso) return '';
    const d = toInstant(iso);
    if (d.getHours() === 0 && d.getMinutes() === 0) return ''; // a date-only race
    return tm('me_start_at', { hm: d.toLocaleTimeString(LANG === 'he' ? 'he-IL' : 'en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }) });
  };
  const missLabel = (st) => ({ DNF: tm('me_status_dnf'), DNS: tm('me_status_dns'), DSQ: tm('me_status_dsq') }[st] || tm('me_not_in'));
  const kindOf = (r, i) => {
    if (r.hidden) return 'hidden';
    const res = r.entered ? r.result : null;
    if (res && res.status === 'finished') return 'done'; // a result (provisional while the race is still open)
    if (isOver(r)) return 'miss';
    return i === nextIdx ? 'next' : 'future';
  };
  const raceRow = (r, i) => {
    const kind = kindOf(r, i);
    const res = r.entered ? r.result : null;
    const d = r.start_at ? toInstant(r.start_at) : null;
    const place = kind === 'done' ? res.category_place : 0;
    let sub = [d ? esc(fmtRaceDate(r.start_at).split(',')[0]) : '', kind === 'next' ? startTime(r.start_at) : ''], end = '';
    if (kind === 'hidden') end = `<span class="lgr-s">${t('private_review')}</span>`;
    else if (kind === 'done') {
      sub = [`${ME_MEDAL[place - 1] || ''} ${tm('me_of', { p: place, n: res.category_count })}`, res.points != null ? tm('me_pts', { n: res.points }) : '', isOver(r) ? '' : tm('me_provisional')];
      end = `<b class="me-tm"><bdi>${esc(res.elapsed)}</bdi></b>`;
    } else if (kind === 'miss') {
      sub.push(res && res.points ? tm('me_pts', { n: res.points }) : '');
      end = `<span class="lgr-s">${missLabel(res && res.status)}</span>`;
    } else end = `<span class="lgr-s">${countdown(r.start_at)}</span>`;
    if (r.external_results) sub.push(`<span title="${t('external_note')}">📄 ${t('external_results')}</span>`);
    const card = `${d ? `<span class="hr-date"><b>${d.getDate()}</b><span>${esc(d.toLocaleDateString(LANG === 'he' ? 'he-IL' : 'en-US', { month: 'short' }))}</span></span>` : '<span></span>'}
        <div class="lgr-t"><b>${esc(r.title)}</b><small>${sub.filter(Boolean).join(' · ')}</small></div><div class="lgr-e">${end}</div>`;
    return `<li class="${kind === 'done' ? 'done' : kind === 'next' ? 'next' : ''}"><span class="lgr-n${place >= 1 && place <= 3 ? ` m${place}` : ''}">R${r.round}</span>
        ${kind === 'done' ? `<a class="lgr-c" href="#/me/${league.id}/${encodeURIComponent(rider.bib)}/${r.contest_id}">${card}</a>` : `<div class="lgr-c">${card}</div>`}</li>`;
  };
  const overCount = races.filter(isOver).length;
  const run = isRunLeague(league.preset, (races.find((r) => r.sport) || {}).sport);
  const season = `<div class="lg-season"><div class="lg-segs" aria-hidden="true">${races.map((r, i) => `<i class="${isOver(r) ? 'x' : i === nextIdx ? 'n' : ''}"></i>`).join('')}</div>
      <div class="lg-rounds">${races.map((r, i) => `<span${i === nextIdx ? ' class="n"' : ''}>R${r.round}</span>`).join('')}</div></div>`;

  main.innerHTML = `<div class="rp me-n">
      ${meHero({
    run,
    kind: [`🏆 ${esc(league.name)}`],
    title: meTitle(rider.bib, bdi(rider.name)),
    sub: [rider.team, ...meGroup(rider).split(' · ')].filter(Boolean).map((x) => bdi(x)).join(' · '),
    acts: isSaved ? `<a class="rp-back" href="#/me/${league.id}/${encodeURIComponent(rider.bib)}?change">✎ ${tm('me_change')}</a>
          <button class="rp-back" id="me-forget">${tm('me_forget')}</button>`
      : `<button class="rp-back" id="me-save">＋ ${t(own ? 'me_follow' : 'me_save')}</button>`,
    facts: (races.length ? season : '') + meStatBoxes([[st.place || '–', st.place ? tm('me_place_of', { n: st.of }) : tm('me_place_in_group')],
      [st.total, tm('me_points')], [`${raced}/${races.length}`, tm('me_races_run')]]),
  })}
      ${others.length || isSaved ? `<div class="rp-chips me-switch">${[here, ...others].map((x) => (sameBib(x, here)
    ? `<span class="on">${mark(x)}#${esc(x.bib)} ${esc(x.name || rider.name)}</span>`
    : `<a href="#/me/${x.league_id}/${encodeURIComponent(x.bib)}">${mark(x)}#${esc(x.bib)} ${esc(x.name || '')}</a>`)).join('')}
        <a class="me-add" href="#/me?new">＋ ${tm('me_add')}</a></div>` : ''}
      <div class="me-cols"><div>
        ${meFacts([gapLine && ['🏆', gapLine], (trend || pace) && ['⏱️', [trend, pace].filter(Boolean).join(' · ')],
    team && ['🏢', tm('me_team_line', { team: bdi(team.name), place: team.place || '–', of: team.of, total: team.total, mine: team.mine })]].filter(Boolean))}
        ${isOwn ? '<div class="me-push" id="me-push"></div>' : isSaved ? `<div class="me-push"><div class="me-push-row">
          <p>👀 ${own ? tm('me_rival_note', { bib: esc(own.bib) }) : tm('me_rival_note_none')}</p>
          <button class="btn small secondary" id="me-own">${tm('me_own')}</button></div></div>` : ''}
        <div id="me-prog">${meProgressCard(d)}</div>
        ${meOddsCard(d.odds)}
      </div><div>
        <h3 class="rp-sec">${tm('me_my_races')} <small>${tm('me_done_of', { n: overCount, total: races.length })}</small></h3>
        <ol class="lgr">${races.map(raceRow).join('')}</ol>
        <p class="muted rp-note">${tm('me_best_n', { n: st.best_n })} · ${tm('me_private_note')}</p>
      </div></div>
    </div>`;
  meRenderPush(document.getElementById('me-push'));
  const prog = document.getElementById('me-prog');
  if (prog) prog.onclick = (e) => {
    const b = e.target.closest('[data-prog]');
    if (!b) return;
    meProgView = b.dataset.prog;
    prog.innerHTML = meProgressCard(d);
    prog.querySelector(`[data-prog="${meProgView}"]`).focus({ preventScroll: true });
  };
  const saveBtn = document.getElementById('me-save');
  if (saveBtn) saveBtn.onclick = () => {
    saveMyBibs(withBib(myBibs(), { ...here, name: rider.name }));
    mePage(d);
  };
  const ownBtn = document.getElementById('me-own');
  if (ownBtn) ownBtn.onclick = () => {
    if (own && !confirm(tm('me_own_confirm', { bib: rider.bib, name: rider.name, old: own.bib }))) return;
    saveMyBibs(asOwn(myBibs(), { ...here, name: rider.name }));
    mePage(d);
  };
  const forget = document.getElementById('me-forget');
  if (forget) forget.onclick = () => {
    if (!confirm(tm('me_forget_confirm', { bib: rider.bib, name: rider.name }))) return;
    saveMyBibs(myBibs().filter((x) => !sameBib(x, here)));
    location.hash = '#/me';
  };
}

// ---- getting better: the season's races as a line ----
// Two ways to measure it. A runner's pace, over the distance they run now: the
// same 5K every time. And, for everyone, how many of those who finished the
// same distance came in behind them: a mountain-bike course and its laps change
// from race to race, so a time there says nothing about the rider.
let meProgView = 'pace';
function meProgress(d) {
  const over = d.races.map((r) => (r.status === 'finished' && !r.hidden ? r : null));
  const fin = over.map((r) => (r && r.result && r.result.status === 'finished' ? r.result : null));
  const last = fin.filter(Boolean).pop();
  if (!last) return null;
  const run = isRunLeague(d.league.preset, (d.races.find((r) => r.sport) || {}).sport);
  const views = {
    pace: run ? fin.map((x) => (x && x.distance === last.distance && x.pace_ms_per_km ? Math.round(x.pace_ms_per_km / 1000) : null)) : [],
    field: fin.map((x) => (x && x.distance_place && x.distance_count > 1 ? Math.round(100 * (x.distance_count - x.distance_place) / (x.distance_count - 1)) : null)),
  };
  const enough = (v) => v.filter((x) => x != null).length > 1;
  return { run, last, over, fin, views, open: ['pace', 'field'].filter((k) => enough(views[k])) };
}
function meProgressCard(d) {
  const p = meProgress(d);
  if (!p) return '';
  const head = (chip = '') => `<h3>📈 ${tm('me_prog_title')}${chip}</h3>`;
  if (!p.open.length) {
    // One race makes no line; say when there will be one, if there will.
    return d.races.some((r) => r.status !== 'finished') ? `<div class="me-odds me-prog">${head()}<p class="muted">${tm('me_prog_soon')}</p></div>` : '';
  }
  const view = p.open.includes(meProgView) ? meProgView : p.open[0], pace = view === 'pace';
  const v = p.views[view], got = v.map((y, i) => ({ y, i })).filter((x) => x.y != null);
  const show = (y) => (pace ? mePace(y * 1000) : `${y}%`);
  const best = Math[pace ? 'min' : 'max'](...got.map((x) => x.y));
  const now = got[got.length - 1], gain = (pace ? -1 : 1) * (now.y - got[0].y);
  const chip = `<span class="verdict ${gain > 0 ? 'v-yes' : gain < 0 ? 'v-maybe' : 'v-no'}">${gain ? tm(`me_prog_${view}_${gain > 0 ? 'up' : 'down'}`, { n: Math.abs(gain) }) : tm('me_prog_same')}</span>`;

  // The line: up is always better. A second or two apart must not look like a
  // cliff, so the scale never closes in on less than this.
  const W = 330, H = 158, top = 32, bottom = 104, n = v.length;
  const lo = Math.min(...got.map((x) => x.y)), hi = Math.max(...got.map((x) => x.y)), span = Math.max(pace ? 12 : 15, hi - lo), mid = (hi + lo) / 2;
  const X = (i) => { const x = n > 1 ? 28 + i * ((W - 56) / (n - 1)) : W / 2; return Math.round(LANG === 'he' ? W - x : x); };
  const Y = (y) => { const f = (y - mid) / span + 0.5; return Math.round(pace ? top + f * (bottom - top) : bottom - f * (bottom - top)); };
  let line = '', gap = '';
  got.slice(1).forEach((x, k) => {
    const s = `M${X(got[k].i)} ${Y(got[k].y)}L${X(x.i)} ${Y(x.y)}`;
    if (x.i - got[k].i > 1) gap += s; else line += s;
  });
  const area = `M${X(got[0].i)} ${H - 26}${got.map((x) => `L${X(x.i)} ${Y(x.y)}`).join('')}L${X(now.i)} ${H - 26}Z`;
  const out = (i) => { // a race with no point: why
    const r = p.over[i], res = r && r.result;
    if (!r || v[i] != null) return '';
    const why = p.fin[i] ? esc(p.fin[i].distance) : res && res.status === 'DNF' ? 'DNF' : tm(p.run ? 'me_prog_out_run' : 'me_prog_out_ride');
    return `<text class="out" x="${X(i)}" y="${H - 34}">${why}</text>`;
  };
  const point = (x, k) => {
    const y = Y(x.y), a = got[k - 1], b = got[k + 1];
    const under = a && Y(a.y) < y && (!b || Y(b.y) < y); // in a dip the number goes below the line
    return `<circle class="${x.y === best ? 'best' : ''}" cx="${X(x.i)}" cy="${y}" r="${x.y === best ? 7 : 5.5}"/><text class="${x.y === best ? 'best' : ''}" x="${X(x.i)}" y="${under ? y + 23 : y - 13}">${show(x.y)}</text>`;
  };
  const sub = pace ? tm(now.y === best ? 'me_prog_pace_best' : 'me_prog_pace_now')
    : tm(!p.run ? 'me_prog_field_ride' : p.last.distance ? 'me_prog_field_run' : 'me_prog_field_all', { d: bdi(p.last.distance) });
  return `<div class="me-odds me-prog">${head(chip)}
    <div class="me-prog-n"><b><bdi>${show(now.y)}</bdi></b><small>${sub}</small></div>
    ${p.open.length > 1 ? `<div class="me-prog-v">${p.open.map((k) => `<button data-prog="${k}" aria-pressed="${k === view}">${tm('me_prog_by_' + k)}</button>`).join('')}</div>` : ''}
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(got.map((x) => `R${d.races[x.i].round} ${show(x.y)}`).join(', '))}">
      <defs><linearGradient id="me-pg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--primary)" stop-opacity=".34"/><stop offset="1" stop-color="var(--primary)" stop-opacity="0"/></linearGradient></defs>
      ${d.races.map((r, i) => `<line x1="${X(i)}" x2="${X(i)}" y1="24" y2="${H - 26}"/><text class="r${v[i] == null ? ' off' : ''}" x="${X(i)}" y="${H - 7}">R${r.round}</text>${out(i)}`).join('')}
      <path fill="url(#me-pg)" d="${area}"/>${gap ? `<path class="l gap" d="${gap}"/>` : ''}<path class="l" d="${line}"/>
      ${got.map(point).join('')}</svg>
    <small>${pace ? tm('me_prog_note_pace', { d: bdi(p.last.distance) }) : tm(p.run ? 'me_prog_note_field' : 'me_prog_note_ride')}</small></div>`;
}

// ---- podium chances (personal page) and the league move (race report) ----
const ME_MEDAL = ['🥇', '🥈', '🥉'];
function meOddsCard(o) {
  if (!o) return '';
  const verdict = { open: ['v-maybe', 'me_v_open'], clinched: ['v-yes', 'me_v_clinched'], out: ['v-no', 'me_v_out'],
    final_podium: ['v-yes', 'me_v_final_podium'], final: ['v-no', 'me_v_final'] }[o.verdict] || ['v-maybe', 'me_v_open'];
  const parts = [];
  if (o.gap_to) parts.push(tm('me_odds_gap', { n: o.gap_to.gap, place: o.gap_to.place, name: bdi(o.gap_to.name), pts: o.gap_to.total }));
  else if (o.lead_over) parts.push(o.lead_over.gap > 0
    ? tm('me_odds_lead', { n: o.lead_over.gap, place: o.lead_over.place, name: bdi(o.lead_over.name), pts: o.lead_over.total })
    : tm('me_odds_level', { place: o.lead_over.place, name: bdi(o.lead_over.name) }));
  if (!o.remaining) {
    if (o.place) parts.push(tm('me_odds_final', { place: o.place, of: o.of }));
    return `<div class="me-odds"><h3>${tm('me_odds_title')} <span class="verdict ${verdict[0]}">${tm(verdict[1])}</span></h3>
      <p>${parts.join(' ')}</p></div>`;
  }
  parts.push(o.remaining === 1 ? tm('me_odds_left_1', { max: o.max_per_race }) : tm('me_odds_left', { n: o.remaining, max: o.max_per_race }));
  const onPodium = o.place && o.place <= o.podium;
  let need;
  if (o.verdict === 'clinched') need = `✅ ${tm('me_odds_clinched')}`;
  else if (o.verdict === 'out') need = `${tm('me_odds_out', { max: o.my_max })}`;
  else if (o.need_place == null) need = tm('me_odds_need_none');
  else {
    const tail = tm(onPodium ? 'me_odds_stay' : 'me_odds_reach');
    const one = o.remaining === 1 ? '_one' : '';
    need = `✅ ${o.need_place === 1 ? tm('me_odds_need_1' + one) : o.need_finish ? tm('me_odds_need_finish' + one) : tm('me_odds_need' + one, { p: o.need_place })} ${LANG === 'he' ? '←' : '→'} ${tail}`;
  }
  const rows = (o.scenarios || []).map((x) => `<tr class="${x.league_place <= o.podium ? 'hit' : ''}">
      <td>${ME_MEDAL[x.place - 1] || ''} ${x.place}</td><td>${Math.round(x.total)}</td><td>${x.league_place <= o.podium ? `<strong>${x.league_place}</strong>` : x.league_place}</td></tr>`).join('');
  return `<div class="me-odds">
    <h3>${tm('me_odds_title')} <span class="verdict ${verdict[0]}">${tm(verdict[1])}</span></h3>
    <p>${parts.join(' ')}</p>
    <div class="need">${need}</div>
    ${o.verdict === 'out' ? '' : `<table><thead><tr><th>${tm(o.remaining === 1 ? 'me_odds_if_one' : 'me_odds_if')}</th><th>${tm('me_odds_end_pts')}</th><th>${tm('me_odds_end_place')}</th></tr></thead><tbody>${rows}</tbody></table>`}
    ${o.verdict === 'out' ? '' : `<small>${tm('me_odds_note', { n: o.best_n })}</small>`}
  </div>`;
}
function meMoveCard(m) {
  if (!m) return '';
  const head = m.prev_place == null ? tm('me_move_first', { to: m.place, of: m.of })
    : m.place < m.prev_place ? tm('me_move_up', { from: m.prev_place, to: m.place, of: m.of })
    : m.place > m.prev_place ? tm('me_move_down', { from: m.prev_place, to: m.place, of: m.of })
    : tm('me_move_same', { to: m.place, of: m.of });
  const arrow = m.prev_place == null || m.place === m.prev_place ? '' : m.place < m.prev_place ? '<span class="up">▲</span>' : '<span class="down">▼</span>';
  const gain = m.total - (m.prev_total || 0);
  const near = [m.ahead && tm('me_move_ahead', { name: bdi(m.ahead.name), pts: m.ahead.total }),
    m.behind && tm('me_move_behind', { name: bdi(m.behind.name), pts: m.behind.total })].filter(Boolean).join(' · ');
  const better = m.better ? tm(m.better.podium ? 'me_move_better_podium' : 'me_move_better_up', { p: m.better.race_place, pts: m.better.points, to: m.better.league_place }) : '';
  return `<div class="me-odds">
    <h3>${tm('me_move_title')}</h3>
    <div class="mv"><span class="big">${m.place}</span>${arrow}<span class="muted">${head}</span></div>
    <p>${tm('me_move_pts', { n: gain, total: m.total })}</p>
    ${near ? `<p class="muted">${near}</p>` : ''}
    ${better ? `<small>${better}</small>` : ''}
  </div>`;
}

// ---- one race, in detail ----
function meReport(d, raceId) {
  const { rider, league, races } = d;
  const own = ownBib();
  meRival = !own || !sameBib(own, { league_id: league.id, bib: rider.bib });
  const i = races.findIndex((r) => r.contest_id === raceId);
  const race = races[i];
  const back = `<a class="rp-back" href="#/me/${league.id}/${encodeURIComponent(rider.bib)}"><span aria-hidden="true">${LANG === 'he' ? '→' : '←'}</span> <span>${tm('me_back', { name: bdi(rider.name) })}</span></a>`;
  if (!race || race.hidden || !race.result) {
    main.innerHTML = emptyPage({ icon: race && race.hidden ? '🔒' : '🎽', text: t(race && race.hidden ? 'private_review' : 'me_no_result').replace('🔒 ', ''),
      href: `#/me/${league.id}/${encodeURIComponent(rider.bib)}`, label: tm('me_back', { name: bdi(rider.name) }) });
    return;
  }
  const res = race.result;
  const date = race.start_at ? fmtRaceDate(race.start_at).split(',')[0] : '';
  const run = isTimeOnlySport(race.sport);
  const head = (facts) => meHero({
    run, league: false, back, facts,
    kind: [`${run ? '🏃' : '🚵'} ${esc(sportLabel(race.sport))}`, `🏆 ${esc(league.name)}`],
    title: meTitle(rider.bib, esc(race.title)),
    sub: `${esc(date)} · ${bdi(rider.name)}`,
  });
  const full = `<a class="btn secondary mw-b" href="#/results/${race.contest_id}/full">${tm('me_full_results')} ${arrow()}</a>
      ${race.external_results ? `<p class="muted rp-note">📄 ${t('external_note')}</p>` : ''}`;
  if (res.status !== 'finished') {
    main.innerHTML = `<div class="rp me-n">${head(meStatBoxes([[meStatus(res.status), res.points ? tm('me_dnf_points', { n: res.points }) : t('status')]]))}
      <div class="me-cols"><div>${meMoveCard(res.league_after)}</div><div>${full}</div></div></div>`;
    return;
  }

  const lines = [];
  // The overall podium: five deep in cycling, three in running (the server says which).
  if (res.distance_place && res.distance_place <= (res.overall_podium || 3)) lines.push(['🏅', `${tm('me_overall_podium', { p: res.distance_place, d: esc(res.distance || t('overall')) })}`]);
  if (res.pace_ms_per_km) lines.push(['⏱️', `${tm('me_pace', { pace: mePace(res.pace_ms_per_km) })}`]);
  // Against the previous finish over the same distance.
  const prev = races.slice(0, i).reverse().find((r) => r.result && r.result.status === 'finished' && r.result.distance === res.distance);
  if (prev) {
    const diff = prev.result.elapsed_ms - res.elapsed_ms;
    if (diff) lines.push(diff > 0 ? ['📈', tm('me_vs_prev_faster', { gap: meGap(diff), race: esc(prev.title) })] : ['📉', tm('me_vs_prev_slower', { gap: meGap(-diff), race: esc(prev.title) })]);
  }
  if (res.ahead) lines.push(['⬆️', `${tm('me_ahead_was', { name: bdi(res.ahead.name), gap: meGap(res.ahead.gap_ms) })}`]);
  if (res.behind) lines.push(['⬇️', `${tm('me_behind_was', { name: bdi(res.behind.name), gap: meGap(res.behind.gap_ms) })}`]);
  if (res.points != null) lines.push(['🏅', `${tm(res.counted ? 'me_points_counted' : 'me_points_not_counted', { n: res.points })}${res.team_points ? ' · ' + tm('me_team_points', { n: res.team_points, team: bdi(rider.team) }) : ''}`]);

  // Laps: each one, the fastest marked, and how the last compares to the first.
  const laps = res.lap_times_ms || [];
  let lapHtml = '';
  if (laps.length > 1) {
    const fastest = Math.min(...laps);
    lapHtml = `<h3 class="rp-sec">${tm('me_laps')}</h3>
      <div class="me-laps">${laps.map((ms, k) => `<div class="${ms === fastest ? 'me-fast' : ''}"><strong class="me-num">${(res.lap_estimated || []).includes(k + 1) ? '≈' : ''}${meTime(ms)}</strong><span>${tm('me_lap_n', { n: k + 1 })}</span></div>`).join('')}</div>`;
    const diff = laps[0] - laps[laps.length - 1];
    if (Math.abs(diff) >= 100) lines.unshift(diff > 0 ? ['💪', tm('me_negative_split', { gap: meGap(diff) })] : ['🐢', tm('me_positive_split', { gap: meGap(-diff) })]);
  }

  const medal = res.distance_place <= (res.overall_podium || 3) ? '🏅 ' : '';
  main.innerHTML = `<div class="rp me-n">
    ${head(meStatBoxes([[esc(res.elapsed), tm('me_time')], [`${res.category_place}/${res.category_count}`, tm('me_in_category')],
    [`${medal}${res.distance_place}/${res.distance_count}`, tm('me_in_distance', { d: esc(res.distance || t('overall')) })]]))}
    <div class="me-cols"><div>${meMoveCard(res.league_after)}${lapHtml}</div>
      <div>${meFacts(lines)}${full}</div></div></div>`;
}
