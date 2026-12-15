import AppKit
import LKUpKit
import SwiftUI

/// The first-run setup assistant (plan 5.3, 5.5), the window's Setup tab: eight steps in a sidebar,
/// one at a time on the right, with the state of every step derived from the server. The window opens
/// on it at launch until the server is installed; the menu offers "Continue setup" until it is finished.
struct SetupAssistantView: View {
    var model: AppModel
    private var setup: SetupModel { model.setup }

    var body: some View {
        HStack(spacing: 0) {
            SetupSidebar(model: model)
                .frame(width: 236)
                .background(Color(nsColor: .underPageBackgroundColor))
            Divider()
            SetupStepPane(model: model)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .onAppear {
            setup.onScreen = true
            Task { await setup.refresh(force: true) }
        }
        .onDisappear { setup.onScreen = false }
    }
}

/// The list of steps with their lamps and the progress line.
struct SetupSidebar: View {
    var model: AppModel
    private var setup: SetupModel { model.setup }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 40, height: 40)
                VStack(alignment: .leading, spacing: 1) {
                    Text("LineKeeper Up").font(.headline)
                    Text("Setup").font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 18)
            .padding(.bottom, 14)
            VStack(alignment: .leading, spacing: 2) {
                ForEach(SetupStep.allCases) { step in
                    SetupStepRow(step: step, state: setup.progress[step], isCurrent: step == setup.current, enabled: model.prefs.onboarded || step == .server) {
                        setup.go(to: step)
                    }
                }
            }
            .padding(.horizontal, 8)
            Spacer(minLength: 12)
            VStack(alignment: .leading, spacing: 6) {
                ProgressView(value: Double(setup.progress.doneCount), total: Double(setup.progress.total))
                    .progressViewStyle(.linear)
                    .tint(Color(nsColor: StatusIcon.run))
                Text("\(setup.progress.doneCount) of \(setup.progress.total) steps done")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(16)
        }
    }
}

struct SetupStepRow: View {
    var step: SetupStep
    var state: SetupStepState
    var isCurrent: Bool
    var enabled: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                StepBadge(number: step.rawValue + 1, done: state == .done, current: isCurrent)
                Text(step.shortTitle)
                    .font(.callout)
                    .fontWeight(isCurrent ? .semibold : .regular)
                    .foregroundStyle(enabled ? .primary : .tertiary)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 8)
            .background(isCurrent ? Color.accentColor.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(Text(step.shortTitle))
        .accessibilityValue(state == .done ? Text("Done") : Text("To do"))
    }
}

/// A numbered circle that turns into a green check when the step is done.
struct StepBadge: View {
    var number: Int
    var done: Bool
    var current: Bool

    var body: some View {
        ZStack {
            if done {
                Circle().fill(Color(nsColor: StatusIcon.run))
                Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.black.opacity(0.75))
            } else {
                Circle().strokeBorder(current ? Color.accentColor : Color.secondary.opacity(0.5), lineWidth: current ? 2 : 1)
                Text(verbatim: String(number)).font(.system(size: 10, weight: .semibold)).foregroundStyle(current ? Color.accentColor : .secondary)
            }
        }
        .frame(width: 20, height: 20)
        .accessibilityHidden(true)
    }
}

extension SetupStep {
    /// The sidebar wording.
    var shortTitle: LocalizedStringKey {
        switch self {
        case .server: return "Server"
        case .certificate: return "Certificate"
        case .admin: return "Administrator"
        case .plant: return "Plant"
        case .people: return "People"
        case .phones: return "Phone"
        case .firstTask: return "First task"
        case .backup: return "Backup & finish"
        }
    }

    var title: LocalizedStringKey {
        switch self {
        case .server: return "The server on this Mac"
        case .certificate: return "Trust the certificate"
        case .admin: return "Your administrator account"
        case .plant: return "Name the plant"
        case .people: return "Add a manager and a technician"
        case .phones: return "Connect the technician's phone"
        case .firstTask: return "The first task"
        case .backup: return "Backup and finish"
        }
    }

    var lead: LocalizedStringKey {
        switch self {
        case .server: return "LineKeeper Up runs as a background service on this Mac: it starts at login and keeps running after you close this window. Phones on the same Wi‑Fi connect to it."
        case .certificate: return "The server uses its own certificate. Trusting it once keeps Safari and Chrome on this Mac from warning when you open the web app. macOS asks for your login password."
        case .admin: return "With an email and a password you can sign in to the web app from any computer on the plant network, without this Mac."
        case .plant: return "The organization is the company; the site is the plant your people belong to. More sites can be added later in the web app."
        case .people: return "Two people to start: a manager who triages requests and assigns work, and a technician who does it on the phone. You can add more later under People & invites."
        case .phones: return "Install LineKeeper Up on the technician's phone and scan this code. It carries the server address, the certificate fingerprint and a one-time invite; the phone connects and signs in by itself."
        case .firstTask: return "A small work order for the technician. When it turns green here, the phone is connected, signed in and syncing — the whole path works."
        case .backup: return "Make the first backup, check the list, and finish. Everything here can be changed later."
        }
    }
}

