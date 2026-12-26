import Foundation
import OSLog
import Testing
@testable import IdeasKit
#if canImport(UIKit)
	import ImageIO
	import UIKit
	import UniformTypeIdentifiers
#endif

/// A report as the server sends it.
func bugJSON(
	_ id: String,
	_ status: String = "new",
	title: String? = nil,
	body: String? = nil,
	deviceRef: String? = nil,
	screenshots: Int = 0,
	withLog: Bool = false,
	mine: Bool = true,
	createdAt: Double = 1_700_000_000_000
) -> [String: Any] {
	var json: [String: Any] = [
		"id": id,
		"title": title ?? "Report \(id)",
		"body": body ?? title ?? "Report \(id)",
		"steps": "",
		"status": status,
		"screenshots": screenshots,
		"withLog": withLog,
		"createdAt": createdAt,
		"statusAt": createdAt,
		"history": [["status": "new", "at": createdAt]],
		"mine": mine,
	]
	if let deviceRef { json["deviceRef"] = deviceRef }
	return json
}

let poolKey = Data([0x01, 0x02, 0x03])

@MainActor
func makeBugs(
	_ board: FakeBoard,
	pool: BugReports.Pool? = BugReports.Pool(
		key: poolKey,
		deviceID: "ABC-123",
		devices: ["ABC-123": "Teal Otter", "DEF-456": "Brown Poppy"],
		lastSync: Date(timeIntervalSince1970: 1_765_000_000)
	),
	log: (@Sendable () async -> String?)? = { "12:00 relay connected" },
	defaults: UserDefaults = UserDefaults(suiteName: "ideas-test-\(UUID().uuidString)")!,
	now: @escaping () -> Date = Date.init
) -> BugReports {
	BugReports(
		ideas: makeIdeas(board, defaults: defaults, now: now),
		pool: { pool },
		log: log,
		logNote: "What Kept noted in the last day.",
		emailNote: "Only if we may write to you.",
		model: "iPhone 17 Pro",
		build: "457"
	)
}

@MainActor
struct BugLoadingTests {
	@Test func decodesTheServersReports() throws {
		let json = """
			{"bugs":[
			  {"id":"aaaaaaaaaa","title":"Widget check-off","body":"Widget check-off\\ndoesn't show until a restart",
			   "steps":"1. tap","status":"fixed","note":"Thanks","shippedIn":"1.17","deviceRef":"5f3034683351283e",
			   "screenshots":2,"withLog":true,"createdAt":1730505600000,"statusAt":1732752000000,
			   "history":[{"status":"new","at":1730505600000},{"status":"fixed","at":1732752000000}],"mine":false},
			  {"id":"bbbbbbbbbb","title":"From the future","body":"Something else","status":"triaged","createdAt":1730505600000}
			]}
			"""
		struct List: Decodable { let bugs: [IdeasKit.Bug] }  // Testing has a Bug too
		let decoder = JSONDecoder()
		decoder.dateDecodingStrategy = .millisecondsSince1970
		let bugs = try decoder.decode(List.self, from: Data(json.utf8)).bugs
		#expect(bugs.count == 2)
		#expect(bugs[0].status == .fixed)
		#expect(!bugs[0].isOpen)
		#expect(bugs[0].detail == "doesn't show until a restart")
		#expect(bugs[0].shippedIn == "1.17")
		#expect(bugs[0].screenshots == 2)
		#expect(bugs[0].withLog)
		#expect(bugs[0].when(.fixed) == Date(timeIntervalSince1970: 1_732_752_000))
		#expect(bugs[1].status == .unknown)
		#expect(bugs[1].isOpen)
		#expect(bugs[1].detail == "Something else")
		#expect(bugs[1].steps == "")
		#expect(!bugs[1].withLog)
		#expect(bugs[1].history.isEmpty)
	}

