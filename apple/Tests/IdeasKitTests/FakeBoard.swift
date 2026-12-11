import Foundation
@testable import IdeasKit

/// A board server in memory, reached through URLSession: each test gets its
/// own host, so tests can run side by side.
final class FakeBoard: @unchecked Sendable {
	struct Call {
		let method: String
		let path: String
		let headers: [String: String]
		let body: [String: Any]
	}

	private let lock = NSLock()
	private var _calls: [Call] = []
	private var _replies: [String: (Int, Any?)] = [:]
	let url: URL

	init() {
		url = URL(string: "https://t\(UUID().uuidString.prefix(8).lowercased()).test")!
		StubProtocol.register(host: url.host!, board: self)
	}

	var calls: [Call] { lock.withLock { _calls } }

	/// What `METHOD /v1/app/path` answers from now on.
	func reply(_ route: String, _ status: Int, _ json: Any? = nil) {
		lock.withLock { _replies[route] = (status, json) }
	}

	func answer(_ request: URLRequest, body: Data) -> (Int, Data) {
		let method = request.httpMethod ?? "GET"
		let path = request.url!.path
		var headers: [String: String] = [:]
		for (key, value) in request.allHTTPHeaderFields ?? [:] { headers[key] = value }
		let parsed = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
		return lock.withLock {
			_calls.append(Call(method: method, path: path, headers: headers, body: parsed))
			guard let (status, json) = _replies["\(method) \(path)"] else {
				return (404, Data(#"{"code":"not_found","message":"not found"}"#.utf8))
			}
			let data = json.map { (try? JSONSerialization.data(withJSONObject: $0)) ?? Data() } ?? Data()
			return (status, data)
		}
	}

	var session: URLSession {
		let configuration = URLSessionConfiguration.ephemeral
		configuration.protocolClasses = [StubProtocol.self]
		return URLSession(configuration: configuration)
	}
}

final class StubProtocol: URLProtocol, @unchecked Sendable {
	private static let lock = NSLock()
	nonisolated(unsafe) private static var boards: [String: FakeBoard] = [:]

	static func register(host: String, board: FakeBoard) {
		lock.withLock { boards[host] = board }
	}

	override class func canInit(with request: URLRequest) -> Bool { true }
	override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

	override func startLoading() {
		let board = Self.lock.withLock { Self.boards[request.url?.host ?? ""] }
		guard let board else {
			client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
			return
		}
		let (status, data) = board.answer(request, body: Self.body(of: request))
		let response = HTTPURLResponse(
			url: request.url!,
			statusCode: status,
			httpVersion: "HTTP/1.1",
			headerFields: ["Content-Type": "application/json"]
		)!
		client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
		client?.urlProtocol(self, didLoad: data)
		client?.urlProtocolDidFinishLoading(self)
	}

	override func stopLoading() {}

	private static func body(of request: URLRequest) -> Data {
		if let body = request.httpBody { return body }
		guard let stream = request.httpBodyStream else { return Data() }
		stream.open()
		defer { stream.close() }
		var data = Data()
		var buffer = [UInt8](repeating: 0, count: 4096)
		while stream.hasBytesAvailable {
			let read = stream.read(&buffer, maxLength: buffer.count)
			if read <= 0 { break }
			data.append(buffer, count: read)
		}
		return data
	}
}

/// An idea as the server sends it.
func ideaJSON(
	_ id: String,
	_ status: String,
	votes: Int = 0,
	voted: Bool = false,
	mine: Bool = false,
	title: String? = nil,
	body: String = "",
	createdAt: Double = 1_700_000_000_000,
	statusAt: Double? = nil,
	shippedIn: String? = nil
) -> [String: Any] {
	var json: [String: Any] = [
		"id": id,
		"title": title ?? "Idea \(id)",
		"body": body,
		"status": status,
		"votes": votes,
		"voted": voted,
		"mine": mine,
		"createdAt": createdAt,
		"statusAt": statusAt ?? createdAt,
		"history": [["status": "idea", "at": createdAt]],
	]
	if voted { json["votedAt"] = createdAt }
	if let shippedIn { json["shippedIn"] = shippedIn }
	return json
}

@MainActor
func makeIdeas(
	_ board: FakeBoard,
	defaults: UserDefaults = UserDefaults(suiteName: "ideas-test-\(UUID().uuidString)")!,
	sharesActivity: Bool = true,
	now: @escaping () -> Date = Date.init
) -> Ideas {
	Ideas(
		app: "kept",
		appName: "Kept",
		version: "1.16",
		deviceName: { "Teal Otter" },
		sharesActivity: sharesActivity,
		baseURL: board.url,
		defaults: defaults,
		voterStore: MemoryVoterStore(id: "3f9a0c1e-1b2c-4d3e-8f90-123456789abc"),
		device: "iphone",
		session: board.session,
		now: now
	)
}
