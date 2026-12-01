import XCTest
@testable import Auralis

final class SyncPlannerTests: XCTestCase {
    private func track(_ id: String, _ version: String, size: Int64? = 100) -> RemoteTrack {
        RemoteTrack(id: id, version: version, ext: "flac", mime: "audio/flac", size: size,
                    title: id, artist: "A", album: "B", albumArtist: "A",
                    trackNo: nil, discNo: nil, year: nil, genre: nil, duration: 60,
                    artId: nil, replayGainTrack: nil, replayGainAlbum: nil, source: nil, delivered: "original")
    }

    func testNewChangedKeptAndRemoved() {
        let remote = [track("a", "1"), track("b", "2"), track("c", "1", size: nil)]
        let local = ["a": "1", "b": "1", "gone": "9"]
        let plan = SyncPlanner.plan(remote: remote, local: local)
        XCTAssertEqual(plan.keep.map(\.id), ["a"])
        XCTAssertEqual(plan.download.map(\.id), ["b", "c"])
        XCTAssertEqual(plan.delete, ["gone"])
        XCTAssertEqual(plan.knownDownloadBytes, 100)
        XCTAssertEqual(plan.unknownSizeCount, 1)
    }

    func testDuplicatesInManifestAreIgnored() {
        let plan = SyncPlanner.plan(remote: [track("a", "1"), track("a", "1")], local: [:])
        XCTAssertEqual(plan.download.map(\.id), ["a"])
    }

    func testEmptyManifestDeletesEverything() {
        let plan = SyncPlanner.plan(remote: [], local: ["x": "1", "y": "1"])
        XCTAssertEqual(plan.delete, ["x", "y"])
        XCTAssertTrue(plan.download.isEmpty)
    }

    func testFileNameIsSafe() {
        var t = track("../../etc/passwd", "1")
        t.ext = "m4a"
        XCTAssertEqual(t.fileName, "______etc_passwd.m4a")
        XCTAssertFalse(t.fileName.contains("/"))
    }

    func testQualityLabel() {
        var t = track("a", "1")
        t.source = .init(codec: "APE", sampleRate: 96000, bitsPerSample: 24, lossless: true)
        t.delivered = "ALAC"
        XCTAssertEqual(t.qualityLabel, "APE · 24-bit / 96 kHz · as ALAC")
        t.source = .init(codec: "FLAC", sampleRate: 44100, bitsPerSample: 16, lossless: true)
        t.delivered = "original"
        XCTAssertEqual(t.qualityLabel, "FLAC · 16-bit / 44.1 kHz")
    }
}

final class PairingPayloadTests: XCTestCase {
    func testParsesDesktopQRCode() throws {
        // Exactly what URLSearchParams produces on the desktop (spaces as "+", commas escaped).
        let s = "auralis://pair?v=1&id=3f9a&n=Sam%27s+PC&p=47720&c=ABCD2345&h=192.168.1.20%2C10.0.0.4"
        let p = try XCTUnwrap(PairingPayload.parse(s))
        XCTAssertEqual(p.serverId, "3f9a")
        XCTAssertEqual(p.name, "Sam's PC")
        XCTAssertEqual(p.port, 47720)
        XCTAssertEqual(p.code, "ABCD2345")
        XCTAssertEqual(p.hosts, ["192.168.1.20", "10.0.0.4"])
    }

    func testRejectsOtherCodes() {
        XCTAssertNil(PairingPayload.parse("https://example.com/pair?c=ABCD2345"))
        XCTAssertNil(PairingPayload.parse("auralis://pair?c=SHORT"))
        XCTAssertNil(PairingPayload.parse("not a url"))
    }

    func testDefaultsPortAndNormalizesCode() throws {
        let p = try XCTUnwrap(PairingPayload.parse("auralis://pair?c=abcd-2345&h=pc.local"))
        XCTAssertEqual(p.port, PairingPayload.defaultPort)
        XCTAssertEqual(p.code, "ABCD2345")
        XCTAssertNil(p.serverId)
        XCTAssertEqual(PairingPayload.normalizeCode(" ab cd-23 45 "), "ABCD2345")
    }

