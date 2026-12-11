// the admin page: reads /admin/api and changes ideas through it. plain dom, no framework, no build.
// everything people wrote goes in as text nodes, never as html

"use strict"

const root = document.getElementById("admin")
const APPS = (root.dataset.apps || "").split(",").filter(Boolean)
const OPEN = root.dataset.open === "1"
const STATUSES = ["idea", "planned", "working", "done", "declined"]
const LABEL = { idea: "IDEA", planned: "PLANNED", working: "WORKING ON", done: "DONE", declined: "DECLINED" }
const ORDER = { working: 0, planned: 1, idea: 2, done: 3, declined: 4 }
const SORTS = {
	active: ["ACTIVE VOTES", (a, b) => b.active - a.active || b.votes - a.votes],
	votes: ["VOTES", (a, b) => b.votes - a.votes || b.active - a.active],
	newest: ["NEWEST VOTE", (a, b) => (b.newestVote ?? 0) - (a.newestVote ?? 0)],
	status: ["STATUS", (a, b) => ORDER[a.status] - ORDER[b.status] || b.votes - a.votes],
	added: ["ADDED", (a, b) => b.createdAt - a.createdAt],
}
const DAY = 86_400_000
const VOTERS_SHOWN = 20
const ID = /^[a-z2-7]{10}$/

const state = {
	app: APPS[0],
	overviews: {},
	idea: null,
	detail: null,
	sort: "active",
	merging: null,
	allVoters: false,
	draft: {},
	adding: { title: "", body: "", status: "idea" },
	saved: false,
	error: null,
	jump: false,
}

// ---------- dom ----------

function h(tag, props, ...children) {
	const el = document.createElement(tag)
	for (const [key, value] of Object.entries(props || {})) {
		if (value === undefined || value === null || value === false) continue
		if (key === "class") el.className = value
		else if (key.startsWith("on")) el.addEventListener(key.slice(2), value)
		else if (key in el) el[key] = value
		else el.setAttribute(key, value === true ? "" : String(value))
	}
	for (const child of children.flat(Infinity)) {
		if (child === null || child === undefined || child === false) continue
		el.append(child instanceof Node ? child : String(child))
	}
	return el
}

function svg(tag, attributes, ...children) {
	const el = document.createElementNS("http://www.w3.org/2000/svg", tag)
	for (const [key, value] of Object.entries(attributes)) if (value !== "") el.setAttribute(key, String(value))
	el.append(...children)
	return el
}

function section(number, title, right, id) {
	return h(
		"div",
		{ class: "sec", id },
		h("span", { class: "n" }, number),
		h("span", { class: "tt" }, title),
		h("span", { class: "rule" }),
		right,
	)
}

/** one column (phones, narrow windows): the idea sits under the list, so a tap scrolls to it */
const oneColumn = () => window.matchMedia("(max-width:1320px)").matches

// ---------- words ----------

const appName = (app) => app.charAt(0).toUpperCase() + app.slice(1)
const upper = (text) => String(text).toUpperCase()

function ago(ms, now) {
	const gone = Math.max(0, now - ms)
	if (gone < 3_600_000) return `${Math.max(1, Math.floor(gone / 60_000))}M AGO`
	if (gone < DAY) return `${Math.floor(gone / 3_600_000)}H AGO`
	return `${Math.floor(gone / DAY)}D AGO`
}

function since(ms, now) {
	if (ms === null || ms === undefined) return "—"
	const gone = Math.max(0, now - ms)
	if (gone < DAY) return `${Math.max(1, Math.floor(gone / 3_600_000))}H`
	return `${Math.floor(gone / DAY)}D`
}

function daysBefore(day, now) {
	return Math.round((Date.parse(new Date(now).toISOString().slice(0, 10)) - Date.parse(day)) / DAY)
}

function dayLabel(n) {
	return n <= 0 ? "TODAY" : n === 1 ? "YESTERDAY" : `${n}D AGO`
}

function date(ms) {
	return upper(new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }))
}

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0)
const activeClass = (part, whole) => (whole === 0 ? "" : pct(part, whole) >= 60 ? "good" : pct(part, whole) < 30 ? "warn" : "")

