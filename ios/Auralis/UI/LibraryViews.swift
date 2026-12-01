import SwiftUI

struct AlbumsView: View {
    @EnvironmentObject private var library: LibraryStore
    @State private var search = ""

    private let columns = [GridItem(.adaptive(minimum: 150), spacing: 16)]

    var body: some View {
        let albums = filtered
        Group {
            if library.tracks.isEmpty {
                EmptyLibraryView()
            } else {
                ScrollView {
                    LazyVGrid(columns: columns, spacing: 20) {
                        ForEach(albums) { album in
                            NavigationLink(value: album) {
                                VStack(alignment: .leading, spacing: 6) {
                                    ArtworkView(artId: album.artId)
                                    Text(album.title)
                                        .font(.subheadline.weight(.medium))
                                        .lineLimit(1)
                                    Text(album.artist)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(16)
                }
                .searchable(text: $search, prompt: "Albums and artists")
            }
        }
        .navigationTitle("Albums")
        .navigationDestination(for: Album.self) { AlbumDetailView(album: $0) }
    }

    private var filtered: [Album] {
        let all = library.albums
        let q = search.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return all }
        return all.filter { $0.title.localizedCaseInsensitiveContains(q) || $0.artist.localizedCaseInsensitiveContains(q) }
    }
}

struct AlbumDetailView: View {
    @EnvironmentObject private var player: Player
    let album: Album

    var body: some View {
        List {
            Section {
                VStack(spacing: 12) {
                    ArtworkView(artId: album.artId, cornerRadius: 10)
                        .frame(maxWidth: 260)
                        .shadow(radius: 12)
                    VStack(spacing: 4) {
                        Text(album.title).font(.title3.weight(.semibold)).multilineTextAlignment(.center)
                        Text(album.artist).foregroundStyle(Theme.accent)
                        Text(subtitle).font(.caption).foregroundStyle(.secondary)
                    }
                    HStack(spacing: 12) {
                        Button { player.play(album.tracks) } label: {
                            Label("Play", systemImage: "play.fill").frame(maxWidth: .infinity)
                        }
                        Button { player.playShuffled(album.tracks) } label: {
                            Label("Shuffle", systemImage: "shuffle").frame(maxWidth: .infinity)
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.large)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
            Section {
                ForEach(Array(album.tracks.enumerated()), id: \.element.id) { i, t in
                    Button { player.play(album.tracks, startAt: i) } label: {
                        TrackRow(track: t, number: t.meta.trackNo)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationBarTitleDisplayMode(.inline)
    }

    private var subtitle: String {
        var parts: [String] = []
        if let y = album.year { parts.append(String(y)) }
        parts.append("\(album.tracks.count) track\(album.tracks.count == 1 ? "" : "s")")
        parts.append(Format.time(album.tracks.reduce(0) { $0 + $1.meta.duration }))
        if let q = album.tracks.first?.meta.qualityLabel, !q.isEmpty { parts.append(q) }
        return parts.joined(separator: " · ")
    }
}

struct TrackRow: View {
    @EnvironmentObject private var player: Player
    let track: LocalTrack
    var number: Int? = nil
    var showArt = false

    var body: some View {
        let isCurrent = player.current?.id == track.id
        HStack(spacing: 12) {
            if showArt {
                ArtworkView(artId: track.meta.artId, cornerRadius: 4).frame(width: 44, height: 44)
            } else {
                Group {
                    if isCurrent {
                        Image(systemName: player.isPlaying ? "speaker.wave.2.fill" : "speaker.fill")
                            .foregroundStyle(Theme.accent)
                    } else {
                        Text(number.map(String.init) ?? "")
                            .foregroundStyle(.secondary)
                    }
                }
                .font(.subheadline.monospacedDigit())
                .frame(width: 26, alignment: .trailing)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(track.meta.title.isEmpty ? "Untitled" : track.meta.title)
                    .foregroundStyle(isCurrent ? Theme.accent : .primary)
                    .lineLimit(1)
                Text(track.meta.artist)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            Text(Format.time(track.meta.duration))
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
        }
        .contentShape(Rectangle())
    }
}

struct SongsView: View {
    @EnvironmentObject private var library: LibraryStore
    @EnvironmentObject private var player: Player
    @State private var search = ""

    var body: some View {
        let songs = filtered
        Group {
            if library.tracks.isEmpty {
                EmptyLibraryView()
            } else {
                List {
                    if search.isEmpty {
                        Button { player.playShuffled(songs) } label: {
                            Label("Shuffle All", systemImage: "shuffle")
                        }
                    }
                    ForEach(Array(songs.enumerated()), id: \.element.id) { i, t in
                        Button { player.play(songs, startAt: i) } label: {
                            TrackRow(track: t, showArt: true)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .listStyle(.plain)
                .searchable(text: $search, prompt: "Songs, artists, albums")
            }
        }
        .navigationTitle("Songs")
    }

    private var filtered: [LocalTrack] {
        let all = library.tracks.sorted { $0.meta.title.localizedCaseInsensitiveCompare($1.meta.title) == .orderedAscending }
        let q = search.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return all }
        return all.filter {
            $0.meta.title.localizedCaseInsensitiveContains(q) ||
            $0.meta.artist.localizedCaseInsensitiveContains(q) ||
            $0.meta.album.localizedCaseInsensitiveContains(q)
        }
    }
}

struct PlaylistsView: View {
    @EnvironmentObject private var library: LibraryStore

    var body: some View {
        Group {
            if library.playlists.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "music.note.list").font(.system(size: 40)).foregroundStyle(.secondary)
                    Text("No playlists").font(.headline)
                    Text("Playlists you choose to sync in Auralis on your computer appear here.")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .multilineTextAlignment(.center).padding(.horizontal, 32)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(library.playlists) { pl in
                    NavigationLink(value: pl) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(pl.name)
                            Text("\(library.tracks(in: pl).count) tracks")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .navigationTitle("Playlists")
        .navigationDestination(for: RemotePlaylist.self) { PlaylistDetailView(playlist: $0) }
    }
}

struct PlaylistDetailView: View {
    @EnvironmentObject private var library: LibraryStore
    @EnvironmentObject private var player: Player
    let playlist: RemotePlaylist

    var body: some View {
        let tracks = library.tracks(in: playlist)
        List {
            Section {
                HStack(spacing: 12) {
                    Button { player.play(tracks) } label: {
                        Label("Play", systemImage: "play.fill").frame(maxWidth: .infinity)
                    }
                    Button { player.playShuffled(tracks) } label: {
                        Label("Shuffle", systemImage: "shuffle").frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(.bordered)
                .disabled(tracks.isEmpty)
                .listRowBackground(Color.clear)
            }
            ForEach(Array(tracks.enumerated()), id: \.offset) { i, t in
                Button { player.play(tracks, startAt: i) } label: {
                    TrackRow(track: t, showArt: true)
                }
                .buttonStyle(.plain)
            }
        }
        .navigationTitle(playlist.name)
    }
}
