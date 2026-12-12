#if os(iOS)
	import SwiftUI

	/// The vote count in its box, at the start of a row: filled with the
	/// app's accent once this install has voted. A button while the idea
	/// takes votes.
	struct VoteButton: View {
		let idea: Idea
		let ideas: Ideas

		var body: some View {
			if idea.takesVotes {
				Button {
					Task { await ideas.toggleVote(idea.id) }
				} label: {
					box
				}
				// its own taps, not the row's
				.buttonStyle(.borderless)
				.sensoryFeedback(.selection, trigger: idea.voted)
				.accessibilityLabel(idea.voted ? Text("Voted") : Text("Vote"))
				.accessibilityValue(Text("\(idea.votes) votes"))
				.accessibilityAddTraits(idea.voted ? .isSelected : [])
				.accessibilityIdentifier("vote-\(idea.id)")
			} else {
				box
					.accessibilityElement(children: .ignore)
					.accessibilityLabel(Text("\(idea.votes) votes"))
			}
		}

		private var box: some View {
			VStack(spacing: 2) {
				Image(systemName: idea.status == .done ? "checkmark" : "chevron.up")
					.font(.system(size: 13, weight: .bold))
				Text(idea.votes, format: .number)
					.font(.subheadline.weight(.semibold))
					.monospacedDigit()
					.lineLimit(1)
					.minimumScaleFactor(0.7)
			}
			.frame(width: 46, height: 50)
			// concrete colors: in a button, .primary would be the tint
			.foregroundStyle(idea.voted ? Color.white : Color.primary)
			.background(
				idea.voted ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(Color(.tertiarySystemFill)),
				in: RoundedRectangle(cornerRadius: 14, style: .continuous)
			)
			.contentShape(.rect)
		}
	}

	/// An idea on the board: its votes, title and a line under it, leading
	/// to its page.
	struct IdeaRow: View {
		let idea: Idea
		let ideas: Ideas

		var body: some View {
			NavigationLink {
				IdeaPage(ideas: ideas, id: idea.id)
			} label: {
				HStack(spacing: 12) {
					VoteButton(idea: idea, ideas: ideas)
					VStack(alignment: .leading, spacing: 2) {
						Text(idea.title)
							.fontWeight(.medium)
						if let line {
							Text(line)
								.font(.subheadline)
								.foregroundStyle(.secondary)
								.lineLimit(1)
						}
					}
				}
				.padding(.vertical, 2)
			}
			.accessibilityIdentifier("idea-\(idea.id)")
		}

		private var line: String? {
			switch idea.status {
			case .waiting:
				return String(localized: "Waiting for a check.")
			case .done:
				if let version = idea.shippedIn {
					return String(localized: "In \(ideas.appName) \(version)")
				}
				return String(localized: "Done \(IdeaDate.short(idea.statusAt))")
			case .declined:
				return idea.note.map(IdeaDate.firstLine) ?? String(localized: "Not planned")
			default:
				let line = IdeaDate.firstLine(idea.body)
				return line.isEmpty ? nil : line
			}
		}
	}

	enum IdeaDate {
		/// "Today", or a short date.
		static func day(_ date: Date) -> String {
			Calendar.current.isDateInToday(date) ? String(localized: "Today") : short(date)
		}

		/// "4 Dec", or "4 Dec 2025" from another year.
		static func short(_ date: Date) -> String {
			let thisYear = Calendar.current.isDate(date, equalTo: .now, toGranularity: .year)
			return thisYear
				? date.formatted(.dateTime.day().month(.abbreviated))
				: date.formatted(.dateTime.day().month(.abbreviated).year())
		}

		static func firstLine(_ text: String) -> String {
			text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
		}
	}

	/// "New" while the board is new to this install, or how many ideas it
	/// follows have changed, for the row that leads to the board.
	public struct IdeasBadge: View {
		let ideas: Ideas

		public init(ideas: Ideas) {
			self.ideas = ideas
		}

		public var body: some View {
			if ideas.notice != .done {
				BadgePill(text: Text("New"))
			} else if ideas.updates > 0 {
				BadgePill(text: ideas.updates == 1 ? Text("1 update") : Text("\(ideas.updates) updates"))
			}
		}
	}

	/// A small filled pill in the app's accent, at the end of a row.
	struct BadgePill: View {
		let text: Text

		var body: some View {
			text
				.font(.footnote.weight(.semibold))
				.foregroundStyle(.white)
				.padding(.horizontal, 8)
				.padding(.vertical, 2)
				.background(Color.accentColor, in: Capsule())
		}
	}

	/// The card that tells someone who had the app before the board came
	/// that it's there, once: See ideas, or Not now.
	public struct IdeasNoticeCard: View {
		let ideas: Ideas
		let onOpen: () -> Void

		/// `onOpen`: show the board.
		public init(ideas: Ideas, onOpen: @escaping () -> Void) {
			self.ideas = ideas
			self.onOpen = onOpen
		}

		public var body: some View {
			VStack(alignment: .leading, spacing: 10) {
				HStack(spacing: 10) {
					Image(systemName: "lightbulb")
						.font(.system(size: 15, weight: .semibold))
						.foregroundStyle(Color.accentColor)
						.frame(width: 32, height: 32)
						.background(Color.accentColor.opacity(0.15), in: Circle())
						.accessibilityHidden(true)
					Text("New: Ideas")
						.font(.headline)
				}
				Text("Vote on what \(ideas.appName) does next, or suggest something. One vote per device, no account.")
					.font(.subheadline)
					.foregroundStyle(.secondary)
					.fixedSize(horizontal: false, vertical: true)

				HStack(spacing: 8) {
					answer(Text("See ideas"), filled: true, id: "ideas-notice-open", action: onOpen)
					answer(Text("Not now"), filled: false, id: "ideas-notice-later") {
						withAnimation { ideas.dismissNotice() }
					}
				}
				Text("You'll find it in Settings → Ideas")
					.font(.footnote)
					.foregroundStyle(.secondary)
					.frame(maxWidth: .infinity)
			}
			.padding(.vertical, 6)
		}

		private func answer(_ title: Text, filled: Bool, id: String, action: @escaping () -> Void) -> some View {
			Button(action: action) {
				title
					.font(.subheadline.weight(.semibold))
					.frame(maxWidth: .infinity, minHeight: 38)
					.foregroundStyle(filled ? Color.white : Color.primary)
					.background(
						filled ? AnyShapeStyle(Color.blue.gradient) : AnyShapeStyle(Color(.tertiarySystemFill)),
						in: RoundedRectangle(cornerRadius: 12, style: .continuous)
					)
					.contentShape(.rect)
			}
			.buttonStyle(.borderless)
			.accessibilityIdentifier(id)
		}
	}
#endif
