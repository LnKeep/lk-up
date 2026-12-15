import AppKit
import LKUpKit
import SwiftUI

/// The permanent plant QR (plan 5.8): address, CA fingerprint, instance id. Grants nothing by itself.
/// The window's Plant QR tab: the poster as it prints, what to do with it beside it.
struct PlantQRView: View {
    var model: AppModel

    var body: some View {
        if let qr = model.plantQR {
            ScrollView {
                HStack(alignment: .top, spacing: 24) {
                    Poster(qr: qr, appVersion: model.appVersion, storeBuild: model.distribution.isAppStore)
                        .frame(width: 460)
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Post it where the phones are. Scanning it connects a phone; signing in still needs an invite.")
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        Button("Print poster…") { printPoster(qr) }
                            .buttonStyle(.borderedProminent)
                        Button("Copy QR text") { model.copy(qr.text) }
                    }
                    .frame(maxWidth: 260, alignment: .leading)
                }
                .padding(20)
                .frame(maxWidth: .infinity)
            }
        } else {
            ContentUnavailableView("The server has not started yet", systemImage: "qrcode")
        }
    }

    @MainActor
    private func printPoster(_ qr: PlantQR) {
        let poster = Poster(qr: qr, appVersion: model.appVersion, storeBuild: model.distribution.isAppStore).frame(width: 560).padding(40)
        let renderer = ImageRenderer(content: poster)
        renderer.scale = 3
        guard let image = renderer.nsImage else { return }
        let info = NSPrintInfo.shared
        info.horizontalPagination = .fit
        info.verticalPagination = .fit
        info.isHorizontallyCentered = true
        info.isVerticallyCentered = true
        let view = NSImageView(frame: NSRect(origin: .zero, size: info.imageablePageBounds.size))
        view.image = image
        view.imageScaling = .scaleProportionallyDown
        NSPrintOperation(view: view, printInfo: info).run()
    }
}

/// The printable sheet: QR, address, fingerprint, how to use it.
struct Poster: View {
    var qr: PlantQR
    var appVersion: String
    /// The Mac App Store build names no other store (review guideline 2.3.10).
    var storeBuild: Bool = false

    var body: some View {
        VStack(spacing: 14) {
            Text("LineKeeper Up").font(.system(size: 28, weight: .bold))
            Text("Connect your phone to this plant's server").font(.title3).foregroundStyle(.secondary)
            if let image = QRCode.image(qr.text, side: 300) {
                Image(nsImage: image)
                    .interpolation(.none)
                    .resizable()
                    .frame(width: 300, height: 300)
                    .padding(12)
                    .background(Color.white, in: RoundedRectangle(cornerRadius: 8))
            }
            VStack(alignment: .leading, spacing: 6) {
                if storeBuild {
                    Text("1. Install the LineKeeper Up app on the phone.")
                } else {
                    Text("1. Install the LineKeeper Up app from the App Store or Google Play.")
                }
                Text("2. Open it and scan this code, or type the address below.")
                Text("3. Check the fingerprint matches, then sign in with the invite from your admin.")
            }
            .font(.callout)
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .leading, spacing: 4) {
                LabeledContent("Address") { Text(verbatim: qr.url).font(.system(.body, design: .monospaced)) }
                if let fp = qr.fingerprint {
                    LabeledContent("Fingerprint") { Text(verbatim: fp).font(.system(.caption, design: .monospaced)) }
                }
                if let id = qr.instanceId {
                    LabeledContent("Instance") { Text(verbatim: id).font(.system(.caption, design: .monospaced)) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(verbatim: "LineKeeper Up \(appVersion)").font(.caption2).foregroundStyle(.secondary)
        }
        .padding(24)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
        .foregroundStyle(Color(nsColor: .textColor))
    }
}
