#if os(iOS)
	import SwiftUI

	/// The app's log as it would go with a report right now, to read before
	/// sending it.
	public struct BugLogPage: View {
		private let bugs: BugReports
		@State private var log: String?
		@State private var loaded = false

		public init(bugs: BugReports) {
			self.bugs = bugs
		}

		public var body: some View {
			List {
				Section {
					if let log, !log.isEmpty {
						Text(verbatim: log)
							.font(.caption2.monospaced())
							.textSelection(.enabled)
							.accessibilityIdentifier("bug-log-text")
					} else if loaded {
						Text("Nothing in it yet.")
							.foregroundStyle(.secondary)
					} else {
						ProgressView()
							.frame(maxWidth: .infinity)
					}
				} header: {
					if let note = bugs.logPageNote {
						Text(note)
							.font(.footnote)
							.textCase(nil)
							.padding(.bottom, 6)
					}
				}
			}
			.navigationTitle(Text("\(bugs.appName)'s log"))
			.navigationBarTitleDisplayMode(.inline)
			.task {
				log = await bugs.log?()
				loaded = true
			}
		}
	}
#endif
