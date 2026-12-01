import SwiftUI
import UIKit

private let artCache: NSCache<NSString, UIImage> = {
    let c = NSCache<NSString, UIImage>()
    c.countLimit = 300
    return c
}()

struct ArtworkView: View {
    @EnvironmentObject private var library: LibraryStore
    var artId: String?
    var cornerRadius: CGFloat = 6

    var body: some View {
        ZStack {
            if let image = loadImage() {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                Rectangle()
                    .fill(Color.white.opacity(0.06))
                    .overlay(
                        Image(systemName: "music.note")
                            .font(.system(size: 22))
                            .foregroundStyle(.secondary)
                    )
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }

    private func loadImage() -> UIImage? {
        guard let artId, let url = library.artURL(artId) else { return nil }
        if let hit = artCache.object(forKey: artId as NSString) { return hit }
        guard let image = UIImage(contentsOfFile: url.path) else { return nil }
        artCache.setObject(image, forKey: artId as NSString)
        return image
    }
}
