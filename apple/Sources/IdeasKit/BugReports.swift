import CryptoKit
import Foundation
import Observation
import OSLog
#if canImport(UIKit)
	import UIKit
#endif

/// One app's bug reports, as its device pool sees them: the reports any of
/// the pool's devices sent, what changed since the list was last open, and
/// sending a new one with screenshots, the app's log and what the device is.
///
/// Make one next to `Ideas`, and call `appOpened()` with it each time the app
/// comes to the foreground. Nothing goes to the server until a report is sent
/// or the list is opened.
@MainActor @Observable
public final class BugReports {
	/// What the app knows about its device pool, read each time it's needed.
	public struct Pool: Sendable, Equatable {
		/// The pool's key. It never leaves the device: only a tag made from
		/// it does (`poolTag`).
		public var key: Data
		/// This device's id in the pool.
		public var deviceID: String
		/// The pool's devices by id, this one too: their names show on the
		/// reports each of them sent, and never leave the device.
		public var devices: [String: String]
		/// When this device last synced with the others.
		public var lastSync: Date?

		public init(key: Data, deviceID: String, devices: [String: String], lastSync: Date?) {
			self.key = key
			self.deviceID = deviceID
			self.devices = devices
			self.lastSync = lastSync
		}

		/// The other devices' names, sorted.
		public var otherNames: [String] {
			devices.filter { $0.key != deviceID }.map(\.value).sorted()
		}
	}

	/// A report on its way: only `body` is needed.
	public struct Draft: Sendable {
		public var body = ""
		public var steps = ""
		public var email = ""
		public var sendsLog = true
		/// PNGs or JPEGs, at most 3 (`BugReports.screenshot(from:)`).
		public var screenshots: [Data] = []

		public init() {}
	}

	public let ideas: Ideas
	/// The device pool, nil when the device isn't in one.
	@ObservationIgnored public var pool: @MainActor () -> Pool?
	/// The app's log for a report, when the person leaves it on. Nil: no log
	/// to send, and no switch for it.
	@ObservationIgnored public var log: (@Sendable () async -> String?)?
	/// What the log holds, under its switch: "What Kept noted in the last
	/// day: syncing, the relay, errors. No habit names."
	public let logNote: String?
	/// Over the log on a page of its own, which the form then has a way to:
	/// how much it holds and what's never in it. Nil: no such page.
	public let logPageNote: String?
	/// Under the form's screenshots: when they help, and what they can show.
	public let screenshotsNote: String?
	/// What an address is for, under the form's email field: "Only if we may
	/// write to you with a question about this report." The app says it, since
	/// it has to match what the app's owner does with it.
	public let emailNote: String
	/// The device's model as people know it, "iPhone 17 Pro".
	public let model: String
	/// The app's build number, "214".
	public let build: String?

	/// Newest first, as the server sends them.
	public private(set) var bugs: [Bug] = []
	public private(set) var phase: Ideas.Phase = .idle
	/// Reports whose status changed since the list was last open.
	public private(set) var updates = 0
	/// The reports that changed before the list was opened this time, to mark
	/// on it.
	public private(set) var changed: Set<String> = []
	/// Something that went wrong in the background of a screen, for an alert.
	public var problem: String?

	public static let maxScreenshots = 3
	public static let bodyLimit = 2000
	public static let stepsLimit = 2000

	public init(
		ideas: Ideas,
		pool: @escaping @MainActor () -> Pool?,
		log: (@Sendable () async -> String?)? = nil,
		logNote: String? = nil,
		logPageNote: String? = nil,
		screenshotsNote: String? = nil,
		emailNote: String,
		model: String? = nil,
		build: String? = Bundle.main.infoDictionary?["CFBundleVersion"] as? String
	) {
		self.ideas = ideas
		self.pool = pool
		self.log = log
		self.logNote = logNote
		self.logPageNote = logPageNote
		self.screenshotsNote = screenshotsNote
		self.emailNote = emailNote
		self.model = model ?? Self.machine()
		self.build = build
	}

