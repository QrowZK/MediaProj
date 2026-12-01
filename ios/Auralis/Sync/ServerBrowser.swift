import Foundation
import Network

/// Finds a paired computer on the LAN by its Bonjour TXT `id`, resolved to an IPv4 address.
enum ServerBrowser {
    struct Found: Equatable {
        var host: String
        var port: Int
        var name: String
        var serverId: String
    }

    static func find(serverId: String?, timeout: TimeInterval = 8) async -> Found? {
        await withCheckedContinuation { cont in
            let finder = Finder(serverId: serverId) { cont.resume(returning: $0) }
            finder.start(timeout: timeout)
        }
    }
}

private final class Finder {
    private let queue = DispatchQueue(label: "auralis.bonjour")
    private let serverId: String?
    private var completion: ((ServerBrowser.Found?) -> Void)?
    private var browser: NWBrowser?
    private var connections: [NWConnection] = []
    private var resolving = Set<String>()
    private var keepAlive: Finder?

    init(serverId: String?, completion: @escaping (ServerBrowser.Found?) -> Void) {
        self.serverId = serverId
        self.completion = completion
    }

    func start(timeout: TimeInterval) {
        keepAlive = self
        let params = NWParameters()
        params.includePeerToPeer = false
        let b = NWBrowser(for: .bonjourWithTXTRecord(type: "_auralis._tcp", domain: nil), using: params)
        browser = b
        b.browseResultsChangedHandler = { [weak self] results, _ in self?.handle(results) }
        b.stateUpdateHandler = { [weak self] state in
            if case .failed = state { self?.finish(nil) }
        }
        b.start(queue: queue)
        queue.asyncAfter(deadline: .now() + timeout) { [weak self] in self?.finish(nil) }
    }

    private func handle(_ results: Set<NWBrowser.Result>) {
        for result in results {
            var id = ""
            if case let .bonjour(txt) = result.metadata { id = txt["id"] ?? "" }
            if let want = serverId, id != want { continue }
            var name = ""
            if case let .service(serviceName, _, _, _) = result.endpoint { name = serviceName }
            let key = "\(result.endpoint)"
            guard resolving.insert(key).inserted else { continue }
            resolve(result.endpoint, serverId: id, name: name)
        }
    }

    private func resolve(_ endpoint: NWEndpoint, serverId: String, name: String) {
        let params = NWParameters.tcp
        if let ip = params.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options {
            ip.version = .v4
        }
        let conn = NWConnection(to: endpoint, using: params)
        connections.append(conn)
        conn.stateUpdateHandler = { [weak self, weak conn] state in
            guard let self, let conn else { return }
            switch state {
            case .ready:
                if case let .hostPort(host, port) = conn.currentPath?.remoteEndpoint,
                   let h = Finder.hostString(host) {
                    self.finish(ServerBrowser.Found(host: h, port: Int(port.rawValue), name: name, serverId: serverId))
                }
                conn.cancel()
            case .failed, .waiting:
                conn.cancel()
            default:
                break
            }
        }
        conn.start(queue: queue)
    }

    static func hostString(_ host: NWEndpoint.Host) -> String? {
        switch host {
        case .ipv4(let addr):
            return addr.rawValue.map { String($0) }.joined(separator: ".")
        case .ipv6(let addr):
            let s = "\(addr)"
            if let pct = s.firstIndex(of: "%") { return String(s[..<pct]) }
            return s
        case .name(let name, _):
            return name
        @unknown default:
            return nil
        }
    }

    private func finish(_ found: ServerBrowser.Found?) {
        guard let done = completion else { return }
        completion = nil
        browser?.cancel()
        connections.forEach { $0.cancel() }
        connections.removeAll()
        done(found)
        keepAlive = nil
    }
}
