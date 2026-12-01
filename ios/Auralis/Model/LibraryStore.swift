import Foundation

/// The music on this phone: files under Application Support/Auralis/Music,
/// metadata in library.json. Excluded from iCloud backup (it all lives on the computer).
@MainActor
final class LibraryStore: ObservableObject {
    @Published private(set) var tracks: [LocalTrack] = []
    @Published private(set) var playlists: [RemotePlaylist] = []

    private var byId: [String: LocalTrack] = [:]

    let root: URL
    let musicDir: URL
    let artDir: URL
    private let dbURL: URL

    private struct Snapshot: Codable {
        var tracks: [LocalTrack]
        var playlists: [RemotePlaylist]
    }

    init(root: URL? = nil) {
        let fm = FileManager.default
        let base = root ?? fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Auralis", isDirectory: true)
        self.root = base
        musicDir = base.appendingPathComponent("Music", isDirectory: true)
        artDir = base.appendingPathComponent("Art", isDirectory: true)
        dbURL = base.appendingPathComponent("library.json")
        for dir in [base, musicDir, artDir] {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        var rootURL = base
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? rootURL.setResourceValues(values)
        load()
    }

    private func load() {
        guard let data = try? Data(contentsOf: dbURL),
              let snap = try? JSONDecoder().decode(Snapshot.self, from: data) else { return }
        // Drop entries whose file went missing.
        tracks = snap.tracks.filter { FileManager.default.fileExists(atPath: fileURL($0).path) }
        playlists = snap.playlists
        reindex()
    }

    func save() {
        let snap = Snapshot(tracks: tracks, playlists: playlists)
        guard let data = try? JSONEncoder().encode(snap) else { return }
        try? data.write(to: dbURL, options: .atomic)
    }

    private func reindex() {
        byId = Dictionary(tracks.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    }

    // MARK: Lookups

    func track(_ id: String) -> LocalTrack? { byId[id] }

    func fileURL(_ t: LocalTrack) -> URL { musicDir.appendingPathComponent(t.fileName) }

    func artURL(_ artId: String?) -> URL? {
        guard let artId, !artId.isEmpty else { return nil }
        let url = artDir.appendingPathComponent(artId)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func hasArt(_ artId: String) -> Bool { artURL(artId) != nil }

    /// id → version for every track whose file is on disk.
    func localVersions() -> [String: String] {
        Dictionary(tracks.map { ($0.id, $0.version) }, uniquingKeysWith: { a, _ in a })
    }

    var totalBytes: Int64 { tracks.reduce(0) { $0 + $1.fileSize } }

    func tracks(in playlist: RemotePlaylist) -> [LocalTrack] {
        playlist.trackIds.compactMap { byId[$0] }
    }

    var albums: [Album] {
        var groups: [String: [LocalTrack]] = [:]
        var order: [String] = []
        for t in tracks {
            let key = t.meta.albumArtist.lowercased() + "\u{1F}" + t.meta.album.lowercased()
            if groups[key] == nil { order.append(key) }
            groups[key, default: []].append(t)
        }
        return order.compactMap { key -> Album? in
            guard let ts = groups[key], let first = ts.first else { return nil }
            let sorted = ts.sorted {
                (($0.meta.discNo ?? 1), ($0.meta.trackNo ?? 0), $0.meta.title) <
                (($1.meta.discNo ?? 1), ($1.meta.trackNo ?? 0), $1.meta.title)
            }
            return Album(id: key,
                         title: first.meta.album.isEmpty ? "Unknown Album" : first.meta.album,
                         artist: first.meta.albumArtist.isEmpty ? first.meta.artist : first.meta.albumArtist,
                         year: ts.compactMap { $0.meta.year }.first,
                         artId: ts.compactMap { $0.meta.artId }.first,
                         tracks: sorted)
        }
        .sorted {
            ($0.artist.localizedLowercase, $0.year ?? 0, $0.title.localizedLowercase) <
            ($1.artist.localizedLowercase, $1.year ?? 0, $1.title.localizedLowercase)
        }
    }

    // MARK: Sync updates

    /// Moves a downloaded file into place and records it, replacing any older version.
    func install(_ meta: RemoteTrack, from tempFile: URL) throws {
        let fm = FileManager.default
        let dest = musicDir.appendingPathComponent(meta.fileName)
        if let old = byId[meta.id], old.fileName != meta.fileName {
            try? fm.removeItem(at: musicDir.appendingPathComponent(old.fileName))
        }
        if fm.fileExists(atPath: dest.path) { try fm.removeItem(at: dest) }
        try fm.moveItem(at: tempFile, to: dest)
        let size = (try? fm.attributesOfItem(atPath: dest.path)[.size] as? NSNumber)?.int64Value ?? 0
        let entry = LocalTrack(meta: meta, fileName: meta.fileName, fileSize: size)
        if let i = tracks.firstIndex(where: { $0.id == meta.id }) {
            tracks[i] = entry
        } else {
            tracks.append(entry)
        }
        byId[meta.id] = entry
    }

    func remove(ids: [String]) {
        guard !ids.isEmpty else { return }
        let drop = Set(ids)
        for t in tracks where drop.contains(t.id) {
            try? FileManager.default.removeItem(at: fileURL(t))
        }
        tracks.removeAll { drop.contains($0.id) }
        reindex()
    }

    func saveArt(_ data: Data, artId: String) {
        try? data.write(to: artDir.appendingPathComponent(artId), options: .atomic)
    }

    /// Refreshes tags of tracks already here and puts everything in manifest order.
    func apply(manifest: Manifest) {
        var index: [String: Int] = [:]
        for (i, t) in manifest.tracks.enumerated() where index[t.id] == nil { index[t.id] = i }
        let metaById = Dictionary(manifest.tracks.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        tracks = tracks
            .map { t in
                guard let m = metaById[t.id], m.version == t.version else { return t }
                var u = t
                u.meta = m
                return u
            }
            .sorted { (index[$0.id] ?? Int.max) < (index[$1.id] ?? Int.max) }
        playlists = manifest.playlists
        reindex()
    }

    /// Removes art no track refers to any more.
    func pruneArt() {
        let used = Set(tracks.compactMap { $0.meta.artId })
        let files = (try? FileManager.default.contentsOfDirectory(atPath: artDir.path)) ?? []
        for f in files where !used.contains(f) {
            try? FileManager.default.removeItem(at: artDir.appendingPathComponent(f))
        }
    }

    /// Deletes everything (used when unpairing with "remove music").
    func removeAll() {
        remove(ids: tracks.map(\.id))
        playlists = []
        pruneArt()
        save()
    }
}
