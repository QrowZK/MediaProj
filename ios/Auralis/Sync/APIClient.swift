import Foundation

struct APIError: LocalizedError {
    var status: Int
    var code: String

    var errorDescription: String? {
        switch (status, code) {
        case (403, "pairing_closed"):
            return "Pairing isn't open on the computer. Click “Pair iPhone…” in Auralis Settings and try again."
        case (403, "bad_code"):
            return "That code doesn't match. Check the code shown on the computer."
        case (401, _):
            return "This iPhone was unpaired on the computer. Pair it again."
        default:
            return "The computer answered \(status) (\(code))."
        }
    }
}

/// HTTP client for one Auralis desktop. Plain HTTP on the LAN only.
final class APIClient: @unchecked Sendable {
    let baseURL: URL
    let token: String?
    private let session: URLSession

    private static let sharedSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        // A converted track may take a while to start: the desktop encodes on first request.
        cfg.timeoutIntervalForRequest = 300
        cfg.timeoutIntervalForResource = 4 * 3600
        cfg.waitsForConnectivity = false
        cfg.httpMaximumConnectionsPerHost = 4
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        return URLSession(configuration: cfg)
    }()

    init?(host: String, port: Int, token: String?) {
        let h = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        guard let url = URL(string: "http://\(h):\(port)") else { return nil }
        self.baseURL = url
        self.token = token
        self.session = APIClient.sharedSession
    }

    private func request(_ path: String, method: String = "GET", body: Data? = nil, timeout: TimeInterval? = nil) -> URLRequest {
        var req = URLRequest(url: baseURL.appendingPathComponent(path))
        req.httpMethod = method
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let timeout { req.timeoutInterval = timeout }
        return req
    }

    private func check(_ response: URLResponse, data: Data?) throws {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200..<300).contains(http.statusCode) else {
            var code = "error"
            if let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let e = obj["error"] as? String { code = e }
            throw APIError(status: http.statusCode, code: code)
        }
    }

    private func getJSON<T: Decodable>(_ path: String, timeout: TimeInterval? = nil) async throws -> T {
        let (data, resp) = try await session.data(for: request(path, timeout: timeout))
        try check(resp, data: data)
        return try JSONDecoder().decode(T.self, from: data)
    }

    func info(timeout: TimeInterval = 4) async throws -> ServerInfo {
        try await getJSON("api/v1/info", timeout: timeout)
    }

    func pair(_ body: PairRequest) async throws -> PairResponse {
        let req = request("api/v1/pair", method: "POST", body: try JSONEncoder().encode(body), timeout: 10)
        let (data, resp) = try await session.data(for: req)
        try check(resp, data: data)
        return try JSONDecoder().decode(PairResponse.self, from: data)
    }

    func manifest() async throws -> Manifest {
        try await getJSON("api/v1/manifest", timeout: 120)
    }

    func report(_ r: SyncReport) async throws {
        let req = request("api/v1/report", method: "POST", body: try JSONEncoder().encode(r), timeout: 10)
        let (data, resp) = try await session.data(for: req)
        try check(resp, data: data)
    }

    /// Downloads a track into a private temp file and returns its URL.
    func downloadTrack(id: String) async throws -> URL {
        let escaped = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? id
        var req = URLRequest(url: URL(string: baseURL.absoluteString + "/api/v1/tracks/\(escaped)/file")!)
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        req.timeoutInterval = 600
        let (tmp, resp) = try await session.download(for: req)
        do {
            try check(resp, data: nil)
        } catch {
            try? FileManager.default.removeItem(at: tmp)
            throw error
        }
        let dest = FileManager.default.temporaryDirectory.appendingPathComponent("dl-" + UUID().uuidString)
        try FileManager.default.moveItem(at: tmp, to: dest)
        return dest
    }

    func art(id: String) async throws -> Data? {
        let (data, resp) = try await session.data(for: request("api/v1/art/\(id)", timeout: 30))
        if (resp as? HTTPURLResponse)?.statusCode == 404 { return nil }
        try check(resp, data: data)
        return data
    }
}
