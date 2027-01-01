import Foundation
import Observation
#if canImport(UIKit)
	import UIKit
#endif

/// One app's ideas board, as this install sees it: the ideas, this install's
/// votes, the updates since the board was last open, and the one-time notice
/// that the board exists.
///
/// Make one when the app starts, call `introduce(existingUser:)` once, and
/// `appOpened()` each time the app comes to the foreground. Nothing goes to
/// the server in the background until this install has voted or suggested.
@MainActor @Observable
public final class Ideas {
	public enum Phase: Equatable, Sendable {
		case idle, loading, loaded
		case failed(String)
	}

	/// Telling someone who had the app before the board came that it's there:
	/// a card on the app's first screen, then, after Not now, a dot on the
	/// way to the board, until the board's been opened.
	public enum Notice: String, Sendable {
		case card, dot, done
	}

	/// The board's name on the server: `kept`, `logged`, `pooled`, `cropped` or
	/// `tracked`.
	public let app: String
	/// The app's name in copy, like "Kept".
	public let appName: String
	/// The device's own name, for copy: "Teal Otter gets one vote per idea".
	@ObservationIgnored public var deviceName: @MainActor () -> String
	/// The app's anonymous-stats switch. Off, the daily check-in that says a
	/// voter still uses the app isn't sent.
	@ObservationIgnored public var sharesActivity: Bool

	/// Sorted the way the board shows them: working on, planned, ideas by
	/// votes, this install's waiting ones, then done and not planned, newest
	/// first. Votes change the counts in place, never the order, so a row
	/// doesn't move from under a finger.
	public private(set) var ideas: [Idea] = []
	public private(set) var phase: Phase = .idle
	/// Ideas this install voted on or suggested whose status has changed
	/// since the board was last open.
	public private(set) var updates = 0
	public private(set) var notice: Notice
	/// Something that went wrong in the background of a screen, like a vote
	/// that didn't go through, for an alert.
	public var problem: String?

	@ObservationIgnored private let baseURL: URL
	@ObservationIgnored let version: String
	@ObservationIgnored private let device: String
	@ObservationIgnored private let voterStore: VoterStore
	@ObservationIgnored private let session: URLSession
	@ObservationIgnored let now: () -> Date
	@ObservationIgnored let defaults: UserDefaults
	@ObservationIgnored private var voter: String?
	@ObservationIgnored private var voting: Set<String> = []

	public nonisolated static let defaultURL = URL(string: "https://ideas.bypavlos.dev")!

	public init(
		app: String,
		appName: String,
		version: String,
		deviceName: @escaping @MainActor () -> String,
		sharesActivity: Bool,
		baseURL: URL = Ideas.defaultURL,
		defaults: UserDefaults = .standard,
		voterStore: VoterStore? = nil,
		device: String? = nil,
		session: URLSession = .shared,
		now: @escaping () -> Date = Date.init
	) {
		self.app = app
		self.appName = appName
		self.version = version
		self.deviceName = deviceName
		self.sharesActivity = sharesActivity
		self.baseURL = baseURL
		self.defaults = defaults
		self.voterStore = voterStore ?? KeychainVoterStore(app: app, defaults: defaults)
		self.device = device ?? Self.deviceKind()
		self.session = session
		self.now = now
		notice = defaults.string(forKey: "ideas.\(app).notice").flatMap(Notice.init) ?? .done
	}

	/// What the app calls the device, for the middle of a sentence: "your
	/// iPhone" for "Your iPhone". A name like "Teal Otter" stays as it is.
	nonisolated static func midSentence(_ device: String) -> String {
		device.hasPrefix("Your ") ? "y" + device.dropFirst() : device
	}

	// MARK: - The board's parts

	public var working: [Idea] { ideas.filter { $0.status == .working } }
	public var planned: [Idea] { ideas.filter { $0.status == .planned } }
	/// Approved ideas by votes, then this install's own waiting ones.
	public var open: [Idea] { ideas.filter { $0.status == .idea || $0.status == .waiting } }
	public var done: [Idea] { ideas.filter { $0.status == .done } }
	public var declined: [Idea] { ideas.filter { $0.status == .declined } }

	public func idea(_ id: String) -> Idea? { ideas.first { $0.id == id } }

	// MARK: - Notice

	/// Once, as the app starts: whether this install had the app before the
	/// board came. Later calls change nothing.
	public func introduce(existingUser: Bool) {
		guard defaults.string(forKey: Keys.notice(app)) == nil else { return }
		setNotice(existingUser ? .card : .done)
	}

	/// Not now, on the card: a dot on the way to the board instead.
	public func dismissNotice() {
		if notice == .card { setNotice(.dot) }
	}

	/// For the button that leads to the board, like Settings: a dot when
	/// there's something new behind it.
	public var hasNews: Bool { notice == .dot || updates > 0 }

