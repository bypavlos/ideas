// the admin page: reads /admin/api and changes ideas and bug reports through it. plain dom, no
// framework, no build. everything people wrote goes in as text nodes, never as html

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
const BUG_STATUSES = ["new", "planned", "working", "fixed", "notbug", "rejected"]
const BUG_LABEL = { new: "NEW", planned: "PLANNED", working: "WORKING ON", fixed: "FIXED", notbug: "NOT A BUG", rejected: "CLOSED" }
/** a report's statuses as its history reads, the words the apps use */
const BUG_STEP = { new: "RECEIVED", planned: "PLANNED", working: "WORKING ON", fixed: "FIXED", notbug: "NOT A BUG", rejected: "CLOSED" }
const OPEN_BUG = ["new", "planned", "working"]
const BUG_SHOWS = {
	all: ["ALL", () => true],
	open: ["OPEN", (bug) => OPEN_BUG.includes(bug.status)],
	closed: ["CLOSED", (bug) => !OPEN_BUG.includes(bug.status)],
}
/** the known device data, in the order the grid shows it. anything else follows as it came */
const DEVICE_KEYS = ["version", "build", "model", "os", "language", "region", "poolSize", "lastSync", "ref"]
const DAY = 86_400_000
const VOTERS_SHOWN = 20
const ID = /^[a-z2-7]{10}$/

const state = {
	app: APPS[0],
	/** "ideas" or "bugs" */
	tab: "ideas",
	bugLists: {},
	bug: null,
	bugDetail: null,
	bugDraft: {},
	bugShow: "all",
	/** email the sender when a save moves the report or changes the note */
	notify: true,
	/** what a change did besides the change (an email, what went wrong with github): { id, text }.
	 * after a reject also { block: { id, code } }, to block who sent it */
	notice: null,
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

function dateTime(ms) {
	const time = new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })
	return `${date(ms)} ${time} UTC`
}

/** a stretch of time, short: 4M, 3H, 2D */
function span(ms) {
	if (ms < 3_600_000) return `${Math.max(1, Math.floor(ms / 60_000))}M`
	if (ms < DAY) return `${Math.floor(ms / 3_600_000)}H`
	return `${Math.floor(ms / DAY)}D`
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "S"}`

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

async function loadBugs(app = state.app) {
	state.bugLists[app] = await api("GET", `${app}/bugs`)
}

/** the report in the hash, or the first in the list (new ones first, oldest first) */
async function loadBug() {
	if (!state.bug) {
		const first = ((state.bugLists[state.app] || {}).bugs || [])[0]
		if (!first) {
			state.bugDetail = null
			return
		}
		state.bug = first.id
		history.replaceState(null, "", `#${state.app}/bugs/${first.id}`)
	}
	try {
		state.bugDetail = (await api("GET", `${state.app}/bugs/${state.bug}`)).bug
	} catch (error) {
		state.bugDetail = null
		if (error.status !== 404) throw error
		// deleted: show the first one instead
		state.bug = null
		await loadBug()
	}
}

/** everything the tab shows, again */
async function refresh() {
	await loadApp()
	await loadTab()
}

/** runs a change, shows what went wrong if anything, and draws the page again */
async function act(work) {
	state.error = null
	state.notice = null
	try {
		await work()
	} catch (error) {
		state.error = error.message
	}
	render()
}

/** #kept, #kept/<idea>, #kept/bugs, #kept/bugs/<report> */
function readHash() {
	const [app, first, second] = decodeURIComponent(location.hash.slice(1)).split("/")
	const nextApp = APPS.includes(app) ? app : APPS[0]
	const nextTab = first === "bugs" ? "bugs" : "ideas"
	const nextIdea = nextTab === "ideas" && first && ID.test(first) ? first : null
	const nextBug = nextTab === "bugs" && second && ID.test(second) ? second : null
	if (nextApp !== state.app || nextTab !== state.tab || nextIdea !== state.idea || nextBug !== state.bug) {
		state.allVoters = false
		state.saved = false
		state.draft = {}
		state.bugDraft = {}
		state.notify = true
	}
	state.app = nextApp
	state.tab = nextTab
	state.idea = nextIdea
	state.bug = nextBug
	state.merging = null
}

