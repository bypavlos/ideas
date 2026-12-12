import Foundation

/// A bug report sent from this install or another device in its device pool,
/// as the app sees it. Email, logs and device data never come back.
public struct Bug: Identifiable, Hashable, Sendable, Decodable {
	public enum Status: String, Sendable, Decodable, CaseIterable {
		/// Received, not looked at yet.
		case new
		case planned, working, fixed
		/// Closed as not a bug.
		case notbug
		/// Closed.
		case rejected
		/// From a newer server: shown as received.
		case unknown

		public init(from decoder: Decoder) throws {
			let raw = try decoder.singleValueContainer().decode(String.self)
			self = Status(rawValue: raw) ?? .unknown
		}

		/// How far along the way to fixed: Received, Planned, Working on, Fixed.
		var step: Int {
			switch self {
			case .new, .notbug, .rejected, .unknown: 0
			case .planned: 1
			case .working: 2
			case .fixed: 3
			}
		}
	}

	/// The report got a status, at a time.
	public struct Change: Hashable, Sendable, Decodable {
		public let status: Status
		public let at: Date

		public init(status: Status, at: Date) {
			self.status = status
			self.at = at
		}
	}

	public let id: String
	/// The body's first line, unless the developer renamed it.
	public var title: String
	/// What went wrong.
	public var body: String
	/// How to make it happen again.
	public var steps: String
	public var status: Status
	/// From the developer, for the pool.
	public var note: String?
	/// The app version it was fixed in.
	public var shippedIn: String?
	/// The device it was sent from, as its code in the pool (`BugReports.deviceRef`).
	public var deviceRef: String?
	public var screenshots: Int
	/// The app's log went with it.
	public var withLog: Bool
	public var createdAt: Date
	public var statusAt: Date
	/// Status changes, oldest first.
	public var history: [Change]
	/// Sent from this install, rather than another device of the pool.
	public var mine: Bool

	public init(
		id: String,
		title: String,
		body: String,
		steps: String = "",
		status: Status = .new,
		note: String? = nil,
		shippedIn: String? = nil,
		deviceRef: String? = nil,
		screenshots: Int = 0,
		withLog: Bool = false,
		createdAt: Date,
		statusAt: Date? = nil,
		history: [Change] = [],
		mine: Bool = false
	) {
		self.id = id
		self.title = title
		self.body = body
		self.steps = steps
		self.status = status
		self.note = note
		self.shippedIn = shippedIn
		self.deviceRef = deviceRef
		self.screenshots = screenshots
		self.withLog = withLog
		self.createdAt = createdAt
		self.statusAt = statusAt ?? createdAt
		self.history = history
		self.mine = mine
	}

	private enum CodingKeys: String, CodingKey {
		case id, title, body, steps, status, note, shippedIn, deviceRef, screenshots, withLog, createdAt, statusAt, history, mine
	}

	public init(from decoder: Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		id = try c.decode(String.self, forKey: .id)
		title = try c.decode(String.self, forKey: .title)
		body = try c.decodeIfPresent(String.self, forKey: .body) ?? ""
		steps = try c.decodeIfPresent(String.self, forKey: .steps) ?? ""
		status = try c.decode(Status.self, forKey: .status)
		note = try c.decodeIfPresent(String.self, forKey: .note).flatMap { $0.isEmpty ? nil : $0 }
		shippedIn = try c.decodeIfPresent(String.self, forKey: .shippedIn).flatMap { $0.isEmpty ? nil : $0 }
		deviceRef = try c.decodeIfPresent(String.self, forKey: .deviceRef).flatMap { $0.isEmpty ? nil : $0 }
		screenshots = try c.decodeIfPresent(Int.self, forKey: .screenshots) ?? 0
		withLog = try c.decodeIfPresent(Bool.self, forKey: .withLog) ?? false
		createdAt = try c.decode(Date.self, forKey: .createdAt)
		statusAt = try c.decodeIfPresent(Date.self, forKey: .statusAt) ?? createdAt
		history = try c.decodeIfPresent([Change].self, forKey: .history) ?? []
		mine = try c.decodeIfPresent(Bool.self, forKey: .mine) ?? false
	}

	/// In the Open part of the list, not Done.
	public var isOpen: Bool { [.new, .planned, .working, .unknown].contains(status) }

	/// What heads the report's page: its first line in full, when the title
	/// is that line or that line cut short, or else the title the developer
	/// gave it.
	public var heading: String {
		guard let first = firstLine, !first.isEmpty else { return title }
		if first == title { return first }
		let cut = title.hasSuffix("…") ? String(title.dropLast()).trimmingCharacters(in: .whitespaces) : nil
		if let cut, !cut.isEmpty, first.hasPrefix(cut) { return first }
		return title
	}

	/// The rest of what the person wrote, under the heading: the body without
	/// its first line when that line is the heading, or all of it.
	public var detail: String {
		let text = body.trimmingCharacters(in: .whitespacesAndNewlines)
		guard let first = firstLine, first == heading else { return text }
		let lines = text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
		return lines.count > 1 ? lines[1].trimmingCharacters(in: .whitespacesAndNewlines) : ""
	}

	private var firstLine: String? {
		body.trimmingCharacters(in: .whitespacesAndNewlines)
			.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first
			.map { $0.trimmingCharacters(in: .whitespaces) }
	}

	/// When it last got `status`, if it ever did.
	public func when(_ status: Status) -> Date? {
		history.last { $0.status == status }?.at ?? (self.status == status ? statusAt : nil)
	}
}