    func testParsesTypedAddresses() {
        XCTAssertEqual(PairingPayload.parseAddress("192.168.1.20")?.host, "192.168.1.20")
        XCTAssertEqual(PairingPayload.parseAddress("192.168.1.20")?.port, 47720)
        XCTAssertEqual(PairingPayload.parseAddress(" 192.168.1.20:5000 ")?.port, 5000)
        XCTAssertEqual(PairingPayload.parseAddress("http://my-pc.local:47720/")?.host, "my-pc.local")
        XCTAssertNil(PairingPayload.parseAddress("192.168.1.20:99999"))
        XCTAssertNil(PairingPayload.parseAddress("192.168.1.20:abc"))
        XCTAssertNil(PairingPayload.parseAddress(""))
    }
}

final class ManifestDecodingTests: XCTestCase {
    func testDecodesServerManifest() throws {
        // Shape produced by electron/iphone-sync.js, including nulls for unknown fields.
        let json = """
        {"apiVersion":1,"serverId":"abc","name":"Desk","generatedAt":1764590000000,"format":"auto","downsample":false,
         "tracks":[
          {"id":"t1","version":"v1","ext":"flac","mime":"audio/flac","size":1234,"title":"One","artist":"A","album":"B",
           "albumArtist":"A","trackNo":1,"discNo":null,"year":1999,"genre":"","duration":61.5,"artId":"0123456789abcdef",
           "replayGainTrack":-6.2,"replayGainAlbum":null,
           "source":{"codec":"FLAC","sampleRate":96000,"bitsPerSample":24,"lossless":true},"delivered":"original"},
          {"id":"t2","version":"v2","ext":"m4a","mime":"audio/mp4","size":null,"title":"Two","artist":"A","album":"B",
           "albumArtist":"A","trackNo":null,"discNo":null,"year":null,"genre":"","duration":0,"artId":null,
           "replayGainTrack":null,"replayGainAlbum":null,
           "source":{"codec":null,"sampleRate":null,"bitsPerSample":null,"lossless":false},"delivered":"AAC 256"}
         ],
         "playlists":[{"id":"p1","name":"Mix","trackIds":["t2","t1"]}]}
        """
        let m = try JSONDecoder().decode(Manifest.self, from: Data(json.utf8))
        XCTAssertEqual(m.tracks.count, 2)
        XCTAssertEqual(m.tracks[0].source?.sampleRate, 96000)
        XCTAssertNil(m.tracks[1].size)
        XCTAssertNil(m.tracks[1].artId)
        XCTAssertEqual(m.playlists.first?.trackIds, ["t2", "t1"])
    }
}

@MainActor
final class LibraryStoreTests: XCTestCase {
    func testInstallReplaceAndRemove() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = LibraryStore(root: dir)
        var meta = RemoteTrack(id: "t1", version: "v1", ext: "flac", mime: nil, size: 3, title: "One", artist: "A",
                               album: "B", albumArtist: "A", trackNo: 1, discNo: 1, year: nil, genre: nil,
                               duration: 1, artId: nil, replayGainTrack: nil, replayGainAlbum: nil, source: nil, delivered: nil)
        let tmp1 = dir.appendingPathComponent("tmp1")
        try Data([1, 2, 3]).write(to: tmp1)
        try store.install(meta, from: tmp1)
        XCTAssertEqual(store.localVersions(), ["t1": "v1"])
        XCTAssertEqual(store.totalBytes, 3)

        // A format change swaps the extension; the old file must go.
        meta.version = "v2"
        meta.ext = "m4a"
        let tmp2 = dir.appendingPathComponent("tmp2")
        try Data([1, 2, 3, 4]).write(to: tmp2)
        try store.install(meta, from: tmp2)
        XCTAssertEqual(store.tracks.count, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.musicDir.appendingPathComponent("t1.flac").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.musicDir.appendingPathComponent("t1.m4a").path))
        store.save()

        let reopened = LibraryStore(root: dir)
        XCTAssertEqual(reopened.localVersions(), ["t1": "v2"])
        XCTAssertEqual(reopened.albums.first?.tracks.count, 1)

        reopened.remove(ids: ["t1"])
        XCTAssertTrue(reopened.tracks.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: reopened.musicDir.appendingPathComponent("t1.m4a").path))
    }
}
