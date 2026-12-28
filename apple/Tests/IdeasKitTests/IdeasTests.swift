import Foundation
import Testing
@testable import IdeasKit

@MainActor
struct LoadingTests {
	@Test func decodesTheServersIdeas() throws {
		let json = """
			{"ideas":[
			  {"id":"aaaaaaaaaa","title":"Watch app","body":"From the wrist.","status":"working","votes":41,"voted":true,
			   "votedAt":1733270400000,"note":"Soon","shippedIn":null,"createdAt":1730505600000,"statusAt":1732752000000,
			   "history":[{"status":"idea","at":1730505600000},{"status":"working","at":1732752000000}],"mine":false},
			  {"id":"bbbbbbbbbb","title":"From the future","status":"someday","votes":1,"createdAt":1730505600000}
			]}
			"""
		struct List: Decodable { let ideas: [Idea] }
		let decoder = JSONDecoder()
		decoder.dateDecodingStrategy = .millisecondsSince1970
		let ideas = try decoder.decode(List.self, from: Data(json.utf8)).ideas
		#expect(ideas.count == 2)
		#expect(ideas[0].status == .working)
		#expect(ideas[0].voted)
		#expect(ideas[0].votedAt == Date(timeIntervalSince1970: 1_733_270_400))
		#expect(ideas[0].note == "Soon")
		#expect(ideas[0].shippedIn == nil)
		#expect(ideas[0].when(.working) == Date(timeIntervalSince1970: 1_732_752_000))
		#expect(ideas[1].status == .unknown)
		#expect(ideas[1].body == "")
		#expect(ideas[1].history.isEmpty)
		#expect(ideas[1].statusAt == ideas[1].createdAt)
	}

	@Test func sortsTheBoardAndLeavesUnknownOut() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [
			ideaJSON("done-old", "done", votes: 50, statusAt: 1_000),
			ideaJSON("few", "idea", votes: 2),
			ideaJSON("mine", "waiting", votes: 1, voted: true, mine: true),
			ideaJSON("many", "idea", votes: 9),
			ideaJSON("planned", "planned", votes: 3),
			ideaJSON("done-new", "done", votes: 1, statusAt: 2_000),
			ideaJSON("future", "someday"),
			ideaJSON("working", "working", votes: 1),
			ideaJSON("no", "declined"),
		]])
		let ideas = makeIdeas(board)
		await ideas.load()
		#expect(ideas.phase == .loaded)
		#expect(ideas.ideas.map(\.id) == ["working", "planned", "many", "few", "mine", "done-new", "done-old", "no"])
		#expect(ideas.open.map(\.id) == ["many", "few", "mine"])
		#expect(ideas.done.map(\.id) == ["done-new", "done-old"])
		#expect(ideas.declined.map(\.id) == ["no"])
	}

	@Test func sendsWhoIsAskingOnEveryCall() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea")]])
		board.reply("PUT /v1/kept/ideas/one/vote", 200, ["votes": 1, "voted": true, "votedAt": 1_700_000_000_000])
		let ideas = makeIdeas(board)
		await ideas.load()
		await ideas.toggleVote("one")
		#expect(board.calls.count == 2)
		for call in board.calls {
			#expect(call.headers["X-Ideas-Voter"] == "3f9a0c1e-1b2c-4d3e-8f90-123456789abc")
			#expect(call.headers["X-Ideas-Device"] == "iphone")
			#expect(call.headers["X-Ideas-Version"] == "1.16")
		}
	}

	@Test func saysWhyItCantLoad() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 500, ["code": "oops", "message": "oops"])
		let ideas = makeIdeas(board)
		await ideas.load()
		#expect(ideas.phase == .failed(IdeasError.server(status: 500).errorDescription!))
	}
}

@MainActor
struct VotingTests {
	@Test func aVoteShowsAtOnceAndTakesTheServersCount() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea", votes: 4)]])
		board.reply("PUT /v1/kept/ideas/one/vote", 200, ["votes": 7, "voted": true, "votedAt": 1_700_000_000_000])
		board.reply("DELETE /v1/kept/ideas/one/vote", 200, ["votes": 6, "voted": false])
		let ideas = makeIdeas(board)
		await ideas.load()
		#expect(!ideas.participated)