// ---------- the api ----------

async function api(method, path, body) {
	const response = await fetch(`/admin/api/${path}`, {
		method,
		headers: body === undefined ? {} : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	})
	const text = await response.text()
	let data = null
	try {
		data = text ? JSON.parse(text) : null
	} catch {}
	if (!response.ok) {
		const error = new Error(data && data.message ? data.message : `${response.status} ${text.trim()}`)
		error.status = response.status
		throw error
	}
	return data
}

async function loadApp(app = state.app) {
	state.overviews[app] = await api("GET", app)
}

async function loadAll() {
	const results = await Promise.allSettled(APPS.map((app) => loadApp(app)))
	const failed = results.find((result) => result.status === "rejected")
	if (failed) throw failed.reason
}

function sortedIdeas() {
	const ideas = [...((state.overviews[state.app] || {}).ideas || [])]
	const [, by] = SORTS[state.sort]
	const closed = (idea) => (idea.status === "done" || idea.status === "declined" ? 1 : 0)
	return ideas.sort((a, b) => (state.sort === "added" ? 0 : closed(a) - closed(b)) || by(a, b))
}

async function loadIdea() {
	if (!state.idea) {
		const first = sortedIdeas()[0]
		if (!first) {
			state.detail = null
			return
		}
		state.idea = first.id
		history.replaceState(null, "", `#${state.app}/${first.id}`)
	}
	try {
		state.detail = await api("GET", `${state.app}/ideas/${state.idea}`)
	} catch (error) {
		state.detail = null
		if (error.status !== 404) throw error
		// merged or gone: show the first one instead
		state.idea = null
		await loadIdea()
	}
}

/** runs a change, shows what went wrong if anything, and draws the page again */
async function act(work) {
	state.error = null
	try {
		await work()
	} catch (error) {
		state.error = error.message
	}
	render()
}

function readHash() {
	const [app, id] = decodeURIComponent(location.hash.slice(1)).split("/")
	const nextApp = APPS.includes(app) ? app : APPS[0]
	const nextIdea = id && ID.test(id) ? id : null
	if (nextApp !== state.app || nextIdea !== state.idea) {
		state.allVoters = false
		state.saved = false
		state.draft = {}
	}
	state.app = nextApp
	state.idea = nextIdea
	state.merging = null
}

// ---------- changes ----------

const approve = (id) =>
	act(async () => {
		await api("POST", `${state.app}/ideas/${id}/approve`)
		await loadApp()
	})

const reject = (idea) => {
	if (!confirm(`Reject “${idea.title}”? It goes from the poster's board, with its votes.`)) return
	act(async () => {
		await api("POST", `${state.app}/ideas/${idea.id}/reject`)
		await loadApp()
	})
}

const merge = (id, into) =>
	act(async () => {
		await api("POST", `${state.app}/ideas/${id}/merge`, { into })
		state.merging = null
		await loadApp()
		await loadIdea()
	})

const setStatus = (id, status) =>
	act(async () => {
		await api("POST", `${state.app}/ideas/${id}`, { status })
		await loadApp()
		if (id === state.idea) await loadIdea()
	})

const save = (id) =>
	act(async () => {
		const idea = state.detail.idea
		const draft = state.draft
		await api("POST", `${state.app}/ideas/${id}`, {
			title: draft.title ?? idea.title,
			body: draft.body ?? idea.body,
			status: draft.status ?? idea.status,
			shippedIn: draft.shippedIn ?? idea.shippedIn,
			note: draft.note ?? idea.note,
		})
		state.draft = {}
		state.saved = true
		await loadApp()
		await loadIdea()
	})

const add = () =>
	act(async () => {
		const { idea } = await api("POST", `${state.app}/ideas`, state.adding)
		state.adding = { title: "", body: "", status: "idea" }
		await loadApp()
		location.hash = `${state.app}/${idea.id}`
	})

// ---------- drawing ----------

function statusSelect(value, onchange, extra = {}) {
	return h(
		"select",
		{ class: `sel ${value}`, onchange: (event) => onchange(event.target.value), ...extra },
		STATUSES.map((status) => h("option", { value: status, selected: status === value }, `${LABEL[status]}`)),
	)
}

