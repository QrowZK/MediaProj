import SwiftUI

struct RootView: View {
    enum Tab: Hashable { case albums, songs, playlists, sync }

    @EnvironmentObject private var sync: SyncEngine
    @EnvironmentObject private var library: LibraryStore
    @State private var tab: Tab = .albums
    @State private var showNowPlaying = false

    var body: some View {
        TabView(selection: $tab) {
            NavigationStack { AlbumsView() }
                .miniPlayer($showNowPlaying)
                .tabItem { Label("Albums", systemImage: "square.stack") }
                .tag(Tab.albums)
            NavigationStack { SongsView() }
                .miniPlayer($showNowPlaying)
                .tabItem { Label("Songs", systemImage: "music.note") }
                .tag(Tab.songs)
            NavigationStack { PlaylistsView() }
                .miniPlayer($showNowPlaying)
                .tabItem { Label("Playlists", systemImage: "music.note.list") }
                .tag(Tab.playlists)
            NavigationStack { SyncView() }
                .miniPlayer($showNowPlaying)
                .tabItem { Label("Sync", systemImage: "arrow.triangle.2.circlepath") }
                .tag(Tab.sync)
        }
        .sheet(isPresented: $showNowPlaying) { NowPlayingView() }
        .onReceive(sync.$revealSync) { reveal in
            if reveal {
                tab = .sync
                sync.revealSync = false
            }
        }
        .onAppear {
            if sync.server == nil && library.tracks.isEmpty { tab = .sync }
        }
    }
}

/// Shown on the library tabs before anything has been synced.
struct EmptyLibraryView: View {
    @EnvironmentObject private var sync: SyncEngine

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "hifispeaker.2")
                .font(.system(size: 44))
                .foregroundStyle(.secondary)
            Text("No music yet")
                .font(.title3.weight(.semibold))
            Text(sync.server == nil
                 ? "Pair with Auralis on your computer in the Sync tab, then choose albums and playlists to send here."
                 : "In Auralis on your computer, click “Sync to iPhone” on albums, artists or playlists, then sync.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
