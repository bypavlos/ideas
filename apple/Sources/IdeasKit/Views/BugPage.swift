#if os(iOS)
	import SwiftUI

	/// One report: its status, what went wrong, a note from the developer, how
	/// far along it is, and the steps to make it happen again.
	struct BugPage: View {
		let bugs: BugReports
		let id: String

		private var bug: Bug? { bugs.bug(id) }

		var body: some View {
			List {
				if let bug {
					Section {
						VStack(alignment: .leading, spacing: 10) {
							BugStatusChip(bug: bug, appName: bugs.appName)
							Text(bug.heading)
								.font(.title2.bold())
							let detail = bug.detail
							if !detail.isEmpty {
								Text(detail)
									.foregroundStyle(.secondary)
							}
						}
						.frame(maxWidth: .infinity, alignment: .leading)
						.listRowBackground(Color.clear)
						// in line with the headers below, and clear of the row's rounded corners
						.listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 4, trailing: 20))
					}
					if let note = bug.note {
						Section("From the developer") {
							Text(note)
								.fixedSize(horizontal: false, vertical: true)
						}
					}
					Section("Progress") { progress(bug) }
					let steps = bug.steps.trimmingCharacters(in: .whitespacesAndNewlines)
					Section {
						if !steps.isEmpty {
							Text(steps)
								.fixedSize(horizontal: false, vertical: true)
						}
					} header: {
						if !steps.isEmpty { Text("Steps to make it happen again") }
					} footer: {
						Text(sent(bug))
					}
				}
			}
			.overlay {
				if bug == nil {
					ContentUnavailableView(
						"Not in the list anymore",
						systemImage: "ladybug",
						description: Text("It may have been sent from a device that left your device pool.")
					)
				}
			}
			.navigationBarTitleDisplayMode(.inline)
			.problemAlert(bugs)
		}

		@ViewBuilder private func progress(_ bug: Bug) -> some View {
			BugStep(label: Text("Received"), date: bug.createdAt, reached: true)
			switch bug.status {
			case .notbug:
				BugStep(label: Text("Not a bug"), date: bug.statusAt, reached: true)
			case .rejected:
				BugStep(label: Text("Closed"), date: bug.statusAt, reached: true)
			default:
				BugStep(label: Text("Planned"), date: bug.when(.planned), reached: bug.status.step >= 1)
				BugStep(label: Text("Working on"), date: bug.when(.working), reached: bug.status.step >= 2)
				BugStep(
					label: bug.shippedIn.map { Text("Fixed in \($0)") } ?? Text("Fixed"),
					date: bug.when(.fixed),
					reached: bug.status.step >= 3
				)
			}
		}

		/// "Sent from Teal Otter on 10 Dec, with 2 screenshots and Kept's log."
		private func sent(_ bug: Bug) -> String {
			let day = IdeaDate.short(bug.createdAt)
			var with: [String] = []
			if bug.screenshots == 1 {
				with.append(String(localized: "1 screenshot"))
			} else if bug.screenshots > 1 {
				with.append(String(localized: "\(bug.screenshots) screenshots"))
			}
			if bug.withLog { with.append(String(localized: "\(bugs.appName)'s log")) }
			let from = bugs.deviceName(of: bug).map(Ideas.midSentence)
			switch (from, with.isEmpty) {
			case let (name?, true):
				return String(localized: "Sent from \(name) on \(day).")
			case let (name?, false):
				return String(localized: "Sent from \(name) on \(day), with \(with.formatted(.list(type: .and))).")
			case (nil, true):
				return String(localized: "Sent on \(day).")
			case (nil, false):
				return String(localized: "Sent on \(day), with \(with.formatted(.list(type: .and))).")
			}
		}
	}

	/// A step on the way to fixed: a dot, filled once it's reached.
	private struct BugStep: View {
		let label: Text
		let date: Date?
		let reached: Bool

		var body: some View {
			HStack(spacing: 14) {
				Circle()
					.fill(reached ? Color.accentColor : Color.clear)
					.strokeBorder(reached ? Color.accentColor : Color.secondary, lineWidth: 2)
					.frame(width: 12, height: 12)
					.accessibilityHidden(true)
				label
					.foregroundStyle(reached ? Color.primary : Color.secondary)
				Spacer()
				if reached, let date {
					Text(IdeaDate.day(date))
						.foregroundStyle(.secondary)
				}
			}
			.accessibilityElement(children: .combine)
			.accessibilityAddTraits(reached ? .isSelected : [])
		}
	}
#endif
