import Foundation

/// What the desktop's pairing QR code carries:
/// `auralis://pair?v=1&id=<serverId>&n=<name>&p=<port>&c=<CODE>&h=<ip1>,<ip2>`
struct PairingPayload: Equatable {
    static let defaultPort = 47720

    var serverId: String?
    var name: String?
    var hosts: [String]
    var port: Int
    var code: String

    /// Upper-cases and drops spaces and dashes: "abcd-2345" → "ABCD2345".
    static func normalizeCode(_ s: String) -> String {
        String(s.uppercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) && $0.isASCII }.map(Character.init))
    }

    static func parse(_ string: String) -> PairingPayload? {
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var comps = URLComponents(string: trimmed),
              comps.scheme?.lowercased() == "auralis",
              comps.host?.lowercased() == "pair" else { return nil }
        // URLSearchParams on the desktop writes spaces as "+".
        comps.percentEncodedQuery = comps.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
        var q: [String: String] = [:]
        for item in comps.queryItems ?? [] { q[item.name] = item.value ?? "" }
        let code = normalizeCode(q["c"] ?? "")
        guard code.count == 8 else { return nil }
        let port = Int(q["p"] ?? "").flatMap { (1...65535).contains($0) ? $0 : nil } ?? defaultPort
        let hosts = (q["h"] ?? "")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let id = q["id"].flatMap { $0.isEmpty ? nil : $0 }
        let name = q["n"].flatMap { $0.isEmpty ? nil : $0 }
        return PairingPayload(serverId: id, name: name, hosts: hosts, port: port, code: code)
    }

    /// Parses what someone types as the computer's address:
    /// "192.168.1.20", "192.168.1.20:47720", "my-pc.local", "http://192.168.1.20:47720/".
    static func parseAddress(_ input: String) -> (host: String, port: Int)? {
        var s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["http://", "https://"] where s.lowercased().hasPrefix(prefix) {
            s = String(s.dropFirst(prefix.count))
        }
        while s.hasSuffix("/") { s.removeLast() }
        guard !s.isEmpty, !s.contains(" "), !s.contains("/") else { return nil }
        var host = s
        var port = defaultPort
        if let colon = s.lastIndex(of: ":"), s.filter({ $0 == ":" }).count == 1 {
            host = String(s[..<colon])
            guard let p = Int(s[s.index(after: colon)...]), (1...65535).contains(p) else { return nil }
            port = p
        }
        guard !host.isEmpty else { return nil }
        return (host, port)
    }
}
