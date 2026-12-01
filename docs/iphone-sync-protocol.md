# Auralis iPhone sync protocol (v1)

The desktop app (Windows or macOS) serves; the iPhone pulls. Everything runs
over plain HTTP on the local network — nothing leaves the LAN, and the server
only answers while **iPhone Sync** is switched on in Settings.

Server implementation: `electron/iphone-sync.js`. Client: `ios/Auralis/Sync/`.

## Discovery

- Bonjour service type `_auralis._tcp`, default port **47720**.
- TXT record: `id=<serverId>` (stable random hex per desktop install), `v=1`.
- The phone remembers the `serverId` it paired with and resolves whichever
  advertised service carries that id; the IP can change between syncs. It
  also remembers the last working `host:port` and tries that first, so sync
  still works on networks that block multicast.

## Pairing

The desktop shows a QR code for 5 minutes:

```
auralis://pair?v=1&id=<serverId>&n=<server name>&p=<port>&c=<CODE>&h=<ip1>,<ip2>
```

`c` is an 8-character code from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (shown as
`XXXX-XXXX`; clients strip spaces and dashes and upper-case it). `h` lists the
PC's LAN addresses, private ranges first. Manual entry uses the same code plus
an address typed by the user.

```
POST /api/v1/pair
{ "code": "ABCD2345", "deviceId": "<stable uuid>", "deviceName": "Sam's iPhone", "model": "iPhone15,2" }

200 { "token": "<bearer token>", "serverId": "…", "name": "…", "apiVersion": 1 }
403 { "error": "pairing_closed" }   no code active, or it expired
403 { "error": "bad_code" }         five wrong codes close pairing
```

A code pairs exactly one phone. Pairing again with the same `deviceId`
replaces the old token. The desktop stores only a hash of the token; the
phone keeps it in the Keychain.

## Authenticated requests

Every other endpoint needs `Authorization: Bearer <token>`. `401` means the
device was unpaired on the PC — the phone should drop the token and ask the
user to pair again (downloaded music stays playable).

### `GET /api/v1/info` (no auth)

```
{ "app": "auralis", "apiVersion": 1, "serverId": "…", "name": "…", "version": "2.2.0", "pairingOpen": false }
```

Used to probe a remembered address and confirm it is the right PC.

### `GET /api/v1/manifest`

The complete sync list, in display order.

```
{
  "apiVersion": 1, "serverId": "…", "name": "…", "generatedAt": 1764590000000,
  "format": "auto" | "alac" | "aac", "downsample": false,
  "tracks": [{
    "id": "…",                // stable library id
    "version": "…",           // changes when the file, cue span or format changes
    "ext": "flac" | "m4a" | "mp3" | "aac" | "wav" | "aif" | "aiff" | "alac",
    "mime": "audio/flac",
    "size": 12345678 | null,  // null until a conversion has run
    "title": "…", "artist": "…", "album": "…", "albumArtist": "…",
    "trackNo": 1 | null, "discNo": 1 | null, "year": 1999 | null, "genre": "…",
    "duration": 241.3,
    "artId": "0123456789abcdef" | …,
    "replayGainTrack": -6.2 | null, "replayGainAlbum": -7.0 | null,
    "source": { "codec": "APE", "sampleRate": 96000, "bitsPerSample": 24, "lossless": true },
    "delivered": "original" | "FLAC" | "ALAC" | "AAC 256"
  }],
  "playlists": [{ "id": "…", "name": "…", "trackIds": ["…"] }]
}
```

Client rules:

- Download every track whose `id` is missing locally or whose `version`
  differs from the stored one. Store the file as `<id>.<ext>`.
- Delete local tracks whose `id` is not in the manifest.
- Playlists are replaced wholesale by the manifest's list.

### `GET|HEAD /api/v1/tracks/{id}/file`

The audio file. Supports `Range` (`206`, `416`), and sends `ETag: "<version>"`
and `X-Auralis-Version`. Conversions happen on first request, so the
response can take a while to start for an uncached converted track. Errors:
`404 not in sync list`, `500 transcode_failed`.

### `GET /api/v1/art/{artId}`

JPEG or PNG cover art; `404` when the track has none.

### `POST /api/v1/report`

Sent after each sync so the desktop can show progress.

```
{ "haveCount": 120, "totalCount": 124, "bytes": 3400000000, "freeBytes": 51000000000,
  "failed": 4, "state": "done" | "partial" | "syncing", "deviceName": "Sam's iPhone" }
200 { "ok": true }
```

## Formats

The phone only ever receives files AVFoundation can play: FLAC, ALAC/AAC in
`.m4a`, MP3, AAC, WAV, AIFF. APE, WavPack, DSD, Ogg, Opus, WMA and cue-sheet
tracks are converted on the desktop (FLAC or ALAC for lossless sources, AAC
256 for lossy) and cached under the app's data folder.
