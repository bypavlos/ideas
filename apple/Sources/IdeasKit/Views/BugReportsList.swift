#if os(iOS)
	import SwiftUI

	/// The device pool's bug reports: Report a bug on top, then Open and Done.
	/// Push it on a navigation stack. It takes the app's accent color and font
	/// design.
	public struct BugReportsList: View {
		let bugs: BugReports
		@State private var reporting = false

		public init(bugs: BugReports) {
			self.bugs = bugs
		}

		public var body: some View {
			List {
				Section {
					Button {
						reporting = true
					} label: {
						Label("Report a bug", systemImage: "ladybug")
							.fontWeight(.semibold)
					}
					.accessibilityIdentifier("bugs-report")
				} footer: {
					Text("Say what went wrong, add screenshots if you like. The developer sees it, nobody else.")
				}

				if !bugs.open.isEmpty {
					Section("Open") { rows(bugs.open) }
				}
				if !bugs.done.isEmpty {
					Section("Done") { rows(bugs.done) }
				}
				if !bugs.bugs.isEmpty, let names = poolNames {
					Section {
					} footer: {
						Text("Reports sent from your device pool: \(names). Each of them shows the same list.")
					}
				}
				if bugs.bugs.isEmpty {
					switch bugs.phase {
					case .loading:
						Section {
							ProgressView()
								.frame(maxWidth: .infinity)
								.listRowBackground(Color.clear)
						}
					case .failed(let message):
						Section {
							Button("Try again") { Task { await bugs.load() } }
						} footer: {
							Text(message)
						}
					case .idle, .loaded:
						EmptyView()
					}
				}
			}
			.navigationTitle(Text("Bug reports"))
			.navigationBarTitleDisplayMode(.inline)
			.sheet(isPresented: $reporting) { ReportBugSheet(bugs: bugs) }
			.refreshable { await bugs.load() }
			.task {
				bugs.listOpened()
				await bugs.load()
				bugs.markSeen()
			}
			.problemAlert(bugs, covered: reporting)
		}

		private func rows(_ list: [Bug]) -> some View {
			ForEach(list) { BugRow(bug: $0, bugs: bugs) }
		}

		/// This device first, then the others, "Teal Otter and Purple Daisy".
		/// Nil out of a pool, or alone in it.
		private var poolNames: String? {
			guard let pool = bugs.pool(), pool.devices.count > 1 else { return nil }
			let me = pool.devices[pool.deviceID].map { [$0] } ?? []
			return (me + pool.otherNames).formatted(.list(type: .and))
		}
	}

	/// A report in the list: its title, then its status, the device it came
	/// from and the day.
	struct BugRow: View {
		let bug: Bug
		let bugs: BugReports

		var body: some View {
			NavigationLink {
				BugPage(bugs: bugs, id: bug.id)
			} label: {
				VStack(alignment: .leading, spacing: 5) {
					HStack(spacing: 7) {
						if bugs.changed.contains(bug.id) {
							Circle()
								.fill(Color.accentColor)
								.frame(width: 8, height: 8)
								.accessibilityLabel(Text("Updated"))
						}
						Text(bug.title)
							.fontWeight(.medium)
							.lineLimit(2)
					}
					HStack(spacing: 8) {
						BugStatusChip(bug: bug, appName: bugs.appName)
						Text(line)
							.font(.subheadline)
							.foregroundStyle(.secondary)
							.lineLimit(1)
					}
				}
				.padding(.vertical, 2)
			}
			.accessibilityIdentifier("bug-\(bug.id)")
		}

		private var line: String {
			[bugs.deviceName(of: bug), IdeaDate.day(bug.createdAt)].compactMap { $0 }.joined(separator: " · ")
		}
	}

	/// A report's status as a small tinted label: green once fixed, grey
	/// while received or once closed, the accent on the way.
	struct BugStatusChip: View {
		let bug: Bug
		let appName: String

		var body: some View {
			Text(name)
				.font(.footnote.weight(.semibold))
				.foregroundStyle(color)
				.padding(.horizontal, 10)
				.padding(.vertical, 3)
				.background(color.opacity(0.14), in: Capsule())
		}

		private var color: Color {
			switch bug.status {
			case .fixed: .green
			case .planned, .working: .accentColor
			case .new, .notbug, .rejected, .unknown: .secondary
			}
		}

		private var name: String {
			switch bug.status {
			case .new, .unknown: String(localized: "Received")
			case .planned: String(localized: "Planned")
			case .working: String(localized: "Working on")
			case .fixed: bug.shippedIn.map { String(localized: "Fixed in \($0)") } ?? String(localized: "Fixed")
			case .notbug: String(localized: "Not a bug")
			case .rejected: String(localized: "Closed")
			}
		}
	}

	/// How many reports changed since the list was last open, for the row
	/// that leads to it.
	public struct BugReportsBadge: View {
		let bugs: BugReports

		public init(bugs: BugReports) {
			self.bugs = bugs
		}

		public var body: some View {
			if bugs.updates > 0 {
				BadgePill(text: bugs.updates == 1 ? Text("1 update") : Text("\(bugs.updates) updates"))
			}
		}
	}
#endif
