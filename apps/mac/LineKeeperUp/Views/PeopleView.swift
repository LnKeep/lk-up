import LKUpKit
import SwiftUI

/// People & invites (plan 5.3): the list, add a person with a role, issue an invite, revoke a node.
struct PeopleView: View {
    var model: AppModel
    @State private var error: String?
    @State private var showAdd = false
    @State private var invite: IssuedInvite?
    @State private var loading = false

    struct IssuedInvite: Identifiable {
        var id: String { response.code }
        var person: AdminPerson
        var response: InviteResponse
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("People with access to this server. Each person signs in on their own phone with a one-time invite.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button { Task { await reload() } } label: { Label("Refresh", systemImage: "arrow.clockwise") }
                Button { showAdd = true } label: { Label("Add person", systemImage: "person.badge.plus") }
                    .buttonStyle(.borderedProminent)
            }
            .padding(12)
            Divider()
            if let error {
                Text(verbatim: error).foregroundStyle(.red).padding(8).frame(maxWidth: .infinity, alignment: .leading)
            }
            if model.people.isEmpty, loading {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(model.people) { person in
                            PersonRow(person: person, ownNodeId: model.identity?.nodeId, onInvite: { issue(person) }, onRevoke: { revoke($0) })
                                .padding(.horizontal, 12)
                            Divider()
                        }
                    }
                }
            }
        }
        .sheet(isPresented: $showAdd) {
            AddPersonSheet(model: model) { personId in
                if let person = model.people.first(where: { $0.personId == personId }) { issue(person) }
            }
        }
        .sheet(item: $invite) { issued in
            InviteSheet(model: model, invite: issued)
        }
        .task { await reload() }
        .frame(minWidth: 640, minHeight: 400)
    }

    private func reload() async {
        loading = true
        defer { loading = false }
        do {
            try await model.loadPeople()
            error = nil
        } catch {
            self.error = AppModel.describe(error)
        }
    }

    private func issue(_ person: AdminPerson) {
        Task {
            do {
                let response = try await model.invite(personId: person.personId)
                invite = IssuedInvite(person: person, response: response)
                error = nil
            } catch {
                self.error = AppModel.describe(error)
            }
        }
    }

    private func revoke(_ nodeId: String) {
        Task {
            do {
                try await model.revoke(nodeId: nodeId)
                error = nil
            } catch {
                self.error = AppModel.describe(error)
            }
        }
    }
}

struct PersonRow: View {
    var person: AdminPerson
    var ownNodeId: String?
    var onInvite: () -> Void
    var onRevoke: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(verbatim: person.name).font(.headline)
                if let role = person.role {
                    Text(roleName(role)).font(.caption).padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Color.secondary.opacity(0.15), in: Capsule())
                } else {
                    Text("no role").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button("Invite…") { onInvite() }.controlSize(.small)
            }
            if person.nodes.isEmpty {
                Text("No devices yet").font(.caption).foregroundStyle(.secondary)
            } else {
                ForEach(person.nodes) { node in
                    HStack(spacing: 8) {
                        Image(systemName: icon(for: node.kind)).foregroundStyle(.secondary).frame(width: 16)
                        Text(verbatim: node.label ?? node.nodeId).lineLimit(1)
                        if node.nodeId == ownNodeId {
                            Text("this Mac").font(.caption2).foregroundStyle(.secondary)
                        }
                        if node.isRevoked {
                            Text("revoked").font(.caption2).foregroundStyle(.red)
                        } else if let seen = node.lastSeenAt {
                            Text("seen \(Date(timeIntervalSince1970: Double(seen) / 1000), format: .relative(presentation: .named))")
                                .font(.caption2).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if !node.isRevoked, node.nodeId != ownNodeId {
                            Button("Revoke") { onRevoke(node.nodeId) }.controlSize(.mini)
                        }
                    }
                    .font(.callout)
                }
            }
        }
        .padding(.vertical, 4)
    }

    private func icon(for kind: String) -> String {
        switch kind {
        case "phone": return "iphone"
        case "browser": return "safari"
        case "station": return "desktopcomputer"
        default: return "server.rack"
        }
    }
}

func roleName(_ role: Role) -> LocalizedStringKey {
    switch role {
    case .operator: return "Operator"
    case .technician: return "Technician"
    case .manager: return "Manager"
    case .admin: return "Admin"
    }
}

struct AddPersonSheet: View {
    var model: AppModel
    var onCreated: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var role: Role = .technician
    @State private var error: String?
    @State private var working = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Add a person").font(.headline)
            Form {
                TextField("Name", text: $name)
                Picker("Role", selection: $role) {
                    ForEach(Role.allCases) { r in Text(roleName(r)).tag(r) }
                }
            }
            .formStyle(.columns)
            if let error { Text(verbatim: error).foregroundStyle(.red).font(.callout) }
            HStack {
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("Add and invite") { create() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(working || name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 380)
    }

    private func create() {
        working = true
        Task {
            do {
                let id = try await model.addPerson(name: name.trimmingCharacters(in: .whitespaces), role: role)
                dismiss()
                onCreated(id)
            } catch {
                self.error = AppModel.describe(error)
                working = false
            }
        }
    }
}

/// The issued invite: the code in big letters and a QR that also carries the plant address.
struct InviteSheet: View {
    var model: AppModel
    var invite: PeopleView.IssuedInvite
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 14) {
            Text("Invite for \(invite.person.name)").font(.headline)
            Text(verbatim: invite.response.code)
                .font(.system(size: 34, weight: .bold, design: .monospaced))
                .textSelection(.enabled)
            if let qr = model.plantQR {
                var withInvite = qr
                let _ = withInvite.invite = invite.response.code
                if let image = QRCode.image(withInvite.text, side: 220) {
                    Image(nsImage: image).interpolation(.none).resizable().frame(width: 220, height: 220)
                        .padding(8).background(Color.white, in: RoundedRectangle(cornerRadius: 6))
                }
            }
            Text("One person, one use. On the phone: Connect (scan the QR or type the address), then Sign in with this code. Valid until \(invite.response.expiresAtDate, format: .dateTime.day().month().hour().minute())")
                .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("Copy code") { model.copy(invite.response.code) }
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 400)
    }
}
