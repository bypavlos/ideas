import Foundation

/// One suggestion on an app's board, as this install sees it.
public struct Idea: Identifiable, Hashable, Sendable, Decodable {
	public enum Status: String, Sendable, Decodable, CaseIterable {
		/// Suggested from this install and not checked yet: only its author
		/// sees it.
		case waiting
		case idea, planned, working, done, declined
		/// From a newer server: left off the board.
		case unknown

		public init(from decoder: Decoder) throws {
			let raw = try decoder.singleValueContainer().decode(String.self)
			self = Status(rawValue: raw) ?? .unknown
		}

		/// How far along the way to done: Suggested, Planned, Working on, Done.
		var step: Int {
			switch self {
			case .waiting, .idea, .declined, .unknown: 0
			case .planned: 1
			case .working: 2
			case .done: 3
			}
		}
	}

	/// The idea got a status, at a time.
	public struct Change: Hashable, Sendable, Decodable {
		public let status: Status
		public let at: Date

		public init(status: Status, at: Date) {
			self.status = status
			self.at = at
		}
	}

	public let id: String
	public var title: String
	public var body: String
	public var status: Status
	public var votes: Int
	/// The votes in words, on the screen and for VoiceOver: "1 vote", "23 votes".
	var votesText: String {
		votes == 1 ? String(localized: "1 vote") : String(localized: "\(votes) votes")
	}

	/// This install's vote.
	public var voted: Bool
	public var votedAt: Date?
	/// From the developer, for everyone.
	public var note: String?
	/// The app version it shipped in, when done.
	public var shippedIn: String?
	public var createdAt: Date
	public var statusAt: Date
	/// Status changes, oldest first, from approval on.
	public var history: [Change]
	/// Suggested from this install.
	public var mine: Bool

	public init(
		id: String,
		title: String,
		body: String = "",
		status: Status,
		votes: Int,
		voted: Bool = false,
		votedAt: Date? = nil,
		note: String? = nil,
		shippedIn: String? = nil,
		createdAt: Date,
		statusAt: Date? = nil,
		history: [Change] = [],
		mine: Bool = false
	) {
		self.id = id
		self.title = title
		self.body = body
		self.status = status
		self.votes = votes
		self.voted = voted
		self.votedAt = votedAt
		self.note = note
		self.shippedIn = shippedIn
		self.createdAt = createdAt
		self.statusAt = statusAt ?? createdAt
		self.history = history
		self.mine = mine
	}

	private enum CodingKeys: String, CodingKey {
		case id, title, body, status, votes, voted, votedAt, note, shippedIn, createdAt, statusAt, history, mine
	}

	public init(from decoder: Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		id = try c.decode(String.self, forKey: .id)
		title = try c.decode(String.self, forKey: .title)
		body = try c.decodeIfPresent(String.self, forKey: .body) ?? ""
		status = try c.decode(Status.self, forKey: .status)
		votes = try c.decodeIfPresent(Int.self, forKey: .votes) ?? 0
		voted = try c.decodeIfPresent(Bool.self, forKey: .voted) ?? false
		votedAt = try c.decodeIfPresent(Date.self, forKey: .votedAt)
		note = try c.decodeIfPresent(String.self, forKey: .note).flatMap { $0.isEmpty ? nil : $0 }
		shippedIn = try c.decodeIfPresent(String.self, forKey: .shippedIn).flatMap { $0.isEmpty ? nil : $0 }
		createdAt = try c.decode(Date.self, forKey: .createdAt)
		statusAt = try c.decodeIfPresent(Date.self, forKey: .statusAt) ?? createdAt
		history = try c.decodeIfPresent([Change].self, forKey: .history) ?? []
		mine = try c.decodeIfPresent(Bool.self, forKey: .mine) ?? false
	}

	/// Votes go on and come off only while it's on the way.
	public var takesVotes: Bool { [.idea, .planned, .working].contains(status) }

	/// On the Open side of the board, not the Done side.
	public var isOpen: Bool { [.waiting, .idea, .planned, .working].contains(status) }

	/// This install has a say in it, so its changes count as updates.
	var follows: Bool { voted || mine }

	/// When it last got `status`, if it ever did.
	public func when(_ status: Status) -> Date? {
		history.last { $0.status == status }?.at ?? (self.status == status ? statusAt : nil)
	}
}
