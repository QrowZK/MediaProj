// ═══════════════════════════════════════════════════════════════════════
// Auralis — application shell
// ═══════════════════════════════════════════════════════════════════════

import { AudioEngine, EQ_FREQUENCIES, EQ_PRESETS } from './player.js';
import { NativeEngineProxy } from './native-player.js';
import { ZoneEngineProxy } from './upnp-player.js';
import { SpectrumVisualizer, VuMeter } from './visualizer.js';

// Platform class first, so macOS styling applies before the first paint.
document.body.classList.add('platform-' + (window.auralis.platform || 'unknown'));
if (window.auralis.platform === 'darwin') {
  const k = document.querySelector('#titlebar kbd');
  if (k) k.textContent = '⌘ F';
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// ── State ────────────────────────────────────────────────────────────────

const state = {
  library: { folders: [], tracks: [] },
  playlists: [],
  settings: {},
  lastfm: { apiKey: '', hasSecret: false, connected: false, username: null },
  stats: { plays: {}, lastPlayed: {} },
  artistCache: {},
  view: 'albums',
  viewArg: null,
  search: '',
  queue: [],
  queueIndex: -1,
  shuffle: false,
  repeat: 'off', // off | all | one
  sortKey: 'artist',
  sortDir: 1,
};

const webEngine = new AudioEngine();
let nativeEngine = null;
let zoneEngine = null;
let engine = webEngine;

function engineMode() {
  if (state.settings.zone?.enabled && state.settings.zone?.location) return 'zone';
  if (state.settings.nativeOutput?.enabled) return 'native';
  return 'standard';
}
const spectrum = new SpectrumVisualizer($('#np-spectrum'), engine);
const vu = new VuMeter($('#vu-meter'), engine);
vu.start();

function attachEngineCallbacks(e) {
  e.peekNext = enginePeekNext;
  e.onTrackEnd = engineOnTrackEnd;
  e.onTrackStarted = (track) => onTrackStarted(track);
  e.onError = engineOnError;
  e.onTimeUpdate = engineOnTimeUpdate;
}

let switchGen = 0; // re-entrancy guard: a newer switchEngine call wins

async function switchEngine(mode) {
  if (typeof mode === 'boolean') mode = mode ? 'native' : 'standard';
  const gen = ++switchGen;
  const prev = engine;
  const playingTrack = prev.currentTrack;
  const pos = prev.currentTime;
  const wasPaused = prev.paused; // captured before teardown pauses the old engine
  // Detach a departing native/zone engine's queue-driving callbacks up front.
  // Those engines are always fully torn down here, and their IPC events can
  // still arrive during the awaits below (device stop, renderer handshake) —
  // a late native:track-ended would otherwise advance the queue and restart
  // playback on the engine we're discarding. (The web engine is exempt: it may
  // survive as the zone-unreachable fallback, and it fires no events paused.)
  if (prev === nativeEngine || prev === zoneEngine) {
    prev.peekNext = prev.onTrackEnd = prev.onTrackStarted = prev.onError = prev.onTimeUpdate = null;
  }
  // Fully release the departing engine's output device — pausing is not
  // enough: a native stream (especially WASAPI-exclusive) keeps the endpoint
  // locked, leaving the other engine silent until the app restarts.
  if (prev === nativeEngine && nativeEngine) {
    try { await window.auralis.native.stop(); } catch { /* already down */ }
    if (gen !== switchGen) return;
    nativeEngine.currentTrack = null;
    nativeEngine.paused = true;
  } else if (prev === zoneEngine && zoneEngine) {
    try { zoneEngine.destroy(); } catch { /* renderer already gone */ }
    zoneEngine = null;
  } else {
    webEngine.pause();
  }
  if (mode === 'zone') {
    const zone = state.settings.zone || {};
    let info = null;
    try {
      info = await window.auralis.upnp.zoneSelect(zone.location);
    } catch { /* unreachable renderer */ }
    if (gen !== switchGen) return;
    // playback may have been (re)started on the departing engine while the
    // renderer handshake was in flight — silence it again before handing over
    if (prev === webEngine && webEngine.currentTrack && !webEngine.paused) webEngine.pause();
    if (!info) {
      toast(`Renderer “${zone.name || 'network zone'}” is unreachable — using standard output`, true);
      mode = 'standard';
    } else {
      zoneEngine = new ZoneEngineProxy(info);
      engine = zoneEngine;
    }
  }
  if (mode === 'native') {
    if (!nativeEngine) nativeEngine = new NativeEngineProxy();
    engine = nativeEngine;
  } else if (mode === 'standard') {
    engine = webEngine;
  }
  // detach the departing engine so a late event from it can't drive the queue
  if (prev !== engine) {
    prev.peekNext = prev.onTrackEnd = prev.onTrackStarted = prev.onError = prev.onTimeUpdate = null;
  }
  attachEngineCallbacks(engine);
  spectrum.engine = engine;
  spectrum.buffer = new Uint8Array(engine.analyser.frequencyBinCount);
  vu.engine = engine;
  // carry DSP state over from the departing engine
  engine.setVolume(prev.volume);
  // EQ/ReplayGain must come from persisted settings, not `prev`: a departing
  // zone engine's DSP setters are no-ops and its eqGains/eqEnabled/replayGain
  // fields never leave their constructor defaults, so sourcing from `prev`
  // silently flattens EQ and disables ReplayGain on the way back from a zone.
  engine.applyEqGains(state.settings.eqGains ? [...state.settings.eqGains] : [...prev.eqGains]);
  engine.setEqEnabled(state.settings.eqEnabled != null ? state.settings.eqEnabled : prev.eqEnabled);
  engine.setReplayGainMode(state.settings.replayGain || prev.replayGainMode);
  if ('gapless' in prev && 'gapless' in engine) engine.gapless = prev.gapless;
  engine.setSpeakerCorrection?.(correctionConfig());
  if (playingTrack) {
    try {
      const startAt = pos > 1 ? pos : 0;
      // If the transport was paused, load the track paused on the new engine
      // rather than starting it — switching output must not begin playback.
      const ok = wasPaused
        ? await engine.load(playingTrack, startAt)
        : await engine.play(playingTrack, startAt);
      if (gen !== switchGen) return;
      if (ok && !wasPaused) {
        // the same listen continuing on another output: not a new play
        onTrackStarted(playingTrack, { resumed: true });
      } else {
        // paused (or failed): reflect a paused transport. The seek bar/time
        // already show this same track at this same position from before the
        // switch, so there's nothing else to refresh and no play-count/scrobble
        // side effects to trigger.
        updatePlayButton(false);
      }
    } catch (err) {
      updatePlayButton(false);
      toast('Engine switch: playback could not resume — press play to retry', true);
    }
  }
}

// ── Utilities ────────────────────────────────────────────────────────────

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtLongTime(sec) {
  if (sec < 60) return `${Math.round(sec)} sec`;
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h ? `${h} hr ${m} min` : `${m} min`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function qualityLabel(t) {
  if (!t) return '';
  if (t.dsd) {
    const rate = t.sampleRate ? `DSD${Math.round(t.sampleRate / 44100)}` : 'DSD';
    return rate;
  }
  const codec = (t.codec || '').split(' ')[0].toUpperCase().replace('MPEG', 'MP3');
  if (t.lossless && t.sampleRate) {
    const bits = t.bitsPerSample ? `${t.bitsPerSample}-bit ` : '';
    return `${codec} · ${bits}${(t.sampleRate / 1000).toFixed(1).replace('.0', '')} kHz`;
  }
  return t.bitrate ? `${codec} · ${t.bitrate} kbps` : codec;
}

function qualityBadgeClass(t) {
  if (t.dsd) return 'dsd';
  if (t.lossless && (t.sampleRate > 48000 || (t.bitsPerSample || 16) > 16)) return 'hires';
  if (t.lossless) return 'lossless';
  return '';
}

// EBU R128 dynamics readout — present only after a loudness analysis has run.
// LRA (loudness range) is the honest "dynamics" figure; true peak is headroom.
function dynamicsBadges(t) {
  const out = [];
  if (t.loudnessRange != null) out.push(`<span class="badge" title="EBU R128 loudness range — higher is more dynamic">LRA ${t.loudnessRange.toFixed(1)} LU</span>`);
  if (t.truePeakDb != null) out.push(`<span class="badge" title="True peak level (headroom to 0 dBFS)">TP ${t.truePeakDb > 0 ? '+' : ''}${t.truePeakDb.toFixed(1)} dB</span>`);
  if (t.loudnessLufs != null) out.push(`<span class="badge" title="Integrated loudness">${t.loudnessLufs.toFixed(1)} LUFS</span>`);
  return out;
}

function shortFmt(t) {
  if (t.dsd) return 'DSD';
  const codec = (t.codec || '').split(' ')[0].toUpperCase().replace('MPEG', 'MP3');
  if (t.lossless && t.sampleRate) {
    return `${codec} ${t.bitsPerSample || 16}/${Math.round(t.sampleRate / 1000)}`;
  }
  return codec || '—';
}

function toast(msg, isError = false, action = null) {
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = msg;
  if (action) {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => { action.fn(); el.remove(); });
    el.appendChild(btn);
  }
  $('#toasts').appendChild(el);
  if (!action) {
    setTimeout(() => {
      el.style.transition = 'opacity 0.3s';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 320);
    }, 3400);
  }
  return el;
}

// ── Library derived data ─────────────────────────────────────────────────

function filteredTracks() {
  const q = state.search.trim().toLowerCase();
  if (!q) return state.library.tracks;
  return state.library.tracks.filter((t) =>
    t.title.toLowerCase().includes(q) ||
    t.artist.toLowerCase().includes(q) ||
    t.album.toLowerCase().includes(q) ||
    (t.genre || '').toLowerCase().includes(q));
}

function groupAlbums(tracks) {
  const map = new Map();
  for (const t of tracks) {
    let a = map.get(t.albumKey);
    if (!a) {
      a = { key: t.albumKey, album: t.album, artist: t.albumArtist, year: t.year,
            artUrl: t.artUrl, tracks: [] };
      map.set(t.albumKey, a);
    }
    if (!a.artUrl && t.artUrl) a.artUrl = t.artUrl;
    if (!a.year && t.year) a.year = t.year;
    a.tracks.push(t);
  }
  const albums = [...map.values()];
  for (const a of albums) {
    a.tracks.sort((x, y) => (x.discNo || 1) - (y.discNo || 1) || (x.trackNo || 0) - (y.trackNo || 0));
    a.duration = a.tracks.reduce((s, t) => s + (t.duration || 0), 0);
    a.best = a.tracks.reduce((best, t) =>
      (t.sampleRate || 0) > (best.sampleRate || 0) ? t : best, a.tracks[0]);
  }
  albums.sort((x, y) => x.artist.localeCompare(y.artist) || (x.year || 0) - (y.year || 0));
  return albums;
}

function libraryStats() {
  const tracks = state.library.tracks;
  const lossless = tracks.filter((t) => t.lossless).length;
  const hires = tracks.filter((t) => t.lossless && (t.sampleRate > 48000 || (t.bitsPerSample || 16) > 16)).length;
  const dur = tracks.reduce((s, t) => s + (t.duration || 0), 0);
  const size = tracks.reduce((s, t) => s + (t.fileSize || 0), 0);
  return { total: tracks.length, lossless, hires, dur, size };
}

// ── Rendering ────────────────────────────────────────────────────────────

const content = $('#content');

function render() {
  $$('.nav-item[data-view]').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === state.view && !String(state.view).startsWith('playlist')));
  const views = {
    albums: renderAlbums, album: renderAlbumDetail, artists: renderArtists,
    artist: renderArtistDetail, tracks: renderTracksView, genres: renderGenres,
    genre: renderGenreDetail, playlist: renderPlaylist, settings: renderSettings,
    mostplayed: renderMostPlayed, folders: renderFolders,
  };
  (views[state.view] || renderAlbums)();
  renderSidebarPlaylists();
  renderLibraryStats();
}

function go(view, arg = null) {
  state.view = view;
  state.viewArg = arg;
  render();
  content.scrollTop = 0;
}

function renderLibraryStats() {
  const s = libraryStats();
  $('#library-stats').innerHTML = s.total
    ? `${s.total.toLocaleString()} tracks · ${fmtLongTime(s.dur)}<br>` +
      `${s.lossless.toLocaleString()} lossless · ${s.hires.toLocaleString()} hi-res<br>` +
      `${(s.size / 1e9).toFixed(1)} GB`
    : '';
}

function emptyLibraryMarkup() {
  return `
    <div class="empty-state">
      <div class="glyph">
        <svg viewBox="0 0 24 24" width="38" height="38"><path d="M9 18V5.5L20 3v12.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="6.6" cy="18.2" r="2.6" fill="currentColor"/><circle cx="17.6" cy="15.4" r="2.6" fill="currentColor"/></svg>
      </div>
      <h2>Your library awaits</h2>
      <p>Point Auralis at your music collection. FLAC, WAV, AIFF, DSD, APE, WavPack,
         MP3, AAC, OGG and more — metadata, artwork and quality info are indexed automatically.</p>
      <button class="btn primary" id="add-folder-cta">Add Music Folder</button>
    </div>`;
}

function bindEmptyCta() {
  $('#add-folder-cta')?.addEventListener('click', addFolders);
}

// ── Albums grid ──

function renderAlbums() {
  const albums = groupAlbums(filteredTracks());
  if (!state.library.tracks.length) {
    content.innerHTML = emptyLibraryMarkup();
    bindEmptyCta();
    return;
  }
  content.innerHTML = `
    <div class="view-header">
      <span class="view-title">Albums</span>
      <span class="view-sub">${albums.length} albums</span>
      <span class="spacer"></span>
      <button class="btn" id="rescan-btn">Rescan</button>
      <button class="btn primary" id="add-folder-btn">Add Folder</button>
    </div>
    <div class="album-grid">
      ${albums.map((a, i) => `
        <div class="album-card" data-key="${esc(a.key)}">
          <div class="album-art">
            ${a.artUrl
              ? `<img src="${esc(a.artUrl)}" loading="lazy" alt="" />`
              : `<div class="art-placeholder"><svg viewBox="0 0 24 24" width="42" height="42"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="12" cy="12" r="2.4" fill="currentColor"/></svg></div>`}
            <button class="play-fab" data-play="${esc(a.key)}" title="Play album">
              <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
            </button>
          </div>
          <div class="album-title" title="${esc(a.album)}">${esc(a.album)}</div>
          <div class="album-artist">${esc(a.artist)}${a.year ? ` · ${a.year}` : ''}</div>
          <div class="album-badges">
            ${qualityBadgeClass(a.best) ? `<span class="badge ${qualityBadgeClass(a.best)}">${esc(shortFmt(a.best))}</span>` : ''}
          </div>
        </div>`).join('')}
    </div>`;
  $('#add-folder-btn').addEventListener('click', addFolders);
  $('#rescan-btn').addEventListener('click', rescan);
  content.querySelectorAll('.album-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.play-fab')) return;
      go('album', card.dataset.key);
    });
  });
  content.querySelectorAll('.play-fab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const album = albums.find((a) => a.key === btn.dataset.play);
      if (album) playTracks(album.tracks, 0);
    });
  });
}

// ── Album detail ──

function renderAlbumDetail() {
  const albums = groupAlbums(state.library.tracks);
  const album = albums.find((a) => a.key === state.viewArg);
  if (!album) return go('albums');
  content.innerHTML = `
    <button class="back-link" id="back-btn">
      <svg viewBox="0 0 24 24" width="15" height="15"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      Albums
    </button>
    <div class="album-hero">
      <div class="hero-art">${album.artUrl ? `<img src="${esc(album.artUrl)}" alt=""/>` : ''}</div>
      <div class="hero-meta">
        <div class="hero-kicker">Album${album.year ? ` · ${album.year}` : ''}</div>
        <div class="hero-title">${esc(album.album)}</div>
        <div class="hero-sub"><b><a class="artist-link" id="hero-artist" title="Go to artist">${esc(album.artist)}</a></b> · ${album.tracks.length} tracks · ${fmtLongTime(album.duration)}</div>
        ${albumLoudnessLine(album.tracks)}
        <div class="hero-actions">
          <button class="btn primary" id="hero-play">
            <svg viewBox="0 0 24 24" width="15" height="15"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
            Play
          </button>
          <button class="btn" id="hero-shuffle">Shuffle</button>
          <button class="btn" id="hero-export">Export…</button>
          <button class="btn" id="hero-iphone" data-key="${esc(album.key)}">${iphoneButtonLabel('album', album.key)}</button>
          <button class="btn" id="hero-analyze">Analyze</button>
          ${qualityBadgeClass(album.best) ? `<span class="badge ${qualityBadgeClass(album.best)}">${esc(qualityLabel(album.best))}</span>` : ''}
        </div>
      </div>
    </div>
    ${trackTable(album.tracks, { numbers: true })}`;
  $('#back-btn').addEventListener('click', () => go('albums'));
  $('#hero-artist').addEventListener('click', () => go('artist', album.artist));
  $('#hero-play').addEventListener('click', () => playTracks(album.tracks, 0));
  $('#hero-shuffle').addEventListener('click', () => {
    state.shuffle = true;
    updateTransportUi();
    playTracks(album.tracks, Math.floor(Math.random() * album.tracks.length));
  });
  $('#hero-export').addEventListener('click', () => openExportModal(album.tracks, album.album));
  $('#hero-iphone').addEventListener('click', () => toggleIphoneItem('album', album.key, `${album.album} — ${album.artist}`));
  $('#hero-analyze').addEventListener('click', () => analyzeLoudness(album.tracks, album.album));
  bindTrackTable(album.tracks);
}

// Album-level R128 line for the album hero — shown only once the album's tracks
// carry analysis data. Album loudness is derived from the stored album gain
// (gain = ref − loudness), LRA is averaged across measured tracks.
function albumLoudnessLine(tracks) {
  const rg = tracks.find((t) => t.replayGainAlbum != null);
  if (!rg) return '';
  const albumLufs = -18 - rg.replayGainAlbum; // RG2.0 reference is −18 LUFS
  const lras = tracks.map((t) => t.loudnessRange).filter((v) => v != null);
  const parts = [`R128 ${albumLufs.toFixed(1)} LUFS`];
  if (lras.length) parts.push(`LRA ${(lras.reduce((a, b) => a + b, 0) / lras.length).toFixed(1)} LU avg`);
  if (rg.rgAlbumPeak != null) {
    const dbtp = 20 * Math.log10(rg.rgAlbumPeak);
    parts.push(`Peak ${dbtp > 0 ? '+' : ''}${dbtp.toFixed(1)} dBTP`);
  }
  return `<div class="hero-sub hero-loudness" style="opacity:.75">${parts.join(' · ')}</div>`;
}

// ── Track table (shared) ──

