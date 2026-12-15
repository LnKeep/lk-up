import Foundation
import Testing
@testable import LKUpKit

@Suite struct ConnectQRTests {
    @Test func plantQrMatchesTheMobileFormat() {
        let qr = PlantQR(url: "https://192.168.1.68:8420", fingerprint: Fixtures.fingerprint, instanceId: Fixtures.instanceId)
        #expect(
            qr.text
                == "lkup://connect?url=https%3A%2F%2F192.168.1.68%3A8420&fp=sha256%3AHGPXKVM%2Fwh3ktBgnBOOmmH%2Fo21jTMpMgaUUcNCqjYcQ%3D&id=01M3DE1HTM7WXSHCX7NPDZ6V3T"
        )
    }

    @Test func inviteQrAppendsTheCodeAndRoundTrips() {
        let qr = PlantQR(url: "https://10.0.0.5:8420", fingerprint: Fixtures.fingerprint, instanceId: Fixtures.instanceId, invite: "ABCD-EFGH")
        #expect(qr.text.hasSuffix("&invite=ABCD-EFGH"))
        #expect(PlantQR.parse(qr.text) == qr)
        let bare = PlantQR(url: "https://10.0.0.5:8420")
        #expect(bare.text == "lkup://connect?url=https%3A%2F%2F10.0.0.5%3A8420")
        #expect(PlantQR.parse(bare.text) == bare)
    }

    @Test func roundTripsPlusSlashEqualsAndSpaces() {
        // A base64 fingerprint with every special character, as CI's runner produced.
        let qr = PlantQR(url: "https://192.168.64.9:8433", fingerprint: "sha256:Knuy3y6ORMEnrO2a+tqLj+IgUtSe6xE+fvkPSDRzg5E=", instanceId: "01M3DH4SH9SBFDWR2PZ5C6KTXR", invite: "BUR7-OSHT")
        #expect(qr.text.contains("fp=sha256%3AKnuy3y6ORMEnrO2a%2BtqLj%2BIgUtSe6xE%2BfvkPSDRzg5E%3D"))
        #expect(PlantQR.parse(qr.text) == qr)
        #expect(PlantQR.formDecode("a+b%2Bc") == "a b+c")
        #expect(PlantQR.parse("lkup://connect?url=https%3A%2F%2Fh%3A1&fp=x+y")?.fingerprint == "x y")
    }

    @Test func formEncodingFollowsURLSearchParams() {
        #expect(PlantQR.formEncode("a b*c-d.e_f") == "a+b*c-d.e_f")
        #expect(PlantQR.formEncode("sha256:ab+/=") == "sha256%3Aab%2B%2F%3D")
        #expect(PlantQR.formEncode("é") == "%C3%A9")
    }

    @Test func rejectsForeignCodes() {
        #expect(PlantQR.parse("https://10.0.0.5:8420") == nil)
        #expect(PlantQR.parse("lkup://other?url=x") == nil)
        #expect(PlantQR.parse("lkup://connect?fp=sha256%3Ax") == nil)
        #expect(PlantQR.parse("not a url") == nil)
    }
}