	@Test func headsThePageWithTheWholeFirstLine() {
		func bug(title: String, body: String) -> IdeasKit.Bug {
			IdeasKit.Bug(id: "x", title: title, body: body, status: .new, createdAt: Date())
		}
		// the server cut the first line short at a word: the page shows all of it once
		let long = "The streak resets to zero on the widget until I open the app again"
		let cut = bug(title: "The streak resets to zero on the widget until I open…", body: "\(long)\nOnly on Mondays.")
		#expect(cut.heading == long)
		#expect(cut.detail == "Only on Mondays.")
		// or in the middle of a word, with no space to cut at
		let word = bug(title: "Supercalifragilistic…", body: "Supercalifragilisticexpialidocious")
		#expect(word.heading == "Supercalifragilisticexpialidocious")
		#expect(word.detail == "")
		// the title is the first line, leading blank lines and all
		let same = bug(title: "Widget check-off", body: "\n  Widget check-off  \nshows late")
		#expect(same.heading == "Widget check-off")
		#expect(same.detail == "shows late")
		// the developer renamed it: their title, then everything the person wrote
		let renamed = bug(title: "Widget lags after midnight", body: "Widget check-off\nshows late")
		#expect(renamed.heading == "Widget lags after midnight")
		#expect(renamed.detail == "Widget check-off\nshows late")
		// a cut title that isn't the start of the first line is a rename too
		let other = bug(title: "Something else…", body: "Widget check-off")
		#expect(other.heading == "Something else…")
		#expect(other.detail == "Widget check-off")
	}

	@Test func asksForThePoolsReportsByItsTag() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/bugs", 200, ["bugs": [bugJSON("one", "planned"), bugJSON("two", "fixed")]])
		let bugs = makeBugs(board)
		await bugs.load()
		#expect(bugs.phase == .loaded)
		#expect(bugs.open.map(\.id) == ["one"])
		#expect(bugs.done.map(\.id) == ["two"])
		let call = board.calls[0]
		#expect(call.headers["X-Ideas-Pool"] == "08421256b493b532eba8528f2fb785f57412357e6dc4bd9e48997c0fbbc54ea7")
		#expect(call.headers["X-Ideas-Voter"] == "3f9a0c1e-1b2c-4d3e-8f90-123456789abc")
	}

	@Test func leavesThePoolOutWhenThereIsNone() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/bugs", 200, ["bugs": []])
		let bugs = makeBugs(board, pool: nil)
		await bugs.load()
		#expect(bugs.phase == .loaded)
		#expect(board.calls[0].headers["X-Ideas-Pool"] == nil)
	}

	@Test func saysWhyItCantLoad() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/bugs", 503)
		let bugs = makeBugs(board)
		await bugs.load()
		#expect(bugs.phase == .failed("The developer's server had a problem. Try again in a bit."))
	}

	@Test func namesTheDeviceEachReportCameFrom() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/bugs", 200, ["bugs": [
			bugJSON("poppy", deviceRef: BugReports.deviceRef(id: "DEF-456"), mine: false),
			bugJSON("gone", deviceRef: BugReports.deviceRef(id: "XYZ-000"), mine: false),
			bugJSON("old", mine: true),
		]])
		let bugs = makeBugs(board)
		await bugs.load()
		#expect(bugs.deviceName(of: bugs.bug("poppy")!) == "Brown Poppy")
		#expect(bugs.deviceName(of: bugs.bug("gone")!) == nil)
		#expect(bugs.deviceName(of: bugs.bug("old")!) == "Teal Otter")
	}
}

@MainActor
struct BugSendingTests {
	@Test func sendsTheReportWithWhatTheDeviceIsAndNoName() async throws {
		let board = FakeBoard()
		board.reply("POST /v1/kept/bugs", 201, ["bug": bugJSON("new1", title: "It crashes", withLog: true)])
		let bugs = makeBugs(board)
		var draft = BugReports.Draft()
		draft.body = "  It crashes\nwhen I open the widget  "
		draft.steps = " 1. open the widget "
		draft.email = " someone@example.com "
		let bug = try await bugs.send(draft)
		#expect(bug.id == "new1")
		#expect(bugs.bugs.map(\.id) == ["new1"])
		#expect(bugs.reported)
		#expect(bugs.problem == nil)

		let call = board.calls[0]
		#expect(call.headers["X-Ideas-Pool"] == BugReports.poolTag(key: poolKey))
		#expect(call.body["body"] as? String == "It crashes\nwhen I open the widget")
		#expect(call.body["steps"] as? String == "1. open the widget")
		#expect(call.body["email"] as? String == "someone@example.com")
		#expect(call.body["logs"] as? String == "12:00 relay connected")
		let device = try #require(call.body["device"] as? [String: String])
		#expect(device["model"] == "iPhone 17 Pro")
		#expect(device["version"] == "1.16")
		#expect(device["build"] == "457")
		#expect(device["poolSize"] == "2")
		#expect(device["ref"] == "5f3034683351283e")
		#expect(device["lastSync"] == "2025-12-06T05:46:40Z")
		#expect(device["os"] != nil)
		#expect(device["language"] != nil)
		// the name never goes, in any field
		#expect(!device.values.contains { $0.contains("Teal Otter") || $0.contains("Brown Poppy") })
		#expect(device["name"] == nil)
	}

