import Foundation
import Testing
@testable import LKUpKit

@Suite struct AdminTests {
    @Test func decodesPeopleWithNodesAndUnknownRoles() throws {
        let json = Data(
            """
            {"people":[
              {"person_id":"01A","name":"Admin","role":"admin","site_ids":["01S"],"created_at":1,
               "nodes":[{"node_id":"01N","kind":"station","label":"Mac app","created_at":2,"last_seen_at":3,"revoked_at":null}]},
              {"person_id":"01B","name":"Maria","role":"manager","site_ids":["01S"],"created_at":4,"nodes":[]},
              {"person_id":"01C","name":"Ghost","role":null,"site_ids":[],"created_at":5,"nodes":[]},
              {"person_id":"01D","name":"Future","role":"auditor","site_ids":[],"created_at":6,"nodes":[]}
            ]}
            """.utf8)
        let people = try Api.decoder.decode(PeopleResponse.self, from: json).people
        #expect(people.count == 4)
        #expect(people[0].role == .admin)
        #expect(people[0].nodes == [AdminNode(nodeId: "01N", kind: "station", label: "Mac app", createdAt: 2, lastSeenAt: 3, revokedAt: nil)])
        #expect(people[0].nodes[0].isRevoked == false)
        #expect(people[1].role == .manager)
        #expect(people[2].role == nil)
        #expect(people[3].role == nil)
    }

    @Test func decodesInviteSessionSnapshotJournalAndErrors() throws {
        let invite = try Api.decoder.decode(InviteResponse.self, from: Data("{\"code\":\"ABCD-EFGH\",\"expires_at\":1790000000000}".utf8))
        #expect(invite == InviteResponse(code: "ABCD-EFGH", expiresAt: 1_790_000_000_000))
        #expect(invite.expiresAtDate == Date(timeIntervalSince1970: 1_790_000_000))

        let session = try Api.decoder.decode(
            SessionInfo.self,
            from: Data("{\"person_id\":\"01A\",\"role\":\"admin\",\"site_ids\":[\"01S\"],\"node_id\":\"01N\",\"epoch\":\"01E\"}".utf8)
        )
        #expect(session.isAdmin)
        #expect(session.nodeId == "01N")

        let snap = try Api.decoder.decode(
            SnapshotResponse.self,
            from: Data("{\"file\":\"/x/backups/snapshots/2026-09-25T10-00-00.000Z.db\",\"seq_high\":6,\"epoch\":\"01E\"}".utf8)
        )
        #expect(snap.seqHigh == 6)

        let journal = try Api.decoder.decode(
            JournalStatus.self,
            from: Data("{\"exported_seq\":6,\"exported_at\":null,\"seq_high\":8,\"lag_ops\":2}".utf8)
        )
        #expect(journal.lagOps == 2)
        #expect(journal.exportedAt == nil)

        let err = try Api.decoder.decode(ApiErrorBody.self, from: Data("{\"error\":\"rejected\",\"reason\":\"fk_missing: site_id\"}".utf8))
        #expect(err.message == "rejected")
        #expect(err.reason == "fk_missing: site_id")
        let conflict = try Api.decoder.decode(ApiErrorBody.self, from: Data("{\"code\":\"epoch_changed\"}".utf8))
        #expect(conflict.message == "epoch_changed")
    }

    @Test func encodesRequestsWithTheServersKeys() throws {
        let pair = PairRequest(code: "AAAA-BBBB", node: PairNode(nodeId: "01N", publicKey: "AAAA=", kind: .station, label: "Mac"))
        let json = String(decoding: try Api.encoder.encode(pair), as: UTF8.self)
        #expect(json == "{\"code\":\"AAAA-BBBB\",\"node\":{\"kind\":\"station\",\"label\":\"Mac\",\"node_id\":\"01N\",\"public_key\":\"AAAA=\"}}")
        // With the proof of the node's key (contracts §128.3), a top-level `node_proof`.
        var proven = pair
        proven.nodeProof = NodeProof(at: 1_791_216_000_000, sig: "c2ln")
        let provenJson = String(decoding: try Api.encoder.encode(proven), as: UTF8.self)
        #expect(provenJson == "{\"code\":\"AAAA-BBBB\",\"node\":{\"kind\":\"station\",\"label\":\"Mac\",\"node_id\":\"01N\",\"public_key\":\"AAAA=\"},\"node_proof\":{\"at\":1791216000000,\"sig\":\"c2ln\"}}")

        let person = String(decoding: try Api.encoder.encode(CreatePersonRequest(name: "Tech", role: .technician)), as: UTF8.self)
        #expect(person == "{\"name\":\"Tech\",\"role\":\"technician\"}")

        let invite = String(decoding: try Api.encoder.encode(CreateInviteRequest(personId: "01B", expiresInS: 3600)), as: UTF8.self)
        #expect(invite == "{\"expires_in_s\":3600,\"person_id\":\"01B\"}")
    }

    @Test func rolesMatchTheSchema() {
        #expect(Role.allCases.map(\.rawValue) == ["operator", "technician", "manager", "admin"])
    }
}

