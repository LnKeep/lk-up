import Combine
import LKUpKit
import SwiftUI

/// The run/stop lamp of the andon board.
struct Lamp: View {
    var state: ServerState

    var body: some View {
        Circle()
            .fill(Color(nsColor: StatusIcon.color(for: state)))
            .frame(width: 12, height: 12)
            .overlay(Circle().strokeBorder(Color.primary.opacity(0.2)))
            .accessibilityHidden(true)
    }
}

/// A value shown in monospace that copies itself on click. `fill` stretches it over the row (left-aligned);
/// off, it takes its own width, for the value side of a form row.
struct CopyRow: View {
    var label: LocalizedStringKey?
    var value: String
    var fill = true
    var onCopy: (String) -> Void
    @State private var copied = false

    var body: some View {
        Button {
            onCopy(value)
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                copied = false
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if let label {
                    Text(label).foregroundStyle(.secondary).frame(width: 80, alignment: .leading)
                }
                Text(verbatim: value)
                    .font(.system(.body, design: .monospaced))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: fill ? .infinity : nil, alignment: .leading)
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .foregroundStyle(copied ? Color.green : Color.secondary)
                    .frame(width: 14)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(copied ? Text("Copied") : Text("Click to copy"))
    }
}

/// A sentence for the current state, next to the lamp.
struct StateText: View {
    var state: ServerState
    var port: Int

    var body: some View {
        switch state {
        case .running(let h):
            Text("Running · v\(h.version) · #\(String(h.seqHigh))")
        case .starting:
            Text("Starting…")
        case .stopped:
            Text("Stopped")
        case .notInstalled:
            Text("Not installed")
        case .portBusy(.anotherInstance):
            Text("Port \(String(port)) is used by another LineKeeper Up server")
        case .portBusy(.otherProgram):
            Text("Port \(String(port)) is used by another program")
        case .failing(let code, _):
            if let code {
                Text("Server keeps exiting (code \(code))")
            } else {
                Text("Server keeps exiting")
            }
        }
    }
}

struct JournalText: View {
    var health: HealthResponse
    @State private var now = Date()
    private let tick = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    var body: some View {
        Group {
            if let age = health.journalExportAge(now: now) {
                Text("Journal exported up to #\(String(health.journalExportedSeq)), \(String(Int(age))) s ago")
            } else {
                Text("Journal not exported yet (\(String(health.journalLag)) ops waiting)")
            }
        }
        .onReceive(tick) { now = $0 }
    }
}

struct NoticeView: View {
    var notice: Notice
    var model: AppModel

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(color)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: notice.text).fixedSize(horizontal: false, vertical: true)
                if let path = notice.path {
                    Text(verbatim: path).font(.caption).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle)
                    Button("Show in Finder") { model.revealInFinder(path) }
                        .controlSize(.small)
                }
            }
            Spacer(minLength: 0)
            Button {
                model.notice = nil
            } label: {
                Image(systemName: "xmark").font(.caption)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Dismiss"))
        }
        .padding(8)
        .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
    }

    private var icon: String {
        switch notice.kind {
        case .info: return "info.circle"
        case .success: return "checkmark.circle"
        case .failure: return "exclamationmark.triangle"
        }
    }

    private var color: Color {
        switch notice.kind {
        case .info: return .accentColor
        case .success: return .green
        case .failure: return .red
        }
    }
}

/// The admin-invite prompt shown when the app is not (or no longer) a paired node.
struct InvitePrompt: View {
    var model: AppModel
    @State private var code = ""
    @State private var error: String?
    @State private var working = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("This app is not connected as an admin. Enter an admin invite code once.")
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                TextField("XXXX-XXXX", text: $code)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(.body, design: .monospaced))
                    .onSubmit { connect() }
                Button("Connect") { connect() }
                    .disabled(working || InviteCode.normalize(code) == nil)
            }
            if let error {
                Text(verbatim: error).font(.caption).foregroundStyle(.red)
            }
        }
        .padding(8)
        .background(Color(nsColor: StatusIcon.warn).opacity(0.15), in: RoundedRectangle(cornerRadius: 6))
    }

    private func connect() {
        working = true
        error = nil
        Task {
            do {
                try await model.pair(code: code)
                code = ""
            } catch {
                self.error = AppModel.describe(error)
            }
            working = false
        }
    }
}