function trackTable(tracks, opts = {}) {
  const currentId = engine.currentTrack?.id;
  return `
    <table class="tracks">
      <thead><tr>
        <th class="t-num">#</th>
        <th ${opts.sortable ? 'data-sort="title"' : ''}>Title${sortArrow('title', opts)}</th>
        <th ${opts.sortable ? 'data-sort="artist"' : ''}>Artist${sortArrow('artist', opts)}</th>
        <th ${opts.sortable ? 'data-sort="album"' : ''}>Album${sortArrow('album', opts)}</th>
        <th class="t-rating" ${opts.sortable ? 'data-sort="rating"' : ''}>Rating${sortArrow('rating', opts)}</th>
        ${opts.extraCol ? `<th class="t-dur">${esc(opts.extraCol.header)}</th>` : ''}
        <th class="t-fmt" ${opts.sortable ? 'data-sort="quality"' : ''}>Quality${sortArrow('quality', opts)}</th>
        <th class="t-dur" ${opts.sortable ? 'data-sort="duration"' : ''}>⏱${sortArrow('duration', opts)}</th>
      </tr></thead>
      <tbody>
        ${tracks.map((t, i) => `
          <tr data-idx="${i}" data-id="${t.id}" class="${t.id === currentId ? 'playing' : ''}">
            <td class="t-num" data-num="${opts.numbers ? (t.trackNo ?? i + 1) : i + 1}">${t.id === currentId
              ? '<span class="eq-bars"><i></i><i></i><i></i></span>'
              : (opts.numbers ? (t.trackNo ?? i + 1) : i + 1)}</td>
            <td class="t-title">${esc(t.title)}</td>
            <td>${esc(t.artist)}</td>
            <td>${esc(t.album)}</td>
            <td class="t-rating">${starMarkup(t.id)}</td>
            ${opts.extraCol ? `<td class="t-dur">${esc(String(opts.extraCol.value(t)))}</td>` : ''}
            <td class="t-fmt"><span class="badge ${qualityBadgeClass(t)}">${esc(shortFmt(t))}</span></td>
            <td class="t-dur">${fmtTime(t.duration)}</td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

function sortArrow(key, opts) {
  if (!opts.sortable || state.sortKey !== key) return '';
  return `<span class="sort-arrow">${state.sortDir > 0 ? '▲' : '▼'}</span>`;
}

// ── Ratings ──

function starMarkup(trackId) {
  const r = state.stats.ratings?.[trackId] || 0;
  let html = `<span class="stars" data-id="${trackId}">`;
  for (let i = 1; i <= 5; i++) {
    html += `<span class="star ${i <= r ? 'on' : ''}" data-v="${i}">★</span>`;
  }
  return html + '</span>';
}

function setRating(trackId, value) {
  if (!state.stats.ratings) state.stats.ratings = {};
  // clicking the current rating clears it
  const next = state.stats.ratings[trackId] === value ? 0 : value;
  if (next === 0) delete state.stats.ratings[trackId];
  else state.stats.ratings[trackId] = next;
  window.auralis.stats.set(state.stats);
  content.querySelectorAll(`.stars[data-id="${trackId}"]`).forEach((el) => {
    el.querySelectorAll('.star').forEach((s) =>
      s.classList.toggle('on', Number(s.dataset.v) <= (state.stats.ratings[trackId] || 0)));
  });
}

function bindStars(root) {
  root.querySelectorAll('.stars .star').forEach((star) =>
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      const wrap = star.closest('.stars');
      setRating(wrap.dataset.id, Number(star.dataset.v));
    }));
}

function bindTrackTable(tracks) {
  content.querySelectorAll('tbody tr').forEach((row) => {
    row.addEventListener('dblclick', (e) => {
      if (e.target.closest('.stars')) return;
      playTracks(tracks, Number(row.dataset.idx));
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openTrackMenu(e, tracks, Number(row.dataset.idx));
    });
  });
  bindStars(content);
  content.querySelectorAll('th[data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) state.sortDir *= -1;
      else { state.sortKey = key; state.sortDir = 1; }
      render();
    });
  });
}

// ── All tracks view ──

function sortTracks(tracks) {
  const key = state.sortKey, dir = state.sortDir;
  const val = (t) => {
    switch (key) {
      case 'title': return t.title.toLowerCase();
      case 'artist': return t.artist.toLowerCase();
      case 'album': return t.album.toLowerCase();
      case 'duration': return t.duration || 0;
      case 'rating': return state.stats.ratings?.[t.id] || 0;
      case 'quality': return (t.sampleRate || 0) * ((t.bitsPerSample || 16));
      default: return t.title.toLowerCase();
    }
  };
  return [...tracks].sort((a, b) => {
    const va = val(a), vb = val(b);
    return (va < vb ? -1 : va > vb ? 1 : 0) * dir;
  });
}

function renderTracksView() {
  if (!state.library.tracks.length) {
    content.innerHTML = emptyLibraryMarkup();
    bindEmptyCta();
    return;
  }
  const tracks = sortTracks(filteredTracks());
  const shown = tracks.slice(0, 2000);
  content.innerHTML = `
    <div class="view-header">
      <span class="view-title">Tracks</span>
      <span class="view-sub">${tracks.length.toLocaleString()} tracks${tracks.length > 2000 ? ' · showing first 2,000 — refine with search' : ''}</span>
      <span class="spacer"></span>
      <button class="btn" id="play-all-btn">Play All</button>
    </div>
    ${trackTable(shown, { sortable: true })}`;
  $('#play-all-btn').addEventListener('click', () => playTracks(tracks, 0));
  bindTrackTable(shown);
}

// ── Most Played ──

const MOST_PLAYED_LIMIT = 25;

function renderMostPlayed() {
  const plays = state.stats.plays || {};
  const ranked = state.library.tracks
    .filter((t) => plays[t.id] > 0)
    .sort((a, b) => (plays[b.id] || 0) - (plays[a.id] || 0) ||
                    (state.stats.lastPlayed?.[b.id] || 0) - (state.stats.lastPlayed?.[a.id] || 0))
    .slice(0, MOST_PLAYED_LIMIT);
  if (!ranked.length) {
    content.innerHTML = `
      <div class="view-header">
        <span class="view-title">Most Played</span>
        <span class="view-sub">your top ${MOST_PLAYED_LIMIT}</span>
      </div>
      <div class="empty-state" style="height:60%">
        <div class="glyph">
          <svg viewBox="0 0 24 24" width="38" height="38"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>
        </div>
        <h2>Nothing here yet</h2>
        <p>Auralis counts a play once you're halfway through a track (or four minutes in).
           Your ${MOST_PLAYED_LIMIT} most-played tracks will gather here automatically.</p>
      </div>`;
    return;
  }
  content.innerHTML = `
    <div class="view-header">
      <span class="view-title">Most Played</span>
      <span class="view-sub">your top ${ranked.length}</span>
      <span class="spacer"></span>
      <button class="btn primary" id="mp-play">Play</button>
    </div>
    ${trackTable(ranked, { extraCol: { header: 'Plays', value: (t) => plays[t.id] || 0 } })}`;
  $('#mp-play').addEventListener('click', () => playTracks(ranked, 0));
  bindTrackTable(ranked);
}

// ── Folders (file tree) ──

const folderExpanded = new Set(); // persisted for the session

function buildFolderTree() {
  const sep = state.library.tracks[0]?.path.includes('\\') ? '\\' : '/';
  const roots = new Map();
  const nodeFor = (dirPath, name, parent) => {
    const map = parent ? parent.dirs : roots;
    if (!map.has(name)) map.set(name, { name, path: dirPath, dirs: new Map(), tracks: [] });
    return map.get(name);
  };
  const libRoots = (state.library.folders || []).slice()
    .sort((a, b) => b.length - a.length);
  for (const t of state.library.tracks) {
    const root = libRoots.find((f) => t.path.startsWith(f));
    const rootName = root ? root.split(sep).filter(Boolean).pop() : sep;
    const rel = root ? t.path.slice(root.length).replace(/^[\\/]/, '') : t.path;
    const parts = rel.split(sep);
    let node = nodeFor(root || sep, rootName || sep, null);
    for (let i = 0; i < parts.length - 1; i++) {
      node = nodeFor(node.path + sep + parts[i], parts[i], node);
    }
    node.tracks.push(t);
  }
  return roots;
}

function renderFolderNode(node, depth) {
  const open = folderExpanded.has(node.path);
  const count = countTracks(node);
  let html = `
    <div class="ft-row ft-dir" data-path="${esc(node.path)}" style="padding-left:${10 + depth * 20}px">
      <span class="ft-arrow">${open ? '▾' : '▸'}</span>
      <svg viewBox="0 0 24 24" width="15" height="15"><path d="M3 6a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>
      <span class="ft-name">${esc(node.name)}</span>
      <span class="ft-count">${count}</span>
    </div>`;
  if (open) {
    for (const child of [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      html += renderFolderNode(child, depth + 1);
    }
    const sorted = [...node.tracks].sort((a, b) => a.path.localeCompare(b.path));
    for (const t of sorted) {
      const isCurrent = t.id === engine.currentTrack?.id;
      html += `
        <div class="ft-row ft-file ${isCurrent ? 'playing' : ''}" data-id="${t.id}" data-dir="${esc(node.path)}"
             style="padding-left:${10 + (depth + 1) * 20 + 14}px">
          <svg viewBox="0 0 24 24" width="13" height="13"><path d="M9 18V5.5L20 3v12.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="6.6" cy="18.2" r="2.4" fill="currentColor"/><circle cx="17.6" cy="15.4" r="2.4" fill="currentColor"/></svg>
          <span class="ft-name">${esc(t.path.split(/[\\/]/).pop())}</span>
          <span class="badge ${qualityBadgeClass(t)}">${esc(shortFmt(t))}</span>
          <span class="ft-dur">${fmtTime(t.duration)}</span>
        </div>`;
    }
  }
  return html;
}

function countTracks(node) {
  let n = node.tracks.length;
  for (const child of node.dirs.values()) n += countTracks(child);
  return n;
}

function renderFolders() {
  if (!state.library.tracks.length) {
    content.innerHTML = emptyLibraryMarkup(); bindEmptyCta(); return;
  }
  const roots = buildFolderTree();
  // roots start expanded on first visit
  if (folderExpanded.size === 0) {
    for (const r of roots.values()) folderExpanded.add(r.path);
  }
  let html = `
    <div class="view-header">
      <span class="view-title">Folders</span>
      <span class="view-sub">your library on disk</span>
    </div>
    <div class="folder-tree">`;
  for (const root of [...roots.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    html += renderFolderNode(root, 0);
  }
  content.innerHTML = html + '</div>';

  content.querySelectorAll('.ft-dir').forEach((row) =>
    row.addEventListener('click', () => {
      const p = row.dataset.path;
      folderExpanded.has(p) ? folderExpanded.delete(p) : folderExpanded.add(p);
      renderFolders();
    }));

  const byId = new Map(state.library.tracks.map((t) => [t.id, t]));
  const tracksInDir = (dirPath) => state.library.tracks
    .filter((t) => t.path.startsWith(dirPath) &&
      !t.path.slice(dirPath.length + 1).match(/[\\/]/))
    .sort((a, b) => a.path.localeCompare(b.path));

  content.querySelectorAll('.ft-file').forEach((row) => {
    row.addEventListener('dblclick', () => {
      const siblings = tracksInDir(row.dataset.dir);
      const idx = siblings.findIndex((t) => t.id === row.dataset.id);
      if (idx >= 0) playTracks(siblings, idx);
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const siblings = tracksInDir(row.dataset.dir);
      const idx = siblings.findIndex((t) => t.id === row.dataset.id);
      if (idx >= 0) openTrackMenu(e, siblings, idx);
    });
  });
}

// ── Artists ──

async function renderArtists() {
  if (!state.library.tracks.length) {
    content.innerHTML = emptyLibraryMarkup(); bindEmptyCta(); return;
  }
  state.artistCache = await window.auralis.artist.cachedMap().catch(() => state.artistCache);
  const map = new Map();
  for (const t of filteredTracks()) {
    const key = t.albumArtist;
    if (!map.has(key)) map.set(key, { name: key, tracks: [], albums: new Set(), art: null });
    const a = map.get(key);
    a.tracks.push(t);
    a.albums.add(t.albumKey);
    if (!a.art && t.artUrl) a.art = t.artUrl;
  }
  const artists = [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  content.innerHTML = `
    <div class="view-header">
      <span class="view-title">Artists</span>
      <span class="view-sub">${artists.length} artists</span>
    </div>
    ${artists.map((a) => {
      const photo = state.artistCache[a.name.toLowerCase()]?.img || a.art;
      return `
      <div class="artist-row" data-name="${esc(a.name)}">
        <div class="artist-avatar">${photo ? `<img src="${esc(photo)}" loading="lazy" alt=""/>` : esc(a.name.charAt(0).toUpperCase())}</div>
        <div class="meta">
          <div class="name">${esc(a.name)}</div>
          <div class="sub">${a.albums.size} album${a.albums.size !== 1 ? 's' : ''} · ${a.tracks.length} tracks</div>
        </div>
      </div>`;
    }).join('')}`;
  content.querySelectorAll('.artist-row').forEach((row) =>
    row.addEventListener('click', () => go('artist', row.dataset.name)));
}

function renderArtistDetail() {
  const name = state.viewArg;
  const tracks = state.library.tracks.filter((t) => t.albumArtist === name);
  if (!tracks.length) return go('artists');
  const albums = groupAlbums(tracks);
  content.innerHTML = `
    <button class="back-link" id="back-btn">
      <svg viewBox="0 0 24 24" width="15" height="15"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      Artists
    </button>
    <div class="artist-hero" id="artist-hero">
      <div class="artist-portrait" id="artist-portrait">${esc(name.charAt(0).toUpperCase())}</div>
      <div class="artist-hero-meta">
        <div class="hero-kicker">Artist</div>
        <div class="hero-title">${esc(name)}</div>
        <div class="hero-sub">${albums.length} album${albums.length !== 1 ? 's' : ''} · ${tracks.length} tracks · ${fmtLongTime(tracks.reduce((s, t) => s + (t.duration || 0), 0))}</div>
        <div class="artist-bio" id="artist-bio"></div>
        <div class="hero-actions" style="margin-top:14px">
          <button class="btn primary" id="artist-play">
            <svg viewBox="0 0 24 24" width="15" height="15"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
            Play All
          </button>
          <button class="btn" id="artist-iphone" data-key="${esc(name)}">${iphoneButtonLabel('artist', name)}</button>
        </div>
      </div>
    </div>
    <div class="album-grid">
      ${albums.map((a) => `
        <div class="album-card" data-key="${esc(a.key)}">
          <div class="album-art">
            ${a.artUrl ? `<img src="${esc(a.artUrl)}" loading="lazy" alt=""/>` : `<div class="art-placeholder"><svg viewBox="0 0 24 24" width="42" height="42"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="12" cy="12" r="2.4" fill="currentColor"/></svg></div>`}
            <button class="play-fab" data-play="${esc(a.key)}"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg></button>
          </div>
          <div class="album-title">${esc(a.album)}</div>
          <div class="album-artist">${a.year || ''}</div>
        </div>`).join('')}
    </div>`;
  $('#back-btn').addEventListener('click', () => go('artists'));
  $('#artist-play').addEventListener('click', () => playTracks(tracks, 0));
  $('#artist-iphone').addEventListener('click', () => toggleIphoneItem('artist', name, name));
  content.querySelectorAll('.album-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.play-fab')) return;
      go('album', card.dataset.key);
    });
  });
  content.querySelectorAll('.play-fab').forEach((btn) =>
    btn.addEventListener('click', () => {
      const album = albums.find((a) => a.key === btn.dataset.play);
      if (album) playTracks(album.tracks, 0);
    }));

  loadArtistProfile(name);
}

// Fetch photo + biography (Deezer / Wikipedia) and hydrate the artist hero.
async function loadArtistProfile(name) {
  if (state.settings.onlineArtistInfo === false) return;
  const bioEl = $('#artist-bio');
  if (bioEl) bioEl.innerHTML = '<span class="bio-loading">Looking up artist…</span>';
  let info = null;
  try {
    info = await window.auralis.artist.info(name);
  } catch { /* offline */ }
  // View may have changed while we were fetching
  if (state.view !== 'artist' || state.viewArg !== name) return;
  const portrait = $('#artist-portrait');
  const bio = $('#artist-bio');
  if (!portrait || !bio) return;
  if (info?.img) {
    portrait.innerHTML = `<img src="${esc(info.img)}" alt=""/>`;
    portrait.classList.add('has-photo');
  }
  if (info?.bio) {
    const full = info.bio;
    const short = full.length > 340 ? full.slice(0, 340).replace(/\s+\S*$/, '') + '…' : full;
    bio.innerHTML = `
      <p id="bio-text">${esc(short)}</p>
      ${full.length > short.length ? '<button class="bio-more" id="bio-more">Read more</button>' : ''}
      ${info.url ? `<span class="bio-source">Wikipedia</span>` : ''}`;
    let expanded = false;
    $('#bio-more')?.addEventListener('click', () => {
      expanded = !expanded;
      $('#bio-text').textContent = expanded ? full : short;
      $('#bio-more').textContent = expanded ? 'Show less' : 'Read more';
    });
  } else {
    bio.innerHTML = '';
  }
}

// ── Genres ──

function renderGenres() {
  if (!state.library.tracks.length) {
    content.innerHTML = emptyLibraryMarkup(); bindEmptyCta(); return;
  }
  const map = new Map();
  for (const t of filteredTracks()) {
    const g = t.genre || 'Unknown';
    map.set(g, (map.get(g) || 0) + 1);
  }
  const genres = [...map.entries()].sort((a, b) => b[1] - a[1]);
  content.innerHTML = `
    <div class="view-header">
      <span class="view-title">Genres</span>
      <span class="view-sub">${genres.length} genres</span>
    </div>
    <div class="pill-grid">
      ${genres.map(([g, n]) => `
        <button class="pill-item" data-genre="${esc(g)}">${esc(g)}<span class="cnt">${n}</span></button>`).join('')}
    </div>`;
  content.querySelectorAll('.pill-item').forEach((p) =>
    p.addEventListener('click', () => go('genre', p.dataset.genre)));
}

function renderGenreDetail() {
  const genre = state.viewArg;
  const tracks = state.library.tracks.filter((t) => (t.genre || 'Unknown') === genre);
  if (!tracks.length) return go('genres');
  content.innerHTML = `
    <button class="back-link" id="back-btn">
      <svg viewBox="0 0 24 24" width="15" height="15"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      Genres
    </button>
    <div class="view-header">
      <span class="view-title">${esc(genre)}</span>
      <span class="view-sub">${tracks.length} tracks</span>
      <span class="spacer"></span>
      <button class="btn primary" id="genre-play">Play All</button>
    </div>
    ${trackTable(tracks.slice(0, 2000))}`;
  $('#back-btn').addEventListener('click', () => go('genres'));
  $('#genre-play').addEventListener('click', () => playTracks(tracks, 0));
  bindTrackTable(tracks.slice(0, 2000));
}

// ── Playlists ──

function renderSidebarPlaylists() {
  $('#playlist-nav').innerHTML = state.playlists.map((p) => `
    <button class="nav-item ${state.view === 'playlist' && state.viewArg === p.id ? 'active' : ''}" data-pl="${esc(p.id)}">
      ${p.smart
        ? '<svg viewBox="0 0 24 24"><path d="M13 3L5 13.5h5L10 21l8-10.5h-5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>'
        : '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 11h10M4 16h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M17 13v7M17 20l3.5-2.2L17 15.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'}
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.name)}</span>
      <span class="pl-count">${p.smart ? evaluateSmartPlaylist(p).length : p.trackIds.length}</span>
    </button>`).join('');
  $('#playlist-nav').querySelectorAll('[data-pl]').forEach((b) =>
    b.addEventListener('click', () => go('playlist', b.dataset.pl)));
}

function playlistTracks(p) {
  if (p.smart) return evaluateSmartPlaylist(p);
  const byId = new Map(state.library.tracks.map((t) => [t.id, t]));
  return p.trackIds.map((id) => byId.get(id)).filter(Boolean);
}

// ── Smart playlists ──

