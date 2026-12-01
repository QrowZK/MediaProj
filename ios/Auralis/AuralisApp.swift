import SwiftUI

@main
struct AuralisApp: App {
    @StateObject private var library: LibraryStore
    @StateObject private var player: Player
    @StateObject private var sync: SyncEngine
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let lib = LibraryStore()
        _library = StateObject(wrappedValue: lib)
        _player = StateObject(wrappedValue: Player(library: lib))
        _sync = StateObject(wrappedValue: SyncEngine(library: lib))
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(library)
                .environmentObject(player)
                .environmentObject(sync)
                .tint(Theme.accent)
                .preferredColorScheme(.dark)
                .onOpenURL { sync.handleOpenURL($0) }
                .onReceive(library.$tracks) { _ in player.libraryChanged() }
        }
        .onChange(of: scenePhase) { phase in
            if phase == .active { sync.autoSyncIfNeeded() }
        }
    }
}

enum Theme {
    static let accent = Color(red: 0.91, green: 0.71, blue: 0.35) // brass, as on the desktop
    static let background = Color(red: 0.055, green: 0.051, blue: 0.047)
}

enum Format {
    static func time(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds > 0 else { return "0:00" }
        let s = Int(seconds.rounded(.down))
        return s >= 3600
            ? String(format: "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60)
            : String(format: "%d:%02d", s / 60, s % 60)
    }

    static func bytes(_ n: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: n, countStyle: .file)
    }
}
