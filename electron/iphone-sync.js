'use strict';

// ═══════════════════════════════════════════════════════════════════════
// iPhone sync service
//
// The desktop serves; the Auralis iPhone app pulls. The user picks albums,
// playlists, artists and tracks on the desktop; the renderer resolves that
// selection to an ordered list of track ids (it owns smart-playlist
// evaluation) and hands it here. A paired phone on the same LAN fetches the
// manifest, downloads what it lacks, and deletes what's no longer listed.
//
// Pairing: the desktop shows a QR code holding a short-lived one-time code.
// The phone trades it for a per-device bearer token (stored hashed here).
// Discovery: Bonjour (_auralis._tcp, TXT id=<serverId>) so a new DHCP lease
// doesn't strand a paired phone.
//
// Formats: iOS can't play APE, WavPack, DSD, Ogg/Opus or WMA, and cue tracks
// are slices of a disc image, so those are transcoded once into a cache.
// Everything else is served byte-for-byte.
//
// Pure Node (no Electron imports) so it unit-tests under plain node.
// Protocol: docs/iphone-sync-protocol.md
// ═══════════════════════════════════════════════════════════════════════

const http = require('http');
const os = require('os');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream');
const { cueSegmentArgs } = require('./export');

const API_VERSION = 1;
const DEFAULT_PORT = 47720;
const PAIR_TTL_MS = 5 * 60 * 1000;
const PAIR_MAX_FAILURES = 5;
const MAX_BODY = 64 * 1024;
const MAX_LIST_TRACKS = 200000;

// Containers AVFoundation plays natively. .m4a may hold ALAC or AAC — both fine.
const IOS_PLAYABLE = new Set(['.flac', '.m4a', '.alac', '.mp3', '.aac', '.wav', '.aif', '.aiff']);
const MIME = {
  flac: 'audio/flac', m4a: 'audio/mp4', alac: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac',
  wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff',
};

// Output encodings. `ds` = downsample to 16-bit/44.1 kHz (lossless only).
const ENCODINGS = {
  flac: { ext: 'flac', muxer: 'flac', label: 'FLAC',
    args: (ds) => ['-c:a', 'flac', '-compression_level', '5', ...(ds ? ['-ar', '44100', '-sample_fmt', 's16'] : [])] },
  alac: { ext: 'm4a', muxer: 'ipod', label: 'ALAC',
    args: (ds, t) => ['-c:a', 'alac', ...(ds ? ['-ar', '44100', '-sample_fmt', 's16p']
      : t && t.dsd ? ['-ar', '88200', '-sample_fmt', 's32p'] : [])] },
  aac: { ext: 'm4a', muxer: 'ipod', label: 'AAC 256',
    args: () => ['-c:a', 'aac', '-b:a', '256k', ...['-ar', '44100']] },
};

const FORMAT_LABELS = {
  auto: 'Original where the iPhone can play it (recommended)',
  alac: 'Lossless as ALAC',
  aac: 'AAC 256 kbps (smallest)',
};

function defaultFfmpegPath() {
  try {
    const p = require('ffmpeg-static');
    return p && p.includes('app.asar') ? p.replace('app.asar', 'app.asar.unpacked') : p;
  } catch { return null; }
}

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('base64url'); }

// 8 characters from an alphabet without look-alikes (no 0/O, 1/I/L).
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
function pairingCode() {
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (const b of bytes) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return s;
}
function normalizeCode(c) { return String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, ''); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function isLossless(t) {
  if (t.lossless != null) return !!t.lossless;
  return ['.flac', '.wav', '.aif', '.aiff', '.ape', '.wv', '.dsf', '.dff', '.alac'].includes(path.extname(t.path || '').toLowerCase());
}
function isHiRes(t) { return (t.bitsPerSample || 0) > 16 || (t.sampleRate || 0) > 48000; }