	public var app: String { ideas.app }
	public var appName: String { ideas.appName }

	public var open: [Bug] { bugs.filter(\.isOpen) }
	public var done: [Bug] { bugs.filter { !$0.isOpen } }

	public func bug(_ id: String) -> Bug? { bugs.first { $0.id == id } }

	/// For the button that leads to the list.
	public var hasNews: Bool { updates > 0 }

	// MARK: - Loading

	/// The pool's reports, fresh from the server.
	public func load() async {
		await refresh(quietly: false)
	}

	private func refresh(quietly: Bool) async {
		if bugs.isEmpty, !quietly { phase = .loading }
		do {
			let fetched = try await ideas.api().bugs(pool: poolTag)
			apply(fetched)
			phase = .loaded
			defaults.set(ideas.now().timeIntervalSince1970, forKey: Keys.refreshed(app))
		} catch is CancellationError {
			if phase == .loading { phase = .idle }
		} catch {
			if !quietly || phase == .loading { phase = .failed(Self.message(error)) }
		}
	}

	/// The app came to the foreground. Once the pool has a report: a look for
	/// updates at most every six hours.
	public func appOpened() async {
		guard reported else { return }
		let refreshed = defaults.double(forKey: Keys.refreshed(app))
		if ideas.now().timeIntervalSince1970 - refreshed > 6 * 3600 { await refresh(quietly: true) }
	}

	/// The list is on screen: what changed before is marked on it this time,
	/// and counts as seen.
	public func listOpened() {
		changed = Set(bugs.filter { baselines[$0.id] != $0.status.rawValue }.map(\.id))
		markSeen()
	}

	/// The statuses now on screen count as seen; the ones that just changed
	/// stay marked until the list is opened again.
	public func markSeen() {
		let before = baselines
		changed.formUnion(bugs.filter { before[$0.id] != nil && before[$0.id] != $0.status.rawValue }.map(\.id))
		var seen: [String: String] = [:]
		for bug in bugs { seen[bug.id] = bug.status.rawValue }
		baselines = seen
		updates = 0
	}

	private func apply(_ fetched: [Bug]) {
		bugs = fetched
		if !fetched.isEmpty { reported = true }
		// what each report was when this install first saw it, or last saw it
		let before = baselines
		var seen: [String: String] = [:]
		for bug in fetched { seen[bug.id] = before[bug.id] ?? bug.status.rawValue }
		baselines = seen
		updates = fetched.filter { seen[$0.id] != $0.status.rawValue }.count
	}

	// MARK: - Sending

	/// Sends the report, then its screenshots. If a screenshot doesn't go
	/// through, the report is still sent, and `problem` says so.
	@discardableResult
	public func send(_ draft: Draft) async throws -> Bug {
		var fields: [String: Any] = [
			"body": String(draft.body.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.bodyLimit)),
			"device": deviceData(),
		]
		let steps = draft.steps.trimmingCharacters(in: .whitespacesAndNewlines)
		if !steps.isEmpty { fields["steps"] = String(steps.prefix(Self.stepsLimit)) }
		let email = draft.email.trimmingCharacters(in: .whitespacesAndNewlines)
		if !email.isEmpty { fields["email"] = email }
		if draft.sendsLog, let log, let text = await log(), !text.isEmpty { fields["logs"] = text }

		let tag = poolTag
		let api = ideas.api()
		var bug = try await api.postBug(fields, pool: tag)
		reported = true
		baselines[bug.id] = bug.status.rawValue
		bugs.removeAll { $0.id == bug.id }
		bugs.insert(bug, at: 0)

