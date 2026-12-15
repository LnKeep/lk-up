import AppKit
import LKUpKit

/// The lamp in the menu bar: a ring with a filled dot coloured by the server state (andon colours of
/// the design kit: run green, stop red, warn amber).
enum StatusIcon {
    static let run = NSColor(red: 0x3B / 255, green: 0xE3 / 255, blue: 0x7F / 255, alpha: 1)
    static let stop = NSColor(red: 0xFF / 255, green: 0x5F / 255, blue: 0x52 / 255, alpha: 1)
    static let warn = NSColor(red: 0xFF / 255, green: 0xB6 / 255, blue: 0x48 / 255, alpha: 1)

    static func color(for state: ServerState) -> NSColor {
        switch state {
        case .running: return run
        case .starting: return warn
        case .stopped, .notInstalled: return stop
        case .portBusy, .failing: return stop
        }
    }

    @MainActor
    static func image(for state: ServerState) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { rect in
            let ring = NSBezierPath(roundedRect: rect.insetBy(dx: 1.5, dy: 1.5), xRadius: 4, yRadius: 4)
            ring.lineWidth = 1.5
            NSColor.secondaryLabelColor.setStroke()
            ring.stroke()
            let dot = NSBezierPath(ovalIn: rect.insetBy(dx: 5.5, dy: 5.5))
            color(for: state).setFill()
            dot.fill()
            return true
        }
        image.isTemplate = false
        return image
    }
}
