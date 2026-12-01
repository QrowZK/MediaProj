'use strict';

// iPhone sync: format planning (pure) and the full protocol against a real
// server, driven by a fake phone client, with real ffmpeg-made audio files.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const { IphoneSyncService, planTrack, normalizeCode } = require('../electron/iphone-sync');

// ── pure planning ────────────────────────────────────────────────────────

const T = (over) => ({ id: 'x', path: '/m/a.flac', lossless: true, bitsPerSample: 16, sampleRate: 44100, ...over });

test('planTrack: auto keeps what the iPhone plays, converts what it cannot', () => {
  assert.deepEqual(planTrack(T(), 'auto'), { kind: 'copy' });
  assert.deepEqual(planTrack(T({ path: '/m/a.m4a' }), 'auto'), { kind: 'copy' });
  assert.deepEqual(planTrack(T({ path: '/m/a.wav' }), 'auto'), { kind: 'copy' });
  assert.deepEqual(planTrack(T({ path: '/m/a.mp3', lossless: false }), 'auto'), { kind: 'copy' });
  assert.deepEqual(planTrack(T({ path: '/m/a.ape' }), 'auto'), { kind: 'transcode', enc: 'alac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.wv' }), 'auto'), { kind: 'transcode', enc: 'alac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.dsf', dsd: true }), 'auto'), { kind: 'transcode', enc: 'alac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.ogg', lossless: false }), 'auto'), { kind: 'transcode', enc: 'aac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.opus', lossless: false }), 'auto'), { kind: 'transcode', enc: 'aac' });
});

test('planTrack: cue tracks are always cut out of the disc image', () => {
  assert.deepEqual(planTrack(T({ cue: true }), 'auto'), { kind: 'transcode', enc: 'flac' });
  assert.deepEqual(planTrack(T({ cue: true }), 'alac'), { kind: 'transcode', enc: 'alac' });
  assert.deepEqual(planTrack(T({ cue: true, path: '/m/a.mp3', lossless: false }), 'auto'), { kind: 'transcode', enc: 'aac' });
  assert.deepEqual(planTrack(T({ cue: true, path: '/m/a.dsf', dsd: true }), 'auto'), { kind: 'transcode', enc: 'alac' });
});

test('planTrack: downsample only touches hi-res lossless; aac never re-encodes playable lossy', () => {
  assert.deepEqual(planTrack(T(), 'auto', true), { kind: 'copy' });
  assert.deepEqual(planTrack(T({ bitsPerSample: 24, sampleRate: 96000 }), 'auto', true), { kind: 'transcode', enc: 'flac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.m4a', bitsPerSample: 24 }), 'auto', true), { kind: 'transcode', enc: 'alac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.mp3', lossless: false }), 'aac'), { kind: 'copy' });
  assert.deepEqual(planTrack(T(), 'aac'), { kind: 'transcode', enc: 'aac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.m4a' }), 'alac'), { kind: 'copy' });
  assert.deepEqual(planTrack(T(), 'alac'), { kind: 'transcode', enc: 'alac' });
  assert.deepEqual(planTrack(T({ path: '/m/a.mp3', lossless: false }), 'alac'), { kind: 'copy' });
});

test('normalizeCode tolerates spacing, dashes and case', () => {
  assert.equal(normalizeCode('ab cd-ef 23'), 'ABCDEF23');
});

// ── protocol, end to end ─────────────────────────────────────────────────

