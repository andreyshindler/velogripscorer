'use strict';

/* global t, api, main, esc, toast, fmtElapsedMs, closeSse, LANG */

// ---------- finish video (#/video/<id>) ----------
//
// The organizer checks the race against the finish camera's video. The video
// is played by the browser straight from the organizer's own disk — it is
// never uploaded — and lined up with the race from ONE fact: where a wave's
// gun falls in it (the horn, or the tablet's start flash). Every other moment
// follows from times the server already has:
//
//   video position = gun position + (crossing time - that wave's gun time)
//
// so each crossing gets its place in the video, the race clock runs over the
// picture, and a racer the mat missed can be given the time they are seen
// crossing ("+ time at this moment"), saved as a manual read marked 'video'.
//
// A GoPro splits a long recording into chapters (GX010123, GX020123, …): pick
// them all and they play as one timeline, in name order.

const VIDEO_STEP_S = 1;
const VIDEO_FINE_S = 0.1;
const VIDEO_NEAR_MS = 1500; // a crossing this close to the picture is "now"

let videoState = null; // the open page's state, torn down on the next route

function videoTeardown() {
  if (!videoState) return;
  cancelAnimationFrame(videoState.raf);
  document.removeEventListener('keydown', videoState.onKey);
  for (const f of videoState.files) URL.revokeObjectURL(f.url);
  videoState = null;
}

/** "1:02:03.4" for a video position (seconds); negative gets a minus. */
function videoClock(s) {
  if (!Number.isFinite(s)) return '—';
  const neg = s < 0;
  const units = Math.round(Math.abs(s) * 10);
  const tenths = units % 10, total = Math.floor(units / 10);
  const sec = total % 60, min = Math.floor(total / 60) % 60, h = Math.floor(total / 3600);
  const pad = (n) => String(n).padStart(2, '0');
  return `${neg ? '−' : ''}${h ? `${h}:${pad(min)}` : min}:${pad(sec)}.${tenths}`;
}

/** "33:40", "33:40.4", "1:02:03" (also with a comma) -> seconds, or null. */
function parseVideoClock(str) {
  const m = String(str || '').trim().replace(',', '.').match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!m) return null;
  return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]);
}