		var failed = 0
		for image in draft.screenshots.prefix(Self.maxScreenshots) {
			do {
				bug.screenshots = try await api.screenshot(image, type: Self.type(of: image), bug: bug.id, pool: tag)
			} catch {
				failed += 1
			}
		}
		if let index = bugs.firstIndex(where: { $0.id == bug.id }) { bugs[index] = bug }
		if failed > 0 {
			problem =
				failed == 1
				? String(localized: "The report went through, but a screenshot didn't.")
				: String(localized: "The report went through, but \(failed) screenshots didn't.")
		}
		return bug
	}

	/// What goes with a report about the device. Never its name: `ref` is its
	/// code in the pool, which the pool's devices turn back into the name.
	func deviceData() -> [String: String] {
		var data: [String: String] = [
			"model": model,
			"os": Self.osVersion,
			"version": ideas.version,
			"language": Self.language,
		]
		if let build { data["build"] = build }
		if let pool = pool() {
			data["poolSize"] = String(pool.devices.count)
			data["ref"] = Self.deviceRef(id: pool.deviceID)
			if let synced = pool.lastSync { data["lastSync"] = synced.formatted(.iso8601) }
		}
		return data
	}

	// MARK: - The device pool

	/// The pool's tag on the server, nil out of a pool.
	var poolTag: String? { pool().map { Self.poolTag(key: $0.key) } }

	/// The device's name a report was sent from, when it's in the pool now.
	public func deviceName(of bug: Bug) -> String? {
		if let ref = bug.deviceRef, let pool = pool() {
			for (id, name) in pool.devices where Self.deviceRef(id: id) == ref { return name }
		}
		return bug.mine ? ideas.deviceName() : nil
	}

	/// The pool's tag: 64 hex characters, the SHA-256 of `ideas-pool:` and
	/// the key, so the server can't get back to the key, and nobody outside
	/// the pool can make the tag. The same in every app of the pool.
	public nonisolated static func poolTag(key: Data) -> String {
		hex(SHA256.hash(data: Data("ideas-pool:".utf8) + key))
	}

	/// A device's code in its pool: 16 hex characters of the SHA-256 of
	/// `ideas-device:` and its id. The pool's devices know each other's ids,
	/// so they can turn it back into a name; the server can't.
	public nonisolated static func deviceRef(id: String) -> String {
		String(hex(SHA256.hash(data: Data("ideas-device:\(id)".utf8))).prefix(16))
	}

	private nonisolated static func hex(_ digest: SHA256.Digest) -> String {
		digest.map { String(format: "%02x", $0) }.joined()
	}

	// MARK: - The device

	/// "iOS 26.2".
	public static var osVersion: String {
		#if canImport(UIKit)
			"\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)"
		#else
			"macOS \(ProcessInfo.processInfo.operatingSystemVersionString)"
		#endif
	}

	/// The language the app shows, "en".
	public static var language: String {
		Bundle.main.preferredLocalizations.first ?? Locale.current.language.languageCode?.identifier ?? "en"
	}

	/// The model's code, "iPhone18,1", for when the app doesn't give a name.
	nonisolated static func machine() -> String {
		var info = utsname()
		uname(&info)
		let code = withUnsafeBytes(of: &info.machine) { bytes in
			String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
		}
		return ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? code
	}

	// MARK: - Words

	public static func message(_ error: Error) -> String {
		switch error as? IdeasError {
		case .offline, nil:
			String(localized: "Can't reach the developer's server. Check the connection and try again.")
		case .server:
			String(localized: "The developer's server had a problem. Try again in a bit.")
		case let error?:
			error.errorDescription ?? ""
		}
	}

	/// An email address, or not: something@something.something, no spaces.
	public nonisolated static func looksLikeEmail(_ text: String) -> Bool {
		let email = text.trimmingCharacters(in: .whitespacesAndNewlines)
		return email.count <= 254 && email.wholeMatch(of: /[^\s@]+@[^\s@]+\.[^\s@]+/) != nil
	}

	// MARK: - Kept in UserDefaults

	private var defaults: UserDefaults { ideas.defaults }

	private enum Keys {
		static func reported(_ app: String) -> String { "ideas.\(app).bugsReported" }
		static func baselines(_ app: String) -> String { "ideas.\(app).bugStatuses" }
		static func refreshed(_ app: String) -> String { "ideas.\(app).bugsRefreshedAt" }
	}

	/// This install, or its pool, has sent a report.
	public private(set) var reported: Bool {
		get {
			access(keyPath: \.reported)
			return defaults.bool(forKey: Keys.reported(app))
		}
		set {
			withMutation(keyPath: \.reported) { defaults.set(newValue, forKey: Keys.reported(app)) }
		}
	}

	/// The status each report had when it was last seen.
	private var baselines: [String: String] {
		get { defaults.dictionary(forKey: Keys.baselines(app)) as? [String: String] ?? [:] }
		set { defaults.set(newValue, forKey: Keys.baselines(app)) }
	}
}