const SMART_FIELDS = {
  title:    { label: 'Title', type: 'text', get: (t) => t.title },
  artist:   { label: 'Artist', type: 'text', get: (t) => t.artist },
  album:    { label: 'Album', type: 'text', get: (t) => t.album },
  genre:    { label: 'Genre', type: 'text', get: (t) => t.genre || '' },
  year:     { label: 'Year', type: 'number', get: (t) => t.year || 0 },
  rating:   { label: 'Rating', type: 'number', get: (t) => state.stats.ratings?.[t.id] || 0 },
  plays:    { label: 'Play count', type: 'number', get: (t) => state.stats.plays?.[t.id] || 0 },
  lastPlayedDays: { label: 'Days since played', type: 'number',
    get: (t) => state.stats.lastPlayed?.[t.id] ? (Date.now() - state.stats.lastPlayed[t.id]) / 86400000 : Infinity },
  addedDays: { label: 'Days since added', type: 'number',
    get: (t) => t.added ? (Date.now() - t.added) / 86400000 : Infinity },
  sampleRate: { label: 'Sample rate (kHz)', type: 'number', get: (t) => (t.sampleRate || 0) / 1000 },
  duration: { label: 'Length (seconds)', type: 'number', get: (t) => t.duration || 0 },
  lossless: { label: 'Lossless', type: 'bool', get: (t) => !!(t.lossless || t.dsd) },
};

const SMART_OPS = {
  text:   [['contains', 'contains'], ['ncontains', "doesn't contain"], ['is', 'is'], ['isnot', 'is not']],
  number: [['gte', '≥'], ['lte', '≤'], ['is', '=']],
  bool:   [['is', 'is']],
};

function smartConditionMatch(track, cond) {
  const field = SMART_FIELDS[cond.field];
  if (!field) return true;
  const v = field.get(track);
  if (field.type === 'text') {
    const a = String(v).toLowerCase();
    const b = String(cond.value ?? '').toLowerCase();
    switch (cond.op) {
      case 'contains': return a.includes(b);
      case 'ncontains': return !a.includes(b);
      case 'is': return a === b;
      case 'isnot': return a !== b;
      default: return true;
    }
  }
  if (field.type === 'bool') {
    return v === (cond.value === true || cond.value === 'true');
  }
  const n = Number(cond.value) || 0;
  switch (cond.op) {
    case 'gte': return v >= n;
    case 'lte': return v <= n;
    case 'is': return v === n;
    default: return true;
  }
}

function evaluateSmartPlaylist(p) {
  const rules = p.rules || {};
  const conds = (rules.conditions || []).filter((c) => c.field);
  let tracks = state.library.tracks.filter((t) =>
    conds.length === 0 ||
    (rules.match === 'any' ? conds.some((c) => smartConditionMatch(t, c))
                           : conds.every((c) => smartConditionMatch(t, c))));
  const sort = rules.sort || { key: 'artist', dir: 1 };
  const field = SMART_FIELDS[sort.key];
  if (field) {
    tracks = [...tracks].sort((a, b) => {
      const va = field.get(a), vb = field.get(b);
      return (va < vb ? -1 : va > vb ? 1 : 0) * (sort.dir || 1);
    });
  }
  if (rules.limit > 0) tracks = tracks.slice(0, rules.limit);
  return tracks;
}

function openSmartPlaylistBuilder(existing = null) {
  const root = $('#modal-root');
  const rules = existing?.rules
    ? JSON.parse(JSON.stringify(existing.rules))
    : { match: 'all', conditions: [{ field: 'genre', op: 'contains', value: '' }], sort: { key: 'artist', dir: 1 }, limit: 0 };

  let nameDraft = existing?.name || '';
  const draw = () => {
    root.innerHTML = `
      <div class="modal" style="width:560px">
        <h3>${existing ? 'Edit Smart Playlist' : 'New Smart Playlist'}</h3>
        <input type="text" id="sp-name" placeholder="Playlist name…" value="${esc(nameDraft)}" />
        <div class="sp-rules">
          <div class="sp-match">Match
            <select class="styled" id="sp-match" style="width:90px">
              <option value="all" ${rules.match === 'all' ? 'selected' : ''}>all</option>
              <option value="any" ${rules.match === 'any' ? 'selected' : ''}>any</option>
            </select>
            of the following:
          </div>
          <div id="sp-conds">
            ${rules.conditions.map((c, i) => {
              const type = SMART_FIELDS[c.field]?.type || 'text';
              return `
              <div class="sp-cond" data-i="${i}">
                <select class="styled sp-field">
                  ${Object.entries(SMART_FIELDS).map(([k, f]) => `<option value="${k}" ${c.field === k ? 'selected' : ''}>${f.label}</option>`).join('')}
                </select>
                <select class="styled sp-op">
                  ${SMART_OPS[type].map(([v, l]) => `<option value="${v}" ${c.op === v ? 'selected' : ''}>${l}</option>`).join('')}
                </select>
                ${type === 'bool'
                  ? `<select class="styled sp-val"><option value="true" ${String(c.value) !== 'false' ? 'selected' : ''}>yes</option><option value="false" ${String(c.value) === 'false' ? 'selected' : ''}>no</option></select>`
                  : `<input type="${type === 'number' ? 'number' : 'text'}" class="lf-input sp-val" value="${esc(String(c.value ?? ''))}" />`}
                <button class="corr-band-rm sp-rm" title="Remove">✕</button>
              </div>`;
            }).join('')}
          </div>
          <button class="btn" id="sp-add" style="margin-top:4px">+ condition</button>
          <div class="sp-match" style="margin-top:14px">
            Sort by
            <select class="styled" id="sp-sort" style="width:170px">
              ${Object.entries(SMART_FIELDS).map(([k, f]) => `<option value="${k}" ${rules.sort?.key === k ? 'selected' : ''}>${f.label}</option>`).join('')}
            </select>
            <select class="styled" id="sp-dir" style="width:120px">
              <option value="1" ${(rules.sort?.dir || 1) === 1 ? 'selected' : ''}>ascending</option>
              <option value="-1" ${rules.sort?.dir === -1 ? 'selected' : ''}>descending</option>
            </select>
            · limit <input type="number" class="lf-input" id="sp-limit" style="width:80px" min="0" value="${rules.limit || 0}" /> (0 = none)
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn" id="sp-cancel">Cancel</button>
          <button class="btn primary" id="sp-save">${existing ? 'Save' : 'Create'}</button>
        </div>
      </div>`;
    root.classList.remove('hidden');

    $('#sp-name').addEventListener('input', (e) => { nameDraft = e.target.value; });

    const syncConds = () => {
      root.querySelectorAll('.sp-cond').forEach((row) => {
        const i = Number(row.dataset.i);
        rules.conditions[i] = {
          field: row.querySelector('.sp-field').value,
          op: row.querySelector('.sp-op').value,
          value: row.querySelector('.sp-val').value,
        };
      });
    };
    root.querySelectorAll('.sp-field').forEach((sel) =>
      sel.addEventListener('change', () => {
        syncConds();
        const i = Number(sel.closest('.sp-cond').dataset.i);
        rules.conditions[i].op = SMART_OPS[SMART_FIELDS[rules.conditions[i].field].type][0][0];
        rules.conditions[i].value = '';
        draw();
      }));
    root.querySelectorAll('.sp-rm').forEach((btn) =>
      btn.addEventListener('click', () => {
        syncConds();
        rules.conditions.splice(Number(btn.closest('.sp-cond').dataset.i), 1);
        if (!rules.conditions.length) rules.conditions.push({ field: 'genre', op: 'contains', value: '' });
        draw();
      }));
    $('#sp-add').addEventListener('click', () => {
      syncConds();
      rules.conditions.push({ field: 'artist', op: 'contains', value: '' });
      draw();
    });
    $('#sp-cancel').addEventListener('click', () => { root.classList.add('hidden'); root.innerHTML = ''; });
    $('#sp-save').addEventListener('click', async () => {
      const name = $('#sp-name').value.trim();
      if (!name) return toast('Give the playlist a name', true);
      syncConds();
      rules.match = $('#sp-match').value;
      rules.sort = { key: $('#sp-sort').value, dir: Number($('#sp-dir').value) };
      rules.limit = Math.max(0, Number($('#sp-limit').value) || 0);
      if (existing) {
        existing.name = name;
        existing.rules = rules;
      } else {
        state.playlists.push({
          id: 'sp_' + Math.random().toString(36).slice(2, 10),
          name, smart: true, trackIds: [], rules,
        });
      }
      await savePlaylists();
      root.classList.add('hidden');
      root.innerHTML = '';
      render();
      toast(`${existing ? 'Updated' : 'Created'} smart playlist “${name}”`);
    });
  };
  draw();
}

function renderPlaylist() {
  const p = state.playlists.find((x) => x.id === state.viewArg);
  if (!p) return go('albums');
  const tracks = playlistTracks(p);
  content.innerHTML = `
    <div class="view-header">
      <span class="view-title">${p.smart ? '⚡ ' : ''}${esc(p.name)}</span>
      <span class="view-sub">${tracks.length} tracks · ${fmtLongTime(tracks.reduce((s, t) => s + t.duration, 0))}${p.smart ? ' · auto-updating' : ''}</span>
      <span class="spacer"></span>
      <button class="btn primary" id="pl-play">Play</button>
      ${p.smart ? '<button class="btn" id="pl-edit">Edit Rules</button>' : ''}
      ${tracks.length ? '<button class="btn" id="pl-export">Export…</button>' : ''}
      <button class="btn" id="pl-iphone" data-key="${esc(p.id)}">${iphoneButtonLabel('playlist', p.id)}</button>
      <button class="btn danger" id="pl-delete">Delete</button>
    </div>
    ${tracks.length ? trackTable(tracks) : `<p style="color:var(--text-3)">${p.smart ? 'No tracks match these rules yet.' : 'Right-click any track → “Add to Playlist”.'}</p>`}`;
  $('#pl-play').addEventListener('click', () => tracks.length && playTracks(tracks, 0));
  $('#pl-edit')?.addEventListener('click', () => openSmartPlaylistBuilder(p));
  $('#pl-export')?.addEventListener('click', () => openExportModal(tracks, p.name));
  $('#pl-iphone').addEventListener('click', () => toggleIphoneItem('playlist', p.id, p.name));
  $('#pl-delete').addEventListener('click', async () => {
    state.playlists = state.playlists.filter((x) => x.id !== p.id);
    await savePlaylists();
    go('albums');
    toast(`Deleted playlist “${p.name}”`);
  });
  content.querySelectorAll('tbody tr').forEach((row) => {
    row.addEventListener('dblclick', (e) => {
      if (e.target.closest('.stars')) return;
      playTracks(tracks, Number(row.dataset.idx));
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openTrackMenu(e, tracks, Number(row.dataset.idx), p.smart ? null : p);
    });
  });
  bindStars(content);
}

async function savePlaylists() {
  await window.auralis.playlists.set({ playlists: state.playlists });
  renderSidebarPlaylists();
  pushUpnpSnapshot();
}

// The media server serves playlists (smart ones included) from a snapshot
// the renderer evaluates — main never duplicates the rules engine.
let upnpSnapshotTimer = null;
function pushUpnpSnapshot() {
  clearTimeout(upnpSnapshotTimer);
  upnpSnapshotTimer = setTimeout(() => {
    const snapshot = state.playlists.map((p) => ({
      id: p.id, name: p.name,
      trackIds: playlistTracks(p).map((t) => t.id),
    }));
    window.auralis.upnp.playlistsSnapshot(snapshot).catch(() => {});
  }, 500);
  pushIphoneSyncList();
}

function promptModal(title, placeholder, onSubmit) {
  const root = $('#modal-root');
  root.innerHTML = `
    <div class="modal">
      <h3>${esc(title)}</h3>
      <input type="text" id="modal-input" placeholder="${esc(placeholder)}" />
      <div class="modal-actions">
        <button class="btn" id="modal-cancel">Cancel</button>
        <button class="btn primary" id="modal-ok">Create</button>
      </div>
    </div>`;
  root.classList.remove('hidden');
  const input = $('#modal-input');
  input.focus();
  const close = () => { root.classList.add('hidden'); root.innerHTML = ''; };
  $('#modal-cancel').addEventListener('click', close);
  $('#modal-ok').addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
    if (e.key === 'Escape') close();
  });
  function submit() {
    const v = input.value.trim();
    if (v) onSubmit(v);
    close();
  }
}

$('#new-smart-btn').addEventListener('click', () => openSmartPlaylistBuilder());

$('#new-playlist-btn').addEventListener('click', () => {
  promptModal('New Playlist', 'Playlist name…', async (name) => {
    state.playlists.push({ id: 'pl_' + Math.random().toString(36).slice(2, 10), name, trackIds: [] });
    await savePlaylists();
    toast(`Created playlist “${name}”`);
  });
});

// ── Settings & DSP ──