		await ideas.toggleVote("one")
		#expect(ideas.idea("one")?.voted == true)
		#expect(ideas.idea("one")?.votes == 7)
		#expect(ideas.participated)

		await ideas.toggleVote("one")
		#expect(ideas.idea("one")?.voted == false)
		#expect(ideas.idea("one")?.votes == 6)
		#expect(ideas.idea("one")?.votedAt == nil)
	}

	@Test func aRefusedVoteGoesBackAndSaysWhy() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "planned", votes: 4)]])
		board.reply("PUT /v1/kept/ideas/one/vote", 429, ["code": "too_many_votes", "message": "at most 100 votes a day"])
		let ideas = makeIdeas(board)
		await ideas.load()
		await ideas.toggleVote("one")
		#expect(ideas.idea("one")?.voted == false)
		#expect(ideas.idea("one")?.votes == 4)
		#expect(ideas.problem == IdeasError.tooMany(code: "too_many_votes").errorDescription)
		#expect(!ideas.participated)
	}

	@Test func doneIdeasTakeNoVotes() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "done", votes: 4), ideaJSON("two", "waiting", votes: 1, voted: true, mine: true)]])
		let ideas = makeIdeas(board)
		await ideas.load()
		await ideas.toggleVote("one")
		await ideas.toggleVote("two")
		#expect(board.calls.count == 1)
		#expect(ideas.idea("one")?.votes == 4)
		#expect(ideas.idea("two")?.voted == true)
	}
}

@MainActor
struct SuggestingTests {
	@Test func aSuggestionWaitsOnThisBoardOnly() async throws {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea", votes: 4)]])
		board.reply("POST /v1/kept/ideas", 201, ["idea": ideaJSON("new", "waiting", votes: 1, voted: true, mine: true, title: "Bigger widget")])
		let ideas = makeIdeas(board)
		await ideas.load()
		let idea = try await ideas.suggest(title: "  Bigger widget \n", body: " All habits ")
		#expect(idea.status == .waiting)
		#expect(ideas.open.map(\.id) == ["one", "new"])
		#expect(ideas.participated)
		let post = try #require(board.calls.last)
		#expect(post.body["title"] as? String == "Bigger widget")
		#expect(post.body["body"] as? String == "All habits")
	}

	@Test func limitsComeBackInWords() async {
		let board = FakeBoard()
		board.reply("POST /v1/kept/ideas", 429, ["code": "too_many_waiting", "message": "at most 3 ideas can wait at once"])
		let ideas = makeIdeas(board)
		await #expect(throws: IdeasError.tooMany(code: "too_many_waiting")) {
			try await ideas.suggest(title: "Something", body: "")
		}
		#expect(Ideas.message(IdeasError.tooMany(code: "too_many_waiting")).contains("waiting"))
		#expect(!ideas.participated)
	}

	@Test func similarIdeasShareTellingWords() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [
			ideaJSON("widget", "idea", votes: 4, title: "Widget with more habits"),
			ideaJSON("watch", "working", votes: 41, title: "Apple Watch app", body: "Check off habits from your wrist."),
			ideaJSON("pause", "planned", votes: 23, title: "Pause a habit for a trip"),
			ideaJSON("notes", "planned", votes: 12, title: "Notes on a check-off", body: "A line about how a habit went."),
			ideaJSON("no", "declined", title: "Habit widget in red"),
		]])
		let ideas = makeIdeas(board)
		await ideas.load()
		// "habit" is on most of Kept's ideas, so it says nothing
		#expect(ideas.similar(to: "Bigger widget with all habits").map(\.id) == ["widget"])
		#expect(ideas.similar(to: "Widgets").map(\.id) == ["widget"])
		#expect(ideas.similar(to: "habits").isEmpty)
		#expect(ideas.similar(to: "  ").isEmpty)
	}

	@Test func aReportedIdeaStaysOffThisBoard() async throws {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea"), ideaJSON("two", "idea")]])
		board.reply("POST /v1/kept/ideas/one/report", 204)
		let defaults = UserDefaults(suiteName: "ideas-test-\(UUID().uuidString)")!
		let ideas = makeIdeas(board, defaults: defaults)
		await ideas.load()
		try await ideas.report("one")
		#expect(ideas.ideas.map(\.id) == ["two"])

		let again = makeIdeas(board, defaults: defaults)
		await again.load()
		#expect(again.ideas.map(\.id) == ["two"])
	}
}

