import Foundation
import UIKit

/// Pairs with a computer and keeps the phone's music in step with its sync list.
@MainActor
final class SyncEngine: ObservableObject {
    enum Phase: Equatable {
        case idle
        case finding
        case fetching
        case syncing
        case done(Date)
        case failed(String)
    }

    @Published private(set) var server: PairedServer?
    @Published private(set) var phase: Phase = .idle
    @Published private(set) var completed = 0
    @Published private(set) var total = 0
    @Published private(set) var failedCount = 0
    @Published private(set) var currentTitle = ""
    @Published private(set) var lastSync: Date?
    @Published private(set) var pairing = false
    @Published var pairingError: String?
    /// Set when an auralis://pair link was opened, so the UI can show the Sync tab.
    @Published var revealSync = false

    private let library: LibraryStore
    private let defaults = UserDefaults.standard
    private var task: Task<Void, Never>?

    private static let serverKey = "pairedServer"
    private static let deviceIdKey = "deviceId"
    private static let lastSyncKey = "lastSync"

    init(library: LibraryStore) {
        self.library = library
        if let data = defaults.data(forKey: Self.serverKey),
           let s = try? JSONDecoder().decode(PairedServer.self, from: data),
           Keychain.get(s.serverId) != nil {
            server = s
        }
        lastSync = defaults.object(forKey: Self.lastSyncKey) as? Date
    }

    var isBusy: Bool {
        switch phase {
        case .finding, .fetching, .syncing: return true
        default: return false
        }
    }

    var deviceId: String {
        if let id = defaults.string(forKey: Self.deviceIdKey) { return id }
        let id = UUID().uuidString
        defaults.set(id, forKey: Self.deviceIdKey)
        return id
    }

    static var deviceModel: String {
        var info = utsname()
        uname(&info)
        let mirror = Mirror(reflecting: info.machine)
        return mirror.children.reduce(into: "") { s, el in
            if let v = el.value as? Int8, v > 0 { s.append(Character(UnicodeScalar(UInt8(bitPattern: v)))) }
        }
    }

    private func store(_ s: PairedServer?) {
        server = s
        if let s, let data = try? JSONEncoder().encode(s) {
            defaults.set(data, forKey: Self.serverKey)
        } else {
            defaults.removeObject(forKey: Self.serverKey)
        }
    }

    // MARK: Pairing

    func handleOpenURL(_ url: URL) {
        guard let payload = PairingPayload.parse(url.absoluteString) else { return }
        revealSync = true
        pair(payload)
    }

    func pair(_ payload: PairingPayload) {
        pairing = true
        pairingError = nil
        Task {
            defer { pairing = false }
            do {
                try await performPairing(payload)
                startSync()
            } catch {
                pairingError = error.localizedDescription
            }
        }
    }

    private func performPairing(_ payload: PairingPayload) async throws {
        var candidates = payload.hosts.map { ($0, payload.port) }
        var lastError: Error = URLError(.cannotFindHost)
        var triedBonjour = false
        while true {
            for (host, port) in candidates {
                guard let api = APIClient(host: host, port: port, token: nil) else { continue }
                do {
                    let res = try await api.pair(PairRequest(code: payload.code, deviceId: deviceId,
                                                             deviceName: UIDevice.current.name,
                                                             model: Self.deviceModel))
                    if let old = server, old.serverId != res.serverId { Keychain.delete(old.serverId) }
                    Keychain.set(res.token, for: res.serverId)
                    store(PairedServer(serverId: res.serverId, name: res.name, host: host, port: port))
                    return
                } catch let e as APIError {
                    throw e // the computer answered: wrong code or pairing closed
                } catch {
                    lastError = error
                }
            }
            // None of the addresses in the QR code answered: look it up by Bonjour instead.
            guard !triedBonjour else { break }
            triedBonjour = true
            guard let found = await ServerBrowser.find(serverId: payload.serverId, timeout: 6) else { break }
            candidates = [(found.host, found.port)]
        }
        if (lastError as? URLError)?.code == .cannotFindHost || payload.hosts.isEmpty {
            throw PairingFailure.notFound
        }
        throw PairingFailure.unreachable(lastError.localizedDescription)
    }

    enum PairingFailure: LocalizedError {
        case notFound
        case unreachable(String)
        var errorDescription: String? {
            switch self {
            case .notFound:
                return "Couldn't find the computer. Make sure this iPhone is on the same Wi-Fi network, and that Local Network access is allowed for Auralis in iPhone Settings → Privacy & Security."
            case .unreachable(let why):
                return "Couldn't reach the computer (\(why)). Check that both are on the same Wi-Fi and that the computer's firewall allows Auralis."
            }
        }
    }

    func unpair(removeMusic: Bool) {
        task?.cancel()
        if let s = server { Keychain.delete(s.serverId) }
        store(nil)
        phase = .idle
        if removeMusic { library.removeAll() }
    }

    // MARK: Sync

    /// Syncs on launch / return to foreground if it's been a while.
    func autoSyncIfNeeded() {
        guard server != nil, !isBusy, !pairing else { return }
        if let last = lastSync, Date().timeIntervalSince(last) < 15 * 60 { return }
        startSync()
    }