function spark(weekly) {
	const width = weekly.length * 9
	const max = Math.max(...weekly, 1)
	return svg(
		"svg",
		{ class: "spark", width, height: 22, viewBox: `0 0 ${width} 22` },
		svg("title", {}, `votes per week, oldest first: ${weekly.join(" ")}`),
		...weekly.map((n, i) => {
			const height = Math.max(1.5, (n / max) * 22)
			return svg("rect", {
				x: i * 9,
				y: 22 - height,
				width: 6,
				height,
				rx: 1,
				class: i === weekly.length - 1 ? "now" : "",
			})
		}),
	)
}

function topBar() {
	const page = `/${state.app}`
	return h(
		"div",
		{ class: "atop" },
		h("span", {}, h("b", {}, "IDEAS"), " · ADMIN"),
		h(
			"span",
			{ class: "apps" },
			APPS.map((app) => {
				const overview = state.overviews[app]
				const waiting = overview ? overview.waiting.length : 0
				return h(
					"a",
					{ href: `#${app}`, class: app === state.app ? "on" : "", style: `--app:var(--${app},var(--accent))` },
					`${upper(app)} · ${overview ? overview.ideas.length : "?"}`,
					waiting > 0 ? h("em", {}, ` +${waiting}`) : null,
				)
			}),
		),
		h(
			"span",
			{ class: "side" },
			OPEN ? h("span", { class: "warn" }, "OPEN, NO SIGN-IN · LOCAL ONLY") : h("span", { class: "who" }, "SIGNED IN"),
			h("span", { class: "dot" }, " · "),
			h("a", { href: page, target: "_blank", rel: "noopener" }, "PUBLIC PAGE ↗"),
		),
	)
}

function waitingPanel(overview) {
	const waiting = overview.waiting
	const approved = sortedIdeas().filter((idea) => idea.status !== "done" && idea.status !== "declined")
	const all = [...approved, ...sortedIdeas().filter((idea) => !approved.includes(idea))]
	return [
		section("01", "WAITING FOR A CHECK", h("span", {}, waiting.length === 0 ? "NONE" : `${waiting.length} NEW`)),
		h(
			"div",
			{ class: "panel" },
			waiting.length === 0
				? h("div", { class: "empty" }, "NOTHING WAITING. NEW IDEAS FROM THE APPS SHOW HERE FIRST.")
				: waiting.map((idea) => {
						const from = [
							idea.author && `FROM ${idea.author}`,
							idea.device,
							idea.country,
							idea.version,
							ago(idea.createdAt, overview.now),
						].filter(Boolean)
						const looksLike = idea.similar.map((s) => s.title).join(", ")
						const picking = state.merging === idea.id
						let picked = idea.similar[0] ? idea.similar[0].id : all[0] ? all[0].id : ""
						return h(
							"div",
							{ class: "pend" },
							h(
								"div",
								{ class: "what" },
								h("b", {}, idea.title),
								idea.body ? h("div", { class: "body" }, idea.body) : null,
								h("div", { class: "sm" }, from.join(" · ")),
								looksLike ? h("div", { class: "sm like" }, `LOOKS LIKE: ${looksLike}`) : null,
							),
							h("div", { class: "acts" },
							h("button", { class: "btn", onclick: () => approve(idea.id) }, "APPROVE"),
							h(
								"button",
								{
									class: "btn ghost",
									disabled: all.length === 0,
									title: all.length === 0 ? "nothing approved to merge into yet" : "",
									onclick: () => {
										state.merging = picking ? null : idea.id
										render()
									},
								},
								"MERGE INTO…",
							),
							h("button", { class: "btn ghost", onclick: () => reject(idea) }, "REJECT"),
							),
							picking
								? h(
										"div",
										{ class: "merge" },
										h(
											"select",
											{ class: "sel idea", onchange: (event) => (picked = event.target.value) },
											all.map((target) =>
												h(
													"option",
													{ value: target.id, selected: target.id === picked },
													`${target.title} · ${LABEL[target.status]} · ${target.votes}`,
												),
											),
										),
										h("button", { class: "btn", onclick: () => merge(idea.id, picked) }, "MERGE"),
										h(
											"button",
											{
												class: "btn ghost",
												onclick: () => {
													state.merging = null
													render()
												},
											},
											"CANCEL",
										),
									)
								: null,
						)
					}),
		),
	]
}

