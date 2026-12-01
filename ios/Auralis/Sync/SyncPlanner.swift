import Foundation

struct SyncPlan: Equatable {
    /// New tracks and tracks whose version changed, in manifest order.
    var download: [RemoteTrack] = []
    /// Local track ids no longer on the list.
    var delete: [String] = []
    /// Already up to date.
    var keep: [RemoteTrack] = []

    /// Bytes still to fetch, for the tracks whose size is already known.
    var knownDownloadBytes: Int64 { download.reduce(0) { $0 + ($1.size ?? 0) } }
    var unknownSizeCount: Int { download.filter { $0.size == nil }.count }
}

enum SyncPlanner {
    /// - Parameters:
    ///   - remote: the manifest's tracks, in display order.
    ///   - local: id → version for tracks whose file is present on the phone.
    static func plan(remote: [RemoteTrack], local: [String: String]) -> SyncPlan {
        var plan = SyncPlan()
        var seen = Set<String>()
        for track in remote {
            guard seen.insert(track.id).inserted else { continue }
            if local[track.id] == track.version {
                plan.keep.append(track)
            } else {
                plan.download.append(track)
            }
        }
        plan.delete = local.keys.filter { !seen.contains($0) }.sorted()
        return plan
    }
}
