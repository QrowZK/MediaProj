import AVFoundation
import MediaPlayer
import UIKit

/// Gapless queue playback (the next track is always preloaded in the AVQueuePlayer),
/// lock-screen / Control Center info and remote commands.
@MainActor
final class Player: ObservableObject {
    @Published private(set) var queue: [LocalTrack] = []
    @Published private(set) var index = 0
    @Published private(set) var isPlaying = false
    @Published private(set) var position: Double = 0
    @Published private(set) var duration: Double = 0

    var current: LocalTrack? { queue.indices.contains(index) ? queue[index] : nil }

    private let player = AVQueuePlayer()
    private let library: LibraryStore
    private var currentItem: AVPlayerItem?
    private var nextItem: AVPlayerItem?
    private var nextIndex: Int?
    private var timeObserver: Any?
    private var statusObservation: NSKeyValueObservation?
    private var observers: [NSObjectProtocol] = []
    private var scrubbing = false

    init(library: LibraryStore) {
        self.library = library
        player.actionAtItemEnd = .advance
        player.automaticallyWaitsToMinimizeStalling = false
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
        observe()
        setUpRemoteCommands()
    }

    // MARK: Queue

    func play(_ tracks: [LocalTrack], startAt i: Int = 0) {
        guard !tracks.isEmpty else { return }
        queue = tracks
        index = max(0, min(i, tracks.count - 1))
        load(autoplay: true)
    }

    func playShuffled(_ tracks: [LocalTrack]) {
        play(tracks.shuffled(), startAt: 0)
    }

    func togglePlay() {
        isPlaying ? pause() : resume()
    }

    func pause() {
        player.pause()
        updateNowPlaying()
    }

    func resume() {
        if currentItem == nil {
            guard current != nil else { return }
            load(autoplay: true)
            return
        }
        try? AVAudioSession.sharedInstance().setActive(true)
        player.play()
        updateNowPlaying()
    }

    func next() {
        guard let n = playableIndex(after: index) else { return }
        index = n
        load(autoplay: true)
    }

    func previous() {
        if position > 3 || index == 0 {
            seek(to: 0)
            return
        }
        index -= 1
        load(autoplay: true)
    }

    func seek(to seconds: Double) {
        let t = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        position = max(0, seconds)
        player.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor in self?.updateNowPlaying() }
        }
    }

    func setScrubbing(_ on: Bool) { scrubbing = on }

    /// Drops tracks whose files were removed by a sync.
    func libraryChanged() {
        guard !queue.isEmpty else { return }
        let curId = current?.id
        let kept = queue.filter { library.track($0.id)?.version == $0.version }
        if kept.count == queue.count { return }
        if let curId, let i = kept.firstIndex(where: { $0.id == curId }) {
            queue = kept
            index = i
            enqueueNext()
        } else {
            stop()
            queue = kept
            index = 0
        }
    }

    func stop() {
        player.pause()
        player.removeAllItems()
        currentItem = nil
        nextItem = nil
        nextIndex = nil
        isPlaying = false
        position = 0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    // MARK: Internals

    private func item(for t: LocalTrack) -> AVPlayerItem? {
        let url = library.fileURL(t)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return AVPlayerItem(url: url)
    }

    private func playableIndex(after i: Int) -> Int? {
        var n = i + 1
        while n < queue.count {
            if FileManager.default.fileExists(atPath: library.fileURL(queue[n]).path) { return n }
            n += 1
        }
        return nil
    }

    private func load(autoplay: Bool) {
        player.removeAllItems()
        currentItem = nil
        nextItem = nil
        nextIndex = nil
        while queue.indices.contains(index), item(for: queue[index]) == nil { index += 1 }
        guard let t = current, let it = item(for: t) else { stop(); return }
        currentItem = it
        player.insert(it, after: nil)
        enqueueNext()
        position = 0
        duration = t.meta.duration
        if autoplay {
            try? AVAudioSession.sharedInstance().setActive(true)
            player.play()
        }
        updateNowPlaying()
    }

    private func enqueueNext() {
        if let n = nextItem { player.remove(n) }
        nextItem = nil
        nextIndex = nil
        guard let ni = playableIndex(after: index), let it = item(for: queue[ni]) else { return }
        nextItem = it
        nextIndex = ni
        player.insert(it, after: currentItem)
    }

    private func itemDidEnd(_ ended: AVPlayerItem) {
        guard ended === currentItem else { return }
        if let it = nextItem, let ni = nextIndex {
            // AVQueuePlayer has already moved on to the preloaded item.
            currentItem = it
            index = ni
            nextItem = nil
            nextIndex = nil
            position = 0
            duration = current?.meta.duration ?? 0
            enqueueNext()
            updateNowPlaying()
        } else {
            // End of the queue: rewind to the start, paused.
            index = 0
            load(autoplay: false)
        }
    }

    private func observe() {
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
                                                      queue: .main) { [weak self] time in
            Task { @MainActor in
                guard let self, !self.scrubbing else { return }
                self.position = time.seconds.isFinite ? time.seconds : 0
                if let d = self.player.currentItem?.duration.seconds, d.isFinite, d > 0 { self.duration = d }
            }
        }
        statusObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] p, _ in
            let playing = p.timeControlStatus != .paused
            Task { @MainActor in
                guard let self, self.isPlaying != playing else { return }
                self.isPlaying = playing
                self.updateNowPlaying()
            }
        }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: nil, queue: .main) { [weak self] note in
            guard let item = note.object as? AVPlayerItem else { return }
            Task { @MainActor in self?.itemDidEnd(item) }
        })
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            guard let info = note.userInfo,
                  let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            let opts = (info[AVAudioSessionInterruptionOptionKey] as? UInt).map(AVAudioSession.InterruptionOptions.init(rawValue:)) ?? []
            Task { @MainActor in
                if type == .ended, opts.contains(.shouldResume) { self?.resume() }
            }
        })
    }

    private func setUpRemoteCommands() {
        let rc = MPRemoteCommandCenter.shared()
        rc.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.resume() }
            return .success
        }
        rc.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.pause() }
            return .success
        }
        rc.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.togglePlay() }
            return .success
        }
        rc.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.next() }
            return .success
        }
        rc.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.previous() }
            return .success
        }
        rc.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let e = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let t = e.positionTime
            Task { @MainActor in self?.seek(to: t) }
            return .success
        }
    }

    private func updateNowPlaying() {
        guard let t = current else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: t.meta.title,
            MPMediaItemPropertyArtist: t.meta.artist,
            MPMediaItemPropertyAlbumTitle: t.meta.album,
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyPlaybackQueueIndex: index,
            MPNowPlayingInfoPropertyPlaybackQueueCount: queue.count,
        ]
        if let url = library.artURL(t.meta.artId), let image = UIImage(contentsOfFile: url.path) {
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }
}