/// The right pane: title, lead, the step's own content and its footer.
struct SetupStepPane: View {
    var model: AppModel
    private var setup: SetupModel { model.setup }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Step \(setup.current.rawValue + 1) of \(SetupStep.allCases.count)")
                    .font(.caption).foregroundStyle(.secondary)
                Text(setup.current.title).font(.title2).bold()
                Text(setup.current.lead)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 28)
            .padding(.top, 24)
            .padding(.bottom, 16)
            ScrollView {
                Group {
                    switch setup.current {
                    case .server: ServerStep(model: model)
                    case .certificate: CertificateStep(model: model)
                    case .admin: AdminStep(model: model)
                    case .plant: PlantStep(model: model)
                    case .people: PeopleStep(model: model)
                    case .phones: PhonesStep(model: model)
                    case .firstTask: FirstTaskStep(model: model)
                    case .backup: BackupStep(model: model)
                    }
                }
                .padding(.horizontal, 28)
                .padding(.bottom, 20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let error = setup.lastError {
                Text(verbatim: error).font(.caption).foregroundStyle(.red).padding(.horizontal, 28).padding(.bottom, 6)
            }
        }
    }
}

/// The footer every step ends with: Back, an optional secondary action, the primary button.
struct StepFooter<Secondary: View>: View {
    var model: AppModel
    var primary: LocalizedStringKey
    var primaryEnabled = true
    var busy = false
    var showBack = true
    @ViewBuilder var secondary: () -> Secondary
    var action: () -> Void

    init(
        model: AppModel,
        primary: LocalizedStringKey,
        primaryEnabled: Bool = true,
        busy: Bool = false,
        showBack: Bool = true,
        @ViewBuilder secondary: @escaping () -> Secondary = { EmptyView() },
        action: @escaping () -> Void
    ) {
        self.model = model
        self.primary = primary
        self.primaryEnabled = primaryEnabled
        self.busy = busy
        self.showBack = showBack
        self.secondary = secondary
        self.action = action
    }

    var body: some View {
        HStack {
            if showBack, model.setup.current.previous != nil {
                Button("Back") { model.setup.back() }.disabled(busy)
            }
            Spacer()
            secondary()
            if busy { ProgressView().controlSize(.small) }
            Button(primary, action: action)
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(!primaryEnabled || busy)
        }
        .padding(.top, 18)
    }
}

/// A green / amber / red line with a lamp, for the state of a step.
struct StatusLine: View {
    enum Tone { case run, warn, stop, off }
    var tone: Tone
    var text: Text
    var detail: String?

    init(tone: Tone, text: LocalizedStringKey, detail: String? = nil) {
        self.tone = tone
        self.text = Text(text)
        self.detail = detail
    }

    /// A line whose text is data (a person's name), not a phrase to translate.
    init(tone: Tone, verbatim: String, detail: String? = nil) {
        self.tone = tone
        self.text = Text(verbatim: verbatim)
        self.detail = detail
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Circle()
                .fill(color)
                .frame(width: 10, height: 10)
                .overlay(Circle().strokeBorder(Color.primary.opacity(0.15)))
                .alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 4 }
            VStack(alignment: .leading, spacing: 2) {
                text.fontWeight(.medium)
                if let detail {
                    Text(verbatim: detail).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var color: Color {
        switch tone {
        case .run: return Color(nsColor: StatusIcon.run)
        case .warn: return Color(nsColor: StatusIcon.warn)
        case .stop: return Color(nsColor: StatusIcon.stop)
        case .off: return Color.secondary.opacity(0.35)
        }
    }
}

/// A form row: a right-aligned label and a field.
struct FormRow<Field: View>: View {
    var label: LocalizedStringKey
    @ViewBuilder var field: () -> Field

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).frame(width: 130, alignment: .trailing).foregroundStyle(.secondary)
            field()
        }
    }
}

/// A rounded card for a group of fields or a status.
struct SetupCard<Content: View>: View {
    var title: LocalizedStringKey?
    @ViewBuilder var content: () -> Content

    init(title: LocalizedStringKey? = nil, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title { Text(title).font(.headline) }
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.primary.opacity(0.08)))
    }
}