/** what a change did besides the change, from its answer */
function outcome(data) {
	const parts = []
	if (data && data.email && data.email.sent) parts.push("EMAILED THE SENDER")
	if (data && data.email && data.email.error) parts.push(`EMAIL ${data.email.error}`)
	if (data && data.github && data.github.error) parts.push(`GITHUB: ${data.github.error}`)
	return parts.length > 0 ? parts.join(" · ") : null
}

/** keeps what a change on an idea or a report did, to show next to it */
function tell(id, data) {
	const text = outcome(data)
	state.notice = text ? { id, text } : null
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
		// it's off the page now, so this is the last chance to block who sent it
		if (idea.author && !idea.blockedAuthor) {
			state.notice = { id: idea.id, text: `REJECTED “${idea.title}”`, block: { id: idea.id, code: idea.author } }
		}
		await loadApp()
	})
}

/** blocks who posted an idea, or with `report` who sent that report of it */
const block = (id, code, report) => {
	const what = "Their new ideas, votes and idea reports won't get through. What they sent before stays, and they can still report bugs."
	if (!confirm(`Block ${upper(code)}? ${what}`)) return
	act(async () => {
		await api("POST", `${state.app}/ideas/${id}/block`, report ? { report } : {})
		await loadApp()
		await loadIdea()
	})
}

const unblock = (sender) =>
	act(async () => {
		await api("DELETE", `${state.app}/blocked/${sender}`)
		await loadApp()
		await loadIdea()
	})

const merge = (id, into) =>
	act(async () => {
		await api("POST", `${state.app}/ideas/${id}/merge`, { into })
		state.merging = null
		await loadApp()
		await loadIdea()
	})

const setStatus = (id, status) =>
	act(async () => {
		const data = await api("POST", `${state.app}/ideas/${id}`, { status })
		tell(id, data)
		await loadApp()
		if (id === state.idea) await loadIdea()
	})

const save = (id) =>
	act(async () => {
		const idea = state.detail.idea
		const draft = state.draft
		const data = await api("POST", `${state.app}/ideas/${id}`, {
			title: draft.title ?? idea.title,
			body: draft.body ?? idea.body,
			status: draft.status ?? idea.status,
			shippedIn: draft.shippedIn ?? idea.shippedIn,
			note: draft.note ?? idea.note,
		})
		state.draft = {}
		state.saved = true
		tell(id, data)
		await loadApp()
		await loadIdea()
	})

/** POST .../issue on an idea or a report: {} opens one, { url } links one, { url: null } forgets it */
const issueAction = (path, body) =>
	act(async () => {
		const data = await api("POST", `${path}/issue`, body)
		tell(path.split("/").at(-1), data)
		await refresh()
	})

const bugSetStatus = (id, status) =>
	act(async () => {
		const data = await api("POST", `${state.app}/bugs/${id}`, { status })
		tell(id, data)
		await loadApp()
		await loadBugs()
		if (id === state.bug) await loadBug()
	})

const bugSave = (id) =>
	act(async () => {
		const bug = state.bugDetail
		const draft = state.bugDraft
		const data = await api("POST", `${state.app}/bugs/${id}`, {
			title: draft.title ?? bug.title,
			status: draft.status ?? bug.status,
			shippedIn: draft.shippedIn ?? bug.shippedIn,
			note: draft.note ?? bug.note,
			notify: state.notify,
		})
		state.bugDraft = {}
		state.saved = true
		tell(id, data)
		await loadApp()
		await loadBugs()
		await loadBug()
	})

const bugRemove = (bug) => {
	if (!confirm(`Delete “${bug.title}” for good? Its screenshots and log go with it. A GitHub issue stays.`)) return
	act(async () => {
		await api("DELETE", `${state.app}/bugs/${bug.id}`)
		await loadApp()
		await loadBugs()
		state.bug = null
		state.bugDetail = null
		history.replaceState(null, "", `#${state.app}/bugs`)
		await loadBug()
	})
}