function addForm() {
	const adding = state.adding
	const field = (key) => (event) => (adding[key] = event.target.value)
	return h(
		"form",
		{
			class: "panel add",
			onsubmit: (event) => {
				event.preventDefault()
				add()
			},
		},
		h("input", {
			class: "inp t",
			placeholder: "NEW IDEA: A TITLE",
			value: adding.title,
			maxLength: 80,
			required: true,
			oninput: field("title"),
		}),
		h("input", {
			class: "inp b",
			placeholder: "A LINE ABOUT IT (OPTIONAL)",
			value: adding.body,
			maxLength: 600,
			oninput: field("body"),
		}),
		h(
			"div",
			{ class: "addrow" },
			statusSelect(adding.status, (status) => (adding.status = status)),
			h("button", { class: "btn", type: "submit" }, "ADD IDEA"),
		),
	)
}

function ideasTable(overview) {
	const ideas = sortedIdeas()
	return [
		section(
			"02",
			"IDEAS",
			h(
				"select",
				{
					title: "sort",
					onchange: (event) => {
						state.sort = event.target.value
						render()
					},
				},
				Object.entries(SORTS).map(([key, [label]]) =>
					h("option", { value: key, selected: key === state.sort }, `SORT: ${label}`),
				),
			),
			"list",
		),
		addForm(),
		h(
			"div",
			{ class: "panel", style: "margin-top:8px" },
			h(
				"div",
				{ class: "tr th" },
				h("span", { class: "c1" }, "IDEA"),
				h("span", { class: "c2" }, "STATUS"),
				h("span", { class: "c3" }, "VOTES"),
				h("span", { class: "c4" }, "ACTIVE VOTERS"),
				h("span", { class: "c5" }, "NEWEST VOTE"),
				h("span", { class: "c6", title: "the last 8 weeks, this week on the right" }, "VOTES / WEEK"),
			),
			ideas.length === 0
				? h("div", { class: "empty" }, "NO IDEAS YET. ADD ONE ABOVE, OR APPROVE ONE FROM THE APPS.")
				: ideas.map((idea) => {
						const closed = idea.status === "done" || idea.status === "declined"
						return h(
							"div",
							{
								class: `tr${idea.id === state.idea ? " cur" : ""}${closed ? " closed" : ""}`,
								onclick: () => openIdea(idea.id),
							},
							h(
								"span",
								{ class: "c1" },
								h("span", { title: idea.title }, idea.title),
								idea.reports > 0
									? h("em", { class: "tg reports" }, `${idea.reports} REPORT${idea.reports === 1 ? "" : "S"}`)
									: null,
							),
							h(
								"span",
								{ class: "c2" },
								statusSelect(idea.status, (status) => setStatus(idea.id, status), {
									onclick: (event) => event.stopPropagation(),
								}),
							),
							h("span", { class: "c3" }, h("b", {}, idea.votes), h("em", { class: "ph" }, " VOTES")),
							h(
								"span",
								{ class: "c4" },
								h("b", { class: activeClass(idea.active, idea.votes) }, idea.active),
								h("em", { class: "ph" }, " ACTIVE ·"),
								h("em", {}, ` ${pct(idea.active, idea.votes)}%`),
							),
							h("span", { class: "c5" }, idea.newestVote ? ago(idea.newestVote, overview.now) : "—"),
							h("span", { class: "c6" }, spark(idea.weekly)),
						)
					}),
		),
		h(
			"div",
			{ class: "legend" },
			`ACTIVE VOTERS = VOTERS WHO OPENED ${upper(appName(state.app))} IN THE LAST 14 DAYS. A VOTE FROM SOMEONE WHO LEFT COUNTS LESS. VOTES / WEEK: THE LAST 8 WEEKS, THIS WEEK ON THE RIGHT.`,
		),
	]
}