	private func setNotice(_ value: Notice) {
		notice = value
		defaults.set(value.rawValue, forKey: Keys.notice(app))
	}

	// MARK: - Loading

	/// The board, fresh from the server.
	public func load() async {
		await refresh(quietly: false)
	}

	private func refresh(quietly: Bool) async {
		if ideas.isEmpty, !quietly { phase = .loading }
		do {
			let fetched = try await api().ideas()
			apply(fetched)
			phase = .loaded
			defaults.set(now().timeIntervalSince1970, forKey: Keys.refreshed(app))
		} catch is CancellationError {
			if phase == .loading { phase = .idle }
		} catch {
			if !quietly || phase == .loading { phase = .failed(Self.message(error)) }
		}
	}

	/// The app came to the foreground. Once this install has voted or
	/// suggested: the day's check-in (with stats on), and a look for updates
	/// at most every six hours.
	public func appOpened() async {
		guard participated else { return }
		let day = now().formatted(Date.ISO8601FormatStyle(timeZone: .gmt).year().month().day())
		if sharesActivity, defaults.string(forKey: Keys.seenDay(app)) != day {
			if (try? await api().seen()) != nil { defaults.set(day, forKey: Keys.seenDay(app)) }
		}
		let refreshed = defaults.double(forKey: Keys.refreshed(app))
		if now().timeIntervalSince1970 - refreshed > 6 * 3600 { await refresh(quietly: true) }
	}

	/// The board is on screen: its updates have been seen, and so has the
	/// notice.
	public func boardOpened() {
		if notice != .done { setNotice(.done) }
		markSeen()
	}

	/// The statuses now on screen count as seen.
	public func markSeen() {
		var seen = baselines
		for idea in ideas where idea.follows { seen[idea.id] = idea.status.rawValue }
		baselines = seen
		updates = 0
	}

	private func apply(_ fetched: [Idea]) {
		let hidden = self.hidden
		let shown = fetched.filter { $0.status != .unknown && !hidden.contains($0.id) }
		ideas = Self.sorted(shown)
		if shown.contains(where: \.follows) { participated = true }
		// what each followed idea was when this install started following
		// it, or last saw it; the rest go
		let before = baselines
		var seen: [String: String] = [:]
		for idea in shown where idea.follows {
			seen[idea.id] = before[idea.id] ?? idea.status.rawValue
		}
		baselines = seen
		updates = shown.filter { $0.follows && seen[$0.id] != $0.status.rawValue }.count
	}

	static func sorted(_ ideas: [Idea]) -> [Idea] {
		func group(_ status: Idea.Status) -> Int {
			switch status {
			case .working: 0
			case .planned: 1
			case .idea: 2
			case .waiting: 3
			case .done: 4
			case .declined: 5
			case .unknown: 6
			}
		}
		return ideas.sorted { a, b in
			let (ga, gb) = (group(a.status), group(b.status))
			if ga != gb { return ga < gb }
			switch a.status {
			case .done, .declined: return a.statusAt > b.statusAt
			case .waiting: return a.createdAt < b.createdAt
			default: return a.votes != b.votes ? a.votes > b.votes : a.createdAt < b.createdAt
			}
		}
	}

	// MARK: - Votes, suggestions, reports

	/// A vote from this install, or taking it back. It shows at once; if the
	/// server says no, it goes back and `problem` says why.
	public func toggleVote(_ id: String) async {
		guard let index = index(id), ideas[index].takesVotes, !voting.contains(id) else { return }
		let before = ideas[index]
		let on = !before.voted
		ideas[index].voted = on
		ideas[index].votes = max(0, before.votes + (on ? 1 : -1))
		ideas[index].votedAt = on ? now() : nil
		voting.insert(id)
		defer { voting.remove(id) }
		do {
			let result = try await api().vote(id, on: on)
			guard let index = self.index(id) else { return }
			ideas[index].votes = result.votes
			ideas[index].voted = result.voted
			ideas[index].votedAt = result.voted ? (result.votedAt ?? ideas[index].votedAt) : nil
			if result.voted {
				participated = true
				follow(ideas[index])
			}
		} catch {
			guard let index = self.index(id) else { return }
			ideas[index].voted = before.voted
			ideas[index].votes = before.votes
			ideas[index].votedAt = before.votedAt
			if !(error is CancellationError) { problem = Self.message(error) }
		}
	}

	/// A new idea from this install. It waits for a check, seen only here
	/// until then, with this install's vote on it.
	@discardableResult
	public func suggest(title: String, body: String) async throws -> Idea {
		let idea = try await api().post(
			title: title.trimmingCharacters(in: .whitespacesAndNewlines),
			body: body.trimmingCharacters(in: .whitespacesAndNewlines)
		)
		ideas = Self.sorted(ideas.filter { $0.id != idea.id } + [idea])
		participated = true
		follow(idea)
		return idea
	}

