#if os(iOS)
	import SwiftUI

	/// One idea: its status, what it's about, this install's vote, how far
	/// along it is, and a note from the developer.
	struct IdeaPage: View {
		let ideas: Ideas
		let id: String
		@State private var device = ""
		@State private var reporting = false
		@Environment(\.dismiss) private var dismiss

		private var idea: Idea? { ideas.idea(id) }

		var body: some View {
			List {
				if let idea {
					Section {
						VStack(alignment: .leading, spacing: 10) {
							StatusChip(status: idea.status)
							Text(idea.title)
								.font(.title.bold())
							if !idea.body.isEmpty {
								Text(idea.body)
									.foregroundStyle(.secondary)
							}
						}
						.frame(maxWidth: .infinity, alignment: .leading)
						.listRowBackground(Color.clear)
						// in line with the headers below, and clear of the row's rounded corners,
						// which still clip what's in them
						.listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 4, trailing: 20))
					}
					voteSection(idea)
					Section("Progress") { progress(idea) }
					if let note = idea.note {
						Section("From the developer") {
							Text(note)
								.fixedSize(horizontal: false, vertical: true)
						}
					}
				}
			}
			.overlay {
				if idea == nil {
					ContentUnavailableView(
						"Not on the board anymore",
						systemImage: "lightbulb.slash",
						description: Text("It may have been merged into another idea.")
					)
				}
			}
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				if let idea, !idea.mine {
					ToolbarItem(placement: .primaryAction) {
						Menu("More", systemImage: "ellipsis") {
							Button("Report idea", systemImage: "flag", role: .destructive) { reporting = true }
						}
						.accessibilityIdentifier("idea-more")
					}
				}
			}
			.alert("Report this idea?", isPresented: $reporting) {
				Button("Report", role: .destructive) {
					Task {
						do {
							try await ideas.report(id)
							dismiss()
						} catch {
							ideas.problem = Ideas.message(error)
						}
					}
				}
				Button("Cancel", role: .cancel) {}
			} message: {
				Text("It goes to the developer for a look, and \(device) won't show it again.")
			}
			.problemAlert(ideas)
			.onAppear { device = ideas.deviceName() }
		}

		@ViewBuilder private func voteSection(_ idea: Idea) -> some View {
			switch idea.status {
			case .waiting:
				Section {
					Label("Waiting for a check", systemImage: "hourglass")
						.foregroundStyle(.secondary)
				} footer: {
					Text("Your idea shows for everyone once it's checked. No name or account goes with it.")
				}
			case .done:
				Section {
					LabeledContent {
						Text("\(idea.votes) votes")
					} label: {
						Label {
							if let version = idea.shippedIn {
								Text("In \(ideas.appName) \(version)")
							} else {
								Text("Done")
							}
						} icon: {
							Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.accentColor)
						}
					}
				}
			case .declined:
				Section {
					LabeledContent {
						Text("\(idea.votes) votes")
					} label: {
						Label("Not planned", systemImage: "xmark.circle")
					}
				}
			default:
				Section {
					Button {
						Task { await ideas.toggleVote(idea.id) }
					} label: {
						HStack(spacing: 10) {
							Image(systemName: "chevron.up")
								.fontWeight(.bold)
							Text(idea.voted ? "Voted" : "Vote")
								.fontWeight(.semibold)
							Spacer()
							Text("\(idea.votes) votes")
								.foregroundStyle(.secondary)
						}
						.contentShape(.rect)
					}
					.sensoryFeedback(.selection, trigger: idea.voted)
					.accessibilityAddTraits(idea.voted ? .isSelected : [])
					.accessibilityIdentifier("idea-vote")
				} footer: {
					if idea.voted, let at = idea.votedAt {
						Text("\(device) voted on \(IdeaDate.short(at)). Tap again to take the vote back.")
					} else {
						Text("\(device) gets one vote per idea, and your other devices vote on their own.")
					}
				}
			}
		}

		@ViewBuilder private func progress(_ idea: Idea) -> some View {
			Step(label: Text("Suggested"), date: idea.createdAt, reached: true)
			if idea.status == .declined {
				Step(label: Text("Not planned"), date: idea.statusAt, reached: true)
			} else {
				Step(label: Text("Planned"), date: idea.when(.planned), reached: idea.status.step >= 1)
				Step(label: Text("Working on"), date: idea.when(.working), reached: idea.status.step >= 2)
				Step(label: Text("Done"), date: idea.when(.done), reached: idea.status.step >= 3)
			}
		}
	}

	/// A step on the way to done: a dot, filled once it's reached.
	private struct Step: View {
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
					Text(IdeaDate.short(date))
						.foregroundStyle(.secondary)
				}
			}
			.accessibilityElement(children: .combine)
			.accessibilityAddTraits(reached ? .isSelected : [])
		}
	}

	/// The status as a small tinted label.
	struct StatusChip: View {
		let status: Idea.Status

		var body: some View {
			Text(name)
				.font(.footnote.weight(.semibold))
				.foregroundStyle(Color.accentColor)
				.padding(.horizontal, 10)
				.padding(.vertical, 3)
				.background(Color.accentColor.opacity(0.13), in: Capsule())
		}

		private var name: LocalizedStringKey {
			switch status {
			case .waiting: "Waiting for a check"
			case .idea, .unknown: "Idea"
			case .planned: "Planned"
			case .working: "Working on"
			case .done: "Done"
			case .declined: "Not planned"
			}
		}
	}
#endif