@Suite struct SetupApiTests {
    @Test func decodesPeopleFlagsAndPhones() throws {
        let json = Data(
            """
            {"people":[{"person_id":"01A","name":"Ann","email":"ann@plant.example","role":"admin","site_ids":["01S"],"created_at":1,"has_password":true,"has_pin":false,
              "nodes":[{"node_id":"01N","kind":"phone","label":"iPhone","created_at":2,"last_seen_at":3,"revoked_at":null},
                       {"node_id":"01R","kind":"phone","label":"old","created_at":2,"last_seen_at":3,"revoked_at":9}]}]}
            """.utf8)
        let people = try Api.decoder.decode(PeopleResponse.self, from: json).people
        #expect(people[0].email == "ann@plant.example")
        #expect(people[0].hasPassword)
        #expect(!people[0].hasPin)
        #expect(people[0].hasPhone)
        let noPhone = AdminPerson(personId: "x", name: "x", role: .technician, siteIds: [], createdAt: 0, nodes: [AdminNode(nodeId: "01R", kind: "phone", label: nil, createdAt: 1, lastSeenAt: nil, revokedAt: 5)])
        #expect(!noPhone.hasPhone)
    }

    @Test func decodesPlantAndWorkOrders() throws {
        let plant = try Api.decoder.decode(
            PlantInfo.self,
            from: Data("{\"org\":{\"id\":\"01O\",\"name\":\"Acme\",\"currency\":\"USD\",\"setup_completed_at\":null},\"sites\":[{\"id\":\"01S\",\"name\":\"Main site\",\"code\":null,\"timezone\":\"America/Los_Angeles\",\"locale\":\"en-US\",\"currency\":\"USD\"}]}".utf8)
        )
        #expect(plant.org.setupCompletedAt == nil)
        #expect(plant.mainSite?.timezone == "America/Los_Angeles")

        let created = try Api.decoder.decode(CreateWorkOrderResponse.self, from: Data("{\"work_order_id\":\"01W\",\"number\":\"WO-1\"}".utf8))
        #expect(created.number == "WO-1")

        let list = try Api.decoder.decode(
            WorkOrdersResponse.self,
            from: Data("{\"work_orders\":[{\"work_order_id\":\"01W\",\"number\":\"WO-1\",\"title\":\"Check in\",\"description\":null,\"status\":\"in_progress\",\"priority\":\"medium\",\"type\":\"corrective\",\"site_id\":\"01S\",\"assignee_id\":\"01T\",\"created_at\":1,\"updated_at\":2,\"closed_at\":null},{\"work_order_id\":\"01X\",\"title\":\"Future\",\"status\":\"archived\",\"site_id\":\"01S\",\"created_at\":1,\"updated_at\":1}]}".utf8)
        ).workOrders
        #expect(list[0].status == .inProgress)
        #expect(list[0].status?.isFinished == false)
        #expect(list[1].status == nil)
        #expect(list[1].number == nil)
        #expect(WorkOrderStatus.done.isFinished && WorkOrderStatus.closed.isFinished)

        let snaps = try Api.decoder.decode(
            SnapshotsResponse.self,
            from: Data("{\"dir\":\"/x/backups/snapshots\",\"snapshots\":[{\"name\":\"a.db\",\"file\":\"/x/backups/snapshots/a.db\",\"size\":1024,\"created_at\":5}]}".utf8)
        )
        #expect(snaps.snapshots.count == 1)
    }

    @Test func encodesSetupRequestsWithTheServersKeys() throws {
        func json<T: Encodable>(_ value: T) throws -> String { String(decoding: try Api.encoder.encode(value), as: UTF8.self) }
        #expect(try json(CreatePersonRequest(name: "Max", role: .manager, email: "max@plant.example")) == "{\"email\":\"max@plant.example\",\"name\":\"Max\",\"role\":\"manager\"}")
        #expect(try json(UpdatePersonRequest(name: "Ann", email: "ann@plant.example")) == "{\"email\":\"ann@plant.example\",\"name\":\"Ann\"}")
        #expect(try json(UpdatePersonRequest(clearEmail: true)) == "{\"email\":null}")
        #expect(try json(SetPasswordRequest(newPassword: "first password")) == "{\"new_password\":\"first password\"}")
        #expect(try json(PlantPatch(orgName: "Acme", siteName: "Line 1")) == "{\"org_name\":\"Acme\",\"site_name\":\"Line 1\"}")
        #expect(try json(PlantPatch(setupCompletedAt: 1_790_000_000_000)) == "{\"setup_completed_at\":1790000000000}")
        #expect(try json(PlantPatch(clearSetupCompleted: true)) == "{\"setup_completed_at\":null}")
        #expect(try json(CreateWorkOrderRequest(title: "Check in", description: "Tap Done", assigneeId: "01T", priority: .high)) == "{\"assignee_id\":\"01T\",\"description\":\"Tap Done\",\"priority\":\"high\",\"title\":\"Check in\"}")
    }
}
