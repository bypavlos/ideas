#if os(iOS)
	import SwiftUI

	/// A new idea: a title and some detail, with ideas like it shown while
	/// typing, so the same one doesn't get asked twice.
	struct SuggestSheet: View {
		let ideas: Ideas
		@Environment(\.dismiss) private var dismiss
		@State private var title = ""
		@State private var detail = ""
		@State private var sending = false
		@State private var failure: String?
		@FocusState private var field: Field?

		enum Field { case title, detail }

		static let titleLimit = 80
		static let detailLimit = 600

		private var trimmedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
		private var canSend: Bool { trimmedTitle.count >= 3 && !sending }

		var body: some View {
			NavigationStack {
				List {
					Section {
						TextField("Title", text: $title)
							.focused($field, equals: .title)
							.submitLabel(.next)
							.onSubmit { field = .detail }
							.accessibilityIdentifier("idea-title")
						TextField("More detail (optional)", text: $detail, axis: .vertical)
							.lineLimit(4...10)
							.focused($field, equals: .detail)
							.accessibilityIdentifier("idea-detail")
					} footer: {
						Text("Your idea shows for everyone after a quick check. No name or account goes with it.")
					}
					let similar = ideas.similar(to: title)
					if !similar.isEmpty {
						Section {
							ForEach(similar) { IdeaRow(idea: $0, ideas: ideas) }
						} header: {
							Text("Similar ideas")
						} footer: {
							Text("Shown while you type, so the same idea doesn't get asked twice.")
						}
					}
				}
				.navigationTitle(Text("New idea"))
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
								.accessibilityIdentifier("idea-send")
						}
					}
				}
				.onChange(of: title) { _, new in
					if new.count > Self.titleLimit { title = String(new.prefix(Self.titleLimit)) }
				}
				.onChange(of: detail) { _, new in
					if new.count > Self.detailLimit { detail = String(new.prefix(Self.detailLimit)) }
				}
				.alert(
					"Didn't go through",
					isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })
				) {
					Button("OK", role: .cancel) {}
				} message: {
					Text(failure ?? "")
				}
				.problemAlert(ideas)
				.onAppear { field = .title }
			}
			.interactiveDismissDisabled(sending || !trimmedTitle.isEmpty)
		}

		private func send() {
			guard canSend else { return }
			sending = true
			Task {
				defer { sending = false }
				do {
					try await ideas.suggest(title: trimmedTitle, body: detail)
					dismiss()
				} catch {
					failure = Ideas.message(error)
				}
			}
		}
	}
#endif