struct WordsTests {
	@Test func countsVotesInWords() {
		func words(_ votes: Int) -> String {
			Idea(id: "one", title: "Watch app", status: .idea, votes: votes, createdAt: .now).votesText
		}
		#expect(words(0) == "0 votes")
		#expect(words(1) == "1 vote")
		#expect(words(2) == "2 votes")
		#expect(words(21) == "21 votes")
	}

	@Test func namesTheDeviceInTheMiddleOfASentence() {
		#expect(Ideas.midSentence("Your iPhone") == "your iPhone")
		#expect(Ideas.midSentence("Your iPad") == "your iPad")
		#expect(Ideas.midSentence("Teal Otter") == "Teal Otter")
		#expect(Ideas.midSentence("Yourself") == "Yourself")
		#expect(Ideas.midSentence("") == "")
	}
}

@MainActor
struct BlockedTests {
	private let blocked = "You can't add ideas or votes anymore. Report a bug still works."
	private let general = "That didn't go through. Try again in a bit."

	/// A board with one idea on it, where everything a blocked sender can't do
	/// gets `status` and `code`.
	private func refusing(_ status: Int, _ code: String?) async -> Ideas {
		let board = FakeBoard()
		let answer = code.map { ["code": $0, "message": "for the developer, not shown"] }
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea", votes: 4)]])
		board.reply("PUT /v1/kept/ideas/one/vote", status, answer)
		board.reply("POST /v1/kept/ideas", status, answer)
		board.reply("POST /v1/kept/ideas/one/report", status, answer)
		let ideas = makeIdeas(board)
		await ideas.load()
		return ideas
	}

	/// What the alert says after a vote, a new idea and a report of an idea.
	private func alerts(_ ideas: Ideas) async -> [String?] {
		await ideas.toggleVote("one")
		var said = [ideas.problem]
		do { try await ideas.suggest(title: "Bigger widget", body: "") } catch { said.append(Ideas.message(error)) }
		do { try await ideas.report("one") } catch { said.append(Ideas.message(error)) }
		return said
	}

	@Test func aBlockedSenderReadsWhatStillWorks() async {
		let ideas = await refusing(403, "blocked")
		#expect(await alerts(ideas) == [blocked, blocked, blocked])
		// and nothing looks as if it had gone through
		#expect(ideas.ideas.map(\.id) == ["one"])
		#expect(ideas.idea("one")?.voted == false)
		#expect(ideas.idea("one")?.votes == 4)
		#expect(!ideas.participated)
	}

	@Test func anyOtherRefusalKeepsTheGeneralWords() async {
		for code in ["something_new", nil] {
			let ideas = await refusing(403, code)
			#expect(await alerts(ideas) == [general, general, general])
		}
	}
}

@MainActor
struct UpdatesTests {
	@Test func aFollowedIdeasNewStatusIsAnUpdateUntilSeen() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [
			ideaJSON("voted", "planned", votes: 3, voted: true),
			ideaJSON("mine", "waiting", votes: 1, voted: true, mine: true),
			ideaJSON("other", "idea", votes: 2),
		]])
		let defaults = UserDefaults(suiteName: "ideas-test-\(UUID().uuidString)")!
		let ideas = makeIdeas(board, defaults: defaults)
		await ideas.load()
		#expect(ideas.updates == 0)
		#expect(ideas.participated)

		board.reply("GET /v1/kept/ideas", 200, ["ideas": [
			ideaJSON("voted", "working", votes: 3, voted: true),
			ideaJSON("mine", "idea", votes: 1, voted: true, mine: true),
			ideaJSON("other", "done", votes: 2),
		]])
		// a fresh launch reads what was seen from defaults
		let later = makeIdeas(board, defaults: defaults)
		await later.load()
		#expect(later.updates == 2)
		#expect(later.hasNews)

		later.boardOpened()
		#expect(later.updates == 0)
		await later.load()
		#expect(later.updates == 0)
	}

	@Test func aNewVoteStartsFromTheIdeasStatusThen() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea", votes: 1)]])
		board.reply("PUT /v1/kept/ideas/one/vote", 200, ["votes": 2, "voted": true, "votedAt": 1_700_000_000_000])
		let ideas = makeIdeas(board)
		await ideas.load()
		await ideas.toggleVote("one")
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "planned", votes: 2, voted: true)]])
		await ideas.load()
		#expect(ideas.updates == 1)
	}
}

