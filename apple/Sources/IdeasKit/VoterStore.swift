import Foundation
import Security

/// Where an install keeps its voter id: a random UUID, one per app per device,
/// never tied to the device pool, stats or a name.
@MainActor public protocol VoterStore {
	func voterID() -> String
}

/// In the Keychain, on this device only, so it usually outlives a reinstall
/// and never moves to another device. UserDefaults keeps a copy for when the
/// Keychain can't be read.
public struct KeychainVoterStore: VoterStore {
	public let app: String
	private let defaults: UserDefaults

	public init(app: String, defaults: UserDefaults = .standard) {
		self.app = app
		self.defaults = defaults
	}

	private var query: [String: Any] {
		var query: [String: Any] = [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: "ideas",
			kSecAttrAccount as String: app,
		]
		#if os(macOS)
			query[kSecUseDataProtectionKeychain as String] = true
		#endif
		return query
	}

	private var copyKey: String { "ideas.\(app).voter" }

	public func voterID() -> String {
		var read = query
		read[kSecReturnData as String] = true
		read[kSecMatchLimit as String] = kSecMatchLimitOne
		var item: CFTypeRef?
		if SecItemCopyMatching(read as CFDictionary, &item) == errSecSuccess,
			let data = item as? Data,
			let id = Self.valid(String(decoding: data, as: UTF8.self))
		{
			if defaults.string(forKey: copyKey) != id { defaults.set(id, forKey: copyKey) }
			return id
		}
		let id = defaults.string(forKey: copyKey).flatMap(Self.valid) ?? UUID().uuidString.lowercased()
		defaults.set(id, forKey: copyKey)
		var add = query
		add[kSecValueData as String] = Data(id.utf8)
		add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
		if SecItemAdd(add as CFDictionary, nil) == errSecDuplicateItem {
			SecItemUpdate(query as CFDictionary, [kSecValueData as String: Data(id.utf8)] as CFDictionary)
		}
		return id
	}

	static func valid(_ text: String) -> String? {
		UUID(uuidString: text) == nil ? nil : text.lowercased()
	}
}

/// For tests and previews: an id that lives as long as the store.
@MainActor public final class MemoryVoterStore: VoterStore {
	public let id: String

	public init(id: String = UUID().uuidString.lowercased()) {
		self.id = id
	}

	public func voterID() -> String { id }
}
