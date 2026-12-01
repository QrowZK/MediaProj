import SwiftUI

extension View {
    /// Adds the mini player above the tab bar.
    func miniPlayer(_ showNowPlaying: Binding<Bool>) -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) {
            MiniPlayerBar(showNowPlaying: showNowPlaying)
        }
    }
}

struct MiniPlayerBar: View {
    @EnvironmentObject private var player: Player
    @Binding var showNowPlaying: Bool

    var body: some View {
        if let t = player.current {
            HStack(spacing: 12) {
                ArtworkView(artId: t.meta.artId, cornerRadius: 4)
                    .frame(width: 42, height: 42)
                VStack(alignment: .leading, spacing: 1) {
                    Text(t.meta.title).font(.subheadline.weight(.medium)).lineLimit(1)
                    Text(t.meta.artist).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                Button { player.togglePlay() } label: {
                    Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                        .font(.title3)
                        .frame(width: 40, height: 40)
                }
                Button { player.next() } label: {
                    Image(systemName: "forward.fill")
                        .font(.body)
                        .frame(width: 36, height: 40)
                }
            }
            .foregroundStyle(.primary)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(.ultraThinMaterial)
            .overlay(alignment: .bottom) {
                GeometryReader { geo in
                    Rectangle()
                        .fill(Theme.accent)
                        .frame(width: geo.size.width * progress, height: 2)
                }
                .frame(height: 2)
            }
            .contentShape(Rectangle())
            .onTapGesture { showNowPlaying = true }
        }
    }

    private var progress: CGFloat {
        guard player.duration > 0 else { return 0 }
        return CGFloat(min(1, max(0, player.position / player.duration)))
    }
}

struct NowPlayingView: View {
    @EnvironmentObject private var player: Player
    @Environment(\.dismiss) private var dismiss
    @State private var scrubValue: Double = 0
    @State private var scrubbing = false

    var body: some View {
        VStack(spacing: 22) {
            Capsule().fill(Color.secondary.opacity(0.5)).frame(width: 40, height: 5).padding(.top, 8)
            if let t = player.current {
                Spacer(minLength: 0)
                ArtworkView(artId: t.meta.artId, cornerRadius: 12)
                    .frame(maxWidth: 340)
                    .shadow(color: .black.opacity(0.5), radius: 24, y: 10)
                    .scaleEffect(player.isPlaying ? 1 : 0.92)
                    .animation(.spring(response: 0.4, dampingFraction: 0.8), value: player.isPlaying)
                VStack(spacing: 6) {
                    Text(t.meta.title).font(.title3.weight(.semibold)).lineLimit(2).multilineTextAlignment(.center)
                    Text(t.meta.artist).foregroundStyle(Theme.accent).lineLimit(1)
                    Text(t.meta.album).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    if !t.meta.qualityLabel.isEmpty {
                        Text(t.meta.qualityLabel)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .overlay(Capsule().stroke(Color.secondary.opacity(0.4)))
                    }
                }
                VStack(spacing: 4) {
                    Slider(value: Binding(
                        get: { scrubbing ? scrubValue : player.position },
                        set: { scrubValue = $0 }
                    ), in: 0...max(player.duration, 1), onEditingChanged: { editing in
                        scrubbing = editing
                        player.setScrubbing(editing)
                        if editing {
                            scrubValue = player.position
                        } else {
                            player.seek(to: scrubValue)
                        }
                    })
                    HStack {
                        Text(Format.time(scrubbing ? scrubValue : player.position))
                        Spacer()
                        Text("-" + Format.time(max(0, player.duration - (scrubbing ? scrubValue : player.position))))
                    }
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                }
                HStack(spacing: 44) {
                    Button { player.previous() } label: { Image(systemName: "backward.fill").font(.title) }
                    Button { player.togglePlay() } label: {
                        Image(systemName: player.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                            .font(.system(size: 68))
                    }
                    Button { player.next() } label: { Image(systemName: "forward.fill").font(.title) }
                }
                .foregroundStyle(.primary)
                Text("\(player.index + 1) of \(player.queue.count)")
                    .font(.caption).foregroundStyle(.secondary)
                Spacer(minLength: 0)
            } else {
                Spacer()
                Text("Nothing playing").foregroundStyle(.secondary)
                Spacer()
            }
        }
        .padding(.horizontal, 28)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.background.ignoresSafeArea())
    }
}
