import SwiftUI
import AVFoundation

struct SyncView: View {
    @EnvironmentObject private var sync: SyncEngine
    @EnvironmentObject private var library: LibraryStore
    @State private var showScanner = false
    @State private var showManual = false
    @State private var confirmUnpair = false

    var body: some View {
        Form {
            if let server = sync.server {
                Section {
                    LabeledContent("Computer", value: server.name)
                    LabeledContent("Address", value: "\(server.host):\(server.port)")
                    statusRow
                    if sync.isBusy {
                        Button("Stop Sync", role: .destructive) { sync.cancelSync() }
                    } else {
                        Button {
                            sync.startSync()
                        } label: {
                            Label("Sync Now", systemImage: "arrow.triangle.2.circlepath")
                        }
                    }
                } footer: {
                    Text("Auralis on your computer decides what's on this iPhone. Use “Sync to iPhone” on albums, artists and playlists there, then sync here. The app also syncs on its own when you open it.")
                }
                Section("On this iPhone") {
                    LabeledContent("Tracks", value: "\(library.tracks.count)")
                    LabeledContent("Playlists", value: "\(library.playlists.count)")
                    LabeledContent("Space used", value: Format.bytes(library.totalBytes))
                    if let free = SyncEngine.freeSpace() {
                        LabeledContent("Free space", value: Format.bytes(free))
                    }
                }
                Section {
                    Button("Unpair…", role: .destructive) { confirmUnpair = true }
                }
            } else {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        Image(systemName: "desktopcomputer.and.arrow.down")
                            .font(.system(size: 36))
                            .foregroundStyle(Theme.accent)
                        Text("Pair with your computer").font(.headline)
                        Text("On your Windows PC or Mac, open Auralis → Settings → iPhone Sync and click “Pair iPhone…”. Your iPhone and computer must be on the same Wi-Fi network.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 6)
                    Button {
                        showScanner = true
                    } label: {
                        Label("Scan Pairing Code", systemImage: "qrcode.viewfinder")
                    }
                    .disabled(sync.pairing)
                    Button {
                        showManual = true
                    } label: {
                        Label("Enter Code Manually", systemImage: "keyboard")
                    }
                    .disabled(sync.pairing)
                }
                if sync.pairing {
                    Section { HStack { ProgressView(); Text("Pairing…").padding(.leading, 8) } }
                }
                if let err = sync.pairingError {
                    Section { Text(err).foregroundStyle(.red) }
                }
            }
        }
        .navigationTitle("Sync")
        .sheet(isPresented: $showScanner) {
            ScannerSheet { code in
                showScanner = false
                if let payload = PairingPayload.parse(code) {
                    sync.pair(payload)
                } else {
                    sync.pairingError = "That isn't an Auralis pairing code."
                }
            }
        }
        .sheet(isPresented: $showManual) { ManualPairView() }
        .confirmationDialog("Unpair from this computer?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("Unpair and Keep Music") { sync.unpair(removeMusic: false) }
            Button("Unpair and Remove Music", role: .destructive) { sync.unpair(removeMusic: true) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("You can pair again any time from Auralis on the computer.")
        }
    }

    @ViewBuilder private var statusRow: some View {
        switch sync.phase {
        case .idle:
            LabeledContent("Last sync", value: sync.lastSync.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? "Never")
        case .finding:
            HStack { ProgressView(); Text("Looking for your computer…").padding(.leading, 8) }
        case .fetching:
            HStack { ProgressView(); Text("Getting the sync list…").padding(.leading, 8) }
        case .syncing:
            VStack(alignment: .leading, spacing: 6) {
                ProgressView(value: Double(sync.completed), total: Double(max(sync.total, 1)))
                Text(sync.total == 0 ? "Up to date — tidying up…" : "Downloading \(min(sync.completed + 1, sync.total)) of \(sync.total)")
                    .font(.subheadline)
                if !sync.currentTitle.isEmpty {
                    Text(sync.currentTitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .padding(.vertical, 4)
        case .done(let date):
            Label("Up to date · \(date.formatted(date: .omitted, time: .shortened))", systemImage: "checkmark.circle.fill")
                .foregroundStyle(Theme.accent)
        case .failed(let message):
            Text(message).foregroundStyle(.red).font(.subheadline)
        }
    }
}

struct ManualPairView: View {
    @EnvironmentObject private var sync: SyncEngine
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var code = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("192.168.1.20:47720", text: $address)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("ABCD-2345", text: $code)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .font(.body.monospaced())
                } footer: {
                    Text("Both are shown under the QR code on the computer.")
                }
            }
            .navigationTitle("Enter Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Pair") {
                        guard let addr = PairingPayload.parseAddress(address) else { return }
                        let payload = PairingPayload(serverId: nil, name: nil, hosts: [addr.host], port: addr.port,
                                                     code: PairingPayload.normalizeCode(code))
                        sync.pair(payload)
                        dismiss()
                    }
                    .disabled(PairingPayload.parseAddress(address) == nil || PairingPayload.normalizeCode(code).count != 8)
                }
            }
        }
    }
}

struct ScannerSheet: View {
    var onCode: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var authorized: Bool? = nil

    var body: some View {
        NavigationStack {
            Group {
                switch authorized {
                case .some(true):
                    QRScannerView(onCode: onCode)
                        .ignoresSafeArea(edges: .bottom)
                        .overlay(alignment: .bottom) {
                            Text("Point the camera at the code on your computer")
                                .font(.subheadline)
                                .padding(10)
                                .background(.ultraThinMaterial, in: Capsule())
                                .padding(.bottom, 40)
                        }
                case .some(false):
                    VStack(spacing: 12) {
                        Text("Camera access is off").font(.headline)
                        Text("Allow camera access for Auralis in iPhone Settings, or enter the code manually.")
                            .multilineTextAlignment(.center).foregroundStyle(.secondary)
                        Button("Open Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        }
                    }
                    .padding(32)
                case .none:
                    ProgressView()
                }
            }
            .navigationTitle("Scan Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .task {
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized: authorized = true
            case .notDetermined: authorized = await AVCaptureDevice.requestAccess(for: .video)
            default: authorized = false
            }
        }
    }
}