function downloadLog(bug) {
	const url = URL.createObjectURL(new Blob([bug.logs], { type: "text/plain" }))
	const link = h("a", { href: url, download: `${state.app}-report-${bug.id}.log` })
	document.body.append(link)
	link.click()
	link.remove()
	setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const add = () =>
	act(async () => {
		const { idea } = await api("POST", `${state.app}/ideas`, state.adding)
		state.adding = { title: "", body: "", status: "idea" }
		await loadApp()
		location.hash = `${state.app}/${idea.id}`
	})

// ---------- drawing ----------

function statusSelect(value, onchange, extra = {}, statuses = STATUSES, labels = LABEL) {
	return h(
		"select",
		{ class: `sel ${value}`, onchange: (event) => onchange(event.target.value), ...extra },
		statuses.map((status) => h("option", { value: status, selected: status === value }, `${labels[status]}`)),
	)
}

const bugSelect = (value, onchange, extra = {}) => statusSelect(value, onchange, extra, BUG_STATUSES, BUG_LABEL)

const GITHUB_MARK =
	"M8 0a8 8 0 0 0-2.5 15.6c.4 0 .5-.2.5-.4v-1.5c-2.2.5-2.7-1-2.7-1-.4-.9-.9-1.2-.9-1.2-.7-.5.1-.5.1-.5.8.1 1.2.8 1.2.8.7 1.3 1.9.9 2.4.7 0-.5.3-.9.5-1.1-1.8-.2-3.6-.9-3.6-4 0-.9.3-1.6.8-2.1-.1-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.5 7.5 0 0 1 4 0c1.5-1 2.2-.8 2.2-.8.4 1.1.2 1.9.1 2.1.5.6.8 1.3.8 2.1 0 3.1-1.9 3.8-3.6 4 .3.3.6.8.6 1.5v2.2c0 .2.1.5.6.4A8 8 0 0 0 8 0Z"

/** a github issue as a chip that opens it. only admins ever see these */
function issueChip(issue, short = false) {
	return h(
		"a",
		{
			class: "ghl",
			href: issue.url,
			target: "_blank",
			rel: "noopener",
			title: `${issue.repo}#${issue.number} on github`,
			onclick: (event) => event.stopPropagation(),
		},
		svg("svg", { width: 12, height: 12, viewBox: "0 0 16 16", "aria-hidden": "true" }, svg("path", { d: GITHUB_MARK })),
		short ? `#${issue.number}` : `${issue.repo}#${issue.number}`,
		" ↗",
	)
}

/** the github line on an idea or a report: its issue and unlink, or open one, or link one */
function githubRow(path, issue) {
	const repo = (state.overviews[state.app] || {}).repo
	return h(
		"div",
		{ class: "fld ghrow" },
		h("label", {}, "GITHUB"),
		issue
			? [
					issueChip(issue),
					h(
						"button",
						{
							class: "btn ghost",
							onclick: () => {
								if (confirm(`Forget the link to ${issue.repo}#${issue.number}? The issue stays on GitHub.`)) {
									issueAction(path, { url: null })
								}
							},
						},
						"UNLINK",
					),
				]
			: h(
					"span",
					{ class: "ghnone" },
					"NO ISSUE YET · ",
					h(
						"button",
						{
							class: "lnk",
							disabled: !repo,
							title: repo ? `opens one in ${repo}` : `no github repo set for ${state.app}`,
							onclick: () => issueAction(path, {}),
						},
						"OPEN ONE",
					),
					" · ",
					h(
						"button",
						{
							class: "lnk",
							onclick: () => {
								const url = prompt("The GitHub issue's link, like https://github.com/bypavlos/kept/issues/123")
								if (url && url.trim()) issueAction(path, { url: url.trim() })
							},
						},
						"LINK AN EXISTING ONE…",
					),
				),
	)
}

/** IDEAS · 6 | BUGS · 2 NEW, under the top bar */
function tabs(overview) {
	const bugs = overview ? overview.bugs : null
	return h(
		"div",
		{ class: "atabs" },
		h(
			"a",
			{ href: `#${state.app}`, class: `atab${state.tab === "ideas" ? " on" : ""}` },
			`IDEAS · ${overview ? overview.ideas.length : "?"}`,
			overview && overview.waiting.length > 0 ? h("em", {}, ` +${overview.waiting.length}`) : null,
		),
		h(
			"a",
			{ href: `#${state.app}/bugs`, class: `atab${state.tab === "bugs" ? " on" : ""}` },
			!bugs ? "BUGS · ?" : bugs.new > 0 ? ["BUGS · ", h("em", {}, `${bugs.new} NEW`)] : `BUGS · ${bugs.total}`,
		),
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
				const waiting = overview ? overview.waiting.length + overview.bugs.new : 0
				return h(
					"a",
					{
						href: state.tab === "bugs" ? `#${app}/bugs` : `#${app}`,
						class: app === state.app ? "on" : "",
						style: `--app:var(--${app},var(--accent))`,
						title: overview ? `${overview.waiting.length} ideas waiting, ${overview.bugs.new} new reports` : "",
					},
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
								h("div", { class: "sm" }, from.join(" · "), idea.blockedAuthor ? blockedTag() : null),
								looksLike ? h("div", { class: "sm like" }, `LOOKS LIKE: ${looksLike}`) : null,
							),
							h("div", { class: "acts four" },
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
							idea.blockedAuthor
								? h("button", { class: "btn ghost", onclick: () => unblock(idea.blockedAuthor) }, "UNBLOCK")
								: h("button", { class: "btn ghost", onclick: () => block(idea.id, idea.author) }, "BLOCK SENDER…"),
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
				githubRow(`${state.app}/ideas/${idea.id}`, idea.issue),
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
				idea.author
					? [
							`POSTED BY ${idea.author} · ${date(idea.createdAt)} · `,
							idea.blockedAuthor
								? h("button", { class: "lnk", onclick: () => unblock(idea.blockedAuthor) }, `UNBLOCK ${upper(idea.author)}`)
								: h("button", { class: "lnk", onclick: () => block(idea.id, idea.author) }, `BLOCK ${upper(idea.author)}…`),
							idea.blockedAuthor ? blockedTag() : null,
						]
					: `ADDED HERE · ${date(idea.createdAt)}`,
				h("br"),
				history,
				idea.reports > 0 ? [h("br"), h("span", { class: "warn" }, `REPORTED ${idea.reports}×`)] : null,
			),
			reportRows(idea, now),
			h(
				"div",
				{ class: "saved" },
				state.saved ? "SAVED · THE APPS AND THE PUBLIC PAGE HAVE IT NOW" : null,
				h("button", { class: "btn", onclick: () => save(idea.id) }, "SAVE"),
			),
			noticeFor(idea.id),
		),
	]
}