function ff(args) { execFileSync(ffmpegPath, ['-y', '-v', 'error', ...args]); }
function probe(file) {
  try { execFileSync(ffmpegPath, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { return e.stderr.toString(); }
  return '';
}
function durationOf(info) {
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(info);
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null;
}

function request(port, method, p, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        if (/json/.test(res.headers['content-type'] || '')) { try { json = JSON.parse(buf); } catch { /* not json */ } }
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('pairing, manifest, downloads, art, report and revoke against a real server', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auralis-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const music = path.join(root, 'music');
  fs.mkdirSync(music);
  const f = (n) => path.join(music, n);
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-ar', '44100', '-ac', '2', f('a.flac')]);
  ff(['-f', 'lavfi', '-i', 'sine=frequency=550:duration=3', '-ar', '44100', '-ac', '2', '-c:a', 'wavpack', f('b.wv')]);
  ff(['-f', 'lavfi', '-i', 'sine=frequency=660:duration=3', '-ar', '48000', '-ac', '2', '-c:a', 'libopus', f('c.opus')]);
  ff(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', f('d.mp3')]);
  // a 9 s disc image: three 3 s tones; track 2 is the cue slice [3, 6)
  ff(['-f', 'lavfi', '-i', 'sine=frequency=200:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=800:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=1600:duration=3', '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1', '-ar', '44100', '-ac', '2', f('disc.flac')]);
  const art = path.join(root, 'art.jpg');
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1', '-frames:v', '1', art]);
  const st = (p) => fs.statSync(p);

  const base = { albumArtist: 'Artist', artist: 'Artist', album: 'Album', duration: 3, artUrl: 'auralis://media/art' };
  const lib = {
    tracks: [
      { ...base, id: 'a', path: f('a.flac'), title: 'A', trackNo: 1, lossless: true, bitsPerSample: 16, sampleRate: 44100, mtime: st(f('a.flac')).mtimeMs, fileSize: st(f('a.flac')).size },
      { ...base, id: 'b', path: f('b.wv'), title: 'B', trackNo: 2, lossless: true, bitsPerSample: 16, sampleRate: 44100, mtime: 1, fileSize: st(f('b.wv')).size },
      { ...base, id: 'c', path: f('c.opus'), title: 'C', trackNo: 3, lossless: false, mtime: 1, fileSize: st(f('c.opus')).size },
      { ...base, id: 'd', path: f('d.mp3'), title: 'D', trackNo: 4, lossless: false, mtime: 1, fileSize: st(f('d.mp3')).size },
      { ...base, id: 'e', path: f('disc.flac'), title: 'E (cue)', trackNo: 5, lossless: true, bitsPerSample: 16, sampleRate: 44100,
        cue: true, cueStart: 3, cueEnd: 6, mtime: 1, fileSize: st(f('disc.flac')).size },
      { ...base, id: 'z', path: f('a.flac'), title: 'Not listed', mtime: 1 },
    ],
  };

  const changes = [];
  const svc = new IphoneSyncService({
    dataFile: path.join(root, 'iphone-sync.json'), cacheDir: path.join(root, 'cache'),
    getLibrary: () => lib, resolveArtPath: (u) => (u === 'auralis://media/art' ? art : null),
    ffmpegPath, serverName: 'Test PC', appVersion: '9.9.9', onChange: (s) => changes.push(s), bonjour: false,
  });
  await svc.load();
  // port 0 → OS picks a free one
  svc.state.port = 0;
  await svc.setConfig({ enabled: true });
  const port = svc.server.address().port;
  t.after(() => svc.stop());

  await svc.setList({
    items: [{ type: 'album', key: 'artist::album', label: 'Album' }],
    trackIds: ['a', 'b', 'c', 'd', 'e', 'missing'],
    playlists: [{ id: 'p1', name: 'Mix', trackIds: ['d', 'a', 'z'] }],
  });

  // info is open; everything else needs a token
  const info = await request(port, 'GET', '/api/v1/info');
  assert.equal(info.status, 200);
  assert.equal(info.json.app, 'auralis');
  assert.equal(info.json.serverId, svc.state.serverId);
  assert.equal((await request(port, 'GET', '/api/v1/manifest')).status, 401);
  assert.equal((await request(port, 'GET', '/api/v1/manifest', { token: 'nope' })).status, 401);

  // pairing: closed until started; wrong codes count toward a lockout
  assert.equal((await request(port, 'POST', '/api/v1/pair', { body: { code: 'X' } })).json.error, 'pairing_closed');
  const pr = await svc.startPairing();
  assert.match(pr.payload, /^auralis:\/\/pair\?/);
  const q = new URL(pr.payload).searchParams;
  assert.equal(q.get('c'), pr.code);
  assert.equal(q.get('id'), svc.state.serverId);
  for (let i = 0; i < 4; i++) {
    assert.equal((await request(port, 'POST', '/api/v1/pair', { body: { code: 'WRONGWRONG' } })).json.error, 'bad_code');
  }
  // the right code still works after 4 misses (lowercase + spaces accepted)
  const spaced = pr.code.toLowerCase().replace(/(.{4})/, '$1 ');
  const paired = await request(port, 'POST', '/api/v1/pair', { body: { code: spaced, deviceId: 'phone-1', deviceName: "Sam's iPhone", model: 'iPhone15,2' } });
  assert.equal(paired.status, 200, JSON.stringify(paired.json));
  const token = paired.json.token;
  assert.ok(token.length >= 40);
  // one code, one phone
  assert.equal((await request(port, 'POST', '/api/v1/pair', { body: { code: pr.code } })).json.error, 'pairing_closed');
  // token stored hashed only
  assert.ok(!fs.readFileSync(path.join(root, 'iphone-sync.json'), 'utf8').includes(token));
  assert.equal(svc.status().devices[0].name, "Sam's iPhone");

  // lockout after 5 wrong codes
  await svc.startPairing();
  for (let i = 0; i < 5; i++) await request(port, 'POST', '/api/v1/pair', { body: { code: 'WRONGWRONG' } });
  assert.equal(svc.status().pairing, null);

  // manifest
  const man = await request(port, 'GET', '/api/v1/manifest', { token });
  assert.equal(man.status, 200);
  const byId = Object.fromEntries(man.json.tracks.map((x) => [x.id, x]));
  assert.deepEqual(man.json.tracks.map((x) => x.id), ['a', 'b', 'c', 'd', 'e'], 'listed order, missing dropped, unlisted absent');
  assert.equal(byId.a.ext, 'flac'); assert.equal(byId.a.delivered, 'original');
  assert.equal(byId.b.ext, 'm4a'); assert.equal(byId.b.delivered, 'ALAC');
  assert.equal(byId.c.ext, 'm4a'); assert.equal(byId.c.delivered, 'AAC 256');
  assert.equal(byId.d.ext, 'mp3'); assert.equal(byId.d.delivered, 'original');
  assert.equal(byId.e.ext, 'flac'); assert.equal(byId.e.delivered, 'FLAC');
  assert.ok(byId.a.artId && byId.a.artId === byId.b.artId);
  assert.deepEqual(man.json.playlists, [{ id: 'p1', name: 'Mix', trackIds: ['d', 'a'] }], 'unlisted dropped from playlists');

  // downloads: right codec, right content, right length
  const dl = path.join(root, 'phone');
  fs.mkdirSync(dl);
  const expect = { a: ['flac', 3], b: ['alac', 3], c: ['aac', 3], d: ['mp3', 3], e: ['flac', 3] };
  for (const [id, [codec, secs]] of Object.entries(expect)) {
    const r = await request(port, 'GET', `/api/v1/tracks/${id}/file`, { token });
    assert.equal(r.status, 200, id);
    assert.equal(r.headers['x-auralis-version'], byId[id].version);
    assert.equal(Number(r.headers['content-length']), r.buf.length);
    const out = path.join(dl, `${id}.${byId[id].ext}`);
    fs.writeFileSync(out, r.buf);
    const pi = probe(out);
    assert.match(pi, new RegExp(`Audio: ${codec}`), `${id}: ${pi.slice(0, 300)}`);
    assert.ok(Math.abs(durationOf(pi) - secs) < 0.1, `${id} duration ${durationOf(pi)}`);
  }
  // the original is served byte for byte
  assert.ok(fs.readFileSync(path.join(dl, 'a.flac')).equals(fs.readFileSync(f('a.flac'))));
  // the cue slice holds track 2's 800 Hz tone, not the disc's start
  const pcm = execFileSync(ffmpegPath, ['-v', 'error', '-i', path.join(dl, 'e.flac'), '-ac', '1', '-f', 'f32le', '-']);
  const s = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
  let z = 0; for (let i = 4411; i < 44100 * 2; i++) if ((s[i - 1] < 0) !== (s[i] < 0)) z++;
  const hz = z / 2 / ((44100 * 2 - 4411) / 44100);
  assert.ok(Math.abs(hz - 800) < 15, `cue slice tone ${hz} Hz`);

  // after transcoding, the manifest reports exact sizes
  const man2 = await request(port, 'GET', '/api/v1/manifest', { token });
  for (const x of man2.json.tracks) assert.equal(x.size, fs.statSync(path.join(dl, `${x.id}.${x.ext}`)).size, x.id);

  // range requests (resume an interrupted download)
  const full = fs.readFileSync(path.join(dl, 'b.m4a'));
  const part = await request(port, 'GET', '/api/v1/tracks/b/file', { token, headers: { Range: 'bytes=100-' } });
  assert.equal(part.status, 206);
  assert.ok(part.buf.equals(full.subarray(100)));
  assert.equal((await request(port, 'GET', '/api/v1/tracks/b/file', { token, headers: { Range: `bytes=${full.length}-` } })).status, 416);

  // an unlisted track is not served, even though it's in the library
  assert.equal((await request(port, 'GET', '/api/v1/tracks/z/file', { token })).status, 404);

  // art
  const a = await request(port, 'GET', `/api/v1/art/${byId.a.artId}`, { token });
  assert.equal(a.status, 200);
  assert.equal(a.headers['content-type'], 'image/jpeg');
  assert.ok(a.buf.equals(fs.readFileSync(art)));

  // report shows up in desktop status
  assert.equal((await request(port, 'POST', '/api/v1/report', { token, body: { haveCount: 5, totalCount: 5, bytes: 123, state: 'synced' } })).status, 200);
  assert.equal(svc.status().devices[0].report.haveCount, 5);

  // changing the format changes versions (so the phone re-downloads) and prunes the cache
  const v1 = byId.a.version;
  await svc.setConfig({ format: 'aac' });
  const man3 = await request(port, 'GET', '/api/v1/manifest', { token });
  const a3 = man3.json.tracks.find((x) => x.id === 'a');
  assert.notEqual(a3.version, v1);
  assert.equal(a3.ext, 'm4a');
  assert.equal(man3.json.tracks.find((x) => x.id === 'd').delivered, 'original', 'mp3 is not re-encoded');
  // the background warm-up transcodes everything that needs it
  for (let i = 0; i < 100 && (svc.status().prepare.active || svc.status().prepare.queued); i++) await new Promise((r) => setTimeout(r, 100));
  const cached = fs.readdirSync(path.join(root, 'cache'));
  const needed = man3.json.tracks.filter((x) => x.delivered !== 'original').map((x) => `${x.version}.${x.ext}`).sort();
  assert.deepEqual(cached.filter((n) => !n.endsWith('.part')).sort(), needed, 'cache holds exactly the current transcodes');

  // revoking the device locks it out
  await svc.revokeDevice('phone-1');
  assert.equal((await request(port, 'GET', '/api/v1/manifest', { token })).status, 401);

  // state survives a restart
  const svc2 = new IphoneSyncService({ dataFile: path.join(root, 'iphone-sync.json'), cacheDir: path.join(root, 'cache'), getLibrary: () => lib, resolveArtPath: () => null, ffmpegPath, bonjour: false });
  await svc2.load();
  assert.equal(svc2.state.serverId, svc.state.serverId);
  assert.equal(svc2.state.format, 'aac');
  assert.deepEqual(svc2.state.list.trackIds, ['a', 'b', 'c', 'd', 'e', 'missing']);
  assert.ok(changes.length > 0, 'UI change notifications fired');
});

test('oversized request bodies are refused', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auralis-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const svc = new IphoneSyncService({ dataFile: path.join(root, 's.json'), cacheDir: path.join(root, 'c'), getLibrary: () => ({ tracks: [] }), resolveArtPath: () => null, ffmpegPath, bonjour: false });
  await svc.load();
  svc.state.port = 0;
  await svc.setConfig({ enabled: true });
  t.after(() => svc.stop());
  await svc.startPairing();
  const port = svc.server.address().port;
  const r = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/v1/pair', method: 'POST' }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('reset'));
    req.end(Buffer.alloc(200 * 1024, 0x41));
  });
  assert.ok(r === 'reset' || r >= 400, String(r));
  assert.ok(svc.status().pairing, 'a junk body does not consume the pairing window');
});