@MainActor
struct CheckInTests {
	@Test func nothingGoesOutBeforeAVoteOrSuggestion() async {
		let board = FakeBoard()
		let ideas = makeIdeas(board)
		await ideas.appOpened()
		#expect(board.calls.isEmpty)
	}

	@Test func aVoterChecksInOnceADayWithStatsOn() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea", votes: 1, voted: true)]])
		board.reply("POST /v1/kept/seen", 204)
		let clock = Clock(Date(timeIntervalSince1970: 1_765_400_000))
		let ideas = makeIdeas(board, now: { clock.now })
		await ideas.load()

		await ideas.appOpened()
		await ideas.appOpened()
		#expect(board.calls.map(\.method) == ["GET", "POST"])

		// the next day: a check-in, and after six hours, a look for updates
		clock.now += 86_400
		await ideas.appOpened()
		#expect(board.calls.map { "\($0.method) \($0.path)" } == [
			"GET /v1/kept/ideas", "POST /v1/kept/seen", "POST /v1/kept/seen", "GET /v1/kept/ideas",
		])
	}

	@Test func statsOffMeansNoCheckIn() async {
		let board = FakeBoard()
		board.reply("GET /v1/kept/ideas", 200, ["ideas": [ideaJSON("one", "idea", votes: 1, voted: true)]])
		let ideas = makeIdeas(board, sharesActivity: false)
		await ideas.load()
		await ideas.appOpened()
		#expect(!board.calls.contains { $0.path.hasSuffix("/seen") })
	}
}

@MainActor
struct NoticeTests {
	@Test func anExistingUserGetsTheCardThenTheDot() {
		let board = FakeBoard()
		let defaults = UserDefaults(suiteName: "ideas-test-\(UUID().uuidString)")!
		let ideas = makeIdeas(board, defaults: defaults)
		ideas.introduce(existingUser: true)
		#expect(ideas.notice == .card)
		#expect(!ideas.hasNews)

		ideas.dismissNotice()
		#expect(ideas.notice == .dot)
		#expect(ideas.hasNews)

		// decided once: a later launch keeps it
		let later = makeIdeas(board, defaults: defaults)
		later.introduce(existingUser: false)
		#expect(later.notice == .dot)

		later.boardOpened()
		#expect(later.notice == .done)
		#expect(!later.hasNews)
		#expect(makeIdeas(board, defaults: defaults).notice == .done)
	}

	@Test func aNewInstallGetsNoNotice() {
		let ideas = makeIdeas(FakeBoard())
		ideas.introduce(existingUser: false)
		#expect(ideas.notice == .done)
		ideas.introduce(existingUser: true)
		#expect(ideas.notice == .done)
	}

	@Test func openingTheBoardFromTheCardEndsTheNotice() {
		let ideas = makeIdeas(FakeBoard())
		ideas.introduce(existingUser: true)
		ideas.boardOpened()
		#expect(ideas.notice == .done)
	}
}

@MainActor
struct VoterTests {
	@Test func voterIDsAreLowercaseUUIDs() {
		#expect(KeychainVoterStore.valid("3F9A0C1E-1B2C-4D3E-8F90-123456789ABC") == "3f9a0c1e-1b2c-4d3e-8f90-123456789abc")
		#expect(KeychainVoterStore.valid("not a uuid") == nil)
	}
}

final class Clock: @unchecked Sendable {
	var now: Date
	init(_ now: Date) { self.now = now }
}