const blockedTag = () => h("em", { class: "tg blocked" }, "BLOCKED")

/** a sender as one line: 7C2E · IPHONE · GR · 1.16 · 2H AGO */
const senderLine = (sender, ...rest) =>
	[sender.code, sender.device, sender.country, sender.version, ...rest].filter(Boolean).join(" · ")

/** who reported the idea and why, each with a way to block them */
function reportRows(idea, now) {
	const reports = state.detail.reports
	if (reports.length === 0) return null
	const more = idea.reports - reports.length
	return h(
		"div",
		{ class: "reps" },
		reports.map((report) =>
			h(
				"div",
				{ class: "rep" },
				h(
					"div",
					{ class: "what" },
					h("div", { class: `why${report.reason ? "" : " none"}` }, report.reason || "NO REASON GIVEN"),
					h("div", { class: "sm" }, senderLine(report, ago(report.reportedAt, now)), report.blocked ? blockedTag() : null),
				),
				report.blocked
					? h("button", { class: "btn ghost", onclick: () => unblock(report.sender) }, "UNBLOCK")
					: h("button", { class: "btn ghost", onclick: () => block(idea.id, report.code, report.sender) }, "BLOCK SENDER…"),
			),
		),
		more > 0 ? h("div", { class: "sm" }, `+ ${more} OLDER`) : null,
	)
}

