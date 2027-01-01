#if os(iOS)
	import PhotosUI
	import SwiftUI

	/// A screenshot's place in the row: a thumbnail, one on its way, or Add.
	private struct Tile<Content: View>: View {
		@ViewBuilder let content: Content

		var body: some View {
			Color(.secondarySystemGroupedBackground)
				.overlay { content }
				.frame(width: 76, height: 150)
				.clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
		}
	}

	/// A new bug report: what went wrong, and if the person likes, the steps,
	/// screenshots, an email and the app's log, with what goes along about the
	/// device in plain view.
	struct ReportBugSheet: View {
		let bugs: BugReports
		@Environment(\.dismiss) private var dismiss
		@State private var draft = BugReports.Draft()
		@State private var picked: [PhotosPickerItem] = []
		@State private var choosing = false
		@State private var adding = 0
		@State private var sending = false
		@State private var failure: String?
		@State private var leftEmail = false
		@FocusState private var field: Field?

		enum Field { case body, steps, email }

		private var trimmedBody: String { draft.body.trimmingCharacters(in: .whitespacesAndNewlines) }
		private var emailOK: Bool {
			draft.email.trimmingCharacters(in: .whitespaces).isEmpty || BugReports.looksLikeEmail(draft.email)
		}
		private var canSend: Bool { trimmedBody.count >= 3 && emailOK && adding == 0 && !sending }
		private var room: Int { BugReports.maxScreenshots - draft.screenshots.count - adding }

		var body: some View {
			NavigationStack {
				List {
					Section("What went wrong") {
						TextField("What happened", text: $draft.body, axis: .vertical)
							.lineLimit(4...12)
							.focused($field, equals: .body)
							.accessibilityIdentifier("bug-body")
					}
					Section {
						TextField("1.", text: $draft.steps, axis: .vertical)
							.lineLimit(3...10)
							.focused($field, equals: .steps)
							.accessibilityLabel(Text("Steps to make it happen again"))
							.accessibilityIdentifier("bug-steps")
					} header: {
						optional(Text("Steps to make it happen again"), Text("optional"))
					} footer: {
						Text("If you can make it happen again, the steps help most.")
					}
					// The tiles go in the footer, not a row: a row is clipped to the
					// card's rounded corners (26pt on iOS 26), which cut the tiles'
					// left corners off, dashes and all. The bottom inset keeps the
					// gap to the next section that the row had.
					Section {
					} header: {
						optional(Text("Screenshots"), Text("up to 3"))
					} footer: {
						VStack(alignment: .leading, spacing: 10) {
							screenshots
							if let note = bugs.screenshotsNote {
								Text(note)
									.padding(.horizontal, 16)
							}
						}
						.listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 21, trailing: 0))
					}
					Section {
						// Verbatim: a localized text is read as Markdown, and iOS 18 and 26
						// make a blue link of an address in it.
						TextField("Email", text: $draft.email, prompt: Text(verbatim: "you@example.com"))
							.keyboardType(.emailAddress)
							.textContentType(.emailAddress)
							.textInputAutocapitalization(.never)
							.autocorrectionDisabled()
							.focused($field, equals: .email)
							.accessibilityLabel(Text("Email"))
							.accessibilityIdentifier("bug-email")
					} header: {
						optional(Text("Email"), Text("optional"))
					} footer: {
						if leftEmail, !emailOK {
							Text("That doesn't look like an email address.")
								.foregroundStyle(.red)
						} else {
							Text(bugs.emailNote)
						}
					}
					if let note = bugs.logNote {
						Section {
							Toggle("Send \(bugs.appName)'s log", isOn: $draft.sendsLog)
								.accessibilityIdentifier("bug-log")
							if bugs.logPageNote != nil {
								NavigationLink("See what's in it") { BugLogPage(bugs: bugs) }
									.accessibilityIdentifier("bug-log-page")
							}
						} footer: {
							Text(note)
						}
					}
					sentWith
				}
				.scrollDismissesKeyboard(.immediately)
				.navigationTitle(Text("Report a bug"))
				.navigationBarTitleDisplayMode(.inline)
				.toolbar {
					ToolbarItem(placement: .cancellationAction) {
						Button("Cancel", systemImage: "xmark") { dismiss() }
					}
					ToolbarItem(placement: .confirmationAction) {
						if sending {
							ProgressView()
						} else {
							Button("Send", systemImage: "arrow.up", action: send)
								.disabled(!canSend)
								.accessibilityIdentifier("bug-send")
						}
					}
				}
				.onChange(of: draft.body) { _, new in
					if new.count > BugReports.bodyLimit { draft.body = String(new.prefix(BugReports.bodyLimit)) }
				}
				.onChange(of: draft.steps) { _, new in
					if new.count > BugReports.stepsLimit { draft.steps = String(new.prefix(BugReports.stepsLimit)) }
				}
				.onChange(of: field) { old, _ in
					if old == .email { leftEmail = true }
				}
				.photosPicker(isPresented: $choosing, selection: $picked, maxSelectionCount: max(1, room), matching: .images)
				.onChange(of: picked) { _, items in take(items) }
				.alert(
					"Didn't go through",
					isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })
				) {
					Button("OK", role: .cancel) {}
				} message: {
					Text(failure ?? "")
				}
				.onAppear { field = .body }
			}
			.interactiveDismissDisabled(sending || !trimmedBody.isEmpty || !draft.screenshots.isEmpty)
		}

		/// "Email · optional", the second part lighter.
		private func optional(_ title: Text, _ note: Text) -> some View {
			Text("\(title) \(Text("· \(note)").fontWeight(.regular))")
		}

		// MARK: - Screenshots

		private var screenshots: some View {
			HStack(spacing: 10) {
				ForEach(Array(draft.screenshots.enumerated()), id: \.offset) { index, data in
					thumbnail(data) { draft.screenshots.remove(at: index) }
				}
				ForEach(0..<adding, id: \.self) { _ in
					Tile { ProgressView() }
				}
				if room > 0 {
					Button {
						field = nil
						choosing = true
					} label: {
						Tile {
							VStack(spacing: 6) {
								Image(systemName: "camera")
									.font(.system(size: 20, weight: .semibold))
								Text("Add")
									.font(.subheadline.weight(.semibold))
							}
							.foregroundStyle(Color.accentColor)
						}
						.overlay {
							RoundedRectangle(cornerRadius: 14, style: .continuous)
								.strokeBorder(Color.secondary.opacity(0.4), style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
						}
					}
					.buttonStyle(.borderless)
					.accessibilityLabel(Text("Add a screenshot"))
					.accessibilityIdentifier("bug-add-screenshot")
				}
				Spacer(minLength: 0)
			}
		}

		private func thumbnail(_ data: Data, remove: @escaping () -> Void) -> some View {
			Tile {
				if let image = UIImage(data: data) {
					Image(uiImage: image)
						.resizable()
						.scaledToFill()
				}
			}
			.clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
			.overlay(alignment: .topTrailing) {
				Button(action: remove) {
					Image(systemName: "xmark")
						.font(.system(size: 10, weight: .bold))
						.foregroundStyle(.white)
						.frame(width: 22, height: 22)
						.background(.black.opacity(0.6), in: Circle())
						.frame(width: 44, height: 44, alignment: .topTrailing)
						.padding(5)
						.contentShape(.rect)
				}
				.buttonStyle(.borderless)
				.accessibilityLabel(Text("Remove screenshot"))
			}
		}

		/// The picked images, made into ones the server takes, in the order picked.
		private func take(_ items: [PhotosPickerItem]) {
			guard !items.isEmpty else { return }
			picked = []
			let items = Array(items.prefix(room))
			adding += items.count
			Task {
				for item in items {
					defer { adding -= 1 }
					guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
					let image = await Task.detached(priority: .userInitiated) { BugReports.screenshot(from: data) }.value
					if let image, draft.screenshots.count < BugReports.maxScreenshots { draft.screenshots.append(image) }
				}
			}
		}

		// MARK: - What goes with it

		@ViewBuilder private var sentWith: some View {
			let pool = bugs.pool()
			Section {
				LabeledContent(bugs.appName, value: version)
				LabeledContent(kind, value: "\(bugs.model) · \(BugReports.osVersion)")
				LabeledContent("Language", value: language)
				if let pool {
					LabeledContent("Device pool") {
						Text(pool.devices.count == 1 ? "1 device" : "\(pool.devices.count) devices")
					}
					if let synced = pool.lastSync {
						LabeledContent("Last sync") {
							Text(synced, format: .relative(presentation: .named))
						}
					}
				}
			} header: {
				Text("Sent with it")
			} footer: {
				if let others = pool?.otherNames, !others.isEmpty {
					Text("Your report shows on \(others.formatted(.list(type: .and))) too, under Bug reports.")
				}
			}
		}

		private var version: String {
			guard let build = bugs.build, !build.isEmpty else { return bugs.ideas.version }
			return "\(bugs.ideas.version) (\(build))"
		}

		private var kind: LocalizedStringKey {
			switch bugs.ideas.deviceKindName {
			case "ipad": "iPad"
			case "mac": "Mac"
			default: "Phone"
			}
		}

		private var language: String {
			let code = BugReports.language
			return Locale.current.localizedString(forIdentifier: code)?.capitalized(with: .current) ?? code
		}

		private func send() {
			guard canSend else { return }
			field = nil
			sending = true
			Task {
				defer { sending = false }
				do {
					try await bugs.send(draft)
					dismiss()
				} catch {
					failure = BugReports.message(error)
				}
			}
		}
	}
#endif