async function renderSettings() {
  const devices = await engine.listOutputDevices();
  const s = state.settings;
  content.innerHTML = `
    <div class="view-header"><span class="view-title">Settings &amp; DSP</span></div>
    <div class="settings-grid">

      <div class="settings-card">
        <h3>Music Folders</h3>
        <div class="desc">Folders Auralis scans for audio files. Rescanning re-reads changed files only.</div>
        <div id="folder-list">
          ${state.library.folders.map((f) => `
            <div class="folder-row"><span>${esc(f)}</span><button class="rm" data-folder="${esc(f)}">Remove</button></div>`).join('')
            || '<div class="desc">No folders yet.</div>'}
        </div>
        <div style="display:flex;gap:10px;margin-top:12px">
          <button class="btn primary" id="settings-add-folder">Add Folder</button>
          <button class="btn" id="settings-rescan">Rescan Library</button>
          <button class="btn" id="settings-export-library" ${state.library.tracks.length ? '' : 'disabled'}>Export Library…</button>
        </div>
      </div>

      <div class="settings-card">
        <h3>ReplayGain &amp; Loudness</h3>
        <div class="desc">Measures each track's loudness (EBU R128) and derives ReplayGain so albums play at a consistent level, and surfaces dynamics — loudness range and true peak — across the app. Reference level is −18 LUFS (ReplayGain 2.0). Results are stored in Auralis's library; your files are never modified.</div>
        <div style="display:flex;gap:10px;margin-top:12px">
          <button class="btn" id="settings-analyze-library" ${state.library.tracks.length ? '' : 'disabled'}>Analyze Library…</button>
          <button class="btn" id="settings-reanalyze-library" ${state.library.tracks.length ? '' : 'disabled'}>Re-analyze All</button>
        </div>
      </div>

      <div class="settings-card" id="iphone-sync-card">${iphoneSyncCardHtml()}</div>

      <div class="settings-card">
        <h3>Audio Output</h3>
        <div class="desc">Route playback to a specific DAC or interface. Auralis resamples nothing in software — the Web Audio pipeline runs at the device's shared-mode rate.</div>
        <select class="styled" id="output-device">
          <option value="default">System Default</option>
          ${devices.map((d) => `<option value="${esc(d.deviceId)}" ${s.outputDevice === d.deviceId ? 'selected' : ''}>${esc(d.label || 'Audio Device')}</option>`).join('')}
        </select>
        <div class="setting-row" style="margin-top:8px">
          <div><div class="lbl">Gapless playback</div>
            <div class="hint">Pre-buffers the next track and hands off without silence — essential for live and concept albums.</div></div>
          <button class="toggle ${engine.gapless ? 'on' : ''}" id="toggle-gapless"></button>
        </div>
        <div class="setting-row">
          <div><div class="lbl">Resume playback on launch</div>
            <div class="hint">Reopens your queue and the track you left off on, paused at the same spot. Auralis never starts playing on its own at launch.</div></div>
          <button class="toggle ${s.resumeSession !== false ? 'on' : ''}" id="toggle-resume"></button>
        </div>
        <div class="setting-row">
          <div><div class="lbl">Online artist info</div>
            <div class="hint">Fetches artist photos (Deezer) and biographies (Wikipedia) for artist pages. Results are cached locally.</div></div>
          <button class="toggle ${state.settings.onlineArtistInfo !== false ? 'on' : ''}" id="toggle-artistinfo"></button>
        </div>
        <div class="setting-row">
          <div><div class="lbl">ReplayGain</div>
            <div class="hint">Volume-matches tracks using ReplayGain from your files' tags or from Auralis's loudness analysis.</div></div>
          <select class="styled" style="width:160px" id="rg-mode">
            <option value="off" ${engine.replayGainMode === 'off' ? 'selected' : ''}>Off</option>
            <option value="track" ${engine.replayGainMode === 'track' ? 'selected' : ''}>Track gain</option>
            <option value="album" ${engine.replayGainMode === 'album' ? 'selected' : ''}>Album gain</option>
          </select>
        </div>
      </div>

      <div class="settings-card">
        <h3>Now Playing</h3>
        <div class="setting-row" style="padding-top:0">
          <div><div class="lbl">Display lyrics</div>
            <div class="hint">Shows lyrics beside the artwork on the Now Playing screen — from .lrc/.txt files next to your audio, embedded tags, or LRCLIB lookup (cached). Time-synced lyrics follow the music; click a line to jump there.</div></div>
          <button class="toggle ${state.settings.showLyrics !== false ? 'on' : ''}" id="toggle-lyrics"></button>
        </div>
        <div class="setting-row">
          <div><div class="lbl">Autoplay</div>
            <div class="hint">When the queue runs out — the last track of an album, for instance — keep playing instead of stopping.</div></div>
          <button class="toggle ${state.settings.autoplay?.enabled ? 'on' : ''}" id="toggle-autoplay"></button>
        </div>
        <div class="setting-row ${state.settings.autoplay?.enabled ? '' : 'hidden'}" id="autoplay-mode-row">
          <div><div class="lbl">Continue with</div></div>
          <select class="styled" style="width:200px" id="autoplay-mode">
            <option value="random" ${(state.settings.autoplay?.mode || 'random') === 'random' ? 'selected' : ''}>Library random</option>
            <option value="sameArtist" ${state.settings.autoplay?.mode === 'sameArtist' ? 'selected' : ''}>Same artist</option>
          </select>
        </div>
      </div>

      <div class="settings-card">
        <h3>Last.fm Scrobbling
          <button class="toggle ${state.settings.lastfm?.enabled ? 'on' : ''}" id="toggle-lastfm" style="margin-left:auto"></button>
        </h3>
        <div class="desc">
          Scrobbles follow the standard rule: half the track or four minutes. Auralis uses your own
          (free) Last.fm API account — create one at last.fm/api/account/create, then paste the key
          and shared secret here and connect. Failed scrobbles queue offline and submit later.
        </div>
        <div id="lastfm-status" style="margin-bottom:12px;font-size:12.5px;color:${state.lastfm.connected ? 'var(--lossless)' : 'var(--text-3)'}">
          ${state.lastfm.connected
            ? `Connected as ${esc(state.lastfm.username || 'Last.fm user')}`
            : 'Not connected'}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
          <input type="text" class="lf-input" id="lf-key" placeholder="API key" spellcheck="false"
                 value="${esc(state.lastfm.apiKey || '')}" />
          <input type="password" class="lf-input" id="lf-secret" spellcheck="false" autocomplete="off"
                 placeholder="${state.lastfm.hasSecret ? 'Shared secret (saved, encrypted)' : 'Shared secret'}" />
        </div>
        <div style="display:flex;gap:10px">
          <button class="btn primary" id="lf-connect">${state.lastfm.connected ? 'Reconnect' : 'Connect to Last.fm'}</button>
          ${state.lastfm.connected ? '<button class="btn danger" id="lf-disconnect">Disconnect</button>' : ''}
        </div>
      </div>

      <div class="settings-card">
        <h3>Parametric Equalizer
          <button class="toggle ${engine.eqEnabled ? 'on' : ''}" id="toggle-eq" style="margin-left:auto"></button>
        </h3>
        <div class="desc">10-band EQ with shelving ends and auto pre-amp headroom compensation. Applied in the 32-bit float DSP domain.</div>
        <div class="eq-panel">
          <div class="eq-top">
            <select class="styled" style="width:200px" id="eq-preset">
              ${Object.keys(EQ_PRESETS).map((p) => `<option>${p}</option>`).join('')}
              <option>Custom</option>
            </select>
            <button class="btn" id="eq-reset">Reset</button>
          </div>
          <div class="eq-bands">
            ${EQ_FREQUENCIES.map((f, i) => `
              <div class="eq-band">
                <span class="db" id="eq-db-${i}">${engine.eqGains[i] > 0 ? '+' : ''}${engine.eqGains[i]}</span>
                <input type="range" min="-12" max="12" step="0.5" value="${engine.eqGains[i]}" data-band="${i}" />
                <span class="freq">${f >= 1000 ? (f / 1000) + 'k' : f}</span>
              </div>`).join('')}
          </div>
        </div>
      </div>

      <div class="settings-card">
        <h3>Output Engine</h3>
        <div class="desc">
          <b>Standard</b> plays through the Chromium/Web Audio pipeline (32-bit float DSP).
          <b>Native Direct Output</b> decodes with the bundled FFmpeg and streams straight to a
          host audio API — <b>ASIO</b> (direct DAC communication, bypasses the Windows mixer),
          <b>WASAPI</b>, or <b>DirectSound</b> — with a 64-bit float DSP chain, or a
          <b>bit-perfect</b> path that bypasses all DSP and software volume entirely.
        </div>
        <div class="setting-row" style="padding-top:0">
          <div><div class="lbl">Engine</div></div>
          <select class="styled" style="width:280px" id="out-engine">
            <option value="standard" ${engineMode() === 'standard' ? 'selected' : ''}>Standard (Web Audio)</option>
            <option value="native" ${engineMode() === 'native' ? 'selected' : ''}>Native Direct Output</option>
            <option value="zone" ${engineMode() === 'zone' ? 'selected' : ''}>Network Renderer (UPnP / OpenHome)</option>
          </select>
        </div>
        <div id="zone-rows" class="${engineMode() === 'zone' ? '' : 'hidden'}">
          <div class="setting-row">
            <div><div class="lbl">Renderer</div>
              <div class="hint">Streamers on your network (WiiM, Linn, Lumin, Cambridge, Volumio…). Audio is served from the Auralis media server, untouched.</div></div>
            <div style="display:flex;gap:8px;align-items:center">
              <select class="styled" style="width:280px" id="zone-device">
                ${state.settings.zone?.location
                  ? `<option value="${esc(state.settings.zone.location)}" selected>${esc(state.settings.zone.name || 'Saved renderer')}</option>`
                  : '<option value="">Searching…</option>'}
              </select>
              <button class="btn" id="zone-refresh">Refresh</button>
            </div>
          </div>
          <div class="hint keep" id="zone-status" style="padding-top:8px"></div>
        </div>
        <div id="native-rows" class="${engineMode() === 'native' ? '' : 'hidden'}">
          <div class="setting-row">
            <div><div class="lbl">Host API</div><div class="hint">ASIO appears when a device driver provides it.</div></div>
            <select class="styled" style="width:280px" id="native-api"><option value="default">System default</option></select>
          </div>
          <div class="setting-row">
            <div><div class="lbl">Device</div></div>
            <select class="styled" style="width:280px" id="native-device"><option value="-1">Default output</option></select>
          </div>
          <div class="setting-row">
            <div><div class="lbl">Bit-perfect mode</div>
              <div class="hint">Source samples go to the driver untouched: no EQ, no ReplayGain, no correction, no software volume. Use your DAC's volume control.</div></div>
            <button class="toggle ${state.settings.nativeOutput?.bitPerfect ? 'on' : ''}" id="toggle-bitperfect"></button>
          </div>
          <div class="setting-row" id="wex-row">
            <div><div class="lbl">WASAPI Exclusive mode</div>
              <div class="hint">Direct exclusive-mode access to the DAC — bypasses the Windows mixer and session volume entirely. Integer output only; falls back to the shared path if the device refuses the format.</div></div>
            <button class="toggle ${state.settings.nativeOutput?.wasapiExclusive ? 'on' : ''}" id="toggle-wex"></button>
          </div>
          <div class="setting-row">
            <div><div class="lbl">Output format</div>
              <div class="hint">Sample format handed to the driver on the DSP path. Integer formats engage the dither stage below.</div></div>
            <select class="styled" style="width:200px" id="native-format">
              ${[['f32', '32-bit float'], ['s32', '32-bit integer'], ['s24', '24-bit integer'], ['s16', '16-bit integer']]
                .map(([v, l]) => `<option value="${v}" ${(state.settings.nativeOutput?.outputFormat || 'f32') === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
          <div class="setting-row">
            <div><div class="lbl">DSD playback</div>
              <div class="hint">DoP wraps the untouched 1-bit DSD stream in PCM frames for DoP-aware DACs (DSF files; needs a 176.4 kHz-capable integer path). PCM conversion plays everywhere.</div></div>
            <select class="styled" style="width:200px" id="native-dsd">
              <option value="pcm" ${(state.settings.nativeOutput?.dsdMode || 'pcm') === 'pcm' ? 'selected' : ''}>Convert to PCM 176.4 kHz</option>
              <option value="dop" ${state.settings.nativeOutput?.dsdMode === 'dop' ? 'selected' : ''}>Native DSD over PCM (DoP)</option>
            </select>
          </div>
          <div class="setting-row">
            <div><div class="lbl">Buffer size</div><div class="hint">Frames per buffer. Smaller = lower latency, larger = safer.</div></div>
            <select class="styled" style="width:160px" id="native-buffer">
              ${[128, 256, 512, 1024, 2048].map((b) => `<option value="${b}" ${(state.settings.nativeOutput?.bufferSize || 512) === b ? 'selected' : ''}>${b}</option>`).join('')}
            </select>
          </div>
          <div class="hint keep" id="native-status" style="padding-top:8px"></div>
        </div>
      </div>

      <div class="settings-card">
        <h3>Resampling &amp; Dither</h3>
        <div class="desc">
          Sample-rate conversion runs through the <b>SoX resampler</b> (soxr) inside the native
          engine's decode pipeline — the same engine JRiver and HQPlayer users know. Dither is
          applied once, at the final quantization to integer output: TPDF at ±1 LSB, optionally
          with 2nd-order noise shaping that pushes quantization noise above the audible band.
        </div>
        <div class="setting-row" style="padding-top:0">
          <div><div class="lbl">Sample-rate conversion</div></div>
          <select class="styled" style="width:200px" id="rs-mode">
            <option value="off" ${(state.settings.resample?.mode || 'off') === 'off' ? 'selected' : ''}>Off — source rate</option>
            <option value="rate" ${state.settings.resample?.mode === 'rate' ? 'selected' : ''}>Fixed output rate</option>
          </select>
        </div>
        <div class="setting-row ${(state.settings.resample?.mode || 'off') === 'off' ? 'hidden' : ''}" id="rs-rate-row">
          <div><div class="lbl">Output rate</div></div>
          <select class="styled" style="width:200px" id="rs-rate">
            ${[44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]
              .map((r) => `<option value="${r}" ${(state.settings.resample?.rate || 96000) === r ? 'selected' : ''}>${(r / 1000).toFixed(1).replace('.0', '')} kHz</option>`).join('')}
          </select>
        </div>
        <div class="setting-row">
          <div><div class="lbl">SoX precision</div><div class="hint">28-bit is transparent; 33-bit is bit-exact overkill for the paranoid.</div></div>
          <select class="styled" style="width:200px" id="rs-precision">
            ${[[20, 'Quick (20-bit)'], [28, 'High quality (28-bit)'], [33, 'Very high (33-bit)']]
              .map(([v, l]) => `<option value="${v}" ${(state.settings.resample?.precision || 28) === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
        <div class="setting-row">
          <div><div class="lbl">Dither</div><div class="hint">Active when the output format is integer. Noise shaping keeps the audible band ~20 dB cleaner.</div></div>
          <select class="styled" style="width:240px" id="rs-dither">
            <option value="off" ${(state.settings.dither || 'off') === 'off' ? 'selected' : ''}>Off (truncate)</option>
            <option value="tpdf" ${state.settings.dither === 'tpdf' ? 'selected' : ''}>TPDF dither</option>
            <option value="ns" ${state.settings.dither === 'ns' ? 'selected' : ''}>TPDF + noise shaping</option>
          </select>
        </div>
      </div>

      <div class="settings-card">
        <h3>Speaker Correction
          <button class="toggle ${state.settings.speakerCorrection?.enabled ? 'on' : ''}" id="toggle-correction" style="margin-left:auto"></button>
        </h3>
        <div class="desc">
          JRiver-style room correction: per-channel level trim, distance delay, polarity, and a
          parametric EQ bank per speaker — plus full <b>FIR convolution</b> from a measured
          impulse response (REW, Acourate, Audiolense exports). Applied in the active engine's
          DSP chain (64-bit float + ffmpeg <code>afir</code> on the native path).
          Disabled automatically in bit-perfect mode.
        </div>
        <div class="setting-row" style="padding-top:0">
          <div><div class="lbl">Impulse response (convolution)</div>
            <div class="hint keep" id="ir-name">${state.settings.speakerCorrection?.irName
              ? esc(state.settings.speakerCorrection.irName)
              : 'No impulse response loaded.'}</div></div>
          <div style="display:flex;gap:8px">
            <button class="btn" id="ir-load">Load IR…</button>
            ${state.settings.speakerCorrection?.irPath ? '<button class="btn danger" id="ir-clear">Clear</button>' : ''}
          </div>
        </div>
        <div id="correction-editor"></div>
      </div>

      <div class="settings-card">
        <h3>Media Server (DLNA / OpenHome)
          <button class="toggle" id="toggle-upnp" style="margin-left:auto"></button>
        </h3>
        <div class="desc keep" id="upnp-status" style="margin-bottom:14px">Checking…</div>
        <div class="setting-row" style="padding-top:0">
          <div><div class="lbl">Server name</div></div>
          <input type="text" class="lf-input" style="width:280px" id="upnp-name" spellcheck="false" />
        </div>
        <div class="setting-row">
          <div><div class="lbl">Port</div></div>
          <input type="number" class="lf-input" style="width:120px" id="upnp-port" min="1024" max="65535" />
        </div>
      </div>

      <div class="settings-card">
        <h3>About &amp; Updates</h3>
        <div class="desc keep" id="about-version">
          Auralis — a lossless-first library and player for people who hear the difference.
        </div>
        <div class="setting-row">
          <div><div class="lbl">Automatic updates</div>
            <div class="hint">Checks GitHub Releases on startup, downloads in the background, and offers a one-click restart. Declined updates install on next quit.</div></div>
          <button class="toggle ${state.settings.autoUpdate !== false ? 'on' : ''}" id="toggle-autoupdate"></button>
        </div>
        <div style="display:flex;gap:10px;align-items:center;margin-top:12px">
          <button class="btn" id="update-check">Check for updates</button>
          <span id="update-status" style="font-size:12px;color:var(--text-3)"></span>
        </div>
        <div class="desc" style="margin-top:16px;margin-bottom:0">
          Decoding is handled by the Chromium media engine: FLAC, WAV, AIFF, MP3, AAC and OGG/Opus
          play natively. DSD (.dsf/.dff), APE, WavPack and ALAC files are indexed and catalogued
          with full quality metadata; native decode for these formats is on the roadmap.
        </div>
      </div>
    </div>`;

  window.auralis.updates.version().then((v) => {
    const el = $('#about-version');
    if (el) el.innerHTML = `Auralis <b>${esc(v)}</b> — a lossless-first library and player for people who hear the difference.`;
  });

  $('#toggle-autoupdate').addEventListener('click', (e) => {
    const on = state.settings.autoUpdate === false;
    state.settings.autoUpdate = on;
    e.target.classList.toggle('on', on);
    saveSettings();
  });

  $('#update-check').addEventListener('click', async () => {
    const status = $('#update-status');
    status.textContent = 'Checking…';
    const res = await window.auralis.updates.check();
    if (!res.supported) {
      status.textContent = res.reason === 'mac'
        ? 'On a Mac, download new versions from the GitHub releases page.'
        : 'Updates apply to the installed app (not dev mode).';
    }
    else if (res.error) status.textContent = 'Check failed: ' + res.error;
    else if (res.available) status.textContent = `Version ${res.version} found — downloading in the background…`;
    else status.textContent = 'You’re up to date.';
  });

  // ── Output engine ──

  const no = () => state.settings.nativeOutput || (state.settings.nativeOutput = {
    enabled: false, api: 'default', deviceId: -1, bitPerfect: false, bufferSize: 512,
  });

  async function populateNativeSelectors() {
    const available = await window.auralis.native.available();
    const statusEl = $('#native-status');
    if (!available) {
      statusEl.textContent = 'Native backend not available on this install.';
      return;
    }
    const apis = await window.auralis.native.apis();
    // a saved API that no longer exists on this machine snaps back to default
    if (no().api !== 'default' && !apis.some((a) => String(a.id) === String(no().api))) {
      no().api = 'default';
      no().deviceId = -1;
      saveSettings();
    }
    const apiSel = $('#native-api');
    apiSel.innerHTML = '<option value="default">System default</option>' +
      apis.map((a) => `<option value="${a.id}" ${String(no().api) === String(a.id) ? 'selected' : ''}>${esc(a.label)}</option>`).join('');
    await populateNativeDevices();
    statusEl.textContent = apis.length
      ? `Available APIs: ${apis.map((a) => a.label).join(' · ')}`
      : 'No output devices found for any host API.';
  }

  async function populateNativeDevices() {
    const apiId = no().api === 'default' ? undefined : Number(no().api);
    const devices = await window.auralis.native.devices(apiId);
    $('#native-device').innerHTML = '<option value="-1">Default output</option>' +
      devices.map((d) => `<option value="${d.id}" ${no().deviceId === d.id ? 'selected' : ''}>${esc(d.name)}${d.isDefault ? ' (default)' : ''}</option>`).join('');
  }

  async function pushNativeOutputConfig() {
    await window.auralis.native.config(nativeConfigPayload());
  }

  if (state.settings.nativeOutput?.enabled) populateNativeSelectors();

  // ── network renderer zone ──

  const zn = () => state.settings.zone || (state.settings.zone = {
    enabled: false, location: null, name: '', openhome: false,
  });

  async function populateZoneDevices() {
    const status = $('#zone-status');
    const sel = $('#zone-device');
    if (!sel) return;
    if (status) status.textContent = 'Searching the network for renderers…';
    $('#zone-refresh')?.setAttribute('disabled', '');
    let found = [];
    try { found = await window.auralis.upnp.discoverRenderers(); } catch { /* offline */ }
    $('#zone-refresh')?.removeAttribute('disabled');
    const saved = zn();
    if (saved.location && !found.some((r) => r.id === saved.location)) {
      found = [{ id: saved.location, name: saved.name || 'Saved renderer',
                 model: '', openhome: !!saved.openhome, offline: true }, ...found];
    }
    if (!found.length) {
      sel.innerHTML = '<option value="">No renderers found</option>';
      if (status) status.textContent =
        'Nothing answered the search. Make sure the streamer is on the same network, then hit Refresh.';
      return;
    }
    sel.innerHTML = found.map((r) =>
      `<option value="${esc(r.id)}" ${saved.location === r.id ? 'selected' : ''}>` +
      `${esc(r.name)}${r.model ? ` — ${esc(r.model)}` : ''}` +
      `${r.openhome ? ' (OpenHome)' : ''}${r.offline ? ' — not responding' : ''}</option>`).join('');
    sel.dataset.names = JSON.stringify(Object.fromEntries(found.map((r) => [r.id, { name: r.name, openhome: r.openhome }])));
    if (status) status.textContent = `${found.filter((r) => !r.offline).length} renderer(s) on the network.`;
    if (!saved.location) {
      const first = found.find((r) => !r.offline);
      if (first) {
        saved.location = first.id; saved.name = first.name; saved.openhome = first.openhome;
        sel.value = first.id;
        saveSettings();
      }
    }
  }

  if (engineMode() === 'zone') populateZoneDevices();

  $('#zone-refresh')?.addEventListener('click', populateZoneDevices);

  $('#zone-device')?.addEventListener('change', async (e) => {
    const loc = e.target.value;
    if (!loc) return;
    const meta = JSON.parse(e.target.dataset.names || '{}')[loc] || {};
    const z = zn();
    z.location = loc;
    z.name = meta.name || e.target.selectedOptions[0]?.textContent || 'Renderer';
    z.openhome = !!meta.openhome;
    saveSettings();
    if (z.enabled) {
      await switchEngine('zone');
      if (engine === zoneEngine) toast(`Output zone: ${z.name}`);
    }
  });

  // hide the exclusive toggle when the addon isn't present on this install
  window.auralis.native.capabilities().then((caps) => {
    if (!caps.wasapiExclusive) {
      const row = $('#wex-row');
      if (row) {
        row.querySelector('.hint').textContent =
          'Not available on this install (Windows only; requires the exclusive-mode addon).';
        row.querySelector('.toggle').classList.add('disabled');
      }
    }
  }).catch(() => {});

  $('#out-engine').addEventListener('change', async (e) => {
    const mode = e.target.value; // standard | native | zone
    if (mode === 'native' && !(await window.auralis.native.available())) {
      toast('Native output backend is not available on this install', true);
      e.target.value = 'standard';
      return;
    }
    no().enabled = mode === 'native';
    zn().enabled = mode === 'zone';
    saveSettings();
    $('#native-rows').classList.toggle('hidden', mode !== 'native');
    $('#zone-rows').classList.toggle('hidden', mode !== 'zone');
    if (mode === 'native') {
      await populateNativeSelectors();
      await pushNativeOutputConfig();
    }
    if (mode === 'zone') {
      await populateZoneDevices();
      if (!zn().location) {
        toast('No renderer selected yet — pick one below when it appears', true);
        return; // stay on webEngine until a device is chosen
      }
    }
    await switchEngine(mode);
    if (mode === 'zone' && engine !== zoneEngine) {
      // select fell back to standard; reflect that
      e.target.value = 'standard';
      zn().enabled = false;
      saveSettings();
      return;
    }
    toast(mode === 'native' ? 'Native direct output engaged'
      : mode === 'zone' ? `Output zone: ${zn().name || 'network renderer'}`
      : 'Standard engine engaged');
  });

  $('#native-api').addEventListener('change', async (e) => {
    no().api = e.target.value;
    no().deviceId = -1;
    saveSettings();
    await populateNativeDevices();
    await pushNativeOutputConfig();
  });

  $('#native-device').addEventListener('change', async (e) => {
    no().deviceId = Number(e.target.value);
    saveSettings();
    await pushNativeOutputConfig();
  });

  $('#toggle-bitperfect').addEventListener('click', async (e) => {
    no().bitPerfect = !no().bitPerfect;
    e.target.classList.toggle('on', no().bitPerfect);
    saveSettings();
    await pushNativeOutputConfig();
    toast(no().bitPerfect
      ? 'Bit-perfect: DSP and software volume bypassed'
      : 'Bit-perfect off — DSP chain active');
  });

  $('#native-buffer').addEventListener('change', async (e) => {
    no().bufferSize = Number(e.target.value);
    saveSettings();
    await pushNativeOutputConfig();
  });

  $('#toggle-wex').addEventListener('click', async (e) => {
    if (e.target.classList.contains('disabled')) return;
    no().wasapiExclusive = !no().wasapiExclusive;
    e.target.classList.toggle('on', no().wasapiExclusive);
    saveSettings();
    await pushNativeOutputConfig();
    toast(no().wasapiExclusive
      ? 'WASAPI Exclusive engaged — device is now Auralis-only'
      : 'WASAPI Exclusive off — shared output path');
  });

  $('#native-format').addEventListener('change', async (e) => {
    no().outputFormat = e.target.value;
    saveSettings();
    await pushNativeOutputConfig();
  });

  $('#native-dsd').addEventListener('change', async (e) => {
    no().dsdMode = e.target.value;
    saveSettings();
    await pushNativeOutputConfig();
  });

  // ── Resampling & dither ──

  const rs = () => state.settings.resample || (state.settings.resample = { mode: 'off', rate: 96000, precision: 28 });

  $('#rs-mode').addEventListener('change', async (e) => {
    rs().mode = e.target.value;
    $('#rs-rate-row').classList.toggle('hidden', rs().mode === 'off');
    saveSettings();
    await pushNativeOutputConfig();
  });
  $('#rs-rate').addEventListener('change', async (e) => {
    rs().rate = Number(e.target.value);
    saveSettings();
    await pushNativeOutputConfig();
  });
  $('#rs-precision').addEventListener('change', async (e) => {
    rs().precision = Number(e.target.value);
    saveSettings();
    await pushNativeOutputConfig();
  });
  $('#rs-dither').addEventListener('change', async (e) => {
    state.settings.dither = e.target.value;
    saveSettings();
    await pushNativeOutputConfig();
  });

  // ── Impulse response ──

  $('#ir-load').addEventListener('click', async () => {
    const ir = await window.auralis.dsp.chooseIr();
    if (!ir) return;
    const sc = correctionSettings();
    sc.irPath = ir.path;
    sc.irUrl = ir.url;
    sc.irName = ir.name;
    if (!sc.enabled) { sc.enabled = true; $('#toggle-correction')?.classList.add('on'); }
    saveSettings();
    applyCorrection();
    await pushNativeOutputConfig();
    toast(`Impulse response loaded: ${ir.name}`);
    render();
  });

  $('#ir-clear')?.addEventListener('click', async () => {
    const sc = correctionSettings();
    sc.irPath = null; sc.irUrl = null; sc.irName = null;
    saveSettings();
    applyCorrection();
    await pushNativeOutputConfig();
    render();
  });

  // ── Media server ──

  const upnpStatusText = (s) => s.running
    ? (s.zoneOnly
      ? 'Off — streaming only to the selected network zone, hidden from other devices.'
      : `Running at ${s.address} — streamers can browse the library now.`)
    : (s.error ? `Failed to start: ${s.error}` : 'Stopped.');

  window.auralis.upnp.serverStatus().then((s) => {
    $('#toggle-upnp').classList.toggle('on', !!s.enabled);
    $('#upnp-name').value = s.name || 'Auralis';
    $('#upnp-port').value = s.port || 47700;
    $('#upnp-status').textContent = upnpStatusText(s);
  }).catch(() => { $('#upnp-status').textContent = 'Unavailable.'; });

  $('#toggle-upnp').addEventListener('click', async (e) => {
    const on = !e.target.classList.contains('on');
    e.target.classList.toggle('on', on);
    $('#upnp-status').textContent = on ? 'Starting…' : 'Stopping…';
    pushUpnpSnapshot();
    const s = await window.auralis.upnp.serverConfig({
      enabled: on,
      name: $('#upnp-name').value.trim() || 'Auralis',
      port: Number($('#upnp-port').value) || 47700,
    });
    $('#upnp-status').textContent = upnpStatusText(s);
    if (on && !s.ok) e.target.classList.remove('on');
  });

  const upnpSettingChanged = async () => {
    const enabled = $('#toggle-upnp').classList.contains('on');
    const s = await window.auralis.upnp.serverConfig({
      enabled,
      name: $('#upnp-name').value.trim() || 'Auralis',
      port: Number($('#upnp-port').value) || 47700,
    });
    $('#upnp-status').textContent = upnpStatusText(s);
  };
  $('#upnp-name').addEventListener('change', upnpSettingChanged);
  $('#upnp-port').addEventListener('change', upnpSettingChanged);

  // ── Speaker correction ──

  $('#toggle-correction').addEventListener('click', (e) => {
    const sc = correctionSettings();
    sc.enabled = !sc.enabled;
    e.target.classList.toggle('on', sc.enabled);
    saveSettings();
    applyCorrection();
    renderCorrectionEditor();
  });

  renderCorrectionEditor();

  $('#settings-add-folder').addEventListener('click', addFolders);
  $('#settings-rescan').addEventListener('click', rescan);
  $('#settings-export-library')?.addEventListener('click', () => openExportModal(state.library.tracks, 'Library'));

  $('#settings-analyze-library')?.addEventListener('click', () => analyzeLoudness(state.library.tracks, 'Library'));
  $('#settings-reanalyze-library')?.addEventListener('click', () => analyzeLoudness(state.library.tracks, 'Library', { force: true }));
  content.querySelectorAll('.rm[data-folder]').forEach((b) =>
    b.addEventListener('click', async () => {
      const folders = state.library.folders.filter((f) => f !== b.dataset.folder);
      await runScan(folders);
    }));

  $('#output-device').addEventListener('change', async (e) => {
    try {
      await engine.setOutputDevice(e.target.value);
      state.settings.outputDevice = e.target.value;
      saveSettings();
      toast('Output device switched');
    } catch {
      toast('Could not switch output device', true);
    }
  });

  $('#toggle-lyrics').addEventListener('click', (e) => {
    const on = state.settings.showLyrics === false;
    state.settings.showLyrics = on;
    e.target.classList.toggle('on', on);
    saveSettings();
    if (engine.currentTrack && !$('#now-playing').classList.contains('hidden')) {
      refreshLyrics(on ? engine.currentTrack : null);
    }
  });

  const ap = () => state.settings.autoplay || (state.settings.autoplay = { enabled: false, mode: 'random' });

  $('#toggle-autoplay').addEventListener('click', (e) => {
    ap().enabled = !ap().enabled;
    e.target.classList.toggle('on', ap().enabled);
    $('#autoplay-mode-row').classList.toggle('hidden', !ap().enabled);
    saveSettings();
  });
  $('#autoplay-mode').addEventListener('change', (e) => {
    ap().mode = e.target.value;
    saveSettings();
  });

  $('#toggle-lastfm').addEventListener('click', (e) => {
    state.settings.lastfm = state.settings.lastfm || {};
    state.settings.lastfm.enabled = !state.settings.lastfm.enabled;
    e.target.classList.toggle('on', state.settings.lastfm.enabled);
    saveSettings();
  });

  let lfAwaitingAuth = false;
  $('#lf-connect').addEventListener('click', async () => {
    const apiKey = $('#lf-key').value.trim();
    const apiSecret = $('#lf-secret').value.trim();
    // a blank secret field means "keep the saved one" (main never sends it back)
    const keepSecret = !apiSecret && state.lastfm.hasSecret && apiKey === state.lastfm.apiKey;
    if (!apiKey || (!apiSecret && !keepSecret)) return toast('Enter your Last.fm API key and shared secret first', true);
    try {
      if (!lfAwaitingAuth) {
        await window.auralis.lastfm.startAuth({ apiKey, apiSecret });
        state.lastfm = await window.auralis.lastfm.status();
        $('#lf-secret').value = '';
        lfAwaitingAuth = true;
        $('#lf-connect').textContent = 'I’ve authorized — finish connecting';
        $('#lastfm-status').textContent = 'Authorize Auralis in the browser window, then click the button again.';
        toast('Approve Auralis in your browser, then finish connecting');
      } else {
        const session = await window.auralis.lastfm.completeAuth();
        lfAwaitingAuth = false;
        state.lastfm = await window.auralis.lastfm.status();
        state.settings.lastfm = { ...(state.settings.lastfm || {}), enabled: true };
        saveSettings();
        toast(`Connected to Last.fm as ${session.username}`);
        render();
      }
    } catch (err) {
      lfAwaitingAuth = false;
      $('#lf-connect').textContent = 'Connect to Last.fm';
      toast('Last.fm: ' + err.message, true);
    }
  });

  $('#lf-disconnect')?.addEventListener('click', async () => {
    await window.auralis.lastfm.disconnect();
    state.lastfm = await window.auralis.lastfm.status();
    state.settings.lastfm = { ...(state.settings.lastfm || {}), enabled: false };
    saveSettings();
    render();
    toast('Disconnected from Last.fm');
  });

  $('#toggle-artistinfo').addEventListener('click', (e) => {
    const on = state.settings.onlineArtistInfo === false;
    state.settings.onlineArtistInfo = on;
    e.target.classList.toggle('on', on);
    saveSettings();
  });

  $('#toggle-gapless').addEventListener('click', (e) => {
    engine.gapless = !engine.gapless;
    e.target.classList.toggle('on', engine.gapless);
    state.settings.gapless = engine.gapless;
    saveSettings();
  });

  $('#toggle-resume').addEventListener('click', (e) => {
    state.settings.resumeSession = !(state.settings.resumeSession !== false);
    e.target.classList.toggle('on', state.settings.resumeSession);
    saveSettings();
    if (state.settings.resumeSession) saveSession(true); // capture the current queue now
    else window.auralis.session.set(null).catch(() => {});
  });

  $('#rg-mode').addEventListener('change', (e) => {
    engine.setReplayGainMode(e.target.value);
    state.settings.replayGain = e.target.value;
    saveSettings();
  });

  $('#toggle-eq').addEventListener('click', (e) => {
    engine.setEqEnabled(!engine.eqEnabled);
    e.target.classList.toggle('on', engine.eqEnabled);
    state.settings.eqEnabled = engine.eqEnabled;
    saveSettings();
    updateEqButton();
  });

  const applyPresetToUi = () => {
    content.querySelectorAll('.eq-band input').forEach((slider) => {
      const i = Number(slider.dataset.band);
      slider.value = engine.eqGains[i];
      $(`#eq-db-${i}`).textContent = (engine.eqGains[i] > 0 ? '+' : '') + engine.eqGains[i];
    });
  };

  $('#eq-preset').value = state.settings.eqPreset || 'Flat';
  $('#eq-preset').addEventListener('change', (e) => {
    const preset = EQ_PRESETS[e.target.value];
    if (preset) {
      engine.applyEqGains([...preset]);
      applyPresetToUi();
      state.settings.eqPreset = e.target.value;
      state.settings.eqGains = [...engine.eqGains];
      saveSettings();
    }
  });

  $('#eq-reset').addEventListener('click', () => {
    engine.applyEqGains([...EQ_PRESETS.Flat]);
    applyPresetToUi();
    $('#eq-preset').value = 'Flat';
    state.settings.eqPreset = 'Flat';
    state.settings.eqGains = [...engine.eqGains];
    saveSettings();
  });

  content.querySelectorAll('.eq-band input').forEach((slider) => {
    slider.addEventListener('input', () => {
      const i = Number(slider.dataset.band);
      const db = Number(slider.value);
      engine.setEqGain(i, db);
      engine.setEqEnabled(engine.eqEnabled); // refresh headroom
      $(`#eq-db-${i}`).textContent = (db > 0 ? '+' : '') + db;
      $('#eq-preset').value = 'Custom';
      state.settings.eqPreset = 'Custom';
      state.settings.eqGains = [...engine.eqGains];
      saveSettingsDebounced();
    });
  });
  bindIphoneSyncCard();
}

// ── iPhone sync ─────────────────────────────────────────────────────────
// The list lives in main (iphone-sync.json); the renderer resolves it to an
// ordered track snapshot because it owns playlist (incl. smart) evaluation.

let iphoneStatus = null;
let iphoneListItems = [];
let iphonePairModal = null; // set while the pairing modal is open

function fmtBytes(n) {
  if (!n) return '0 MB';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
  return Math.max(1, Math.round(n / 1e6)) + ' MB';
}

function agoText(ms) {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

function isOnIphone(type, key) {
  return iphoneListItems.some((i) => i.type === type && i.key === key);
}

function resolveIphoneList(items) {
  const trackIds = [];
  const seen = new Set();
  const playlists = [];
  const add = (t) => { if (t && !seen.has(t.id)) { seen.add(t.id); trackIds.push(t.id); } };
  for (const it of items) {
    if (it.type === 'album') {
      groupAlbums(state.library.tracks.filter((t) => t.albumKey === it.key)).forEach((a) => a.tracks.forEach(add));
    } else if (it.type === 'artist') {
      groupAlbums(state.library.tracks.filter((t) => t.albumArtist === it.key)).forEach((a) => a.tracks.forEach(add));
    } else if (it.type === 'playlist') {
      const p = state.playlists.find((x) => x.id === it.key);
      if (!p) continue;
      const ts = playlistTracks(p);
      ts.forEach(add);
      playlists.push({ id: p.id, name: p.name, trackIds: ts.map((t) => t.id) });
    } else if (it.type === 'track') {
      add(state.library.tracks.find((t) => t.id === it.key));
    }
  }
  return { items, trackIds, playlists };
}

let iphonePushTimer = null;
function pushIphoneSyncList() {
  if (!iphoneStatus) return;
  clearTimeout(iphonePushTimer);
  iphonePushTimer = setTimeout(async () => {
    try { iphoneStatus = await window.auralis.iphoneSync.setList(resolveIphoneList(iphoneListItems)); } catch { /* main gone */ }
    iphonePushTimer = null;
    refreshIphoneSyncUi();
  }, 300);
}

async function toggleIphoneItem(type, key, label) {
  const on = !isOnIphone(type, key);
  iphoneListItems = on
    ? [...iphoneListItems, { type, key, label }]
    : iphoneListItems.filter((i) => !(i.type === type && i.key === key));
  if (!iphoneStatus) iphoneStatus = await window.auralis.iphoneSync.status().catch(() => null);
  pushIphoneSyncList();
  const unpaired = !(iphoneStatus?.devices || []).length;
  toast(on ? `“${label}” will sync to your iPhone${unpaired ? ' — pair one in Settings' : ''}`
    : `Removed “${label}” from iPhone sync`);
  refreshIphoneSyncUi();
}

function iphoneButtonLabel(type, key) {
  return isOnIphone(type, key) ? '✓ On iPhone' : 'Sync to iPhone';
}

// Keeps the visible bits in step with status pushes from main.
function refreshIphoneSyncUi() {
  const card = $('#iphone-sync-card');
  if (card) { card.innerHTML = iphoneSyncCardHtml(); bindIphoneSyncCard(); }
  for (const [id, type] of [['hero-iphone', 'album'], ['artist-iphone', 'artist'], ['pl-iphone', 'playlist']]) {
    const b = document.getElementById(id);
    if (b) b.textContent = iphoneButtonLabel(type, b.dataset.key);
  }
  if (iphonePairModal) updatePairModal();
}

function iphoneSyncCardHtml() {
  const st = iphoneStatus;
  if (!st) return '<h3>iPhone Sync</h3><div class="desc">Loading…</div>';
  const typeLabel = { album: 'Album', artist: 'Artist', playlist: 'Playlist', track: 'Track' };
  const list = st.list || { items: [], trackCount: 0 };
  const prep = st.prepare || {};
  const serving = st.running
    ? `Ready on ${(st.addresses || [])[0] || 'this PC'}:${st.port}`
    : (st.enabled ? 'Not running' : 'Off');
  return `
    <h3>iPhone Sync
      <button class="toggle ${st.enabled ? 'on' : ''}" id="toggle-iphone-sync" style="margin-left:auto"></button>
    </h3>
    <div class="desc">Copies the albums, artists and playlists you choose to the Auralis iPhone app over your home Wi-Fi. Open the app on the same network and it downloads what's new and removes what you've taken off the list.</div>
    <div class="hint keep" id="iphone-sync-serving" style="margin:6px 0 10px">${esc(serving)}${st.error ? ` — <span class="iphone-error">${esc(st.error)}</span>` : ''}</div>
    <div class="lbl" style="margin-bottom:6px">Paired iPhones</div>
    <div id="iphone-device-list">
      ${(st.devices || []).map((d) => `
        <div class="folder-row">
          <span>${esc(d.name)}<span class="hint keep" style="display:block">Last seen ${esc(agoText(d.lastSeen))}${d.report ? ` · ${d.report.haveCount}/${d.report.totalCount} tracks${d.report.bytes ? ` · ${fmtBytes(d.report.bytes)}` : ''}${d.report.failed ? ` · ${d.report.failed} failed` : ''}` : ''}</span></span>
          <button class="rm" data-revoke="${esc(d.id)}">Unpair</button>
        </div>`).join('') || '<div class="desc keep">No iPhone paired yet.</div>'}
    </div>
    <div style="display:flex;gap:10px;margin:10px 0 4px">
      <button class="btn primary" id="iphone-pair">Pair iPhone…</button>
    </div>
    <div class="setting-row">
      <div><div class="lbl">Format</div>
        <div class="hint">iPhones can't play APE, WavPack, DSD, Ogg or Opus — those are always converted. Converted files are cached so re-syncing is instant.</div></div>
      <select class="styled" style="width:240px" id="iphone-format">
        ${Object.entries(st.formats || {}).map(([k, l]) => `<option value="${esc(k)}" ${st.format === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}
      </select>
    </div>
    <div class="setting-row">
      <div><div class="lbl">Downsample hi-res to 16-bit/44.1 kHz</div>
        <div class="hint">Saves space on the phone. CD-quality and lossy files are untouched.</div></div>
      <button class="toggle ${st.downsample ? 'on' : ''}" id="iphone-downsample"></button>
    </div>
    <div class="lbl" style="margin:10px 0 6px">On the iPhone list
      <span class="hint keep" style="font-weight:400">· ${list.trackCount} tracks · about ${fmtBytes(list.approxBytes)}${list.transcodeCount ? ` · ${list.transcodeCount} converted` : ''}${list.missing ? ` · ${list.missing} no longer in library` : ''}</span>
    </div>
    ${prep.active || prep.queued ? `<div class="hint keep" style="margin-bottom:6px">Preparing conversions… ${prep.done}/${prep.total}</div>` : ''}
    <div id="iphone-list">
      ${(list.items || []).map((i, n) => `
        <div class="folder-row"><span>${esc(typeLabel[i.type] || i.type)} · ${esc(i.label || i.key)}</span><button class="rm" data-unlist="${n}">Remove</button></div>`).join('')
        || '<div class="desc keep">Nothing yet — use “Sync to iPhone” on an album, artist or playlist, or right-click a track.</div>'}
    </div>`;
}

function bindIphoneSyncCard() {
  $('#toggle-iphone-sync')?.addEventListener('click', async (e) => {
    const on = !e.target.classList.contains('on');
    e.target.classList.toggle('on', on);
    iphoneStatus = await window.auralis.iphoneSync.setConfig({ enabled: on });
    if (on) pushIphoneSyncList();
    refreshIphoneSyncUi();
  });
  $('#iphone-pair')?.addEventListener('click', () => openIphonePairModal());
  $('#iphone-format')?.addEventListener('change', async (e) => {
    iphoneStatus = await window.auralis.iphoneSync.setConfig({ format: e.target.value });
    refreshIphoneSyncUi();
  });
  $('#iphone-downsample')?.addEventListener('click', async (e) => {
    iphoneStatus = await window.auralis.iphoneSync.setConfig({ downsample: !e.target.classList.contains('on') });
    refreshIphoneSyncUi();
  });
  document.querySelectorAll('#iphone-device-list [data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    iphoneStatus = await window.auralis.iphoneSync.revokeDevice(b.dataset.revoke);
    toast('iPhone unpaired — it can no longer sync until paired again');
    refreshIphoneSyncUi();
  }));
  document.querySelectorAll('#iphone-list [data-unlist]').forEach((b) => b.addEventListener('click', () => {
    const it = iphoneListItems[Number(b.dataset.unlist)];
    if (it) toggleIphoneItem(it.type, it.key, it.label);
  }));
}

async function openIphonePairModal() {
  const root = $('#modal-root');
  const pr = await window.auralis.iphoneSync.startPairing();
  if (!pr || pr.error) { toast(`Couldn't start pairing: ${pr?.error || 'unknown error'}`, true); return; }
  iphoneStatus = await window.auralis.iphoneSync.status().catch(() => iphoneStatus);
  const code = pr.code.replace(/(.{4})(.{4})/, '$1-$2');
  root.innerHTML = `
    <div class="modal iphone-pair-modal">
      <h3>Pair an iPhone</h3>
      <div class="desc">Open Auralis on your iPhone, tap <b>Pair with computer</b>, and scan this code. Your iPhone must be on the same Wi-Fi network.</div>
      <div class="iphone-qr">${pr.qrSvg}</div>
      <div class="iphone-pair-manual">
        <div class="hint">Or enter it by hand</div>
        <div><span class="hint">Address</span> <code>${esc((pr.addresses || [])[0] || '?')}:${esc(String(pr.port))}</code></div>
        <div><span class="hint">Code</span> <code class="iphone-code">${esc(code)}</code></div>
      </div>
      <div class="hint" id="iphone-pair-state">Waiting for your iPhone…</div>
      <div class="modal-actions">
        <button class="btn" id="iphone-pair-close">Cancel</button>
      </div>
    </div>`;
  root.classList.remove('hidden');
  const m = { deviceIds: new Set((iphoneStatus?.devices || []).map((d) => d.id)), expiresAt: pr.expiresAt, done: false };
  m.close = (cancel) => {
    if (cancel) window.auralis.iphoneSync.cancelPairing().catch(() => {});
    clearInterval(m.timer);
    if (iphonePairModal === m) iphonePairModal = null;
    root.classList.add('hidden');
    root.innerHTML = '';
  };
  iphonePairModal = m;
  $('#iphone-pair-close').addEventListener('click', () => m.close(!m.done));
  m.timer = setInterval(updatePairModal, 1000);
  updatePairModal();
}

function updatePairModal() {
  const m = iphonePairModal;
  const el = $('#iphone-pair-state');
  if (!m || !el || m.done) return;
  const fresh = (iphoneStatus?.devices || []).find((d) => !m.deviceIds.has(d.id));
  if (fresh) {
    m.done = true;
    el.textContent = `✓ Paired with ${fresh.name}`;
    el.classList.add('iphone-paired');
    $('#iphone-pair-close').textContent = 'Done';
    setTimeout(() => m.close(false), 1800);
    return;
  }
  const left = Math.max(0, Math.round((m.expiresAt - Date.now()) / 1000));
  if (left === 0 || (iphoneStatus && !iphoneStatus.pairing)) {
    el.textContent = 'This code is no longer valid. Close and start pairing again.';
    return;
  }
  el.textContent = `Waiting for your iPhone… (code valid for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')})`;
}

window.auralis.iphoneSync.onStatus((s) => {
  iphoneStatus = s;
  // a local edit still on its way to main wins over an older echo
  if (s?.list?.items && !iphonePushTimer) iphoneListItems = s.list.items;
  refreshIphoneSyncUi();
});

// ── Speaker correction config ──

function correctionSettings() {
  if (!state.settings.speakerCorrection) {
    state.settings.speakerCorrection = {
      enabled: false,
      channels: [
        { gain: 0, delayMs: 0, invert: false, peq: [] },
        { gain: 0, delayMs: 0, invert: false, peq: [] },
      ],
    };
  }
  return state.settings.speakerCorrection;
}

function correctionConfig() {
  const sc = correctionSettings();
  return {
    enabled: sc.enabled, channels: sc.channels,
    irPath: sc.irPath || null, irUrl: sc.irUrl || null,
  };
}

function nativeConfigPayload() {
  const no = state.settings.nativeOutput || {};
  return {
    api: no.api ?? 'default',
    deviceId: no.deviceId ?? -1,
    bitPerfect: !!no.bitPerfect,
    bufferSize: no.bufferSize || 512,
    outputFormat: no.outputFormat || 'f32',
    dsdMode: no.dsdMode || 'pcm',
    wasapiExclusive: !!no.wasapiExclusive,
    resample: state.settings.resample || { mode: 'off', rate: 96000, precision: 28 },
    dither: state.settings.dither || 'off',
    correction: correctionConfig(),
  };
}

let correctionApplyTimer = null;
function applyCorrection() {
  clearTimeout(correctionApplyTimer);
  correctionApplyTimer = setTimeout(() => {
    engine.setSpeakerCorrection?.(correctionConfig());
    if (engine !== webEngine) webEngine.setSpeakerCorrection(correctionConfig());
  }, 150);
}

function renderCorrectionEditor() {
  const root = $('#correction-editor');
  if (!root) return;
  const sc = correctionSettings();
  if (!sc.enabled) { root.innerHTML = ''; return; }
  const names = ['Left', 'Right'];
  root.innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
      ${sc.channels.map((ch, i) => `
        <div class="corr-ch" data-ch="${i}">
          <div class="corr-title">${names[i]}
            <button class="corr-invert ${ch.invert ? 'on' : ''}" data-ch="${i}" title="Polarity">Ø</button>
          </div>
          <label class="corr-row">Level <input type="number" class="lf-input corr-in" data-ch="${i}" data-k="gain" min="-24" max="24" step="0.5" value="${ch.gain || 0}" /> dB</label>
          <label class="corr-row">Delay <input type="number" class="lf-input corr-in" data-ch="${i}" data-k="delayMs" min="0" max="100" step="0.01" value="${ch.delayMs || 0}" /> ms</label>
          <div class="corr-peq">
            ${(ch.peq || []).map((b, bi) => `
              <div class="corr-band" data-ch="${i}" data-band="${bi}">
                <input type="number" class="lf-input corr-band-in" data-k="freq" placeholder="Hz" min="10" max="24000" value="${b.freq || ''}" />
                <input type="number" class="lf-input corr-band-in" data-k="gain" placeholder="dB" min="-18" max="18" step="0.5" value="${b.gain || 0}" />
                <input type="number" class="lf-input corr-band-in" data-k="q" placeholder="Q" min="0.1" max="20" step="0.1" value="${b.q || 1}" />
                <button class="corr-band-rm" title="Remove band">✕</button>
              </div>`).join('')}
            <button class="btn corr-add" data-ch="${i}" ${(ch.peq || []).length >= 8 ? 'disabled' : ''}>+ PEQ band</button>
          </div>
        </div>`).join('')}
    </div>`;

  root.querySelectorAll('.corr-invert').forEach((b) =>
    b.addEventListener('click', () => {
      const ch = sc.channels[Number(b.dataset.ch)];
      ch.invert = !ch.invert;
      b.classList.toggle('on', ch.invert);
      saveSettingsDebounced();
      applyCorrection();
    }));

  root.querySelectorAll('.corr-in').forEach((inp) =>
    inp.addEventListener('input', () => {
      sc.channels[Number(inp.dataset.ch)][inp.dataset.k] = Number(inp.value) || 0;
      saveSettingsDebounced();
      applyCorrection();
    }));

  root.querySelectorAll('.corr-band-in').forEach((inp) =>
    inp.addEventListener('input', () => {
      const wrap = inp.closest('.corr-band');
      const band = sc.channels[Number(wrap.dataset.ch)].peq[Number(wrap.dataset.band)];
      band[inp.dataset.k] = Number(inp.value) || 0;
      saveSettingsDebounced();
      applyCorrection();
    }));

  root.querySelectorAll('.corr-band-rm').forEach((btn) =>
    btn.addEventListener('click', () => {
      const wrap = btn.closest('.corr-band');
      sc.channels[Number(wrap.dataset.ch)].peq.splice(Number(wrap.dataset.band), 1);
      saveSettingsDebounced();
      applyCorrection();
      renderCorrectionEditor();
    }));

  root.querySelectorAll('.corr-add').forEach((btn) =>
    btn.addEventListener('click', () => {
      const ch = sc.channels[Number(btn.dataset.ch)];
      ch.peq = ch.peq || [];
      ch.peq.push({ freq: 1000, gain: 0, q: 1.4 });
      saveSettingsDebounced();
      applyCorrection();
      renderCorrectionEditor();
    }));
}

let settingsSaveTimer = null;
function saveSettingsDebounced() {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(saveSettings, 400);
}
function saveSettings() {
  window.auralis.settings.set({ ...state.settings, volume: engine.volume });
}

// ── Library scanning ─────────────────────────────────────────────────────

async function addFolders() {
  const picked = await window.auralis.library.chooseFolder();
  if (!picked.length) return;
  const folders = [...new Set([...state.library.folders, ...picked])];
  await runScan(folders);
}

async function rescan() {
  if (!state.library.folders.length) return addFolders();
  await runScan(state.library.folders);
}

let scanStrip = null;
function showScanStrip(text, pct) {
  if (!scanStrip) {
    scanStrip = document.createElement('div');
    scanStrip.id = 'scan-strip';
    document.body.appendChild(scanStrip);
  }
  scanStrip.innerHTML = `<div class="spin"></div><span>${esc(text)}</span>${pct != null ? `<span class="pct">${pct}%</span>` : ''}`;
}
function hideScanStrip() {
  scanStrip?.remove();
  scanStrip = null;
}

let scanActive = false;

// Scans and loudness analysis take turns in main; these name the one ahead.
const JOB_LABELS = { scan: 'the library scan', loudness: 'loudness analysis' };

async function runScan(folders) {
  if (scanActive) return; // a scan is already running — main joins it anyway
  scanActive = true;
  showScanStrip('Scanning…');
  try {
    const lib = await window.auralis.library.scan(folders);
    if (lib) {
      state.library = lib;
      refreshQueueTracks();
      pushIphoneSyncList();
      toast(`Library updated — ${lib.tracks.length.toLocaleString()} tracks`);
      render();
    }
  } catch (err) {
    toast('Scan failed: ' + err.message, true);
  } finally {
    // flag BEFORE hiding: the final progress IPC event can arrive after the
    // invoke resolves and would resurrect the strip forever
    scanActive = false;
    hideScanStrip();
  }
}

window.auralis.library.onScanProgress((p) => {
  if (!scanActive) return; // stale event racing the scan's completion
  if (p.phase === 'waiting') {
    showScanStrip(`Waiting for ${JOB_LABELS[p.for] || 'another job'} to finish…`);
  } else if (p.phase === 'discover') {
    showScanStrip(`Discovering files… ${p.found.toLocaleString()}`);
  } else {
    showScanStrip(`Reading metadata — ${p.file}`, Math.round((p.done / p.total) * 100));
  }
});

// ── Library export ───────────────────────────────────────────────────────

const EXPORT_FORMATS = [
  ['copy', 'Keep original (copy)'],
  ['flac', 'FLAC (lossless)'],
  ['alac', 'ALAC (lossless, Apple)'],
  ['mp3_320', 'MP3 320 kbps'],
  ['mp3_v0', 'MP3 V0 (VBR, ~245 kbps)'],
  ['aac_256', 'AAC 256 kbps'],
];

let exportStrip = null;
function showExportStrip(text, pct) {
  if (!exportStrip) {
    exportStrip = document.createElement('div');
    exportStrip.id = 'export-strip';
    exportStrip.innerHTML = `<div class="spin"></div><span class="es-text"></span><span class="pct"></span><button class="es-cancel" id="export-strip-cancel">Cancel</button>`;
    document.body.appendChild(exportStrip);
    $('#export-strip-cancel').addEventListener('click', () => window.auralis.library.cancelExport());
  }
  exportStrip.querySelector('.es-text').textContent = text;
  exportStrip.querySelector('.pct').textContent = pct != null ? `${pct}%` : '';
}
function hideExportStrip() {
  exportStrip?.remove();
  exportStrip = null;
}

let exportActive = false;

window.auralis.library.onExportProgress((p) => {
  if (!exportActive) return;
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  showExportStrip(p.file ? `Exporting — ${p.file}` : `Exporting ${p.done}/${p.total}…`, pct);
});

function openExportModal(tracks, label) {
  if (!tracks.length) return;
  const root = $('#modal-root');
  let destDir = null;
  root.innerHTML = `
    <div class="modal export-modal">
      <h3>Export “${esc(label)}”</h3>
      <div class="desc">${tracks.length} track${tracks.length === 1 ? '' : 's'}. Files are organized as Artist/Album/Track — Title, with cover.jpg per album.</div>
      <div class="setting-row" style="padding-top:0">
        <div><div class="lbl">Quality</div></div>
        <select class="styled" id="export-format" style="width:200px">
          ${EXPORT_FORMATS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}
        </select>
      </div>
      <div class="setting-row">
        <div><div class="lbl">Downsample to 16-bit/44.1kHz</div>
          <div class="hint">Smaller files for phones and DAPs. Ignored when keeping originals.</div></div>
        <button class="toggle disabled" id="export-downsample"></button>
      </div>
      <div class="setting-row">
        <div><div class="lbl">Destination</div>
          <div class="hint" id="export-dest-path" style="word-break:break-all">No folder chosen.</div></div>
        <button class="btn" id="export-choose-folder">Choose…</button>
      </div>
      <div class="modal-actions">
        <button class="btn" id="export-cancel">Cancel</button>
        <button class="btn primary" id="export-start" disabled>Export</button>
      </div>
    </div>`;
  root.classList.remove('hidden');
  const close = () => { root.classList.add('hidden'); root.innerHTML = ''; };
  $('#export-cancel').addEventListener('click', close);

  const updateStartEnabled = () => { $('#export-start').disabled = !destDir; };

  $('#export-format').addEventListener('change', (e) => {
    const copy = e.target.value === 'copy';
    $('#export-downsample').classList.toggle('disabled', copy);
  });

  $('#export-downsample').addEventListener('click', (e) => {
    if (e.target.classList.contains('disabled')) return;
    e.target.classList.toggle('on');
  });

  $('#export-choose-folder').addEventListener('click', async () => {
    const picked = await window.auralis.library.chooseExportFolder();
    if (!picked) return;
    destDir = picked;
    $('#export-dest-path').textContent = destDir;
    updateStartEnabled();
  });

  $('#export-start').addEventListener('click', async () => {
    if (!destDir) return;
    const format = $('#export-format').value;
    const downsample = $('#export-downsample').classList.contains('on') && format !== 'copy';
    const trackIds = tracks.map((t) => t.id);
    close();
    exportActive = true;
    showExportStrip('Exporting…', 0);
    try {
      const res = await window.auralis.library.export({ trackIds, destDir, format, downsample });
      exportActive = false;
      hideExportStrip();
      if (res.cancelled) {
        toast(`Export cancelled — ${res.exported} track${res.exported === 1 ? '' : 's'} written`);
        return;
      }
      const bits = [`${res.exported} exported`];
      if (res.skipped) bits.push(`${res.skipped} already present`);
      if (res.failed) bits.push(`${res.failed} failed`);
      toast(bits.join(', '), res.failed > 0, { label: 'Show in Folder', fn: () => window.auralis.shell.showFolder(res.destDir) });
    } catch (err) {
      exportActive = false;
      hideExportStrip();
      toast('Export failed: ' + err.message, true);
    }
  });
}

// ── Loudness analysis (EBU R128 → ReplayGain) ─────────────────────────────

let loudnessStrip = null;
function showLoudnessStrip(text, pct) {
  if (!loudnessStrip) {
    loudnessStrip = document.createElement('div');
    loudnessStrip.id = 'loudness-strip';
    loudnessStrip.innerHTML = `<div class="spin"></div><span class="es-text"></span><span class="pct"></span><button class="es-cancel" id="loudness-strip-cancel">Cancel</button>`;
    document.body.appendChild(loudnessStrip);
    $('#loudness-strip-cancel').addEventListener('click', () => window.auralis.library.cancelLoudness());
  }
  loudnessStrip.querySelector('.es-text').textContent = text;
  loudnessStrip.querySelector('.pct').textContent = pct != null ? `${pct}%` : '';
}
function hideLoudnessStrip() { loudnessStrip?.remove(); loudnessStrip = null; }

let loudnessActive = false;

window.auralis.library.onLoudnessProgress((p) => {
  if (!loudnessActive) return;
  if (p.waiting) {
    showLoudnessStrip(`Waiting for ${JOB_LABELS[p.waiting] || 'another job'} to finish…`, null);
    return;
  }
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  showLoudnessStrip(p.file ? p.file : `Analyzing ${p.done}/${p.total}…`, pct);
});

// Analyze loudness for a set of tracks, then swap in the returned library so
// the new ReplayGain/dynamics show up everywhere. `force` re-measures tracks
// that already carry analysis (used by the explicit per-track/re-analyze
// actions); the library-wide "Analyze" skips already-done tracks.
async function analyzeLoudness(tracks, label, { force = false } = {}) {
  if (!tracks.length || loudnessActive) return;
  const trackIds = tracks.map((t) => t.id);
  loudnessActive = true;
  showLoudnessStrip(`Analyzing “${label}”…`, 0);
  try {
    const res = await window.auralis.library.analyzeLoudness({ trackIds, force });
    loudnessActive = false;
    hideLoudnessStrip();
    if (!res.ok && res.error) { toast(res.error, true); return; }
    if (res.library) { state.library = res.library; refreshQueueTracks(); pushIphoneSyncList(); render(); }
    if (res.cancelled) { toast(`Analysis cancelled — ${res.analyzed} analyzed`); return; }
    const bits = [`${res.analyzed} analyzed`];
    if (res.skipped) bits.push(`${res.skipped} already done`);
    if (res.failed) bits.push(`${res.failed} failed`);
    toast(bits.join(' · '), res.failed > 0);
  } catch (err) {
    loudnessActive = false;
    hideLoudnessStrip();
    toast('Loudness analysis failed: ' + err.message, true);
  }
}

// ── Queue & transport ────────────────────────────────────────────────────

// The queue and the engine hold track objects, not ids — after the library is
// replaced (Analyze, rescan) they'd keep playing with the old ReplayGain and
// metadata. Swap in the fresh objects by id; tracks no longer in the library
// stay as they were.
function refreshQueueTracks() {
  const byId = new Map(state.library.tracks.map((t) => [t.id, t]));
  state.queue = state.queue.map((t) => byId.get(t.id) || t);
  engine.refreshTracks?.(byId);
  renderQueue();
}

function playTracks(tracks, startIdx) {
  autoplayHold = false; // explicit user start — normal autoplay behavior resumes
  state.queue = [...tracks];
  state.queueIndex = startIdx;
  if (state.shuffle) {
    // Keep chosen track first, shuffle the rest
    const chosen = state.queue.splice(startIdx, 1)[0];
    shuffleArray(state.queue);
    state.queue.unshift(chosen);
    state.queueIndex = 0;
  }
  startTrack(state.queue[state.queueIndex]);
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

async function startTrack(track) {
  const ok = await engine.play(track);
  if (ok) onTrackStarted(track);
}

function nextIndex(forEnd = false) {
  if (!state.queue.length) return -1;
  if (state.repeat === 'one' && forEnd) return state.queueIndex;
  const next = state.queueIndex + 1;
  if (next >= state.queue.length) {
    return state.repeat === 'all' ? 0 : -1;
  }
  return next;
}

const AUTOPLAY_BATCH_SIZE = 20;

// Everything the user has actually heard this session — autoplay must not
// serve these back. The queue alone can't carry this history: "Clear Queue"
// empties it, which is exactly when the just-played album became re-pickable.
const sessionPlayed = new Set();

// Set by "Clear Queue": the user just asked for an empty list, so don't
// visibly refill it a quarter-second later — extend only once the current
// track actually ends (autoplay's keep-playing promise still holds).
let autoplayHold = false;

function buildAutoplayBatch() {
  const tracks = state.library.tracks || [];
  if (!tracks.length) return [];
  const mode = state.settings.autoplay?.mode || 'random';
  const queued = new Set(state.queue.map((t) => t.id));
  const fresh = (t) => !queued.has(t.id) && !sessionPlayed.has(t.id);
  // exclusion tiers: unheard first; relax to not-queued; repeat before stopping
  let pool;
  if (mode === 'sameArtist') {
    const artist = state.queue[state.queue.length - 1]?.artist;
    const byArtist = tracks.filter((t) => t.artist === artist);
    pool = byArtist.filter(fresh);
    if (!pool.length) pool = byArtist.filter((t) => !queued.has(t.id));
    if (!pool.length) pool = byArtist;
  } else {
    pool = tracks.filter(fresh);
    if (!pool.length) pool = tracks.filter((t) => !queued.has(t.id));
  }
  if (!pool.length) pool = tracks.slice();
  const shuffled = [...pool];
  shuffleArray(shuffled);
  return shuffled.slice(0, AUTOPLAY_BATCH_SIZE);
}

// Lazily extends the queue once it's about to run dry — called from both
// peekNext (ahead of time, so the normal gapless-preload path sees the new
// tracks) and onTrackEnd (belt-and-braces). Self-limiting: once appended,
// nextIndex() no longer returns -1, so this is a no-op until that batch
// itself runs out — which is exactly what keeps autoplay continuous.
function maybeAutoplayExtend(atTrackEnd = false) {
  if (!state.settings.autoplay?.enabled) return;
  if (autoplayHold && !atTrackEnd) return; // user just cleared — wait for the song to finish
  if (state.queue.length >= 1000) return;  // bound multi-hour sessions — the queue is not a log
  if (!state.queue.length || nextIndex(true) !== -1) return;
  const batch = buildAutoplayBatch();
  if (!batch.length) return;
  autoplayHold = false;
  const mode = state.settings.autoplay?.mode || 'random';
  const artist = state.queue[state.queue.length - 1]?.artist;
  state.queue.push(...batch);
  renderQueue();
  saveSession();
  toast(mode === 'sameArtist'
    ? `Autoplay: more from ${artist || 'this artist'}`
    : `Autoplay: ${batch.length} random track${batch.length === 1 ? '' : 's'} queued`);
}

function enginePeekNext() {
  maybeAutoplayExtend();
  const idx = nextIndex(true);
  return idx >= 0 ? state.queue[idx] : null;
}

function engineOnTrackEnd() {
  // Sleep timer set to "end of track": stop here instead of advancing.
  if (sleepTimer.endOfTrack) { cancelSleep(); updatePlayButton(false); return null; }
  maybeAutoplayExtend(true);
  const idx = nextIndex(true);
  if (idx < 0) { updatePlayButton(false); return null; }
  state.queueIndex = idx;
  return state.queue[idx];
}

let lastErrorToast = { msg: '', at: 0 };
let errorStreak = 0; // consecutive engine errors; reset on any successful start

function engineOnError(track, msg, transient = false) {
  // identical errors within a short window collapse into one toast
  const now = Date.now();
  if (msg !== lastErrorToast.msg || now - lastErrorToast.at > 8000) {
    toast(`${track ? `“${track.title}” — ` : ''}${msg}`, true);
  }
  lastErrorToast = { msg, at: now };
  if (transient) return; // settings-change hiccup: never skip the song over it
  // circuit breaker: with autoplay feeding the queue, a library where every
  // file fails would otherwise loop error→advance→extend forever
  if (++errorStreak >= 8) {
    toast('Too many consecutive playback failures — stopping', true);
    updatePlayButton(false);
    return;
  }
  // auto-advance past undecodable file (autoplay may extend if it was the last)
  maybeAutoplayExtend(true);
  const idx = nextIndex();
  if (idx >= 0 && idx !== state.queueIndex) {
    state.queueIndex = idx;
    startTrack(state.queue[idx]);
  }
}

// resumed: the same track carrying on after an output switch — keep its
// play-count/scrobble state, or the listen is counted (and scrobbled) twice.
function onTrackStarted(track, { resumed = false } = {}) {
  errorStreak = 0;
  sessionPlayed.add(track.id);
  updatePlayButton(true);
  if (!resumed) {
    playCountedFor = null;
    trackStartedAt = Math.floor(Date.now() / 1000);
    if (!$('#now-playing').classList.contains('hidden')) refreshLyrics(track);
    sendNowPlaying(track);
  }
  paintNowPlaying(track);
  saveSession();
}

// Paint every "what's playing" surface (player bar, Now Playing overlay, mini,
// MediaSession, queue highlight) for a track. Pure UI — no scrobble, play-count,
// or history side effects — so it's safe to call on session restore too.
function paintNowPlaying(track) {
  updateMiniUi(track);
  $('#pb-title').textContent = track.title;
  $('#pb-artist').textContent = `${track.artist} — ${track.album}`;
  $('#pb-art').style.backgroundImage = track.artUrl ? `url("${track.artUrl}")` : 'none';
  $('#pb-quality').textContent = qualityLabel(track);
  $('#time-total').textContent = fmtTime(track.duration);
  document.title = `${track.title} — ${track.artist} · Auralis`;

  // Now playing overlay
  $('#np-title').textContent = track.title;
  $('#np-artist').textContent = track.artist;
  $('#np-album').textContent = `${track.album}${track.year ? ` · ${track.year}` : ''}`;
  $('#np-art').style.backgroundImage = track.artUrl ? `url("${track.artUrl}")` : 'none';
  $('#np-backdrop').style.backgroundImage = track.artUrl ? `url("${track.artUrl}")` : 'none';
  const badges = [];
  badges.push(`<span class="badge ${qualityBadgeClass(track) || ''}">${esc(qualityLabel(track))}</span>`);
  if (track.channels) badges.push(`<span class="badge">${track.channels === 2 ? 'STEREO' : track.channels + ' CH'}</span>`);
  if (track.bitrate && track.lossless) badges.push(`<span class="badge">${track.bitrate} kbps</span>`);
  if (track.genre) badges.push(`<span class="badge">${esc(track.genre.toUpperCase())}</span>`);
  badges.push(...dynamicsBadges(track));
  $('#np-quality').innerHTML = badges.join('');

  // MediaSession (OS media keys / overlay). Artwork is omitted: MediaImage
  // only accepts http/https/data/blob, and our auralis:// URLs logged a
  // console error on every track start.
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album,
    });
  }

  renderQueue();
  // refresh playing-row highlight without full rerender
  content.querySelectorAll('tr.playing').forEach((r) => {
    r.classList.remove('playing');
    const num = r.querySelector('.t-num');
    if (num?.dataset.num) num.textContent = num.dataset.num;
  });
  const row = content.querySelector(`tr[data-id="${track.id}"]`);
  if (row) {
    row.classList.add('playing');
    const num = row.querySelector('.t-num');
    if (num) num.innerHTML = '<span class="eq-bars"><i></i><i></i><i></i></span>';
  }
}

// ── Session persistence (resume the queue + position on next launch) ───────

let _sessionSaveTimer = null;
let _lastSessionPos = 0;
// set while boot waits to restore the saved session — an empty queue then
// means "not restored yet", and must not overwrite the saved one
let sessionRestorePending = false;

// Persist the current queue (ids), index, and playhead. Coalesced by default so
// the periodic position updates don't hammer the disk; pass immediate for
// discrete events (queue cleared, quitting).
function saveSession(immediate = false) {
  if (state.settings.resumeSession === false) return;
  const write = () => {
    _sessionSaveTimer = null;
    const q = state.queue || [];
    if (!q.length || state.queueIndex < 0) {
      if (sessionRestorePending) return;
      window.auralis.session.set(null).catch(() => {});
      return;
    }
    window.auralis.session.set({
      trackIds: q.map((t) => t.id),
      queueIndex: state.queueIndex,
      currentTrackId: q[state.queueIndex]?.id ?? null,
      position: engine.currentTrack ? engine.currentTime : 0,
      shuffle: state.shuffle,
      repeat: state.repeat,
      savedAt: Date.now(),
    }).catch(() => {});
  };
  if (immediate) { clearTimeout(_sessionSaveTimer); write(); return; }
  if (_sessionSaveTimer) return; // a save is already pending — coalesce
  _sessionSaveTimer = setTimeout(write, 1500);
}

// Rebuild the queue from a saved session and load the current track PAUSED at
// its saved position. Never auto-plays — launching into sound is a surprise.
async function restoreSession(session) {
  if (!session || !Array.isArray(session.trackIds) || !session.trackIds.length) return false;
  const byId = new Map(state.library.tracks.map((t) => [t.id, t]));
  const q = session.trackIds.map((id) => byId.get(id)).filter(Boolean);
  if (!q.length) return false;
  state.queue = q;
  state.shuffle = !!session.shuffle;
  state.repeat = session.repeat || 'off';
  // Resolve the current track by id: tracks removed from the library since the
  // save are filtered out above, so the saved index no longer lines up.
  const savedIdx = session.queueIndex;
  const currentId = session.currentTrackId != null ? session.currentTrackId
    : (savedIdx >= 0 && savedIdx < session.trackIds.length ? session.trackIds[savedIdx] : null);
  // the saved slot mapped through the filter (kept tracks that precede it) —
  // preferred when it still holds the current id, so a track queued twice
  // resolves to the right occurrence
  const kept = savedIdx > 0
    ? session.trackIds.slice(0, savedIdx).filter((id) => byId.has(id)).length : 0;
  let idx = currentId == null ? -1
    : q[kept]?.id === currentId ? kept : q.findIndex((t) => t.id === currentId);
  const sameTrack = idx >= 0;
  // current track is gone: land on whatever now sits nearest its old slot
  if (!sameTrack) idx = Math.min(kept, q.length - 1);
  state.queueIndex = idx;
  const track = q[idx];
  const dur = track.duration || 0;
  const pos = (sameTrack && session.position > 1 && (!dur || session.position < dur)) ? session.position : 0;
  try {
    if (!(await engine.load(track, pos))) return false;
  } catch { return false; }
  paintNowPlaying(track);
  updatePlayButton(false);
  // reflect the saved position on the seek bar without play-count side effects
  const pct = dur ? Math.min(100, (pos / dur) * 100) : 0;
  $('#seek-fill').style.width = pct + '%';
  $('#seek-thumb').style.left = pct + '%';
  $('#time-elapsed').textContent = fmtTime(pos);
  return true;
}

// Best-effort flush on quit (the periodic saves cover the common case).
window.addEventListener('beforeunload', () => saveSession(true));

function updatePlayButton(playing) {
  $('#icon-play').classList.toggle('hidden', playing);
  $('#icon-pause').classList.toggle('hidden', !playing);
  $('#mini-icon-play').classList.toggle('hidden', playing);
  $('#mini-icon-pause').classList.toggle('hidden', !playing);
  document.body.classList.toggle('paused', !playing);
}

function updateTransportUi() {
  $('#btn-shuffle').classList.toggle('active', state.shuffle);
  $('#btn-repeat').classList.toggle('active', state.repeat !== 'off');
  $('#repeat-one').classList.toggle('hidden', state.repeat !== 'one');
}

function updateEqButton() {
  $('#btn-eq').classList.toggle('active', engine.eqEnabled &&
    engine.eqGains.some((g) => g !== 0));
}

// transport buttons
$('#btn-play').addEventListener('click', async () => {
  if (!engine.currentTrack && state.library.tracks.length) {
    playTracks(sortTracks(state.library.tracks), 0);
    return;
  }
  updatePlayButton(await engine.toggle());
});

$('#btn-next').addEventListener('click', () => {
  // an explicit "next" is a track-end intent: let autoplay extend even while
  // a post-clear hold is set, or the button silently does nothing
  maybeAutoplayExtend(true);
  const idx = nextIndex();
  if (idx >= 0) { state.queueIndex = idx; startTrack(state.queue[idx]); }
});

$('#btn-prev').addEventListener('click', () => {
  if (engine.currentTime > 3 || state.queueIndex <= 0) {
    engine.seek(0);
    return;
  }
  state.queueIndex -= 1;
  startTrack(state.queue[state.queueIndex]);
});

$('#btn-shuffle').addEventListener('click', () => {
  state.shuffle = !state.shuffle;
  if (state.shuffle && state.queue.length > 1) {
    const current = state.queue[state.queueIndex];
    const rest = state.queue.filter((_, i) => i !== state.queueIndex);
    shuffleArray(rest);
    state.queue = [current, ...rest];
    state.queueIndex = 0;
    renderQueue();
  }
  updateTransportUi();
  saveSession();
});

$('#btn-repeat').addEventListener('click', () => {
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  updateTransportUi();
  saveSession();
});

// ── Sleep timer ────────────────────────────────────────────────────────────
// Ephemeral (per session): pause after N minutes, or when the current track
// ends. A short fade avoids a jarring cut-off in a quiet room.
const sleepTimer = { deadline: 0, endOfTrack: false };
let _sleepTick = null;

function cancelSleep() {
  sleepTimer.deadline = 0;
  sleepTimer.endOfTrack = false;
  clearInterval(_sleepTick);
  _sleepTick = null;
  updateSleepBadge();
}

function armSleepMinutes(min) {
  sleepTimer.endOfTrack = false;
  sleepTimer.deadline = Date.now() + min * 60000;
  clearInterval(_sleepTick);
  _sleepTick = setInterval(() => {
    if (sleepTimer.deadline && Date.now() >= sleepTimer.deadline) fireSleep();
    updateSleepBadge();
  }, 1000);
  updateSleepBadge();
  toast(`Sleep timer: ${min} min`);
}

function armSleepEndOfTrack() {
  cancelSleep();
  sleepTimer.endOfTrack = true;
  updateSleepBadge();
  toast('Sleep timer: end of track');
}

// Ease the volume down over a few seconds, pause, then restore the stored
// volume so the next play starts at the level the user set.
async function fireSleep() {
  cancelSleep();
  const target = engine.volume;
  const steps = 20, dt = 250;
  for (let i = steps - 1; i >= 0 && !engine.paused; i--) {
    engine.setVolume(target * (i / steps));
    await new Promise((r) => setTimeout(r, dt));
  }
  engine.pause();
  updatePlayButton(false);
  engine.setVolume(target); // leave the user's level intact for next time
  toast('Paused by sleep timer');
}

function updateSleepBadge() {
  const btn = $('#btn-sleep');
  const badge = $('#sleep-badge');
  if (!btn || !badge) return;
  const active = sleepTimer.deadline || sleepTimer.endOfTrack;
  btn.classList.toggle('active', !!active);
  if (sleepTimer.endOfTrack) {
    badge.textContent = '♪';
    btn.title = 'Sleep at end of track';
  } else if (sleepTimer.deadline) {
    const left = Math.max(0, sleepTimer.deadline - Date.now());
    const m = Math.ceil(left / 60000);
    badge.textContent = m > 0 ? String(m) : '';
    btn.title = `Sleep in ~${m} min`;
  } else {
    badge.textContent = '';
    btn.title = 'Sleep timer';
  }
}

$('#btn-sleep').addEventListener('click', (e) => {
  e.stopPropagation();
  const active = sleepTimer.deadline || sleepTimer.endOfTrack;
  const opts = [
    ['15 minutes', () => armSleepMinutes(15)],
    ['30 minutes', () => armSleepMinutes(30)],
    ['45 minutes', () => armSleepMinutes(45)],
    ['1 hour', () => armSleepMinutes(60)],
    ['90 minutes', () => armSleepMinutes(90)],
    ['End of current track', () => armSleepEndOfTrack()],
    ...(active ? [['Cancel timer', () => { cancelSleep(); toast('Sleep timer off'); }]] : []),
  ];
  const menu = $('#context-menu');
  menu.innerHTML = opts.map((o, i) => `<button class="cm-item" data-i="${i}">${esc(o[0])}</button>`).join('');
  menu.querySelectorAll('.cm-item').forEach((b) =>
    b.addEventListener('click', () => { opts[Number(b.dataset.i)][1](); closeMenu(); }));
  menu.classList.remove('hidden');
  const rect = $('#btn-sleep').getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, rect.right - mr.width) + 'px';
  menu.style.top = (rect.top - mr.height - 6) + 'px';
});

// media keys
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => $('#btn-play').click());
  navigator.mediaSession.setActionHandler('pause', () => engine.toggle().then(updatePlayButton));
  navigator.mediaSession.setActionHandler('nexttrack', () => $('#btn-next').click());
  navigator.mediaSession.setActionHandler('previoustrack', () => $('#btn-prev').click());
}

// ── Seek bar ──

const seekBar = $('#seek-bar');
let seeking = false;

// ── Play counting (a play = half the track, or 4 minutes, whichever first) ──
let playCountedFor = null;
let statsSaveTimer = null;
let trackStartedAt = 0;

function countPlayIfEligible(time, duration) {
  const track = engine.currentTrack;
  if (!track || playCountedFor === track.id || !duration) return;
  if (time < Math.min(duration * 0.5, 240)) return;
  playCountedFor = track.id;
  state.stats.plays[track.id] = (state.stats.plays[track.id] || 0) + 1;
  state.stats.lastPlayed[track.id] = Date.now();
  clearTimeout(statsSaveTimer);
  statsSaveTimer = setTimeout(() => window.auralis.stats.set(state.stats), 800);
  sendScrobble(track);
}

// ── Last.fm scrobbling ──

function lastfmActive() {
  return !!(state.settings.lastfm?.enabled && state.lastfm.connected);
}

async function sendNowPlaying(track) {
  if (!lastfmActive()) return;
  window.auralis.lastfm.nowPlaying({
    artist: track.artist, title: track.title, album: track.album, duration: track.duration,
  }).catch(() => {});
}

async function sendScrobble(track) {
  // Last.fm ignores tracks shorter than 30 seconds
  if (!lastfmActive() || (track.duration && track.duration < 30)) return;
  try {
    const res = await window.auralis.lastfm.scrobble({
      artist: track.artist, title: track.title, album: track.album,
      duration: track.duration, timestamp: trackStartedAt,
    });
    if (res?.error && res.queued === 1) {
      // first failure — surface once, later failures queue silently
      toast('Last.fm unreachable — scrobble queued', true);
    }
  } catch { /* queued in main */ }
}

function engineOnTimeUpdate(time, duration) {
  countPlayIfEligible(time, duration);
  syncLyrics(time);
  updateMiniProgress(time, duration);
  // persist the playhead roughly every 5s so a resume lands near where we left
  if (Math.abs(time - _lastSessionPos) >= 5) { _lastSessionPos = time; saveSession(); }
  if (seeking) return;
  const pct = duration ? (time / duration) * 100 : 0;
  $('#seek-fill').style.width = pct + '%';
  $('#seek-thumb').style.left = pct + '%';
  $('#seek-buffer').style.width = (engine.buffered * 100) + '%';
  $('#time-elapsed').textContent = fmtTime(time);
  if (duration) $('#time-total').textContent = fmtTime(duration);
}

attachEngineCallbacks(engine);

function seekFromEvent(e) {
  const rect = seekBar.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  return frac;
}

seekBar.addEventListener('pointerdown', (e) => {
  if (!engine.duration) return;
  seeking = true;
  try { seekBar.setPointerCapture(e.pointerId); } catch { /* stale pointer id */ }
  const update = (ev) => {
    const frac = seekFromEvent(ev);
    $('#seek-fill').style.width = frac * 100 + '%';
    $('#seek-thumb').style.left = frac * 100 + '%';
    $('#time-elapsed').textContent = fmtTime(frac * engine.duration);
  };
  update(e);
  const move = (ev) => update(ev);
  const up = (ev) => {
    engine.seek(seekFromEvent(ev) * engine.duration);
    seeking = false;
    seekBar.removeEventListener('pointermove', move);
    seekBar.removeEventListener('pointerup', up);
  };
  seekBar.addEventListener('pointermove', move);
  seekBar.addEventListener('pointerup', up);
});

// ── Volume ──

const volSlider = $('#volume-slider');
volSlider.addEventListener('input', () => {
  const v = Number(volSlider.value) / 100;
  engine.setVolume(v);
  volSlider.style.setProperty('--vol', volSlider.value + '%');
  saveSettingsDebounced();
});

// ── Queue panel ──

$('#btn-queue').addEventListener('click', () => {
  $('#queue-panel').classList.toggle('hidden');
  renderQueue();
});
$('#queue-clear').addEventListener('click', () => {
  state.queue = engine.currentTrack ? [engine.currentTrack] : [];
  state.queueIndex = state.queue.length ? 0 : -1;
  // the old "next" is gone with the queue — disarm it on the ACTIVE engine
  // immediately (native/zone would otherwise gapless-advance into a removed
  // track before their next sync tick) and let autoplay wait for the current
  // track to finish instead of instantly refilling the list the user emptied
  engine.clearNext?.();
  autoplayHold = true;
  renderQueue();
  saveSession(true);
});

function renderQueue() {
  const panel = $('#queue-panel');
  if (panel.classList.contains('hidden')) return;
  $('#queue-list').innerHTML = state.queue.map((t, i) => `
    <div class="queue-item ${i === state.queueIndex ? 'current' : ''}" data-idx="${i}">
      <div class="qi-art" style="${t.artUrl ? `background-image:url('${t.artUrl}')` : ''}"></div>
      <div class="qi-meta">
        <div class="qi-title">${esc(t.title)}</div>
        <div class="qi-artist">${esc(t.artist)}</div>
      </div>
      <span class="qi-dur">${fmtTime(t.duration)}</span>
    </div>`).join('');
  $('#queue-list').querySelectorAll('.queue-item').forEach((item) =>
    item.addEventListener('dblclick', () => {
      state.queueIndex = Number(item.dataset.idx);
      startTrack(state.queue[state.queueIndex]);
    }));
}

// ── Lyrics ──

const lyricsState = { trackId: null, lines: [], synced: false, activeIdx: -1 };

function parseLrc(text) {
  const lines = [];
  // [offset:+500] shifts every stamp 500 ms earlier (LRC convention)
  const offTag = text.match(/\[offset:\s*([+-]?\d+)\s*\]/i);
  const offset = offTag ? Number(offTag[1]) / 1000 : 0;
  for (const raw of text.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const content = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!stamps.length) continue;
    for (const m of stamps) {
      const cs = (m[3] || '0').padEnd(3, '0').slice(0, 3);
      const t = Number(m[1]) * 60 + Number(m[2]) + Number(cs) / 1000 - offset;
      lines.push({ time: Math.max(0, t), text: content });
    }
  }
  return lines.filter((l) => l.text).sort((a, b) => a.time - b.time);
}

async function refreshLyrics(track) {
  const np = $('#now-playing');
  const scroll = $('#np-lyrics-scroll');
  const sourceEl = $('#np-lyrics-source');
  lyricsState.trackId = track?.id ?? null;
  lyricsState.lines = [];
  lyricsState.activeIdx = -1;

  if (!track || state.settings.showLyrics === false) {
    np.classList.remove('with-lyrics');
    scroll.innerHTML = '';
    sourceEl.textContent = '';
    return;
  }

  // Clear stale lyrics right away; keep the panel open during the lookup so
  // the layout doesn't bounce when consecutive tracks both have lyrics.
  scroll.innerHTML = '';
  sourceEl.textContent = 'Looking for lyrics…';

  let lyr = null;
  try {
    lyr = await window.auralis.lyrics.get({
      id: track.id, path: track.path, artist: track.artist,
      title: track.title, album: track.album, duration: track.duration,
    });
  } catch { /* offline */ }
  // Track may have changed while fetching
  if (lyricsState.trackId !== track.id) return;

  if (!lyr || !lyr.text?.trim()) {
    np.classList.remove('with-lyrics');
    scroll.innerHTML = '';
    sourceEl.textContent = '';
    return;
  }

  lyricsState.synced = !!lyr.synced;
  if (lyr.synced) {
    lyricsState.lines = parseLrc(lyr.text);
  }
  if (lyricsState.synced && lyricsState.lines.length) {
    scroll.innerHTML = lyricsState.lines.map((l, i) =>
      `<div class="lyric-line synced" data-i="${i}">${esc(l.text)}</div>`).join('');
    scroll.querySelectorAll('.lyric-line').forEach((el) =>
      el.addEventListener('click', () => {
        engine.seek(lyricsState.lines[Number(el.dataset.i)].time);
      }));
  } else {
    lyricsState.synced = false;
    scroll.innerHTML = lyr.text.split(/\r?\n/).map((l) =>
      `<div class="lyric-line plain">${esc(l) || '&nbsp;'}</div>`).join('');
  }
  scroll.scrollTop = 0;
  sourceEl.textContent = { file: 'Lyrics · local file', embedded: 'Lyrics · embedded tag', lrclib: 'Lyrics · LRCLIB' }[lyr.source] || 'Lyrics';
  np.classList.add('with-lyrics');
}

let lyricsUserScrollUntil = 0;
$('#np-lyrics-scroll').addEventListener('wheel', () => {
  lyricsUserScrollUntil = Date.now() + 3500;
}, { passive: true });

function syncLyrics(time) {
  if (!lyricsState.synced || !lyricsState.lines.length) return;
  if ($('#now-playing').classList.contains('hidden')) return;
  let idx = lyricsState.lines.findIndex((l) => l.time > time) - 1;
  if (idx === -2) idx = lyricsState.lines.length - 1; // past the last stamp
  const scroll = $('#np-lyrics-scroll');
  if (idx < 0) {
    // seeked back before the first stamp — clear the stale highlight
    if (lyricsState.activeIdx !== -1) {
      lyricsState.activeIdx = -1;
      scroll.querySelector('.lyric-line.active')?.classList.remove('active');
    }
    return;
  }
  if (idx === lyricsState.activeIdx) return;
  lyricsState.activeIdx = idx;
  scroll.querySelector('.lyric-line.active')?.classList.remove('active');
  const el = scroll.querySelector(`.lyric-line[data-i="${idx}"]`);
  if (el) {
    el.classList.add('active');
    // let a manual scroll settle instead of yanking the view back every line
    if (Date.now() < lyricsUserScrollUntil) return;
    // scroll ONLY the lyrics container — scrollIntoView also scrolls the
    // overflow:hidden ancestors (#now-playing), dragging the collapse
    // button and the whole overlay out of position
    scroll.scrollTo({
      top: el.offsetTop - scroll.clientHeight / 2 + el.clientHeight / 2,
      behavior: 'smooth',
    });
  }
}

// ── Now Playing overlay ──

function toggleNowPlaying(show) {
  const np = $('#now-playing');
  const shouldShow = show ?? np.classList.contains('hidden');
  np.classList.toggle('hidden', !shouldShow);
  if (shouldShow) {
    np.scrollTop = 0; // undo any stray ancestor scroll from past scrollIntoView
    np.scrollLeft = 0;
    spectrum.start();
    if (engine.currentTrack && lyricsState.trackId !== engine.currentTrack.id) {
      refreshLyrics(engine.currentTrack);
    }
  } else {
    spectrum.stop();
  }
}
$('#pb-art').addEventListener('click', () => engine.currentTrack && toggleNowPlaying(true));
$('#pb-favorite').addEventListener('click', () => engine.currentTrack && toggleNowPlaying(true));
$('#np-collapse').addEventListener('click', () => toggleNowPlaying(false));

// EQ shortcut button → settings
$('#btn-eq').addEventListener('click', () => { toggleNowPlaying(false); go('settings'); });

// ── Context menu ──

const ctxMenu = $('#context-menu');

function openTrackMenu(e, tracks, idx, playlistCtx = null) {
  const track = tracks[idx];
  const items = [
    { label: '▶ Play', fn: () => playTracks(tracks, idx) },
    { label: 'Play Next', fn: () => {
        if (!state.queue.length) return playTracks([track], 0);
        state.queue.splice(state.queueIndex + 1, 0, track);
        engine.preloadedTrack = null;
        renderQueue();
        saveSession();
        toast('Playing next');
      } },
    { label: 'Add to Queue', fn: () => {
        if (!state.queue.length) return playTracks([track], 0);
        state.queue.push(track);
        renderQueue();
        saveSession();
        toast('Added to queue');
      } },
    { sep: true },
    { label: 'Add to Playlist…', fn: () => choosePlaylist(track) },
    ...(playlistCtx ? [{ label: 'Remove from Playlist', fn: async () => {
        playlistCtx.trackIds.splice(idx, 1);
        await savePlaylists();
        render();
      } }] : []),
    { sep: true },
    { label: 'Export…', fn: () => openExportModal([track], track.title) },
    { label: isOnIphone('track', track.id) ? 'Remove from iPhone Sync' : 'Sync to iPhone',
      fn: () => toggleIphoneItem('track', track.id, `${track.title} — ${track.artist}`) },
    { label: 'Analyze loudness', fn: () => analyzeLoudness([track], track.title, { force: true }) },
    { label: 'Show in File Explorer', fn: () => window.auralis.shell.showTrack(track.id) },
  ];
  ctxMenu.innerHTML = items.map((it, i) =>
    it.sep ? '<div class="cm-sep"></div>'
           : `<button class="cm-item" data-i="${i}">${esc(it.label)}</button>`).join('');
  ctxMenu.querySelectorAll('.cm-item').forEach((b) =>
    b.addEventListener('click', () => { items[Number(b.dataset.i)].fn(); closeMenu(); }));
  ctxMenu.classList.remove('hidden');
  const { innerWidth: w, innerHeight: h } = window;
  const rect = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = Math.min(e.clientX, w - rect.width - 8) + 'px';
  ctxMenu.style.top = Math.min(e.clientY, h - rect.height - 8) + 'px';
}

function closeMenu() { ctxMenu.classList.add('hidden'); }
document.addEventListener('click', (e) => {
  if (!e.target.closest('#context-menu')) closeMenu();
});

function choosePlaylist(track) {
  if (!state.playlists.length) {
    promptModal('New Playlist', 'Playlist name…', async (name) => {
      state.playlists.push({
        id: 'pl_' + Math.random().toString(36).slice(2, 10), name, trackIds: [track.id],
      });
      await savePlaylists();
      toast(`Added to “${name}”`);
    });
    return;
  }
  const root = $('#modal-root');
  root.innerHTML = `
    <div class="modal">
      <h3>Add to Playlist</h3>
      ${state.playlists.map((p) => `<button class="pl-choice" data-id="${esc(p.id)}">${esc(p.name)} <span style="color:var(--text-3)">· ${p.trackIds.length}</span></button>`).join('')}
      <div class="modal-actions" style="margin-top:14px">
        <button class="btn" id="modal-cancel">Cancel</button>
      </div>
    </div>`;
  root.classList.remove('hidden');
  const close = () => { root.classList.add('hidden'); root.innerHTML = ''; };
  $('#modal-cancel').addEventListener('click', close);
  root.querySelectorAll('.pl-choice').forEach((b) =>
    b.addEventListener('click', async () => {
      const p = state.playlists.find((x) => x.id === b.dataset.id);
      if (p && !p.trackIds.includes(track.id)) {
        p.trackIds.push(track.id);
        await savePlaylists();
      }
      toast(`Added to “${p.name}”`);
      close();
    }));
}

// ── Signal path indicator ──

function renderSignalPath() {
  const panel = $('#signal-path');
  const sp = engine.getSignalPath?.();
  if (!sp) {
    panel.innerHTML = '<div class="sp-empty">Nothing playing — start a track to inspect the signal path.</div>';
    return;
  }
  const dot = (q) => `<span class="sp-dot ${q}"></span>`;
  const overallLabel = { bitperfect: 'BIT-PERFECT', lossless: 'LOSSLESS', enhanced: 'ENHANCED', lossy: 'LOSSY SOURCE' }[sp.overall] || '';
  panel.innerHTML = `
    <div class="sp-header">
      ${dot(sp.overall)}
      <span class="sp-overall">${overallLabel}</span>
      <span class="sp-engine">${sp.engine === 'native' ? 'Native engine' : 'Standard engine'}</span>
    </div>
    ${sp.stages.map((st) => `
      <div class="sp-stage">
        ${dot(st.quality)}
        <div class="sp-meta">
          <div class="sp-label">${esc(st.label)}</div>
          <div class="sp-detail">${esc(st.detail || '')}</div>
        </div>
      </div>`).join('')}`;
}

function updateQualityDot() {
  const sp = engine.getSignalPath?.();
  const el = $('#pb-quality');
  el.classList.remove('q-bitperfect', 'q-lossless', 'q-lossy');
  if (sp) el.classList.add(sp.overall === 'bitperfect' ? 'q-bitperfect' : sp.overall === 'lossy' ? 'q-lossy' : 'q-lossless');
}

$('#pb-quality').addEventListener('click', () => {
  const panel = $('#signal-path');
  const show = panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !show);
  if (show) renderSignalPath();
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#signal-path') && !e.target.closest('#pb-quality')) {
    $('#signal-path')?.classList.add('hidden');
  }
});

setInterval(() => {
  updateQualityDot();
  if (!$('#signal-path').classList.contains('hidden')) renderSignalPath();
}, 2000);

// ── Auto-update ──

window.auralis.updates.onReady((info) => {
  toast(`Auralis ${info.version} is ready to install`, false, {
    label: 'Restart now',
    fn: () => window.auralis.updates.install(),
  });
});

// ── Search ──

let searchTimer = null;
$('#search-input').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = e.target.value;
    if (['albums', 'artists', 'tracks', 'genres'].includes(state.view)) render();
    else go('tracks');
  }, 180);
});

// ── Keyboard shortcuts ──

document.addEventListener('keydown', (e) => {
  const typing = e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT';
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    $('#search-input').focus();
    return;
  }
  if (typing) return;
  switch (e.key) {
    case ' ':
      e.preventDefault();
      $('#btn-play').click();
      break;
    case 'ArrowRight': if (e.ctrlKey) $('#btn-next').click(); else engine.seek(engine.currentTime + 5); break;
    case 'ArrowLeft': if (e.ctrlKey) $('#btn-prev').click(); else engine.seek(engine.currentTime - 5); break;
    case 'Escape': toggleNowPlaying(false); $('#queue-panel').classList.add('hidden'); break;
  }
});

// ── Mini player ──

function setMini(on) {
  document.body.classList.toggle('mini', on);
  $('#mini-player').classList.toggle('hidden', !on);
  if (on) {
    toggleNowPlaying(false);
    $('#queue-panel').classList.add('hidden');
    updateMiniUi(engine.currentTrack);
  }
  window.auralis.win.mini(on);
}

function updateMiniUi(track) {
  if (!track) return;
  $('#mini-title').textContent = track.title;
  $('#mini-artist').textContent = `${track.artist} — ${track.album}`;
  $('#mini-art').style.backgroundImage = track.artUrl ? `url("${track.artUrl}")` : 'none';
  $('#mini-dur').textContent = fmtTime(track.duration);
}

function updateMiniProgress(time, duration) {
  if (!document.body.classList.contains('mini')) return;
  const d = duration || engine.currentTrack?.duration || 0;
  $('#mini-seek-fill').style.width = (d ? Math.min(100, (time / d) * 100) : 0) + '%';
  $('#mini-time').textContent = fmtTime(time);
  $('#mini-dur').textContent = fmtTime(d);
}

$('#btn-mini').addEventListener('click', () => setMini(true));
$('#mini-restore').addEventListener('click', () => setMini(false));
$('#mini-close').addEventListener('click', () => window.auralis.win.close());
$('#mini-play').addEventListener('click', () => $('#btn-play').click());
$('#mini-prev').addEventListener('click', () => $('#btn-prev').click());
$('#mini-next').addEventListener('click', () => $('#btn-next').click());
$('#mini-seek').addEventListener('pointerdown', (e) => {
  if (!engine.duration) return;
  const rect = $('#mini-seek').getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  engine.seek(frac * engine.duration);
});

// A mouse click leaves the button focused, and any later keypress (Space =
// play/pause) makes Chromium promote that focus to a visible glow ring that
// then sticks. Blur after real pointer clicks; keyboard activation
// (e.detail === 0) keeps its focus ring for accessibility.
document.addEventListener('click', (e) => {
  if (e.detail > 0) e.target.closest('button')?.blur();
});

// ── Window controls ──

$('#win-min').addEventListener('click', () => window.auralis.win.minimize());
$('#win-max').addEventListener('click', () => window.auralis.win.maximize());
$('#win-close').addEventListener('click', () => window.auralis.win.close());

// ── Navigation ──

$$('.nav-item[data-view]').forEach((btn) =>
  btn.addEventListener('click', () => go(btn.dataset.view)));

// ── Boot ────────────────────────────────────────────────────────────────

(async function boot() {
  const [lib, pls, settings, stats, session] = await Promise.all([
    window.auralis.library.get(),
    window.auralis.playlists.get(),
    window.auralis.settings.get(),
    window.auralis.stats.get(),
    window.auralis.session.get(),
  ]);
  state.library = lib;
  state.playlists = pls.playlists || [];
  state.settings = settings || {};
  state.stats = { plays: {}, lastPlayed: {}, ratings: {}, ...stats };
  // after settings:get, which moves credentials from older settings files
  state.lastfm = await window.auralis.lastfm.status().catch(() => state.lastfm);

  // restore settings
  if (settings.volume != null) {
    engine.setVolume(settings.volume);
    volSlider.value = Math.round(settings.volume * 100);
    volSlider.style.setProperty('--vol', volSlider.value + '%');
  }
  if (settings.eqGains) engine.applyEqGains(settings.eqGains);
  if (settings.eqEnabled != null) engine.setEqEnabled(settings.eqEnabled);
  if (settings.gapless != null) engine.gapless = settings.gapless;
  if (settings.replayGain) engine.setReplayGainMode(settings.replayGain);
  if (settings.outputDevice) {
    engine.setOutputDevice(settings.outputDevice).catch(() => {});
  }
  engine.setSpeakerCorrection?.(correctionConfig());
  const bootMode = engineMode();
  let zoneReady = null;
  if (bootMode === 'native') {
    const available = await window.auralis.native.available().catch(() => false);
    if (available) {
      await window.auralis.native.config(nativeConfigPayload());
      await switchEngine('native');
    }
  } else if (bootMode === 'zone') {
    // don't block boot on an offline renderer — connect in the background
    zoneReady = switchEngine('zone').catch(() => {});
  }
  // Restore the previous session (queue + paused playhead) on the now-active
  // engine, unless the user turned it off. With a zone, wait for the renderer
  // handshake: restoring onto the web engine first loaded the track there,
  // and the switch (which snapshots the departing engine when it starts)
  // handed the zone nothing — the restored session was lost.
  if (settings.resumeSession !== false) {
    const restore = async () => {
      // the user may have started something while the renderer connected
      if (engine.currentTrack || state.queue.length) return;
      try { await restoreSession(session); } catch { /* stale/missing session */ }
    };
    if (zoneReady) {
      sessionRestorePending = true;
      zoneReady.then(restore).then(updateTransportUi).finally(() => { sessionRestorePending = false; });
    } else {
      await restore();
    }
  }
  updateEqButton();
  updateTransportUi();
  try {
    iphoneStatus = await window.auralis.iphoneSync.status();
    iphoneListItems = iphoneStatus.list?.items || [];
  } catch { /* sync unavailable */ }
  render();
  pushUpnpSnapshot();
})();