/** everyone blocked in this app. only there once somebody is */
function blockedPanel(overview) {
	const blocked = overview.blocked
	if (blocked.length === 0) return []
	const name = upper(appName(state.app))
	return [
		section("05", "BLOCKED SENDERS", h("span", {}, blocked.length)),
		h(
			"div",
			{ class: "panel" },
			blocked.map((sender) =>
				h(
					"div",
					{ class: "pend sender" },
					h("div", { class: "what" }, h("b", {}, upper(sender.code)), h("div", { class: "sm" }, senderLine({ ...sender, code: null }, `BLOCKED ${ago(sender.blockedAt, overview.now)}`))),
					h("button", { class: "btn ghost", onclick: () => unblock(sender.sender) }, "UNBLOCK"),
				),
			),
		),
		h(
			"div",
			{ class: "legend" },
			`THEIR NEW IDEAS, VOTES AND IDEA REPORTS IN ${name} DON'T GET THROUGH. WHAT THEY SENT BEFORE STAYS, AND THEY CAN STILL REPORT BUGS.`,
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

/** where a report came from, as one line: FROM 7C2E · POOL 91AF · IPAD AIR · IPADOS 26.1 · KEPT 1.16 · GR */
function bugFrom(bug) {
	return [
		`FROM ${bug.reporter}`,
		bug.pool && `POOL ${bug.pool}`,
		bug.model,
		bug.os,
		bug.version && `${appName(state.app)} ${bug.version}`,
		bug.country,
	]
		.filter(Boolean)
		.map(upper)
		.join(" · ")
}

/** how many reports each device pool sent (or each install, out of a pool) */
function poolCounts(bugs) {
	const counts = new Map()
	const key = (bug) => (bug.pool ? `p:${bug.pool}` : `r:${bug.reporter}`)
	for (const bug of bugs) counts.set(key(bug), (counts.get(key(bug)) || 0) + 1)
	return (bug) => counts.get(key(bug)) || 1
}

function bugTags(bug, fromPool) {
	return h(
		"div",
		{ class: "tags" },
		bug.hasSteps ? h("em", { class: "tg" }, "STEPS") : null,
		bug.screenshots > 0 ? h("em", { class: "tg" }, plural(bug.screenshots, "SCREENSHOT")) : null,
		bug.hasLogs ? h("em", { class: "tg" }, "LOG") : null,
		bug.hasEmail ? h("em", { class: "tg" }, "EMAIL") : null,
		fromPool > 1 ? h("em", { class: "tg pool" }, `${fromPool} REPORTS FROM ${bug.pool ? "THIS POOL" : "THIS INSTALL"}`) : null,
	)
}

function newReportsPanel(list) {
	const fresh = list.bugs.filter((bug) => bug.status === "new")
	const fromPool = poolCounts(list.bugs)
	return [
		section("01", "NEW REPORTS", h("span", {}, fresh.length === 0 ? "NONE" : `${fresh.length} NEW · OLDEST FIRST`)),
		h(
			"div",
			{ class: "panel" },
			fresh.length === 0
				? h("div", { class: "empty" }, "NOTHING NEW. REPORTS FROM THE APPS SHOW HERE FIRST.")
				: fresh.map((bug) =>
						h(
							"div",
							{ class: `pend${bug.id === state.bug ? " cur" : ""}` },
							h(
								"div",
								{ class: "what" },
								h("button", { class: "ttl", onclick: () => openBug(bug.id) }, bug.title),
								h("div", { class: "sm" }, `${bugFrom(bug)} · ${ago(bug.createdAt, list.now)}`),
								bugTags(bug, fromPool(bug)),
							),
							h(
								"div",
								{ class: "acts four" },
								h("button", { class: "btn", onclick: () => bugSetStatus(bug.id, "planned") }, "PLAN"),
								h("button", { class: "btn ghost", onclick: () => bugSetStatus(bug.id, "working") }, "WORKING ON IT"),
								h("button", { class: "btn ghost", onclick: () => bugSetStatus(bug.id, "notbug") }, "NOT A BUG"),
								h("button", { class: "btn ghost", onclick: () => bugSetStatus(bug.id, "rejected") }, "CLOSE"),
							),
						),
					),
		),
	]
}

function bugsTable(list) {
	const [, shows] = BUG_SHOWS[state.bugShow]
	const bugs = list.bugs.filter(shows)
	const repo = list.repo
	return [
		section(
			"02",
			"ALL REPORTS",
			h(
				"select",
				{
					title: "show",
					onchange: (event) => {
						state.bugShow = event.target.value
						render()
					},
				},
				Object.entries(BUG_SHOWS).map(([key, [label]]) =>
					h("option", { value: key, selected: key === state.bugShow }, `SHOW: ${label}`),
				),
			),
			"list",
		),
		h(
			"div",
			{ class: "panel bt" },
			h(
				"div",
				{ class: "tr th" },
				h("span", { class: "c1" }, "REPORT"),
				h("span", { class: "b2" }, "STATUS"),
				h("span", { class: "b3" }, "DEVICE · VERSION"),
				h("span", { class: "b4" }, "SENT"),
				h("span", { class: "b5" }, "GITHUB"),
			),
			bugs.length === 0
				? h("div", { class: "empty" }, list.bugs.length === 0 ? "NO REPORTS YET." : "NONE HERE. TRY SHOW: ALL.")
				: bugs.map((bug) =>
						h(
							"div",
							{
								class: `tr${bug.id === state.bug ? " cur" : ""}${OPEN_BUG.includes(bug.status) ? "" : " closed"}`,
								onclick: () => openBug(bug.id),
							},
							h("span", { class: "c1" }, h("span", { title: bug.title }, bug.title)),
							h(
								"span",
								{ class: "b2" },
								bugSelect(bug.status, (status) => bugSetStatus(bug.id, status), {
									onclick: (event) => event.stopPropagation(),
								}),
							),
							h("span", { class: "b3" }, [bug.model, bug.version].filter(Boolean).map(upper).join(" · ") || "—"),
							h("span", { class: "b4" }, ago(bug.createdAt, list.now)),
							h("span", { class: "b5" }, bug.issue ? issueChip(bug.issue, true) : h("span", { class: "none" }, "—")),
						),
					),
		),
		h(
			"div",
			{ class: "legend" },
			repo
				? `PLANNED OR WORKING ON OPENS A GITHUB ISSUE IN ${upper(repo)} AND LINKS IT HERE. FIXED CLOSES IT, NOT A BUG OR CLOSED CLOSES IT AS NOT PLANNED. PEOPLE IN THE APP NEVER SEE THE LINK.`
				: `NO GITHUB REPO IS SET FOR ${upper(state.app)} (GITHUB_REPOS IN WRANGLER.JSONC), SO NO ISSUES ARE OPENED.`,
			list.emails
				? " A MOVE OR A NEW NOTE EMAILS THE SENDER, IF THEY LEFT AN ADDRESS."
				: ` ${upper(appName(state.app))} EMAILS NOBODY WHEN A REPORT MOVES: AN ADDRESS IS THERE TO WRITE TO WITH A QUESTION.`,
		),
	]
}

/** the device data a report came with, the known keys first, in words */
function deviceGrid(bug, now) {
	const device = bug.device
	const rows = []
	const add = (key, value) => value && rows.push(h("div", {}, h("span", {}, key), h("b", {}, value)))
	add(upper(appName(state.app)), device.version && (device.build ? `${device.version} (${device.build})` : device.version))
	add("MODEL", device.model && upper(device.model))
	add("OS", device.os && upper(device.os))
	add("LANGUAGE", [device.language, device.region].filter(Boolean).map(upper).join(" · "))
	add("POOL", device.poolSize && (device.poolSize === "1" ? "1 DEVICE" : `${device.poolSize} DEVICES`))
	const synced = device.lastSync && Date.parse(device.lastSync)
	add("LAST SYNC", device.lastSync && (Number.isNaN(synced) ? upper(device.lastSync) : ago(synced, now)))
	add("FROM", [bug.reporter, bug.pool && `POOL ${bug.pool}`].filter(Boolean).map(upper).join(" · "))
	add("COUNTRY", bug.country)
	add("SENT", dateTime(bug.createdAt))
	for (const [key, value] of Object.entries(device)) {
		if (!DEVICE_KEYS.includes(key)) add(upper(key), String(value))
	}
	return h("div", { class: "kv" }, rows)
}

function bugPanel(now) {
	const bug = state.bugDetail
	if (!bug) {
		return [section("03", "A REPORT"), h("div", { class: "panel empty" }, "PICK A REPORT TO SEE IT.")]
	}
	const draft = state.bugDraft
	const value = (key) => (draft[key] !== undefined ? draft[key] : bug[key] ?? "")
	const field = (key) => (event) => {
		draft[key] = event.target.value
		state.saved = false
	}
	const lines = bug.logs ? bug.logs.split("\n") : []
	const history = bug.history.map((step) => `${BUG_STEP[step.status]} ${date(step.at)}`).join(" → ")
	const base = `/admin/api/${state.app}/bugs/${bug.id}/screenshots`
	// the title is the text's first line, unless it was changed: no need to read it twice
	const body = bug.body.startsWith(`${bug.title}\n`) ? bug.body.slice(bug.title.length + 1).trim() : bug.body
	return [
		section(
			"03",
			bug.title,
			h("button", { class: "up", onclick: () => document.getElementById("list").scrollIntoView({ behavior: "smooth" }) }, "↑ ALL REPORTS"),
			"bug",
		),
		h(
			"div",
			{ class: "panel pad" },
			h(
				"div",
				{ class: "form" },
				h(
					"div",
					{ class: "fld" },
					h("label", { htmlFor: "b-status" }, "STATUS"),
					bugSelect(value("status"), (status) => {
						draft.status = status
						state.saved = false
						render()
					}, { id: "b-status" }),
				),
				h(
					"div",
					{ class: "fld" },
					h("label", { htmlFor: "b-shipped" }, "FIXED IN"),
					h("input", {
						id: "b-shipped",
						class: "inp",
						placeholder: "E.G. 1.17",
						maxLength: 16,
						value: value("shippedIn"),
						oninput: field("shippedIn"),
					}),
				),
				githubRow(`${state.app}/bugs/${bug.id}`, bug.issue),
			),
			h("label", { class: "lbl", htmlFor: "b-note" }, "NOTE FOR THE DEVICE POOL THAT SENT IT"),
			h("textarea", {
				id: "b-note",
				class: "inp",
				rows: 2,
				maxLength: 600,
				placeholder: bug.emails ? "SHOWN WITH THE REPORT IN THE APP, AND IN THE EMAIL" : "SHOWN WITH THE REPORT IN THE APP",
				value: value("note"),
				oninput: field("note"),
			}),
			h("label", { class: "lbl", htmlFor: "b-title" }, "TITLE"),
			h("input", {
				id: "b-title",
				class: "inp wide",
				maxLength: 80,
				value: value("title"),
				oninput: field("title"),
			}),
			h(
				"div",
				{ class: "cols2" },
				h(
					"div",
					{},
					h("div", { class: "lbl" }, "WHAT WENT WRONG"),
					h("div", { class: "text" }, body || bug.body || "—"),
					h("div", { class: "lbl" }, "STEPS"),
					h("div", { class: `text${bug.steps ? "" : " none"}` }, bug.steps || "NONE GIVEN"),
					bug.email
						? [
								h("div", { class: "lbl" }, "EMAIL · PRIVATE"),
								h(
									"div",
									{ class: "text" },
									h("a", { class: "mail", href: `mailto:${bug.email}` }, bug.email),
									h(
										"a",
										{ class: "dim", href: `mailto:${bug.email}?subject=${encodeURIComponent(`Your ${appName(state.app)} bug report: ${bug.title}`)}` },
										" · REPLY ↗",
									),
								),
							]
						: null,
				),
				h(
					"div",
					{},
					h("div", { class: "lbl" }, bug.files.length > 0 ? `SCREENSHOTS · ${bug.files.length}` : "SCREENSHOTS"),
					bug.files.length > 0
						? h(
								"div",
								{ class: "thumbs" },
								bug.files.map((file) =>
									h(
										"a",
										{ href: `${base}/${file.n}`, target: "_blank", rel: "noopener", title: `screenshot ${file.n}, ${Math.round(file.size / 1024)} KB` },
										h("img", { src: `${base}/${file.n}`, alt: `screenshot ${file.n}`, loading: "lazy" }),
									),
								),
							)
						: h("div", { class: "text none" }, "NONE SENT"),
				),
			),
			h("div", { class: "lbl" }, "DEVICE"),
			deviceGrid(bug, now),
			h(
				"div",
				{ class: "lbl" },
				bug.logs ? `LOG · ${plural(lines.length, "LINE")}` : "LOG",
				bug.logs ? h("button", { class: "lnk", onclick: () => downloadLog(bug) }, "DOWNLOAD ↓") : null,
			),
			bug.logs ? h("pre", { class: "log" }, bug.logs) : h("div", { class: "text none" }, "NONE SENT"),
			bug.related.length > 0
				? [
						h("div", { class: "lbl" }, bug.pool ? "MORE FROM THIS DEVICE POOL" : "MORE FROM THIS INSTALL"),
						bug.related.map((other) =>
							h(
								"button",
								{ class: "rel", onclick: () => openBug(other.id) },
								h("span", { class: "mt" }, other.title),
								h("span", { class: `st ${other.status}` }, BUG_LABEL[other.status]),
								h("span", { class: "dim" }, date(other.createdAt)),
							),
						),
					]
				: null,
			h("div", { class: "meta" }, history, bug.shippedIn ? ` · FIXED IN ${upper(bug.shippedIn)}` : null),
			bug.emails
				? h(
						"label",
						{ class: "check" },
						h("input", {
							type: "checkbox",
							checked: state.notify,
							onchange: (event) => (state.notify = event.target.checked),
						}),
						"EMAIL THE SENDER WHEN THE STATUS OR THE NOTE CHANGES",
					)
				: null,
			h(
				"div",
				{ class: "saved" },
				state.saved ? "SAVED · THE DEVICE POOL THAT SENT IT SEES IT NOW" : null,
				h("button", { class: "btn ghost", onclick: () => bugRemove(bug) }, "DELETE REPORT"),
				h("button", { class: "btn", onclick: () => bugSave(bug.id) }, "SAVE"),
			),
			noticeFor(bug.id),
		),
	]
}

function noticeBox(top) {
	const { text, block: sent } = state.notice
	return h(
		"div",
		{ class: `notice${top ? " top" : ""}` },
		text,
		sent
			? [" · ", h("button", { class: "lnk", onclick: () => block(sent.id, sent.code) }, `BLOCK ${upper(sent.code)} TOO…`)]
			: null,
	)
}

function noticeFor(id) {
	return state.notice && state.notice.id === id ? noticeBox(false) : null
}

function render() {
	const overview = state.overviews[state.app]
	const scroll = window.scrollY
	const now = overview ? overview.now : Date.now()
	const list = state.bugLists[state.app]
	const ready = state.tab === "bugs" ? overview && list : overview
	const parts = [
		topBar(),
		APPS.length > 0 ? tabs(overview) : null,
		state.error ? h("div", { class: "oops" }, `COULDN'T DO THAT: ${state.error}`) : null,
		state.notice && state.notice.id !== (state.tab === "bugs" ? state.bug : state.idea)
			? noticeBox(true)
			: null,
		APPS.length === 0
			? h("div", { class: "empty" }, "NO APPS. SET APPS IN WRANGLER.JSONC.")
			: ready
				? state.tab === "bugs"
					? h(
							"div",
							{ class: "agrid" },
							h("div", {}, newReportsPanel(list), bugsTable(list)),
							h("div", {}, bugPanel(now)),
						)
					: h(
							"div",
							{ class: "agrid" },
							h("div", {}, waitingPanel(overview), ideasTable(overview)),
							h("div", {}, ideaPanel(now), votersPanel(now), blockedPanel(overview)),
						)
				: state.error
					? null
					: h("div", { class: "empty" }, "LOADING…"),
	]
	root.replaceChildren(...parts.filter(Boolean))
	window.scrollTo(0, scroll)
}

/** what the tab in the hash needs, for an app whose overview is in */
async function loadTab() {
	if (state.tab === "bugs") {
		await loadBugs()
		await loadBug()
	} else await loadIdea()
}

async function start() {
	readHash()
	await act(async () => {
		await loadAll()
		await loadTab()
	})
}

function jumpToIdea() {
	state.jump = false
	const target = document.getElementById(state.tab === "bugs" ? "bug" : "idea")
	if (target) target.scrollIntoView({ behavior: "smooth" })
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

/** the same for a report */
function openBug(id) {
	state.jump = oneColumn()
	const hash = `#${state.app}/bugs/${id}`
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
		await loadTab()
	}).then(() => {
		if (state.jump) jumpToIdea()
	})
})

start()
