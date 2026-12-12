#if os(iOS)
	import SwiftUI

	/// The app's ideas: Open (working on, planned, ideas by votes) and Done,
	/// with + to suggest one. Push it on a navigation stack, or put it in one
	/// in a sheet. It takes the app's accent color and font design.
	public struct IdeasBoard: View {
		let ideas: Ideas
		@State private var side = Side.open
		@State private var suggesting = false
		@State private var device = ""

		enum Side: Hashable { case open, done }

		public init(ideas: Ideas) {
			self.ideas = ideas
		}

		public var body: some View {
			List {
				Section {
					Picker("Show", selection: $side) {
						Text("Open").tag(Side.open)
						Text("Done").tag(Side.done)
					}
					.pickerStyle(.segmented)
					.labelsHidden()
					.accessibilityIdentifier("ideas-side")
				}
				.listRowBackground(Color.clear)
				.listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
				.listSectionSpacing(8)

				switch side {
				case .open: openSides
				case .done: doneSides
				}
			}
			.overlay { emptyState }
			.navigationTitle(Text("Ideas"))
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .primaryAction) {
					Button("Suggest an idea", systemImage: "plus") { suggesting = true }
						.accessibilityIdentifier("ideas-suggest")
				}
			}
			.sheet(isPresented: $suggesting) { SuggestSheet(ideas: ideas) }
			.refreshable { await ideas.load() }
			.task {
				device = ideas.deviceName()
				ideas.boardOpened()
				await ideas.load()
				ideas.markSeen()
			}
			.problemAlert(ideas, covered: suggesting)
		}

		@ViewBuilder private var openSides: some View {
			if !ideas.working.isEmpty {
				Section {
					rows(ideas.working)
				} header: {
					Text("Working on").foregroundStyle(Color.accentColor)
				}
			}
			if !ideas.planned.isEmpty {
				Section("Planned") { rows(ideas.planned) }
			}
			if !ideas.open.isEmpty {
				Section("Ideas · most votes first") { rows(ideas.open) }
			}
			if hasOpen {
				Section {
				} footer: {
					Text("\(device) gets one vote per idea, and your other devices vote on their own.")
				}
			}
		}

		@ViewBuilder private var doneSides: some View {
			if !ideas.done.isEmpty {
				Section("Done") { rows(ideas.done) }
			}
			if !ideas.declined.isEmpty {
				Section("Not planned") { rows(ideas.declined) }
			}
		}

		private func rows(_ list: [Idea]) -> some View {
			ForEach(list) { IdeaRow(idea: $0, ideas: ideas) }
		}

		private var hasOpen: Bool { ideas.ideas.contains(where: \.isOpen) }

		@ViewBuilder private var emptyState: some View {
			let shown = side == .open ? hasOpen : ideas.ideas.contains { !$0.isOpen }
			if !shown {
				switch ideas.phase {
				case .idle, .loading:
					ProgressView()
				case .failed(let message):
					ContentUnavailableView {
						Label("Can't load ideas", systemImage: "wifi.slash")
					} description: {
						Text(message)
					} actions: {
						Button("Try again") { Task { await ideas.load() } }
					}
				case .loaded:
					if side == .open {
						ContentUnavailableView {
							Label("No ideas yet", systemImage: "lightbulb")
						} description: {
							Text("What should \(ideas.appName) do next? Suggest the first idea.")
						} actions: {
							Button("Suggest an idea") { suggesting = true }
						}
					} else {
						ContentUnavailableView(
							"Nothing done yet",
							systemImage: "checkmark.circle",
							description: Text("Ideas that ship show up here.")
						)
					}
				}
			}
		}
	}

	extension View {
		/// What went wrong with a vote or a report, as an alert, from whichever
		/// screen of the board is on top: the board, an idea pushed over it, or
		/// the suggest sheet. `covered`: something of the board's own is over
		/// this screen, and shows it instead.
		func problemAlert(_ ideas: Ideas, covered: Bool = false) -> some View {
			modifier(ProblemAlert(problem: Binding(get: { ideas.problem }, set: { ideas.problem = $0 }), covered: covered))
		}

		/// The same for bug reports: a screenshot that didn't go up, say.
		func problemAlert(_ bugs: BugReports, covered: Bool = false) -> some View {
			modifier(ProblemAlert(problem: Binding(get: { bugs.problem }, set: { bugs.problem = $0 }), covered: covered))
		}
	}

	private struct ProblemAlert: ViewModifier {
		let problem: Binding<String?>
		let covered: Bool
		/// Off while another screen is pushed over this one.
		@State private var onScreen = false

		func body(content: Content) -> some View {
			content
				.onAppear { onScreen = true }
				.onDisappear { onScreen = false }
				.alert(
					"Didn't go through",
					isPresented: Binding(
						get: { onScreen && !covered && problem.wrappedValue != nil },
						set: { if !$0 { problem.wrappedValue = nil } }
					)
				) {
					Button("OK", role: .cancel) {}
				} message: {
					Text(problem.wrappedValue ?? "")
				}
		}
	}
#endif
