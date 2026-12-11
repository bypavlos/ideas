// swift-tools-version: 6.0
import PackageDescription

// The ideas board for the apps: the client for ideas.quadcodes.dev and its
// SwiftUI screens. The worker is in worker/, Android's library in android/.
let package = Package(
	name: "IdeasKit",
	platforms: [.iOS(.v17), .macOS(.v14)],
	products: [
		.library(name: "IdeasKit", targets: ["IdeasKit"]),
	],
	targets: [
		.target(name: "IdeasKit", path: "apple/Sources/IdeasKit"),
		.testTarget(name: "IdeasKitTests", dependencies: ["IdeasKit"], path: "apple/Tests/IdeasKitTests"),
	]
)