function ideaPanel(now) {
	if (!state.detail) {
		return [section("03", "AN IDEA"), h("div", { class: "panel empty" }, "PICK AN IDEA TO SEE ITS VOTERS.")]
	}
	const idea = state.detail.idea
	const draft = state.draft
	const value = (key) => (draft[key] !== undefined ? draft[key] : idea[key] ?? "")
	const field = (key) => (event) => {
		draft[key] = event.target.value
		state.saved = false
	}
	const history = idea.history.map((step) => `${LABEL[step.status]} ${date(step.at)}`).join(" → ")
	return [
		section(
			"03",
			idea.title,
			h("button", { class: "up", onclick: () => document.getElementById("list").scrollIntoView({ behavior: "smooth" }) }, "↑ ALL IDEAS"),
			"idea",
		),
		h(
			"div",
			{ class: "panel pad" },
			h(
				"div",
				{ class: "stats" },
				h("div", {}, h("b", {}, idea.votes), h("span", {}, "VOTES")),
				h("div", {}, h("b", { class: activeClass(idea.active, idea.votes) }, idea.active), h("span", {}, "ACTIVE 14D")),
				h("div", {}, h("b", {}, since(idea.newestVote, now)), h("span", {}, "NEWEST VOTE")),
				h("div", {}, h("b", {}, since(idea.oldestVote, now)), h("span", {}, "OLDEST VOTE")),
			),
			h(
				"div",
				{ class: "form" },
				h(
					"div",
					{ class: "fld" },
					h("label", { htmlFor: "f-status" }, "STATUS"),
					statusSelect(value("status"), (status) => {
						draft.status = status
						state.saved = false
					}, { id: "f-status" }),
				),
				h(
					"div",
					{ class: "fld" },
					h("label", { htmlFor: "f-shipped" }, "SHIPPED IN"),
					h("input", {
						id: "f-shipped",
						class: "inp",
						placeholder: "E.G. 1.16",
						maxLength: 16,
						value: value("shippedIn"),
						oninput: field("shippedIn"),
					}),
				),
			),
			h("label", { class: "lbl", htmlFor: "f-note" }, "NOTE FOR EVERYONE"),
			h("textarea", {
				id: "f-note",
				class: "inp",
				rows: 2,
				maxLength: 600,
				placeholder: "SHOWN IN THE APPS AND ON THE PUBLIC PAGE",
				value: value("note"),
				oninput: field("note"),
			}),
			h("label", { class: "lbl", htmlFor: "f-title" }, "TITLE"),
			h("input", {
				id: "f-title",
				class: "inp wide",
				maxLength: 80,
				value: value("title"),
				oninput: field("title"),
			}),
			h("label", { class: "lbl", htmlFor: "f-body" }, "DESCRIPTION"),
			h("textarea", {
				id: "f-body",
				class: "inp",
				rows: 2,
				maxLength: 600,
				value: value("body"),
				oninput: field("body"),
			}),
			h(
				"div",
				{ class: "meta" },
				idea.author ? `POSTED BY ${idea.author} · ${date(idea.createdAt)}` : `ADDED HERE · ${date(idea.createdAt)}`,
				h("br"),
				history,
				idea.reports > 0 ? [h("br"), h("span", { class: "warn" }, `REPORTED ${idea.reports}×`)] : null,
			),
			h(
				"div",
				{ class: "saved" },
				state.saved ? "SAVED · THE APPS AND THE PUBLIC PAGE HAVE IT NOW" : null,
				h("button", { class: "btn", onclick: () => save(idea.id) }, "SAVE"),
			),
		),
	]
}