	/// Sends the idea to the developer for a look, and leaves it off this
	/// install's board from now on.
	public func report(_ id: String, reason: String? = nil) async throws {
		try await api().report(id, reason: reason)
		hide(id)
	}

	/// Leaves the idea off this install's board.
	public func hide(_ id: String) {
		hidden.insert(id)
		ideas.removeAll { $0.id == id }
	}

	private func follow(_ idea: Idea) {
		baselines[idea.id] = idea.status.rawValue
	}

	private func index(_ id: String) -> Int? { ideas.firstIndex { $0.id == id } }

	// MARK: - Similar ideas

	/// Ideas on the board that share words with `text`, best match first: for
	/// someone about to suggest one that's there already.
	public func similar(to text: String, limit: Int = 3) -> [Idea] {
		let typed = Self.words(text)
		let candidates = ideas.filter { $0.status != .waiting && $0.status != .declined }
		guard !typed.isEmpty, !candidates.isEmpty else { return [] }
		let wordsOf = candidates.map { Self.words($0.title + " " + $0.body) }
		// a word most ideas have, like "habit" on Kept's board, says nothing
		var counts: [String: Int] = [:]
		for words in wordsOf { for word in words { counts[word, default: 0] += 1 } }
		let common = candidates.count >= 4 ? Set(counts.filter { $0.value * 2 > candidates.count }.keys) : []
		let telling = typed.subtracting(common).subtracting(Self.words(appName))
		var matches: [(idea: Idea, shared: Int)] = []
		for (idea, words) in zip(candidates, wordsOf) {
			let shared = words.intersection(telling).count
			if shared > 0 { matches.append((idea, shared)) }
		}
		matches.sort { a, b in a.shared != b.shared ? a.shared > b.shared : a.idea.votes > b.idea.votes }
		return Array(matches.prefix(limit).map(\.idea))
	}

	static func words(_ text: String) -> Set<String> {
		Set(
			text.lowercased()
				.split { !$0.isLetter && !$0.isNumber }
				.map(String.init)
				.filter { $0.count >= 3 && !stopWords.contains($0) }
				.map { $0.count > 3 && $0.hasSuffix("s") && !$0.hasSuffix("ss") ? String($0.dropLast()) : $0 }
		)
	}

	private static let stopWords: Set<String> = [
		"the", "and", "for", "with", "that", "this", "from", "have", "has", "can", "add", "app", "would", "like",
		"want", "could", "should", "when", "what", "more", "all", "some", "into", "your", "you", "are", "not", "but",
		"its", "it's", "way", "option", "able", "make", "let", "please", "also", "just", "get", "new", "use", "using",
	]

	// MARK: - Kept in UserDefaults

	private enum Keys {
		static func notice(_ app: String) -> String { "ideas.\(app).notice" }
		static func participated(_ app: String) -> String { "ideas.\(app).participated" }
		static func baselines(_ app: String) -> String { "ideas.\(app).statuses" }
		static func hidden(_ app: String) -> String { "ideas.\(app).hidden" }
		static func seenDay(_ app: String) -> String { "ideas.\(app).seenDay" }
		static func refreshed(_ app: String) -> String { "ideas.\(app).refreshedAt" }
	}

	/// This install has voted or suggested.
	public private(set) var participated: Bool {
		get {
			access(keyPath: \.participated)
			return defaults.bool(forKey: Keys.participated(app))
		}
		set {
			withMutation(keyPath: \.participated) { defaults.set(newValue, forKey: Keys.participated(app)) }
		}
	}

	/// The status each followed idea had when it was last seen.
	private var baselines: [String: String] {
		get { defaults.dictionary(forKey: Keys.baselines(app)) as? [String: String] ?? [:] }
		set { defaults.set(newValue, forKey: Keys.baselines(app)) }
	}

	private var hidden: Set<String> {
		get { Set(defaults.stringArray(forKey: Keys.hidden(app)) ?? []) }
		set { defaults.set(Array(newValue).sorted(), forKey: Keys.hidden(app)) }
	}

	// MARK: - Plumbing

	/// The calls as this install, which bug reports make too.
	func api() -> IdeasAPI {
		let voter = self.voter ?? voterStore.voterID()
		self.voter = voter
		return IdeasAPI(base: baseURL, app: app, voter: voter, device: device, version: version, session: session)
	}

	public static func message(_ error: Error) -> String {
		(error as? IdeasError)?.errorDescription ?? IdeasError.offline.errorDescription ?? ""
	}

	/// `iphone`, `ipad` or `mac`, as the board's calls say.
	var deviceKindName: String { device }

	static func deviceKind() -> String {
		#if os(iOS)
			if ProcessInfo.processInfo.isiOSAppOnMac || ProcessInfo.processInfo.isMacCatalystApp { return "mac" }
			return UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"
		#else
			return "mac"
		#endif
	}
}
