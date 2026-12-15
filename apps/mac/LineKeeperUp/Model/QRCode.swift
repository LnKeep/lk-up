import AppKit
import CoreImage.CIFilterBuiltins

enum QRCode {
    /// A crisp QR of `text`, `side` points wide (nearest-neighbour scaled).
    @MainActor
    static func image(_ text: String, side: CGFloat = 320) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scale = side / output.extent.width
        let scaled = output.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        let rep = NSCIImageRep(ciImage: scaled)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }
}