async function viewVideo(id) {
  closeSse();
  videoTeardown();
  const c = await api(`/contests/${id}`).catch(() => null);
  if (!c || !c.is_organizer) {
    main.innerHTML = `<div class="card">${t('video_organizer_only')}</div>`;
    return;
  }
  const [rr, vs] = await Promise.all([
    api(`/contests/${id}/race-results`),
    api(`/contests/${id}/video-sync`).catch(() => ({ sync: null })),
  ]);

  const st = videoState = {
    id, c, results: rr.results || [], sync: vs.sync || null,
    files: [], total: 0, cur: -1, // the chapters, the timeline's length, the one loaded
    raf: 0, onKey: null, speed: 1, listTab: 'all', clockWave: null,
  };
  st.guns = videoGuns(st.results);
  st.clockWave = (st.sync && st.guns.has(st.sync.wave)) ? st.sync.wave : [...st.guns.keys()][0] || null;
  st.crossings = videoCrossings(st.results, st.guns);

  const waves = [...st.guns.keys()];
  main.innerHTML = `
    <div class="video-page">
      <p style="margin:0 0 6px"><a href="#/contest/${id}/manage">← ${esc(c.title)}</a></p>
      <h1 style="margin:0 0 4px">🎥 ${t('video_title')}</h1>
      <div class="muted" style="margin-bottom:12px;display:flex;gap:10px;flex-wrap:wrap;align-items:center">
        ${c.visibility === 'private' ? `<span class="pill private-pill">${t('private_badge')}</span>` : ''}
        <span>${esc(c.title)}</span>
      </div>
      <label class="video-file" id="vf-drop">
        <input type="file" id="vf-input" accept="video/*,.mp4,.mov,.lrv" multiple hidden>
        <span id="vf-label">🎞 ${t('video_pick')}</span>
        <span class="muted" style="font-size:0.8rem">${t('video_local_note')}</span>
      </label>
      <div class="video-wrap">
        <div class="video-player">
          <div class="video-frame">
            <video id="vp" playsinline preload="metadata"></video>
            <div class="video-empty" id="v-empty">🎞 ${t('video_pick')}</div>
            <div class="video-ov-clock" id="v-clock" hidden>
              <div class="k" id="v-clock-k"></div><div class="v" id="v-clock-v"></div>
            </div>
            <div class="video-ov-read" id="v-read" hidden></div>
          </div>
          <div class="video-controls">
            <div class="video-bar" id="v-bar"><div class="track"></div><div class="done" id="v-done"></div>
              <div id="v-ticks"></div><div class="knob" id="v-knob"></div></div>
            <div class="video-row">
              <button class="video-play" id="v-play" aria-label="play">▶</button>
              <span class="video-time" id="v-time">0:00.0 / 0:00.0</span>
              <button class="btn small secondary" id="v-back" title="←">−1s</button>
              <button class="btn small secondary" id="v-fwd" title="→">+1s</button>
              <button class="btn small secondary" id="v-fback" title=",">−0.1</button>
              <button class="btn small secondary" id="v-ffwd" title=".">+0.1</button>
              <button class="btn small secondary" id="v-speed">1×</button>
              <span style="flex:1"></span>
              <select id="v-gun-wave" aria-label="${t('wave')}">${waves.map((w) => `<option value="${esc(w)}" ${w === st.clockWave ? 'selected' : ''}>${esc(w)}</option>`).join('')}</select>
              <button class="btn small video-gun" id="v-gun">🎺 ${t('video_gun_here')}</button>
              <button class="btn small video-rider" id="v-rsync-open">🎯 ${t('video_by_rider')}</button>
              <button class="btn small video-add" id="v-add">+ ${t('video_add_time')}</button>
            </div>
            <div class="video-hint muted" id="v-hint"></div>
            <div class="video-rsync" id="v-rsync" hidden>
              <div><b>🎯 ${t('video_by_rider')}</b> <span class="muted">${t('video_by_rider_help')}</span></div>
              <div class="video-rsync-row">
                <select id="vr-x" aria-label="${t('video_racer')}"></select>
                <button class="btn small" id="vr-add">${t('video_crosses_here')} · <span id="vr-at" dir="ltr">0:00.0</span></button>
              </div>
              <div id="vr-points"></div>
              <div class="video-rsync-row">
                <button class="btn small" id="vr-save" disabled>✓ ${t('video_rsync_save')}</button>
                <button class="btn small secondary" id="vr-close">${t('close')}</button>
              </div>
            </div>
          </div>
        </div>
        <div class="video-side">
          <div class="video-side-hd"><b>${t('video_list')}</b><span class="muted" style="font-size:0.75rem">${t('video_list_hint')}</span></div>
          <div class="video-tabs" id="v-tabs"></div>
          <div id="v-list"></div>
        </div>
      </div>
    </div>`;

  const $ = (sel) => main.querySelector(sel);
  const video = $('#vp');
  st.video = video;

  // ---- the timeline (chapters played as one) ----
  const position = () => (st.cur < 0 ? 0 : st.files[st.cur].start + (video.currentTime || 0));
  const loadFile = (i, at, play) => new Promise((resolve) => {
    if (i === st.cur) { video.currentTime = at; resolve(); return; }
    st.cur = i;
    video.src = st.files[i].url;
    video.playbackRate = st.speed;
    video.addEventListener('loadedmetadata', function once() {
      video.removeEventListener('loadedmetadata', once);
      video.currentTime = at;
      if (play) video.play().catch(() => {});
      resolve();
    });
  });
  const seek = async (s) => {
    if (!st.files.length) return;
    const pos = Math.max(0, Math.min(st.total - 0.05, s));
    let i = st.files.findIndex((f) => pos < f.start + f.duration);
    if (i < 0) i = st.files.length - 1;
    await loadFile(i, pos - st.files[i].start, !video.paused);
    paint();
  };
  video.addEventListener('ended', () => {
    if (st.cur < st.files.length - 1) loadFile(st.cur + 1, 0, true);
    else paint();
  });
  video.addEventListener('error', () => {
    toast(t('video_cant_play'), true);
  });

  // ---- race time <-> video position ----
  const anchor = () => (st.sync && st.guns.has(st.sync.wave) ? { s: st.sync.video_s, gun: st.guns.get(st.sync.wave) } : null);
  const absAt = (s) => { const a = anchor(); return a ? a.gun + (s - a.s) * 1000 : null; };
  const posOf = (abs) => { const a = anchor(); return a ? a.s + (abs - a.gun) / 1000 : null; };

  // ---- painting ----
  function paintTicks() {
    const box = $('#v-ticks');
    if (!st.total) { box.innerHTML = ''; return; }
    const pct = (s) => `${Math.max(0, Math.min(100, (s / st.total) * 100))}%`;
    const marks = [];
    if (anchor()) {
      for (const [w, gun] of st.guns) {
        const s = posOf(gun);
        if (s >= 0 && s <= st.total) marks.push(`<div class="gun" style="left:${pct(s)}" title="🎺 ${esc(w)}"></div>`);
      }
      for (const x of st.crossings) {
        const s = posOf(x.abs);
        if (s >= 0 && s <= st.total) marks.push(`<div class="tick${x.final ? '' : ' lap'}" style="left:${pct(s)}" title="#${esc(x.bib)} ${esc(x.name)}"></div>`);
      }
    }
    box.innerHTML = marks.join('');
  }

  function paint() {
    const s = position();
    $('#v-time').textContent = `${videoClock(s)} / ${videoClock(st.total)}`;
    if (!$('#v-rsync').hidden) $('#vr-at').textContent = videoClock(s);
    $('#v-play').textContent = video.paused ? '▶' : '❚❚';
    const pct = st.total ? (s / st.total) * 100 : 0;
    $('#v-done').style.width = `${pct}%`;
    $('#v-knob').style.left = `${pct}%`;
    const abs = absAt(s);
    const clock = $('#v-clock'), read = $('#v-read');
    if (abs == null || !st.files.length) { clock.hidden = true; read.hidden = true; return; }
    const gun = st.guns.get(st.clockWave);
    clock.hidden = false;
    $('#v-clock-k').textContent = `${st.clockWave || ''} · ${t('video_race_time')}`;
    $('#v-clock-v').textContent = gun == null ? '—' : (abs < gun ? '−' + fmtElapsedMs(gun - abs) : fmtElapsedMs(abs - gun));
    // Who is crossing right now, and who is next.
    const near = st.crossings.filter((x) => Math.abs(x.abs - abs) <= VIDEO_NEAR_MS);
    const next = st.crossings.find((x) => x.abs > abs + VIDEO_NEAR_MS);
    const lines = near.slice(0, 4).map((x) => `<div>📡 <b>#${esc(x.bib)}</b> ${esc(x.name)}${x.distance ? ` · ${esc(x.distance)}` : ''}${x.final && x.rank ? ` · ${t('video_place')} ${x.rank}` : x.final ? '' : ` · ${t('video_lap')} ${x.lap}`}</div>`);
    if (next) lines.push(`<div class="old">${t('video_next')}: #${esc(next.bib)} ${esc(next.name)} — ${fmtElapsedMs(next.abs - abs)}</div>`);
    read.hidden = !lines.length;
    read.innerHTML = lines.join('');
  }

  function hint() {
    const h = $('#v-hint');
    if (!st.files.length) h.textContent = '';
    else if (!anchor()) h.innerHTML = `⚠️ ${t('video_need_gun')}`;
    else {
      const how = st.sync.by === 'riders'
        ? t('video_synced_riders', { n: st.sync.n || 1, wave: esc(st.sync.wave), at: videoClock(st.sync.video_s) })
        : t('video_synced', { wave: esc(st.sync.wave), at: videoClock(st.sync.video_s) });
      h.innerHTML = `${how}${st.sync.video_s < 0 ? ` <span class="muted">(${t('video_gun_before')})</span>` : ''} · <a href="#" id="v-unsync">${t('video_unsync')}</a>`;
    }
    const un = $('#v-unsync');
    if (un) un.onclick = async (e) => {
      e.preventDefault();
      if (!confirm(t('video_unsync_confirm'))) return;
      await api(`/contests/${id}/video-sync`, { method: 'PUT', body: { sync: null } });
      st.sync = null; hint(); paintTicks(); renderList(); paint();
    };
  }

  // ---- the list beside the video ----
  function renderList() {
    const dists = [...new Set(st.results.map((r) => r.distance).filter(Boolean))];
    const unread = st.results.filter((r) => !r.laps && !r.racer_status && r.wave_started_at);
    const tabs = [['all', t('video_all')], ...dists.map((d) => [`d:${d}`, d]), ['unread', `${t('video_unread')} · ${unread.length}`]];
    $('#v-tabs').innerHTML = tabs.map(([k, label]) => `<button class="tab ${st.listTab === k ? 'on' : ''}" data-k="${esc(k)}">${esc(label)}</button>`).join('');
    main.querySelectorAll('#v-tabs .tab').forEach((b) => (b.onclick = () => { st.listTab = b.dataset.k; renderList(); }));

    const finals = st.crossings.filter((x) => x.final);
    let rows;
    if (st.listTab === 'unread') {
      rows = unread.map((r) => ({ bib: r.bib, name: r.participant, distance: r.distance, unread: true }));
    } else {
      const want = st.listTab.startsWith('d:') ? st.listTab.slice(2) : null;
      rows = finals.filter((x) => !want || x.distance === want).sort((a, b) => a.abs - b.abs);
    }
    const synced = !!anchor();
    $('#v-list').innerHTML = rows.map((x) => {
      const s = x.unread ? null : posOf(x.abs);
      return `<div class="video-li${x.unread ? ' miss' : ''}" data-bib="${esc(x.bib)}" ${s != null ? `data-s="${s}"` : ''}>
        <span class="p">${x.unread ? '—' : (x.rank || '')}</span><span class="b">${esc(x.bib)}</span>
        <span class="n">${esc(x.name || '')}${x.distance ? ` <span class="muted">${esc(x.distance)}</span>` : ''}</span>
        <span class="tm">${x.unread ? '—' : fmtElapsedMs(x.elapsedMs)}</span>
        <span class="v">${x.unread ? t('video_find') : (synced ? videoClock(s).replace(/\.\d$/, '') : '—')}</span></div>`;
    }).join('') || `<p class="muted" style="padding:12px">—</p>`;
    main.querySelectorAll('#v-list .video-li').forEach((el) => (el.onclick = () => {
      if (el.dataset.s) seek(Number(el.dataset.s) - 1.5);
      else openAdd(el.dataset.bib);
    }));
  }

  // ---- + time for a racer at this moment ----
  function openAdd(bib) {
    if (!st.files.length) { toast(t('video_pick'), true); return; }
    if (!anchor()) { toast(t('video_need_gun'), true); return; }
    video.pause();
    const s = position();
    const racers = [...st.results].filter((r) => r.bib).sort((a, b) => (Number(a.bib) || 0) - (Number(b.bib) || 0));
    const modal = document.createElement('div');
    modal.className = 'video-modal-bg';
    modal.innerHTML = `<div class="video-modal">
      <h3>+ ${t('video_add_time')}</h3>
      <label>${t('video_racer')}</label>
      <select id="vm-bib">${racers.map((r) => `<option value="${esc(r.bib)}" ${r.bib === bib ? 'selected' : ''}>#${esc(r.bib)} ${esc(r.participant || '')}${r.distance ? ' · ' + esc(r.distance) : ''}${r.wave ? ' · ' + esc(r.wave) : ''}</option>`).join('')}</select>
      <label>${t('video_moment')}</label>
      <input id="vm-at" value="${videoClock(s)}" dir="ltr">
      <div class="video-calc" id="vm-calc"></div>
      <div class="video-acts"><button class="btn" id="vm-save">✓ ${t('video_save')}</button><button class="btn secondary" id="vm-cancel">${t('cancel')}</button></div>
      <p class="muted" style="font-size:0.75rem;margin:10px 0 0">${t('video_save_note')}</p>
    </div>`;
    document.body.appendChild(modal);
    const q = (sel) => modal.querySelector(sel);
    const calc = () => {
      const r = st.results.find((x) => x.bib === q('#vm-bib').value);
      const at = parseVideoClock(q('#vm-at').value);
      const gun = r && st.guns.get(r.wave);
      if (at == null || gun == null) { q('#vm-calc').innerHTML = `<span class="muted">${at == null ? t('video_bad_time') : t('video_no_wave_gun')}</span>`; return null; }
      const abs = absAt(at);
      const gunPos = posOf(gun);
      q('#vm-calc').innerHTML = `${t('video_gun_of', { wave: esc(r.wave) })}: <span dir="ltr">${videoClock(gunPos)}</span><br>
        ${t('video_finish_time')}: <span dir="ltr">${videoClock(at)} − ${videoClock(gunPos)}</span> = <b dir="ltr">${abs < gun ? '—' : fmtElapsedMs(abs - gun)}</b>`;
      return abs >= gun ? { bib: r.bib, abs } : null;
    };
    calc();
    q('#vm-bib').onchange = calc;
    q('#vm-at').oninput = calc;
    const close = () => modal.remove();
    q('#vm-cancel').onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };
    q('#vm-save').onclick = async () => {
      const v = calc();
      if (!v) return;
      try {
        await api(`/contests/${id}/manual-read`, { method: 'POST', body: { bib: v.bib, at: new Date(v.abs).toISOString(), source: 'video' } });
        close();
        toast(t('video_saved'));
        const fresh = await api(`/contests/${id}/race-results`);
        st.results = fresh.results || [];
        st.guns = videoGuns(st.results);
        st.crossings = videoCrossings(st.results, st.guns);
        paintTicks(); renderList(); paint();
      } catch (err) { toast(err.message, true); }
    };
  }

  // ---- wiring ----
  $('#vf-input').onchange = async (e) => {
    const picked = [...e.target.files].sort((a, b) => a.name.localeCompare(b.name));
    if (!picked.length) return;
    for (const f of st.files) URL.revokeObjectURL(f.url);
    st.files = []; st.total = 0; st.cur = -1;
    for (const file of picked) {
      const url = URL.createObjectURL(file);
      const duration = await videoDuration(url);
      if (!Number.isFinite(duration)) { toast(`${file.name}: ${t('video_cant_play')}`, true); URL.revokeObjectURL(url); continue; }
      st.files.push({ name: file.name, url, duration, start: st.total });
      st.total += duration;
    }
    if (!st.files.length) return;
    $('#vf-label').textContent = `🎞 ${st.files.map((f) => f.name).join(' + ')} · ${videoClock(st.total).replace(/\.\d$/, '')}`;
    $('#v-empty').hidden = true;
    await loadFile(0, 0, false);
    hint(); paintTicks(); renderList(); paint();
  };
  $('#v-play').onclick = () => { if (!st.files.length) return; if (video.paused) video.play().catch(() => {}); else video.pause(); };
  video.addEventListener('play', paint);
  video.addEventListener('pause', paint);
  $('#v-back').onclick = () => seek(position() - VIDEO_STEP_S);
  $('#v-fwd').onclick = () => seek(position() + VIDEO_STEP_S);
  $('#v-fback').onclick = () => seek(position() - VIDEO_FINE_S);
  $('#v-ffwd').onclick = () => seek(position() + VIDEO_FINE_S);
  $('#v-speed').onclick = () => {
    st.speed = st.speed === 1 ? 0.5 : st.speed === 0.5 ? 0.25 : 1;
    video.playbackRate = st.speed;
    $('#v-speed').textContent = `${st.speed}×`;
  };
  $('#v-bar').onclick = (e) => {
    const box = $('#v-bar').getBoundingClientRect();
    seek(((e.clientX - box.left) / box.width) * st.total);
  };
  $('#v-gun-wave').onchange = (e) => { st.clockWave = e.target.value; paint(); };
  $('#v-gun').onclick = async () => {
    if (!st.files.length) { toast(t('video_pick'), true); return; }
    const wave = $('#v-gun-wave').value;
    try {
      const r = await api(`/contests/${id}/video-sync`, { method: 'PUT', body: { wave, video_s: position(), file: st.files[0]?.name || '' } });
      st.sync = r.sync; st.clockWave = wave;
      toast(t('video_gun_saved', { wave }));
      hint(); paintTicks(); renderList(); paint();
    } catch (err) { toast(err.message, true); }
  };
  $('#v-add').onclick = () => openAdd('');

  // ---- sync by racers seen crossing ----
  // For a camera switched on after the gun (or a horn nobody can hear): pause
  // as a racer whose chip WAS read crosses the mat, pick them, "crosses here".
  // Their read time puts the gun where it must be in the video — before its
  // start, if need be. Two or three racers are averaged, and a spread wider
  // than a couple of seconds is pointed out (a wrong racer picked, most often).
  st.rpoints = [];
  const anchorWave = () => (st.sync && st.guns.has(st.sync.wave) ? st.sync.wave : [...st.guns.keys()][0]);
  const impliedGun = (p) => p.video_s - (p.abs - st.guns.get(anchorWave())) / 1000;
  function renderRsync() {
    const opts = [...st.crossings].sort((a, b) => a.abs - b.abs);
    const sel = $('#vr-x');
    const keep = sel.value;
    // Already roughly lined up: offer the crossing nearest the picture first.
    let near = '';
    const abs = absAt(position());
    if (abs != null && opts.length) {
      near = opts.reduce((best, x) => (Math.abs(x.abs - abs) < Math.abs(best.abs - abs) ? x : best)).key;
    }
    sel.innerHTML = opts.map((x) => `<option value="${esc(x.key)}">#${esc(x.bib)} ${esc(x.name || '')} · ${fmtElapsedMs(x.elapsedMs)}${x.final ? '' : ` (${t('video_lap')} ${x.lap})`}</option>`).join('');
    sel.value = keep && opts.some((x) => x.key === keep) ? keep : (near || (opts[0] && opts[0].key) || '');
    const pts = st.rpoints;
    const guns = pts.map(impliedGun);
    const spread = guns.length > 1 ? Math.max(...guns) - Math.min(...guns) : 0;
    $('#vr-points').innerHTML = pts.map((p, i) => `<div class="video-rpoint">
        <span>#${esc(p.bib)} ${esc(p.name || '')}</span>
        <span class="muted">${t('video_in_video')} <span dir="ltr">${videoClock(p.video_s)}</span> → ${t('video_gun_of', { wave: esc(anchorWave()) })} <span dir="ltr">${videoClock(guns[i])}</span></span>
        <button class="ghost" data-i="${i}" aria-label="${t('delete')}">✕</button></div>`).join('')
      + (spread > 2 ? `<div class="video-rwarn">⚠️ ${t('video_rsync_spread', { s: spread.toFixed(1) })}</div>` : '');
    main.querySelectorAll('#vr-points button[data-i]').forEach((b) => (b.onclick = () => { st.rpoints.splice(Number(b.dataset.i), 1); renderRsync(); }));
    $('#vr-save').disabled = !pts.length;
    $('#vr-save').textContent = `✓ ${t('video_rsync_save')}${pts.length ? ` (${pts.length})` : ''}`;
  }
  $('#v-rsync-open').onclick = () => {
    if (!st.files.length) { toast(t('video_pick'), true); return; }
    if (!st.crossings.length) { toast(t('video_no_reads'), true); return; }
    $('#v-rsync').hidden = false;
    renderRsync(); paint();
  };
  $('#vr-close').onclick = () => { $('#v-rsync').hidden = true; };
  $('#vr-add').onclick = () => {
    const x = st.crossings.find((c) => c.key === $('#vr-x').value);
    if (!x) return;
    video.pause();
    st.rpoints = st.rpoints.filter((p) => p.key !== x.key);
    st.rpoints.push({ key: x.key, bib: x.bib, name: x.name, abs: x.abs, video_s: position() });
    renderRsync();
  };
  $('#vr-save').onclick = async () => {
    if (!st.rpoints.length) return;
    const wave = anchorWave();
    const guns = st.rpoints.map(impliedGun);
    const avg = guns.reduce((a, b) => a + b, 0) / guns.length;
    try {
      const r = await api(`/contests/${id}/video-sync`, { method: 'PUT',
        body: { wave, video_s: avg, file: st.files[0]?.name || '', by: 'riders', n: guns.length } });
      st.sync = r.sync; st.clockWave = wave;
      $('#v-gun-wave').value = wave;
      toast(t('video_rsync_saved', { n: guns.length }));
      st.rpoints = [];
      $('#v-rsync').hidden = true;
      hint(); paintTicks(); renderList(); paint();
    } catch (err) { toast(err.message, true); }
  };

  st.onKey = (e) => {
    if (!videoState || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '') || document.querySelector('.video-modal-bg')) return;
    if (e.key === ' ') { e.preventDefault(); $('#v-play').click(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seek(position() + (e.shiftKey ? VIDEO_FINE_S : VIDEO_STEP_S)); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(position() - (e.shiftKey ? VIDEO_FINE_S : VIDEO_STEP_S)); }
    else if (e.key === '.') seek(position() + VIDEO_FINE_S);
    else if (e.key === ',') seek(position() - VIDEO_FINE_S);
  };
  document.addEventListener('keydown', st.onKey);
  const loop = () => {
    if (videoState !== st) return;
    if (!video.paused) paint();
    st.raf = requestAnimationFrame(loop);
  };
  st.raf = requestAnimationFrame(loop);

  hint(); renderList(); paint();
}

