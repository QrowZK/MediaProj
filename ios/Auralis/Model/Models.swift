import Foundation

// Wire types for docs/iphone-sync-protocol.md (API v1).

struct RemoteTrack: Codable, Hashable, Identifiable {
    struct Source: Codable, Hashable {
        var codec: String?
        var sampleRate: Double?
        var bitsPerSample: Int?
        var lossless: Bool?
    }

    var id: String
    var version: String
    var ext: String
    var mime: String?
    var size: Int64?
    var title: String
    var artist: String
    var album: String
    var albumArtist: String
    var trackNo: Int?
    var discNo: Int?
    var year: Int?
    var genre: String?
    var duration: Double
    var artId: String?
    var replayGainTrack: Double?
    var replayGainAlbum: Double?
    var source: Source?
    var delivered: String?

    /// File name on disk: `<id>.<ext>`, with anything path-like stripped from the id.
    var fileName: String {
        let safeId = id.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" }
        let safeExt = ext.filter { $0.isLetter || $0.isNumber }
        return String(safeId) + "." + (safeExt.isEmpty ? "bin" : safeExt.lowercased())
    }

    /// "FLAC · 24-bit / 96 kHz", from the source file on the computer.
    var qualityLabel: String {
        var parts: [String] = []
        if let c = source?.codec, !c.isEmpty { parts.append(c) }
        var fmt: [String] = []
        if let b = source?.bitsPerSample, b > 0 { fmt.append("\(b)-bit") }
        if let sr = source?.sampleRate, sr > 0 {
            let k = sr / 1000
            fmt.append(k == k.rounded() ? "\(Int(k)) kHz" : String(format: "%.1f kHz", k))
        }
        if !fmt.isEmpty { parts.append(fmt.joined(separator: " / ")) }
        if let d = delivered, d != "original" { parts.append("as \(d)") }
        return parts.joined(separator: " · ")
    }
}

struct RemotePlaylist: Codable, Hashable, Identifiable {
    var id: String
    var name: String
    var trackIds: [String]
}

struct Manifest: Codable {
    var apiVersion: Int
    var serverId: String
    var name: String
    var generatedAt: Double?
    var format: String?
    var downsample: Bool?
    var tracks: [RemoteTrack]
    var playlists: [RemotePlaylist]
}

struct ServerInfo: Codable {
    var app: String
    var apiVersion: Int
    var serverId: String
    var name: String
    var version: String?
    var pairingOpen: Bool?
}

struct PairRequest: Codable {
    var code: String
    var deviceId: String
    var deviceName: String
    var model: String
}

struct PairResponse: Codable {
    var token: String
    var serverId: String
    var name: String
    var apiVersion: Int
}

struct SyncReport: Codable {
    var haveCount: Int
    var totalCount: Int
    var bytes: Int64
    var freeBytes: Int64?
    var failed: Int
    var state: String
    var deviceName: String
}

/// A track that is on this phone.
struct LocalTrack: Codable, Hashable, Identifiable {
    var meta: RemoteTrack
    var fileName: String
    var fileSize: Int64

    var id: String { meta.id }
    var version: String { meta.version }
}

struct Album: Identifiable, Hashable {
    var id: String
    var title: String
    var artist: String
    var year: Int?
    var artId: String?
    var tracks: [LocalTrack]
}

/// The computer this phone is paired with. The token lives in the Keychain.
struct PairedServer: Codable, Equatable {
    var serverId: String
    var name: String
    var host: String
    var port: Int
}