	@Test func leavesOutWhatIsntThere() async throws {
		let board = FakeBoard()
		board.reply("POST /v1/kept/bugs", 201, ["bug": bugJSON("new1")])
		let bugs = makeBugs(board, pool: nil)
		var draft = BugReports.Draft()
		draft.body = "It crashes"
		draft.steps = "   "
		draft.sendsLog = false
		try await bugs.send(draft)
		let call = board.calls[0]
		#expect(call.headers["X-Ideas-Pool"] == nil)
		#expect(call.body["steps"] == nil)
		#expect(call.body["email"] == nil)
		#expect(call.body["logs"] == nil)
		let device = try #require(call.body["device"] as? [String: String])
		#expect(device["poolSize"] == nil)
		#expect(device["ref"] == nil)
		#expect(device["lastSync"] == nil)
	}

	@Test func sendsTheScreenshotsAfterTheReport() async throws {
		let board = FakeBoard()
		board.reply("POST /v1/kept/bugs", 201, ["bug": bugJSON("new1")])
		board.reply("POST /v1/kept/bugs/new1/screenshots", 201, ["screenshots": 2])
		let bugs = makeBugs(board)
		var draft = BugReports.Draft()
		draft.body = "It crashes"
		draft.screenshots = [Data([0xFF, 0xD8, 0xFF, 0x01]), Data([0xFF, 0xD8, 0xFF, 0x02])]
		let bug = try await bugs.send(draft)
		#expect(board.calls.map(\.path) == ["/v1/kept/bugs", "/v1/kept/bugs/new1/screenshots", "/v1/kept/bugs/new1/screenshots"])
		#expect(board.calls[1].headers["Content-Type"] == "image/jpeg")
		#expect(board.calls[1].headers["X-Ideas-Pool"] == BugReports.poolTag(key: poolKey))
		#expect(bug.screenshots == 2)
		#expect(bugs.bug("new1")?.screenshots == 2)
		#expect(bugs.problem == nil)
	}

	@Test func saysWhatKindOfImageEachScreenshotIs() async throws {
		let board = FakeBoard()
		board.reply("POST /v1/kept/bugs", 201, ["bug": bugJSON("new1")])
		board.reply("POST /v1/kept/bugs/new1/screenshots", 201, ["screenshots": 1])
		let bugs = makeBugs(board)
		var draft = BugReports.Draft()
		draft.body = "It crashes"
		draft.screenshots = [Data([0x89, 0x50, 0x4E, 0x47, 0x0D]), Data([0xFF, 0xD8, 0xFF, 0x01])]
		try await bugs.send(draft)
		#expect(board.calls.dropFirst().map { $0.headers["Content-Type"] } == ["image/png", "image/jpeg"])
	}

	@Test func saysWhenScreenshotsDidntGoThrough() async throws {
		let board = FakeBoard()
		board.reply("POST /v1/kept/bugs", 201, ["bug": bugJSON("new1")])
		board.reply("POST /v1/kept/bugs/new1/screenshots", 409, ["code": "too_late", "message": "too late"])
		let bugs = makeBugs(board)
		var draft = BugReports.Draft()
		draft.body = "It crashes"
		draft.screenshots = [Data([0xFF, 0xD8, 0xFF]), Data([0xFF, 0xD8, 0xFF])]
		try await bugs.send(draft)
		#expect(bugs.bugs.map(\.id) == ["new1"])
		#expect(bugs.problem == "The report went through, but 2 screenshots didn't.")
	}