/** Each wave's gun, as the server scores it (started_at + device offset). */
function videoGuns(results) {
  const guns = new Map();
  for (const r of results) {
    if (!r.wave || !r.wave_started_at || guns.has(r.wave)) continue;
    const ms = Date.parse(r.wave_started_at);
    if (!Number.isNaN(ms)) guns.set(r.wave, ms + (r.wave_gun_offset_ms || 0));
  }
  return new Map([...guns.entries()].sort((a, b) => a[1] - b[1]));
}

/** Every counted crossing (laps and finishes), in time order. The place is
 *  within the racer's distance — the server's list is already in finishing
 *  order, so counting down it per distance gives it (a 5K runner is not 40th
 *  behind the 10K field). */
function videoCrossings(results, guns) {
  const out = [];
  const placeInDist = new Map(), seen = new Map();
  for (const r of results) {
    if (r.status !== 'finished') continue;
    const d = r.distance || '';
    seen.set(d, (seen.get(d) || 0) + 1);
    placeInDist.set(r, seen.get(d));
  }
  for (const r of results) {
    const gun = guns.get(r.wave);
    if (gun == null || !Array.isArray(r.lap_ms)) continue;
    r.lap_ms.forEach((ms, i) => out.push({
      bib: r.bib, name: r.participant, distance: r.distance || '', wave: r.wave,
      key: `${r.bib || r.epc}:${i + 1}`,
      lap: i + 1, final: i === r.lap_ms.length - 1, rank: placeInDist.get(r) || null,
      elapsedMs: ms, abs: gun + ms,
    }));
  }
  return out.sort((a, b) => a.abs - b.abs);
}

/** A file's length in seconds, read from its metadata (NaN if it won't play). */
function videoDuration(url) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    const done = (d) => { v.removeAttribute('src'); v.load(); resolve(d); };
    v.onloadedmetadata = () => done(v.duration);
    v.onerror = () => done(NaN);
    v.src = url;
  });
}
