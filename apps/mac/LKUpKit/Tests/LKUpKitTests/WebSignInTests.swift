import Foundation
import Testing
@testable import LKUpKit

@Suite struct WebSignInTests {
    @Test func buildsTheSignInLinkFromTheLanAddress() {
        #expect(
            WebSignIn.url(base: "https://192.168.1.68:8434", code: "ABCD-EFGH")?.absoluteString
                == "https://192.168.1.68:8434/sign-in?code=ABCD-EFGH"
        )
        // a trailing slash, a lower-case code without the dash, a hostname
        #expect(
            WebSignIn.url(base: "https://plant-mac.local:8420/", code: "abcdefgh")?.absoluteString
                == "https://plant-mac.local:8420/sign-in?code=ABCD-EFGH"
        )
        #expect(WebSignIn.inviteLifetimeS == 600)
    }

    @Test func rejectsWhatIsNotAnAddress() {
        #expect(WebSignIn.url(base: "", code: "ABCD-EFGH") == nil)
        #expect(WebSignIn.url(base: "lkup://connect?url=x", code: "ABCD-EFGH") == nil)
        #expect(WebSignIn.url(base: "192.168.1.68:8434", code: "ABCD-EFGH") == nil)
        #expect(WebSignIn.appUrl(base: "https://192.168.1.68:8434/")?.absoluteString == "https://192.168.1.68:8434/")
    }

    @Test func trustCheckArguments() {
        #expect(TrustInstaller.verifyArguments(caCertificate: URL(fileURLWithPath: "/d/ca.crt")) == ["verify-cert", "-c", "/d/ca.crt", "-L"])
    }

    @Test func openWebAppUsesTheLoopbackAddress() {
        #expect(WebSignIn.localBase(port: 8420) == "https://127.0.0.1:8420")
        #expect(
            WebSignIn.url(base: WebSignIn.localBase(port: 8434), code: "ABCD-EFGH")?.absoluteString
                == "https://127.0.0.1:8434/sign-in?code=ABCD-EFGH")
        #expect(WebSignIn.appUrl(base: WebSignIn.localBase(port: 8434))?.host == "127.0.0.1")
    }
}
