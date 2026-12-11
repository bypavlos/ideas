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
			default:
				String(localized: "Too many for now. Try again later.")
			}
		case .refused(let code):
			code == "bad_idea"
				? String(localized: "The title needs 3 to 80 characters, and the detail at most 600.")
				: String(localized: "That didn't go through. Try again in a bit.")
		case .closed:
			String(localized: "Votes on this idea are closed.")
		case .gone:
			String(localized: "This idea isn't on the board anymore.")
		case .server:
			String(localized: "The ideas board had a problem. Try again in a bit.")
		}
	}
}

/// The calls to ideas.quadcodes.dev, as one install of one app.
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

	func request(_ method: String, _ path: String, json: [String: String]? = nil) -> URLRequest {
		var request = URLRequest(url: base.appending(path: "v1/\(app)/\(path)"), timeoutInterval: 15)
		request.httpMethod = method
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue(voter, forHTTPHeaderField: "X-Ideas-Voter")
		request.setValue(device, forHTTPHeaderField: "X-Ideas-Device")
		request.setValue(String(version.prefix(16)), forHTTPHeaderField: "X-Ideas-Version")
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
