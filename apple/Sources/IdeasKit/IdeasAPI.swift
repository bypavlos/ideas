import Foundation

/// Why a call to the board didn't go through, in words for the person.
public enum IdeasError: LocalizedError, Equatable, Sendable {
	/// No answer: offline, or the server's down.
	case offline
	/// A limit: the server's code says which.
	case tooMany(code: String)
	/// The server turned what was sent down, like a title that's too short.
	case refused(code: String)
	/// Votes are closed on the idea.
	case closed
	/// The idea isn't on the board anymore.
	case gone
	case server(status: Int)

	public var errorDescription: String? {
		switch self {
		case .offline:
			String(localized: "Can't reach the ideas board. Check the connection and try again.")
		case .tooMany(let code):
			switch code {
			case "too_many_waiting":
				String(localized: "Three of your ideas are waiting for a check already. Once they're checked, you can suggest more.")
			case "too_many_posts":
				String(localized: "That's five ideas today. Try again tomorrow.")
			case "too_many_votes":
				String(localized: "That's a lot of votes for one day. Try again tomorrow.")
			case "too_many_reports":
				String(localized: "That's five reports today. Try again tomorrow.")
			default:
				String(localized: "Too many for now. Try again later.")
			}
		case .refused(let code):
			switch code {
			case "bad_idea":
				String(localized: "The title needs 3 to 80 characters, and the detail at most 600.")
			case "bad_bug":
				String(localized: "What went wrong needs 3 to 2,000 characters, and the email has to look like one.")
			case "too_big", "bad_image":
				String(localized: "A screenshot couldn't be sent: it needs to be a PNG or JPEG of at most 1.5 MB.")
			case "too_late":
				String(localized: "Screenshots go with a report within an hour of sending it.")
			case "too_many_screenshots":
				String(localized: "A report takes up to 3 screenshots.")
			// a new idea, a vote or a report of an idea: only bug reports still get through
			case "blocked":
				String(localized: "You can't add ideas or votes anymore. Report a bug still works.")
			default:
				String(localized: "That didn't go through. Try again in a bit.")
			}
		case .closed:
			String(localized: "Votes on this idea are closed.")
		case .gone:
			String(localized: "This idea isn't on the board anymore.")
		case .server:
			String(localized: "The ideas board had a problem. Try again in a bit.")
		}
	}
}

/// The calls to ideas.bypavlos.dev, as one install of one app.
struct IdeasAPI: Sendable {
	let base: URL
	let app: String
	let voter: String
	let device: String
	let version: String
	let session: URLSession

	struct VoteResult: Decodable, Sendable {
		let votes: Int
		let voted: Bool
		let votedAt: Date?
	}

	private struct IdeasList: Decodable { let ideas: [Idea] }
	private struct Posted: Decodable { let idea: Idea }
	private struct BugList: Decodable { let bugs: [Bug] }
	private struct PostedBug: Decodable { let bug: Bug }
	private struct Screenshots: Decodable { let screenshots: Int }
	private struct Refusal: Decodable { let code: String }

	func ideas() async throws -> [Idea] {
		try decode(IdeasList.self, await send(request("GET", "ideas"))).ideas
	}

	func post(title: String, body: String) async throws -> Idea {
		try decode(Posted.self, await send(request("POST", "ideas", json: ["title": title, "body": body]))).idea
	}

	func vote(_ id: String, on: Bool) async throws -> VoteResult {
		try decode(VoteResult.self, await send(request(on ? "PUT" : "DELETE", "ideas/\(id)/vote")))
	}

	func report(_ id: String, reason: String?) async throws {
		var body: [String: String] = [:]
		if let reason, !reason.isEmpty { body["reason"] = String(reason.prefix(200)) }
		_ = try await send(request("POST", "ideas/\(id)/report", json: body))
	}

	func seen() async throws {
		_ = try await send(request("POST", "seen"))
	}

	// MARK: Bug reports, with the device pool's tag (`BugReports.poolTag`)

	/// The reports this install and its device pool sent, newest first.
	func bugs(pool: String?) async throws -> [Bug] {
		try decode(BugList.self, await send(request("GET", "bugs", pool: pool))).bugs
	}

	/// A new report: `body`, and `steps`, `email`, `logs` and `device` when there.
	func postBug(_ fields: [String: Any], pool: String?) async throws -> Bug {
		var request = request("POST", "bugs", json: fields, pool: pool)
		request.timeoutInterval = 30
		return try decode(PostedBug.self, await send(request)).bug
	}

	/// One screenshot for a report this install just sent, a PNG or JPEG.
	/// Returns how many the report has now.
	func screenshot(_ image: Data, type: String, bug id: String, pool: String?) async throws -> Int {
		var request = request("POST", "bugs/\(id)/screenshots", pool: pool)
		request.timeoutInterval = 60
		request.setValue(type, forHTTPHeaderField: "Content-Type")
		request.httpBody = image
		return try decode(Screenshots.self, await send(request)).screenshots
	}

	func request(_ method: String, _ path: String, json: [String: Any]? = nil, pool: String? = nil) -> URLRequest {
		var request = URLRequest(url: base.appending(path: "v1/\(app)/\(path)"), timeoutInterval: 15)
		request.httpMethod = method
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue(voter, forHTTPHeaderField: "X-Ideas-Voter")
		request.setValue(device, forHTTPHeaderField: "X-Ideas-Device")
		request.setValue(String(version.prefix(16)), forHTTPHeaderField: "X-Ideas-Version")
		if let pool { request.setValue(pool, forHTTPHeaderField: "X-Ideas-Pool") }
		if let json {
			request.setValue("application/json", forHTTPHeaderField: "Content-Type")
			request.httpBody = try? JSONSerialization.data(withJSONObject: json, options: [.sortedKeys])
		}
		return request
	}

	private func send(_ request: URLRequest) async throws -> Data {
		let data: Data
		let response: URLResponse
		do {
			(data, response) = try await session.data(for: request)
		} catch let error as URLError where error.code == .cancelled {
			throw CancellationError()
		} catch is CancellationError {
			throw CancellationError()
		} catch {
			throw IdeasError.offline
		}
		let status = (response as? HTTPURLResponse)?.statusCode ?? 0
		let code = (try? JSONDecoder().decode(Refusal.self, from: data))?.code ?? ""
		switch status {
		case 200..<300: return data
		case 404: throw IdeasError.gone
		// a report's screenshots: too late, too many, or one already on the way
		case 409 where ["too_late", "too_many_screenshots", "busy"].contains(code): throw IdeasError.refused(code: code)
		case 409: throw IdeasError.closed
		case 429: throw IdeasError.tooMany(code: code)
		case 400..<500: throw IdeasError.refused(code: code)
		default: throw IdeasError.server(status: status)
		}
	}

	private func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
		let decoder = JSONDecoder()
		decoder.dateDecodingStrategy = .millisecondsSince1970
		do {
			return try decoder.decode(type, from: data)
		} catch {
			throw IdeasError.server(status: 200)
		}
	}
}