	@Test func aLateScreenshotIsRefusedNotClosed() async {
		let board = FakeBoard()
		board.reply("POST /v1/kept/bugs/new1/screenshots", 409, ["code": "too_late", "message": "too late"])
		let bugs = makeBugs(board)
		await #expect(throws: IdeasError.refused(code: "too_late")) {
			try await bugs.ideas.api().screenshot(Data([0xFF, 0xD8, 0xFF]), type: "image/jpeg", bug: "new1", pool: nil)
		}
		#expect(IdeasError.refused(code: "too_late").errorDescription == "Screenshots go with a report within an hour of sending it.")
	}

	@Test func saysWhenTheReportDidntGo() async {
		let board = FakeBoard()
		board.reply("POST /v1/kept/bugs", 429, ["code": "too_many_reports", "message": "too many"])
		let bugs = makeBugs(board)
		var draft = BugReports.Draft()
		draft.body = "It crashes"
		do {
			try await bugs.send(draft)
			Issue.record("sent anyway")
		} catch {
			#expect(BugReports.message(error) == "That's five reports today. Try again tomorrow.")
		}
		#expect(bugs.bugs.isEmpty)
		#expect(!bugs.reported)
	}
}

@MainActor
struct BugUpdateTests {
	@Test func countsWhatChangedUntilTheListIsOpen() async {
		let board = FakeBoard()
		let defaults = UserDefaults(suiteName: "ideas-test-\(UUID().uuidString)")!
		board.reply("GET /v1/kept/bugs", 200, ["bugs": [bugJSON("one"), bugJSON("two")]])
		let bugs = makeBugs(board, defaults: defaults)
		await bugs.load()
		#expect(bugs.updates == 0)

		board.reply("GET /v1/kept/bugs", 200, ["bugs": [bugJSON("one", "planned"), bugJSON("two")]])
		await bugs.load()
		#expect(bugs.updates == 1)
		#expect(bugs.hasNews)

		// a fresh start remembers what was seen
		let later = makeBugs(board, defaults: defaults)
		await later.load()
		#expect(later.updates == 1)

		later.listOpened()
		#expect(later.changed == ["one"])
		#expect(later.updates == 0)
		await later.load()
		#expect(later.updates == 0)
		// marked until the list opens again
		#expect(later.changed == ["one"])
		later.listOpened()
		#expect(later.changed.isEmpty)
	}

	@Test func looksForUpdatesOnlyAfterAReportAndEverySixHours() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/bugs", 200, ["bugs": [bugJSON("one")]])
		var clock = Date(timeIntervalSince1970: 1_765_000_000)
		let bugs = makeBugs(board, now: { clock })
		await bugs.appOpened()
		#expect(board.calls.isEmpty)

		await bugs.load()
		#expect(board.calls.count == 1)
		clock += 3600
		await bugs.appOpened()
		#expect(board.calls.count == 1)
		clock += 6 * 3600
		await bugs.appOpened()
		#expect(board.calls.count == 2)
	}
}

struct BugWordsTests {
	@Test func makesThePoolTagAndDeviceCode() {
		#expect(BugReports.poolTag(key: poolKey) == "08421256b493b532eba8528f2fb785f57412357e6dc4bd9e48997c0fbbc54ea7")
		#expect(BugReports.deviceRef(id: "ABC-123") == "5f3034683351283e")
	}

	@Test func knowsAnEmailWhenItSeesOne() {
		#expect(BugReports.looksLikeEmail("someone@example.com"))
		#expect(BugReports.looksLikeEmail("  a.b+c@mail.example.co.uk "))
		#expect(!BugReports.looksLikeEmail("someone"))
		#expect(!BugReports.looksLikeEmail("someone@example"))
		#expect(!BugReports.looksLikeEmail("some one@example.com"))
		#expect(!BugReports.looksLikeEmail("@example.com"))
	}

	@Test func readsBackTheAppsOwnLog() {
		let subsystem = "ideaskit.tests.\(UUID().uuidString)"
		let sync = Logger(subsystem: subsystem, category: "sync")
		let other = Logger(subsystem: subsystem, category: "ui")
		for count in 1...5 { sync.notice("nearby: \(count, privacy: .public) connected") }
		sync.error("relay: refused")
		other.notice("opened settings")

		let log = BugReports.recentLog(subsystem: subsystem, categories: ["sync"])
		#expect(log?.contains("notice sync: nearby: 1 connected") == true)
		#expect(log?.contains("error sync: relay: refused") == true)
		#expect(log?.contains("opened settings") == false)

		// the newest lines when there are too many
		let last = BugReports.recentLog(subsystem: subsystem, limit: 2)?.split(separator: "\n")
		#expect(last?.count == 2)
		#expect(last?.first?.hasSuffix("error sync: relay: refused") == true)
		#expect(last?.last?.hasSuffix("notice ui: opened settings") == true)

		#expect(BugReports.recentLog(subsystem: "ideaskit.tests.nothing-\(UUID().uuidString)") == nil)
	}