    func startSync() {
        guard !isBusy else { return }
        task = Task { await sync() }
    }

    func cancelSync() {
        task?.cancel()
    }

    private func sync() async {
        guard let s = server, let token = Keychain.get(s.serverId) else {
            phase = .failed("Not paired with a computer.")
            return
        }
        let background = BackgroundActivity("Auralis sync")
        defer { background.end() }

        completed = 0; total = 0; failedCount = 0; currentTitle = ""
        phase = .finding
        guard let api = await locate(s, token: token) else {
            phase = .failed("Couldn't find “\(s.name)” on this network. Open Auralis on the computer, check iPhone Sync is on in Settings, and make sure both are on the same Wi-Fi.")
            return
        }

        phase = .fetching
        let manifest: Manifest
        do {
            manifest = try await api.manifest()
        } catch let e as APIError where e.status == 401 {
            unpair(removeMusic: false)
            phase = .failed(e.localizedDescription)
            return
        } catch {
            phase = .failed("Couldn't load the sync list: \(error.localizedDescription)")
            return
        }
        if manifest.name != s.name { store(PairedServer(serverId: s.serverId, name: manifest.name, host: s.host, port: s.port)) }

        let plan = SyncPlanner.plan(remote: manifest.tracks, local: library.localVersions())
        library.remove(ids: plan.delete)
        library.apply(manifest: manifest)
        library.save()

        phase = .syncing
        total = plan.download.count
        await downloadAll(plan.download, api: api)
        await fetchArt(manifest.tracks, api: api)

        library.apply(manifest: manifest)
        library.pruneArt()
        library.save()

        let have = manifest.tracks.filter { library.track($0.id)?.version == $0.version }.count
        let cancelled = Task.isCancelled
        try? await api.report(SyncReport(
            haveCount: have, totalCount: manifest.tracks.count, bytes: library.totalBytes,
            freeBytes: Self.freeSpace(), failed: failedCount,
            state: cancelled ? "cancelled" : (have == manifest.tracks.count ? "done" : "partial"),
            deviceName: UIDevice.current.name))

        currentTitle = ""
        if cancelled {
            phase = .failed("Sync stopped. \(completed) of \(total) downloaded.")
        } else if failedCount > 0 {
            phase = .failed("\(failedCount) track\(failedCount == 1 ? "" : "s") couldn't be downloaded. Sync again to retry.")
        } else {
            let now = Date()
            lastSync = now
            defaults.set(now, forKey: Self.lastSyncKey)
            phase = .done(now)
        }
    }

    /// Tries the last address that worked, then Bonjour.
    private func locate(_ s: PairedServer, token: String) async -> APIClient? {
        if let probe = APIClient(host: s.host, port: s.port, token: nil),
           let info = try? await probe.info(timeout: 3), info.serverId == s.serverId {
            return APIClient(host: s.host, port: s.port, token: token)
        }
        guard let found = await ServerBrowser.find(serverId: s.serverId, timeout: 8) else { return nil }
        store(PairedServer(serverId: s.serverId, name: s.name, host: found.host, port: found.port))
        return APIClient(host: found.host, port: found.port, token: token)
    }

    private nonisolated static func fetch(_ api: APIClient, _ t: RemoteTrack) async -> (RemoteTrack, Result<URL, Error>) {
        do {
            return (t, .success(try await api.downloadTrack(id: t.id)))
        } catch {
            return (t, .failure(error))
        }
    }

    private func downloadAll(_ tracks: [RemoteTrack], api: APIClient) async {
        var pending = tracks[...]
        let parallel = 2
        await withTaskGroup(of: (RemoteTrack, Result<URL, Error>).self) { group in
            for _ in 0..<parallel {
                guard let t = pending.popFirst() else { break }
                group.addTask { await SyncEngine.fetch(api, t) }
            }
            currentTitle = tracks.first?.title ?? ""
            while let (track, result) = await group.next() {
                switch result {
                case .success(let file):
                    do {
                        try library.install(track, from: file)
                    } catch {
                        failedCount += 1
                        try? FileManager.default.removeItem(at: file)
                    }
                case .failure:
                    if !Task.isCancelled { failedCount += 1 }
                }
                completed += 1
                if completed % 10 == 0 { library.save() }
                if Task.isCancelled { group.cancelAll(); continue }
                if let next = pending.popFirst() {
                    currentTitle = next.title
                    group.addTask { await SyncEngine.fetch(api, next) }
                }
            }
        }
    }

    private func fetchArt(_ tracks: [RemoteTrack], api: APIClient) async {
        var seen = Set<String>()
        for t in tracks {
            guard !Task.isCancelled, let id = t.artId, seen.insert(id).inserted,
                  library.track(t.id) != nil, !library.hasArt(id) else { continue }
            if let data = try? await api.art(id: id) { library.saveArt(data, artId: id) }
        }
    }

    static func freeSpace() -> Int64? {
        let url = URL(fileURLWithPath: NSHomeDirectory())
        let values = try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return values?.volumeAvailableCapacityForImportantUsage
    }
}

/// Asks iOS for a little extra time to finish a sync after the app is backgrounded.
@MainActor
final class BackgroundActivity {
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(_ name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            self?.end()
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