function votersPanel(now) {
	if (!state.detail) return []
	const voters = state.detail.voters
	const shown = state.allVoters ? voters : voters.slice(0, VOTERS_SHOWN)
	const name = upper(appName(state.app))
	return [
		section("04", "VOTERS", h("span", {}, voters.length)),
		h(
			"div",
			{ class: "panel" },
			h(
				"div",
				{ class: "vr th" },
				h("span", { class: "v1" }, "VOTER"),
				h("span", { class: "v2" }, "DEVICE · VERSION"),
				h("span", { class: "v3" }, "VOTED"),
				h("span", { class: "v4" }, "LAST SEEN"),
				h("span", { class: "v5" }, `OPENED ${name} · LAST 30 DAYS`),
			),
			voters.length === 0 ? h("div", { class: "empty" }, "NO VOTES YET.") : null,
			shown.map((voter) => {
				const off = voter.lastSeen === null
				const seenDays = voter.days.filter(Boolean).length
				const gone = !off && seenDays === 0
				const before = off ? null : daysBefore(voter.lastSeen, now)
				return h(
					"div",
					{ class: `vr${off || gone ? " away" : ""}` },
					h("span", { class: "v1" }, h("b", {}, voter.code), voter.posted ? h("em", { class: "tg posted" }, "POSTED IT") : null),
					h("span", { class: "v2", title: [voter.device, voter.country, voter.version].filter(Boolean).join(" · ") }, [voter.device, voter.country, voter.version].filter(Boolean).join(" · ") || "—"),
					h("span", { class: "v3" }, ago(voter.votedAt, now)),
					h(
						"span",
						{ class: `v4${off ? " off" : gone ? " gone" : before === 0 ? " today" : ""}` },
						off ? "STATS OFF" : dayLabel(before),
					),
					h(
						"span",
						{ class: "v5" },
						off
							? h("span", { class: "none" }, "—")
							: [
									h("span", { class: "days", title: `${seenDays} of the last 30 days` }, voter.days.map((on) => h("i", { class: on ? "on" : "" }))),
									h("b", {}, gone ? "GONE" : `${seenDays}/30`),
								],
					),
				)
			}),
			voters.length > shown.length
				? h(
						"button",
						{
							class: "vr more",
							onclick: () => {
								state.allVoters = true
								render()
							},
						},
						`+ ${voters.length - shown.length} MORE`,
					)
				: null,
		),
		h(
			"div",
			{ class: "legend" },
			`A VOTER IS ONE INSTALL OF ${name} ON ONE DEVICE, AS A RANDOM CODE. NOT LINKED TO ANY NAME OR ACCOUNT. "LAST SEEN" ONLY COMES FROM DEVICES WITH ANONYMOUS STATS ON, AND ONLY FOR PEOPLE WHO VOTED OR POSTED. CHECK-INS ARE KEPT 90 DAYS.`,
		),
	]
}

function render() {
	const overview = state.overviews[state.app]
	const scroll = window.scrollY
	const now = overview ? overview.now : Date.now()
	const parts = [
		topBar(),
		state.error ? h("div", { class: "oops" }, `COULDN'T DO THAT: ${state.error}`) : null,
		APPS.length === 0
			? h("div", { class: "empty" }, "NO APPS. SET APPS IN WRANGLER.JSONC.")
			: overview
				? h(
						"div",
						{ class: "agrid" },
						h("div", {}, waitingPanel(overview), ideasTable(overview)),
						h("div", {}, ideaPanel(now), votersPanel(now)),
					)
				: state.error
					? null
						: h("div", { class: "empty" }, "LOADING…"),
	]
	root.replaceChildren(...parts.filter(Boolean))
	window.scrollTo(0, scroll)
}

async function start() {
	readHash()
	await act(async () => {
		await loadAll()
		await loadIdea()
	})
}

function jumpToIdea() {
	state.jump = false
	const idea = document.getElementById("idea")
	if (idea) idea.scrollIntoView({ behavior: "smooth" })
}

/** a tap on a row: shows the idea, and on one column scrolls down to it */
function openIdea(id) {
	state.jump = oneColumn()
	const hash = `#${state.app}/${id}`
	if (location.hash === hash) {
		if (state.jump) jumpToIdea()
		return
	}
	location.hash = hash
}

window.addEventListener("hashchange", () => {
	readHash()
	act(async () => {
		if (!state.overviews[state.app]) await loadApp()
		await loadIdea()
	}).then(() => {
		if (state.jump) jumpToIdea()
	})
})

start()