// Decide how one track reaches the phone: { kind: 'copy' } or
// { kind: 'transcode', enc }. Pure — unit-tested.
function planTrack(t, format = 'auto', downsample = false) {
  const ext = path.extname(t.path || '').toLowerCase();
  const playable = IOS_PLAYABLE.has(ext);
  const lossless = isLossless(t);
  const losslessEnc = (src) => (src === '.m4a' || src === '.alac' || t.dsd ? 'alac' : 'flac');

  if (format === 'aac') {
    // never re-encode lossy to lossy when the phone can already play it
    if (!lossless && playable && !t.cue) return { kind: 'copy' };
    return { kind: 'transcode', enc: 'aac' };
  }
  if (t.cue) {
    // a slice of a disc image always needs cutting out
    if (!lossless) return { kind: 'transcode', enc: 'aac' };
    if (t.dsd || format === 'alac') return { kind: 'transcode', enc: 'alac' };
    return { kind: 'transcode', enc: 'flac' };
  }
  if (!lossless) return playable ? { kind: 'copy' } : { kind: 'transcode', enc: 'aac' };
  if (format === 'alac') {
    const isAlacAlready = (ext === '.m4a' || ext === '.alac') && !(downsample && isHiRes(t));
    return isAlacAlready ? { kind: 'copy' } : { kind: 'transcode', enc: 'alac' };
  }
  // auto, lossless source
  if (!playable) return { kind: 'transcode', enc: 'alac' };
  if (downsample && isHiRes(t)) return { kind: 'transcode', enc: losslessEnc(ext) };
  return { kind: 'copy' };
}

// Changes whenever the bytes the phone would receive change: the source file,
// the cue span, or the chosen encoding.
function trackVersion(t, plan, downsample) {
  return sha256(JSON.stringify([
    t.path, t.mtime || 0, t.fileSize || 0, t.cue ? [t.cueStart, t.cueEnd] : null,
    plan.kind, plan.enc || null, plan.kind === 'transcode' ? !!downsample : false,
  ])).slice(0, 20);
}

function deliveredExt(t, plan) {
  if (plan.kind === 'copy') return path.extname(t.path).slice(1).toLowerCase();
  return ENCODINGS[plan.enc].ext;
}

function artIdFor(t) { return t.artUrl ? sha256(t.artUrl).slice(0, 16) : null; }

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a.address);
    }
  }
  // private ranges first — those are the ones the phone can reach
  const priv = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  return out.sort((a, b) => Number(priv(b)) - Number(priv(a)));
}

class IphoneSyncService {
  // deps: { dataFile, cacheDir, getLibrary, resolveArtPath(artUrl)->path|null,
  //         ffmpegPath, serverName, appVersion, onChange(status), bonjour (factory|false) }
  constructor(deps) {
    this.deps = deps;
    this.state = null;          // persisted config + devices + list
    this.server = null;
    this.bonjour = null;
    this.pairing = null;        // { code, expiresAt, failures }
    this.jobs = new Map();      // version -> Promise<cachedPath>
    this.queue = [];            // background prepare queue of {track, plan, version}
    this.preparing = 0;
    this.prepareStats = { done: 0, total: 0, failed: 0 };
    this._saveChain = Promise.resolve();
    this._lastSeenDirty = false;
  }

  // ── persistence ────────────────────────────────────────────────────────
  async load() {
    let s = {};
    try { s = JSON.parse(await fsp.readFile(this.deps.dataFile, 'utf8')); } catch { /* first run */ }
    this.state = {
      serverId: s.serverId || crypto.randomUUID(),
      enabled: !!s.enabled,
      port: Number(s.port) || DEFAULT_PORT,
      format: FORMAT_LABELS[s.format] ? s.format : 'auto',
      downsample: !!s.downsample,
      devices: Array.isArray(s.devices) ? s.devices : [],
      list: s.list && Array.isArray(s.list.trackIds) ? s.list : { items: [], trackIds: [], playlists: [] },
    };
    await this._save();
    return this.state;
  }

  _save() {
    const data = JSON.stringify(this.state, null, 1);
    const file = this.deps.dataFile;
    this._saveChain = this._saveChain.catch(() => {}).then(async () => {
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(tmp, data, 'utf8');
      await fsp.rename(tmp, file);
    });
    return this._saveChain;
  }

  // ── config / list ─────────────────────────────────────────────────────
  async setConfig(partial = {}) {
    const s = this.state;
    const before = { enabled: s.enabled, port: s.port, format: s.format, downsample: s.downsample };
    if (typeof partial.enabled === 'boolean') s.enabled = partial.enabled;
    if (partial.format && FORMAT_LABELS[partial.format]) s.format = partial.format;
    if (typeof partial.downsample === 'boolean') s.downsample = partial.downsample;
    if (partial.port != null) {
      const p = Number(partial.port);
      if (Number.isInteger(p) && p >= 1024 && p <= 65535) s.port = p;
    }
    await this._save();
    if (s.enabled !== before.enabled || (s.enabled && s.port !== before.port)) {
      await this.stop();
      if (s.enabled) await this.start();
    }
    if (s.format !== before.format || s.downsample !== before.downsample) this._replan();
    this._changed();
    return this.status();
  }