	@MainActor @Test func saysWhatWentWrongInPlainWords() {
		#expect(BugReports.message(IdeasError.offline) == "Can't reach the developer's server. Check the connection and try again.")
		#expect(BugReports.message(URLError(.timedOut)) == "Can't reach the developer's server. Check the connection and try again.")
		#expect(
			BugReports.message(IdeasError.refused(code: "bad_bug"))
				== "What went wrong needs 3 to 2,000 characters, and the email has to look like one."
		)
	}
}

#if canImport(UIKit)
	/// Run these on a simulator: `xcodebuild test -scheme IdeasKit -destination …`.
	struct BugScreenshotTests {
		/// A picture of that size: flat, or noise that no format makes small.
		private func picture(_ width: Int, _ height: Int, noise: Bool = false) -> CGImage {
			var pixels = [UInt8](repeating: 200, count: width * height * 4)
			if noise {
				var random = SystemRandomNumberGenerator()
				for index in pixels.indices { pixels[index] = UInt8.random(in: 0...255, using: &random) }
			}
			let context = CGContext(
				data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
				space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
			return context.makeImage()!
		}

		private func file(_ image: CGImage, _ type: UTType, _ properties: [CFString: Any] = [:]) -> Data {
			let data = NSMutableData()
			let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil)!
			CGImageDestinationAddImage(destination, image, properties as CFDictionary)
			CGImageDestinationFinalize(destination)
			return data as Data
		}

		private func properties(_ data: Data) -> [CFString: Any] {
			let source = CGImageSourceCreateWithData(data as CFData, nil)!
			return CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as! [CFString: Any]
		}

		@Test func aScreenshotGoesAsItIs() throws {
			let original = picture(1206, 2622)
			let sent = try #require(BugReports.screenshot(from: file(original, .png)))
			#expect(BugReports.type(of: sent) == "image/png")
			#expect(sent.count <= 1_400_000)
			#expect(UIImage(data: sent)?.cgImage?.width == 1206)
			#expect(UIImage(data: sent)?.cgImage?.height == 2622)
		}

		@Test func aBigOneLosesQualityBeforePixels() throws {
			let sent = try #require(BugReports.screenshot(from: file(picture(1000, 1000, noise: true), .png)))
			#expect(BugReports.type(of: sent) == "image/jpeg")
			#expect(sent.count <= 1_400_000)
			#expect(UIImage(data: sent)?.cgImage?.width == 1000)
		}

		@Test func aHugeOneStillFits() throws {
			let sent = try #require(BugReports.screenshot(from: file(picture(4000, 3000, noise: true), .png)))
			#expect(sent.count <= 1_400_000)
		}

		@Test func whenAndWhereItWasTakenStaysBehind() throws {
			let taken: [CFString: Any] = [
				kCGImagePropertyExifDictionary: [kCGImagePropertyExifDateTimeOriginal: "2026:12:26 10:00:00"],
				kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 37.9, kCGImagePropertyGPSLatitudeRef: "N"],
			]
			let photo = file(picture(300, 200), .jpeg, taken)
			#expect(properties(photo)[kCGImagePropertyGPSDictionary] != nil)
			for limit in [1_400_000, 1_000] {
				guard let sent = BugReports.screenshot(from: photo, maxBytes: limit) else { continue }
				#expect(properties(sent)[kCGImagePropertyGPSDictionary] == nil)
				let exif = properties(sent)[kCGImagePropertyExifDictionary] as? [CFString: Any]
				#expect(exif?[kCGImagePropertyExifDateTimeOriginal] == nil)
			}
		}

		@Test func aTurnedPhotoStaysTheRightWayUp() throws {
			let photo = file(picture(300, 200), .jpeg, [kCGImagePropertyOrientation: 6])
			let sent = try #require(BugReports.screenshot(from: photo))
			let image = try #require(UIImage(data: sent))
			#expect(image.size.width * image.scale == 200)
			#expect(image.size.height * image.scale == 300)
		}

		@Test func whatIsntAnImageDoesntGo() {
			#expect(BugReports.screenshot(from: Data("hello".utf8)) == nil)
		}
	}
#endif
