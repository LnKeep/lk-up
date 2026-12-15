import Foundation
import Testing
@testable import LKUpPushKit

private func parse(_ chunks: [String]) -> (events: [SseEvent], parser: SseParser) {
    var events: [SseEvent] = []
    let parser = SseParser { events.append($0) }
    for chunk in chunks { parser.feed(chunk) }
    return (events, parser)
}

@Suite struct SseParserTests {
    @Test func aFrameAsTheServerWritesIt() {
        let result = parse(["id: 01J\nevent: notification\ndata: {\"id\":\"01J\"}\n\n"])
        #expect(result.events == [SseEvent(id: "01J", event: "notification", data: "{\"id\":\"01J\"}")])
    }

    @Test func theRetryLineAndAKeepAliveCommentDispatchNothing() {
        let result = parse(["retry: 3000\n\n: keep-alive\n\n"])
        #expect(result.events.isEmpty)
        #expect(result.parser.retryMs == 3000)
    }

    @Test func severalDataLinesJoinWithANewline() {
        let result = parse(["data: one\ndata: two\ndata:three\n\n"])
        #expect(result.events.map(\.data) == ["one\ntwo\nthree"])
        #expect(result.events.map(\.event) == ["message"])
    }

    @Test func aBlankLineWithoutDataDispatchesNothingAndForgetsTheEventType() {
        let result = parse(["event: ready\n\ndata: x\n\n"])
        #expect(result.events == [SseEvent(id: nil, event: "message", data: "x")])
    }

    @Test func theIdStaysForTheNextEventAndTheTypeDoesNot() {
        let result = parse(["id: a\nevent: notification\ndata: 1\n\ndata: 2\n\n"])
        #expect(result.events.map(\.id) == ["a", "a"])
        #expect(result.events.map(\.event) == ["notification", "message"])
    }

    @Test func anIdWithANulIsIgnoredAndSoIsAnUnknownField() {
        let result = parse(["id: a\u{0}b\nfoo: bar\nbogus\ndata: x\n\n"])
        #expect(result.events == [SseEvent(id: nil, event: "message", data: "x")])
    }

    @Test func aFieldWithoutAColonIsTheNameAloneAndOneLeadingSpaceIsDropped() {
        let result = parse(["data\n\ndata:  two spaces\n\n"])
        // «data» alone is an empty data line: an event with an empty body.
        #expect(result.events.map(\.data) == ["", " two spaces"])
    }

    @Test func chunksMayEndAnywhereIncludingBetweenCRAndLF() {
        let text = "id: 7\r\nevent: notification\r\ndata: {\"a\":1}\r\n\r\n"
        let result = parse(text.map { String($0) })
        #expect(result.events == [SseEvent(id: "7", event: "notification", data: "{\"a\":1}")])
        let split = parse(["id: 7\r", "\nevent: ready\r\n", "data: x\r\n\r", "\n"])
        #expect(split.events == [SseEvent(id: "7", event: "ready", data: "x")])
    }

    @Test func aLoneCRIsALineEnd() {
        let result = parse(["data: x\r\r"])
        #expect(result.events.map(\.data) == ["x"])
    }

    @Test func aByteOrderMarkAtTheStartOfTheStreamIsDropped() {
        var events: [SseEvent] = []
        let parser = SseParser { events.append($0) }
        parser.feed(Data([0xEF, 0xBB, 0xBF]) + Data("data: x\n\ndata: y\n\n".utf8))
        #expect(events.map(\.data) == ["x", "y"])
    }

    @Test func noRetryMeansNilAndANonNumberIsIgnored() {
        #expect(parse(["data: x\n\n"]).parser.retryMs == nil)
        #expect(parse(["retry: soon\n\n"]).parser.retryMs == nil)
    }

    @Test func aCharacterSplitBetweenTwoChunksIsReadWhole() {
        // «é» is C3 A9 and «€» is E2 82 AC; the chunks cut them in the middle.
        let bytes = Array("data: é€\n\n".utf8)
        var events: [SseEvent] = []
        let parser = SseParser { events.append($0) }
        parser.feed(Data(bytes[0..<7]))
        parser.feed(Data(bytes[7..<10]))
        parser.feed(Data(bytes[10...]))
        #expect(events.map(\.data) == ["é€"])
    }

    @Test func lineTakesAFinishedLine() {
        var events: [SseEvent] = []
        let parser = SseParser { events.append($0) }
        parser.line("event: ready")
        parser.line("data: {}")
        parser.line("")
        #expect(events == [SseEvent(id: nil, event: "ready", data: "{}")])
    }

    @Test func aLineOverTheLimitSpoilsItsEventOnlyAndTheNextOneStillComes() {
        var events: [SseEvent] = []
        let parser = SseParser { events.append($0) }
        parser.feed("data: ")
        parser.feed(Data(repeating: 0x61, count: SseParser.limit + 10))
        parser.feed("\n\ndata: next\n\n")
        #expect(events.map(\.data) == ["next"])
    }

    @Test func aStreamOfManySmallEventsKeepsNothingBetweenThem() {
        var count = 0
        let parser = SseParser { _ in count += 1 }
        for index in 0..<1000 { parser.feed("data: \(index)\n\n") }
        #expect(count == 1000)
    }
}