// MARK: - Screenshots and the log

extension BugReports {
	/// A picked image the server takes, at most about 1.4 MB: the very same
	/// pixels as a PNG when that fits, else a JPEG, with less quality first,
	/// then smaller. What the file said about itself, like when and where it
	/// was taken, isn't in it. Nil if it isn't an image.
	public nonisolated static func screenshot(from data: Data, maxBytes: Int = 1_400_000) -> Data? {
		#if canImport(UIKit)
			guard var image = UIImage(data: data) else { return nil }
			// a PNG can't say which way is up, so a turned photo skips it
			if image.imageOrientation == .up, let png = image.pngData(), png.count <= maxBytes { return png }
			for quality in [1, 0.98, 0.95, 0.9] {
				if let jpeg = image.jpegData(compressionQuality: quality), jpeg.count <= maxBytes { return jpeg }
			}
			for _ in 0..<5 {
				for quality in [0.8, 0.6, 0.45] {
					if let jpeg = image.jpegData(compressionQuality: quality), jpeg.count <= maxBytes { return jpeg }
				}
				let size = CGSize(width: image.size.width * image.scale * 0.75, height: image.size.height * image.scale * 0.75)
				let format = UIGraphicsImageRendererFormat()
				format.scale = 1
				format.opaque = true
				image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
					image.draw(in: CGRect(origin: .zero, size: size))
				}
			}
			return nil
		#else
			return nil
		#endif
	}

	/// What the server is told a screenshot is, from its first bytes.
	nonisolated static func type(of image: Data) -> String {
		image.starts(with: [0x89, 0x50, 0x4E, 0x47]) ? "image/png" : "image/jpeg"
	}

	/// This launch's log lines from `subsystem`, in `categories` when given,
	/// from the last `within` seconds, oldest first and at most `limit`. iOS
	/// lets an app read only its own process's log, so it starts when the app
	/// last launched. Values logged as private stay `<private>`.
	public nonisolated static func recentLog(
		subsystem: String,
		categories: Set<String>? = nil,
		within: TimeInterval = 86_400,
		limit: Int = 3000
	) -> String? {
		guard let store = try? OSLogStore(scope: .currentProcessIdentifier) else { return nil }
		let start = store.position(date: Date().addingTimeInterval(-within))
		let predicate = NSPredicate(format: "subsystem == %@", subsystem)
		guard let entries = try? store.getEntries(at: start, matching: predicate) else { return nil }
		var lines: [String] = []
		for case let entry as OSLogEntryLog in entries {
			if let categories, !categories.contains(entry.category) { continue }
			let level =
				switch entry.level {
				case .error: "error"
				case .fault: "fault"
				case .debug: "debug"
				case .notice: "notice"
				default: "info"
				}
			lines.append("\(entry.date.formatted(.iso8601)) \(level) \(entry.category): \(entry.composedMessage)")
			// trimmed now and then, not on every line
			if lines.count >= 2 * limit { lines.removeFirst(lines.count - limit) }
		}
		return lines.isEmpty ? nil : lines.suffix(limit).joined(separator: "\n")
	}
}