  // list: { items: [{type, key, label}], trackIds: [..ordered], playlists: [{id, name, trackIds}] }
  async setList(list = {}) {
    const ids = [...new Set((list.trackIds || []).map(String))].slice(0, MAX_LIST_TRACKS);
    const keep = new Set(ids);
    this.state.list = {
      items: (list.items || []).slice(0, 5000).map((i) => ({
        type: String(i.type), key: String(i.key), label: String(i.label || '').slice(0, 200),
      })),
      trackIds: ids,
      playlists: (list.playlists || []).slice(0, 1000).map((p) => ({
        id: String(p.id), name: String(p.name || '').slice(0, 200),
        trackIds: (p.trackIds || []).map(String).filter((id) => keep.has(id)),
      })),
      updatedAt: Date.now(),
    };
    await this._save();
    this._replan();
    this._changed();
    return this.status();
  }

  // The listed tracks that still exist in the library, with their plans.
  // Memoized per (library object, list, format) — a sync downloads files one
  // request at a time and each request needs this.
  _resolved() {
    const lib = this.deps.getLibrary() || { tracks: [] };
    const { format, downsample, list } = this.state;
    const c = this._resolvedCache;
    if (c && c.lib === lib && c.list === list && c.format === format && c.downsample === downsample) return c.out;
    const byId = new Map(lib.tracks.map((t) => [t.id, t]));
    const out = [];
    for (const id of list.trackIds) {
      const t = byId.get(id);
      if (!t || !t.path) continue;
      const plan = planTrack(t, format, downsample);
      out.push({ track: t, plan, version: trackVersion(t, plan, downsample) });
    }
    out.byId = new Map(out.map((r) => [r.track.id, r]));
    this._resolvedCache = { lib, list, format, downsample, out };
    return out;
  }

  // ── pairing & devices ─────────────────────────────────────────────────
  async startPairing() {
    if (!this.state.enabled) await this.setConfig({ enabled: true });
    this.pairing = { code: pairingCode(), expiresAt: Date.now() + PAIR_TTL_MS, failures: 0 };
    const addrs = lanAddresses();
    const q = new URLSearchParams({
      v: String(API_VERSION), id: this.state.serverId, n: this.deps.serverName || 'Auralis',
      p: String(this.state.port), c: this.pairing.code, h: addrs.join(','),
    });
    const payload = `auralis://pair?${q.toString()}`;
    this._changed();
    return { payload, code: this.pairing.code, expiresAt: this.pairing.expiresAt, addresses: addrs, port: this.state.port };
  }

  cancelPairing() { this.pairing = null; this._changed(); }

  async revokeDevice(id) {
    this.state.devices = this.state.devices.filter((d) => d.id !== id);
    await this._save();
    this._changed();
    return this.status();
  }

  _authDevice(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (!m) return null;
    const h = sha256(m[1]);
    const dev = this.state.devices.find((d) => safeEqual(d.tokenHash, h));
    if (dev) {
      dev.lastSeen = Date.now();
      dev.lastAddress = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (!this._lastSeenDirty) {
        this._lastSeenDirty = true;
        setTimeout(() => { this._lastSeenDirty = false; this._save(); this._changed(); }, 3000).unref();
      }
    }
    return dev || null;
  }

  // ── status for the UI ─────────────────────────────────────────────────
  status() {
    const s = this.state;
    const resolved = s ? this._resolved() : [];
    return {
      enabled: s.enabled,
      running: !!this.server,
      port: s.port,
      addresses: lanAddresses(),
      serverId: s.serverId,
      format: s.format,
      formats: FORMAT_LABELS,
      downsample: s.downsample,
      pairing: this.pairing && this.pairing.expiresAt > Date.now()
        ? { code: this.pairing.code, expiresAt: this.pairing.expiresAt } : null,
      devices: s.devices.map((d) => ({
        id: d.id, name: d.name, model: d.model || null, createdAt: d.createdAt,
        lastSeen: d.lastSeen || null, lastAddress: d.lastAddress || null, report: d.report || null,
      })),
      list: {
        items: s.list.items,
        trackCount: resolved.length,
        missing: s.list.trackIds.length - resolved.length,
        transcodeCount: resolved.filter((r) => r.plan.kind === 'transcode').length,
        approxBytes: resolved.reduce((n, r) => n + (r.plan.kind === 'copy' ? (r.track.fileSize || 0)
          : Math.round((r.track.duration || 0) * (r.plan.enc === 'aac' ? 32000 : 110000))), 0),
      },
      prepare: { ...this.prepareStats, active: this.preparing, queued: this.queue.length },
    };
  }

  _changed() { try { this.deps.onChange?.(this.status()); } catch { /* UI gone */ } }

  // The library was rescanned or re-analyzed: source files, paths or mtimes
  // may have changed, so plans/versions do too. (_resolved's memo is keyed on
  // the library object, which the caller has already swapped.)
  libraryChanged() {
    if (!this.state) return;
    this._replan();
    this._changed();
  }

  // ── transcode cache ───────────────────────────────────────────────────
  _cachePath(version, ext) { return path.join(this.deps.cacheDir, `${version}.${ext}`); }

  // Resolve to the path of the bytes to serve for a resolved entry,
  // transcoding into the cache first if needed. Concurrent callers share.
  async ensureFile({ track, plan, version }) {
    if (plan.kind === 'copy') return track.path;
    const enc = ENCODINGS[plan.enc];
    const out = this._cachePath(version, enc.ext);
    try { if ((await fsp.stat(out)).size > 0) return out; } catch { /* not cached */ }
    if (!this.jobs.has(version)) {
      const job = this._transcode(track, plan, out).finally(() => this.jobs.delete(version));
      this.jobs.set(version, job);
    }
    return this.jobs.get(version);
  }

  async _transcode(track, plan, out) {
    const ffmpeg = this.deps.ffmpegPath !== undefined ? this.deps.ffmpegPath : defaultFfmpegPath();
    if (!ffmpeg) throw new Error('Bundled ffmpeg is unavailable on this install');
    const enc = ENCODINGS[plan.enc];
    await fsp.mkdir(path.dirname(out), { recursive: true });
    const part = `${out}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part`;
    const { inputArgs, outputArgs } = cueSegmentArgs(track, enc.muxer);
    const args = ['-y', '-v', 'error', ...inputArgs, '-i', track.path, '-map', '0:a:0', '-map_metadata', '0',
      ...outputArgs, ...enc.args(!!this.state.downsample, track), '-f', enc.muxer, part];
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      try { os.setPriority(child.pid, 10); } catch { /* not permitted — fine */ }
      let err = '';
      child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve()
        : reject(new Error(err.trim().split('\n').pop() || `ffmpeg exited with code ${code}`))));
    }).catch(async (e) => { await fsp.unlink(part).catch(() => {}); throw e; });
    await fsp.rename(part, out);
    return out;
  }

  // Re-plan after the list/format changed: drop cache files nothing needs any
  // more and warm the cache for transcodes in the background (one at a time,
  // at low priority, so it never competes with playback).
  _replan() {
    const resolved = this._resolved();
    const needed = new Set(resolved.filter((r) => r.plan.kind === 'transcode').map((r) => r.version));
    this._pruneCache(needed).catch(() => {});
    this.queue = this.state.enabled ? resolved.filter((r) => r.plan.kind === 'transcode') : [];
    this.prepareStats = { done: 0, total: this.queue.length, failed: 0 };
    this._pump();
  }

  async _pruneCache(needed) {
    let names = [];
    try { names = await fsp.readdir(this.deps.cacheDir); } catch { return; }
    for (const n of names) {
      const version = n.split('.')[0];
      if (!needed.has(version) && !this.jobs.has(version)) {
        await fsp.unlink(path.join(this.deps.cacheDir, n)).catch(() => {});
      }
    }
  }

  _pump() {
    if (this.preparing > 0 || !this.queue.length) { this._changed(); return; }
    const entry = this.queue.shift();
    this.preparing++;
    this.ensureFile(entry)
      .then(() => { this.prepareStats.done++; })
      .catch(() => { this.prepareStats.done++; this.prepareStats.failed++; })
      .finally(() => { this.preparing--; this._pump(); });
  }

  // ── HTTP server ───────────────────────────────────────────────────────
  async start() {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        try { this._json(res, 500, { error: 'internal', message: err.message }); } catch { /* gone */ }
      });
    });
    server.headersTimeout = 15000;
    server.requestTimeout = 0; // downloads of large files can take a while
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.state.port, '0.0.0.0', resolve);
      });
    } catch (err) {
      server.close();
      throw err;
    }
    this.server = server;
    this._advertise();
    this._replan();
    this._changed();
  }

  _advertise() {
    if (this.deps.bonjour === false) return;
    try {
      const Bonjour = this.deps.bonjour || require('bonjour-service').Bonjour;
      this.bonjour = new Bonjour();
      this.bonjour.publish({
        name: `${this.deps.serverName || 'Auralis'} (${this.state.serverId.slice(0, 4)})`,
        type: 'auralis', protocol: 'tcp', port: this.state.port,
        txt: { id: this.state.serverId, v: String(API_VERSION) },
      });
    } catch { this.bonjour = null; /* discovery is a convenience; the QR has addresses */ }
  }

  async stop() {
    this.queue = [];
    if (this.bonjour) {
      try { await new Promise((r) => this.bonjour.unpublishAll(() => r())); } catch { /* fine */ }
      try { this.bonjour.destroy(); } catch { /* fine */ }
      this.bonjour = null;
    }
    if (this.server) {
      const s = this.server;
      this.server = null;
      await new Promise((r) => s.close(() => r()));
      s.closeAllConnections?.();
    }
    this._changed();
  }

  _json(res, code, obj) {
    const body = Buffer.from(JSON.stringify(obj));
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
  }

  _readBody(req) {
    return new Promise((resolve) => {
      let data = '';
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      req.on('data', (c) => {
        if (done) return;
        data += c;
        if (data.length > MAX_BODY) { finish(null); req.destroy(); }
      });
      req.on('end', () => finish(data));
      req.on('error', () => finish(null));
      req.on('close', () => finish(null));
    });
  }

  async _handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/api/v1/info' && req.method === 'GET') {
      return this._json(res, 200, {
        app: 'auralis', apiVersion: API_VERSION, serverId: this.state.serverId,
        name: this.deps.serverName || 'Auralis', version: this.deps.appVersion || null,
        pairingOpen: !!(this.pairing && this.pairing.expiresAt > Date.now()),
      });
    }
    if (p === '/api/v1/pair' && req.method === 'POST') return this._pair(req, res);

    const dev = this._authDevice(req);
    if (!dev) return this._json(res, 401, { error: 'unauthorized' });

    if (p === '/api/v1/manifest' && req.method === 'GET') return this._manifest(res);
    if (p === '/api/v1/report' && req.method === 'POST') {
      const body = await this._readBody(req);
      if (body == null) return;
      let r = {};
      try { r = JSON.parse(body || '{}'); } catch { return this._json(res, 400, { error: 'bad json' }); }
      dev.report = {
        at: Date.now(),
        haveCount: Number(r.haveCount) || 0, totalCount: Number(r.totalCount) || 0,
        bytes: Number(r.bytes) || 0, freeBytes: r.freeBytes != null ? Number(r.freeBytes) : null,
        failed: Number(r.failed) || 0, state: String(r.state || '').slice(0, 40),
      };
      if (r.deviceName) dev.name = String(r.deviceName).slice(0, 80);
      await this._save();
      this._changed();
      return this._json(res, 200, { ok: true });
    }
    let m = /^\/api\/v1\/tracks\/([^/]+)\/file$/.exec(p);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) return this._serveTrack(req, res, decodeURIComponent(m[1]));
    m = /^\/api\/v1\/art\/([0-9a-f]{16})$/.exec(p);
    if (m && req.method === 'GET') return this._serveArt(req, res, m[1]);
    return this._json(res, 404, { error: 'not found' });
  }

  async _pair(req, res) {
    const body = await this._readBody(req);
    if (body == null) return;
    let r;
    try { r = JSON.parse(body); } catch { return this._json(res, 400, { error: 'bad json' }); }
    const pr = this.pairing;
    if (!pr || pr.expiresAt <= Date.now()) return this._json(res, 403, { error: 'pairing_closed' });
    if (!safeEqual(normalizeCode(r.code), pr.code)) {
      pr.failures++;
      if (pr.failures >= PAIR_MAX_FAILURES) this.pairing = null; // brute force guard
      this._changed();
      return this._json(res, 403, { error: 'bad_code' });
    }
    const token = randomToken();
    const id = String(r.deviceId || crypto.randomUUID()).slice(0, 64);
    this.state.devices = this.state.devices.filter((d) => d.id !== id); // re-pair replaces
    this.state.devices.push({
      id, name: String(r.deviceName || 'iPhone').slice(0, 80), model: r.model ? String(r.model).slice(0, 40) : null,
      tokenHash: sha256(token), createdAt: Date.now(), lastSeen: Date.now(),
    });
    this.pairing = null; // one code, one phone
    await this._save();
    this._changed();
    return this._json(res, 200, {
      token, serverId: this.state.serverId, name: this.deps.serverName || 'Auralis', apiVersion: API_VERSION,
    });
  }

  async _manifest(res) {
    const resolved = this._resolved();
    const tracks = [];
    for (const r of resolved) {
      const t = r.track;
      const ext = deliveredExt(t, r.plan);
      let size = null;
      if (r.plan.kind === 'copy') size = t.fileSize || null;
      else {
        try { size = (await fsp.stat(this._cachePath(r.version, ext))).size; } catch { /* not yet transcoded */ }
      }
      tracks.push({
        id: t.id, version: r.version, ext, mime: MIME[ext] || 'application/octet-stream', size,
        title: t.title || '', artist: t.artist || '', album: t.album || '', albumArtist: t.albumArtist || t.artist || '',
        trackNo: t.trackNo || null, discNo: t.discNo || null, year: t.year || null, genre: t.genre || '',
        duration: t.duration || 0, artId: artIdFor(t),
        replayGainTrack: t.replayGainTrack ?? null, replayGainAlbum: t.replayGainAlbum ?? null,
        source: { codec: t.codec || null, sampleRate: t.sampleRate || null, bitsPerSample: t.bitsPerSample || null, lossless: isLossless(t) },
        delivered: r.plan.kind === 'copy' ? 'original' : ENCODINGS[r.plan.enc].label,
      });
    }
    const listed = new Set(tracks.map((t) => t.id));
    return this._json(res, 200, {
      apiVersion: API_VERSION, serverId: this.state.serverId, name: this.deps.serverName || 'Auralis',
      generatedAt: Date.now(), format: this.state.format, downsample: this.state.downsample,
      tracks,
      playlists: this.state.list.playlists.map((pl) => ({ ...pl, trackIds: pl.trackIds.filter((id) => listed.has(id)) })),
    });
  }

  async _serveTrack(req, res, id) {
    const entry = this._resolved().byId.get(id);
    if (!entry) return this._json(res, 404, { error: 'not in sync list' });
    let file;
    try { file = await this.ensureFile(entry); } catch (err) {
      return this._json(res, 500, { error: 'transcode_failed', message: err.message });
    }
    let stat;
    try { stat = await fsp.stat(file); } catch { return this._json(res, 404, { error: 'file missing' }); }
    const ext = deliveredExt(entry.track, entry.plan);
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Accept-Ranges': 'bytes', ETag: `"${entry.version}"`, 'Cache-Control': 'no-store',
      'X-Auralis-Version': entry.version,
    };
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    let start = 0; let end = stat.size - 1; let code = 200;
    if (range && (range[1] || range[2])) {
      if (range[1]) { start = parseInt(range[1], 10); if (range[2]) end = Math.min(parseInt(range[2], 10), stat.size - 1); }
      else start = Math.max(0, stat.size - parseInt(range[2], 10));
      if (start >= stat.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      code = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(code, headers);
    if (req.method === 'HEAD') return res.end();
    pipeline(fs.createReadStream(file, { start, end }), res, () => {});
  }

  async _serveArt(req, res, artId) {
    const entry = this._resolved().find((r) => artIdFor(r.track) === artId);
    const file = entry && this.deps.resolveArtPath(entry.track.artUrl);
    if (!file) return this._json(res, 404, { error: 'no art' });
    let stat;
    try { stat = await fsp.stat(file); } catch { return this._json(res, 404, { error: 'no art' }); }
    res.writeHead(200, {
      'Content-Type': /\.png$/i.test(file) ? 'image/png' : 'image/jpeg',
      'Content-Length': stat.size, 'Cache-Control': 'no-store',
    });
    pipeline(fs.createReadStream(file), res, () => {});
  }
}

module.exports = {
  IphoneSyncService, planTrack, trackVersion, deliveredExt, normalizeCode, lanAddresses,
  API_VERSION, DEFAULT_PORT, FORMAT_LABELS, IOS_PLAYABLE,
};
