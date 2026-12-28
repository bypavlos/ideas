// the calls the apps make, /v1/:app/.... the contract is in ../README.md, for this and the kits

import { rulesOf } from "./apps"
import { refuseBlocked } from "./blocked"
import {
	type Bindings,
	bodyObject,
	DAY,
	ideaIdPattern,
	json,
	length,
	newIdeaId,
	noContent,
	notFound,
	refuse,
	startOfUtcDay,
	utcDay,
	wrongMethod,
} from "./http"
import {
	appBug,
	type BugRow,
	type BugStatus,
	bugText,
	CLOSED_BUG_SQL,
	deviceData,
	imageType,
	isClosedBug,
	logsOf,
	poolPattern,
	REPORTS_PER_DAY,
	SCREENSHOT_MAX_BYTES,
	SCREENSHOT_WINDOW_MS,
	SCREENSHOTS_MAX,
	titleOf,
} from "./bugs"
import { appIdea, boardOrder, type IdeaRow, isApproved, isOpen } from "./ideas"

// a voter's limits, per app
export const MAX_WAITING = 3
export const POSTS_PER_DAY = 5
export const VOTES_PER_DAY = 100
// done and declined ideas leave the board after this
const SHOWN_CLOSED_MS = 365 * DAY

const voterPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DEVICES = new Set(["iphone", "ipad", "mac", "android", "tablet"])

/** who's calling: the install's voter id, and what the headers and cloudflare say about it */
type Caller = {
	voter: string
	device: string | null
	version: string | null
	country: string | null
	/** the device pool's tag, for bug reports. only read there, and stored only with one */
	pool: string | null
}

function callerOf(request: Request, app: string): Caller | Response {
	const voter = request.headers.get("X-Ideas-Voter")
	if (!voter || !voterPattern.test(voter)) {
		return refuse(400, "bad_voter", "X-Ideas-Voter must be a lowercase uuid v4")
	}
	// the other two are only stored, so a bad one is dropped rather than refused
	const device = request.headers.get("X-Ideas-Device")
	const version = request.headers.get("X-Ideas-Version")?.trim()
	const country = rulesOf(app).country && (request as { cf?: { country?: unknown } }).cf?.country
	const pool = request.headers.get("X-Ideas-Pool")
	return {
		voter,
		device: device && DEVICES.has(device) ? device : null,
		version: version && /^[\x20-\x7e]{1,16}$/.test(version) ? version : null,
		country: typeof country === "string" && /^[A-Z0-9]{2}$/.test(country) ? country : null,
		pool: pool && poolPattern.test(pool) ? pool : null,
	}
}

/** a voter's row, made or refreshed. only on the writes that make a voter: post, vote, report */
function upsertVoter(db: D1Database, app: string, caller: Caller) {
	return db
		.prepare(
			`insert into voters (app, voter, device, version, country) values (?1, ?2, ?3, ?4, ?5)
			on conflict (app, voter) do update set device = coalesce(excluded.device, device),
				version = coalesce(excluded.version, version), country = coalesce(excluded.country, country)`,
		)
		.bind(app, caller.voter, caller.device, caller.version, caller.country)
}

export async function api(request: Request, env: Bindings, app: string, rest: string[]) {
	const [first, id, action, ...extra] = rest
	if (extra.length > 0) return notFound()
	let handler: ((caller: Caller) => Promise<Response>) | undefined
	let methods: string[] = []
	if (first === "ideas" && id === undefined) {
		methods = ["GET", "POST"]
		handler = (caller) =>
			request.method === "GET" ? board(env, app, caller) : post(request, env, app, caller)
	} else if (first === "ideas" && id !== undefined && action === "vote") {
		methods = ["PUT", "DELETE"]
		handler = (caller) => vote(env, app, id, caller, request.method === "PUT")
	} else if (first === "ideas" && id !== undefined && action === "report") {
		methods = ["POST"]
		handler = (caller) => report(request, env, app, id, caller)
	} else if (first === "bugs" && id === undefined) {
		methods = ["GET", "POST"]
		handler = (caller) =>
			request.method === "GET" ? bugs(env, app, caller) : postBug(request, env, app, caller)
	} else if (first === "bugs" && id !== undefined && action === "screenshots") {
		methods = ["POST"]
		handler = (caller) => screenshot(request, env, app, id, caller)
	} else if (first === "seen" && id === undefined) {
		methods = ["POST"]
		handler = (caller) => seen(env, app, caller)
	}
	if (!handler) return notFound()
	if (!methods.includes(request.method)) return wrongMethod()
	const caller = callerOf(request, app)
	if (caller instanceof Response) return caller
	return handler(caller)
}

type BoardRow = IdeaRow & { votes: number; voted_at: number | null }

/** GET /v1/:app/ideas: the board, and this voter's own ideas still waiting. records nothing */
async function board(env: Bindings, app: string, caller: Caller) {
	const now = Date.now()
	const { results } = await env.DB.prepare(
		`select i.*, (select count(*) from votes v where v.idea = i.id) as votes,
			(select created_at from votes v where v.idea = i.id and v.voter = ?2) as voted_at
		from ideas i
		where i.app = ?1 and (
			i.status in ('idea', 'planned', 'working')
			or (i.status in ('done', 'declined') and i.status_at >= ?3)
			or (i.status = 'waiting' and i.author = ?2)
		)`,
	)
		.bind(app, caller.voter, now - SHOWN_CLOSED_MS)
		.all<BoardRow>()
	const ideas = results.map((row) => appIdea(row, row.votes, row.voted_at, caller.voter))
	return json({ ideas: ideas.sort(boardOrder) })
}

/** an idea's title and body from a request, trimmed, or why not */
export function ideaText(body: Record<string, unknown>): { title: string; body: string } | string {
	if (typeof body.title !== "string") return "title must be a string"
	if (body.body !== undefined && body.body !== null && typeof body.body !== "string") {
		return "body must be a string"
	}
	const title = body.title.trim()
	const text = typeof body.body === "string" ? body.body.trim() : ""
	if (length(title) < 3 || length(title) > 80) return "title must be 3 to 80 characters"
	if (length(text) > 600) return "body must be at most 600 characters"
	return { title, body: text }
}

/** POST /v1/:app/ideas: a new idea, waiting for the admin, with the poster's vote on it */
async function post(request: Request, env: Bindings, app: string, caller: Caller) {
	const body = await bodyObject(request)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	const text = ideaText(body)
	if (typeof text === "string") return refuse(400, "bad_idea", text)
	const blocked = await refuseBlocked(env.DB, app, caller.voter)
	if (blocked) return blocked

	const now = Date.now()
	const mine = await env.DB.prepare(
		`select coalesce(sum(status = 'waiting'), 0) as waiting, coalesce(sum(created_at >= ?3), 0) as today
		from ideas where app = ?1 and author = ?2`,
	)
		.bind(app, caller.voter, startOfUtcDay(now))
		.first<{ waiting: number; today: number }>()
	if ((mine?.waiting ?? 0) >= MAX_WAITING) {
		return refuse(429, "too_many_waiting", `at most ${MAX_WAITING} ideas can wait at once`)
	}
	if ((mine?.today ?? 0) >= POSTS_PER_DAY) {
		return refuse(429, "too_many_posts", `at most ${POSTS_PER_DAY} ideas a day`)
	}

	const row: IdeaRow = {
		id: newIdeaId(),
		app,
		title: text.title,
		body: text.body,
		status: "waiting",
		note: null,
		shipped_in: null,
		author: caller.voter,
		created_at: now,
		approved_at: null,
		status_at: now,
		history: "[]",
		merged_into: null,
		issue: null,
	}
	await env.DB.batch([
		env.DB.prepare(
			`insert into ideas (id, app, title, body, status, author, created_at, status_at, history)
			values (?1, ?2, ?3, ?4, 'waiting', ?5, ?6, ?6, '[]')`,
		).bind(row.id, app, row.title, row.body, caller.voter, now),
		env.DB.prepare("insert into votes (idea, voter, app, created_at) values (?1, ?2, ?3, ?4)").bind(
			row.id,
			caller.voter,
			app,
			now,
		),
		upsertVoter(env.DB, app, caller),
	])
	return json({ idea: appIdea(row, 1, now, caller.voter) }, 201)
}

/** an idea this voter can see: approved, or their own waiting one */
async function visibleIdea(env: Bindings, app: string, id: string, voter: string) {
	if (!ideaIdPattern.test(id)) return null
	const row = await env.DB.prepare("select * from ideas where id = ?1 and app = ?2")
		.bind(id, app)
		.first<IdeaRow>()
	if (!row) return null
	if (isApproved(row.status) || (row.status === "waiting" && row.author === voter)) return row
	return null
}

/** PUT and DELETE /v1/:app/ideas/:id/vote, both idempotent. only a new vote is refused for a
 * blocked sender: one they already gave stays, and they can take it back */
async function vote(env: Bindings, app: string, id: string, caller: Caller, on: boolean) {
	const idea = await visibleIdea(env, app, id, caller.voter)
	if (!idea) return notFound()
	if (!isOpen(idea.status) && idea.status !== "waiting") {
		return refuse(409, "closed", `votes are closed on an idea that's ${idea.status}`)
	}
	const db = env.DB
	const now = Date.now()
	const today = utcDay(now)
	const existing = await db
		.prepare("select created_at from votes where idea = ?1 and voter = ?2")
		.bind(id, caller.voter)
		.first<{ created_at: number }>()

	const count = () =>
		db.prepare("select count(*) as n from votes where idea = ?1").bind(id).first<{ n: number }>()

	if (!on) {
		// taking a vote back records nothing about the voter
		if (existing) {
			await db.prepare("delete from votes where idea = ?1 and voter = ?2").bind(id, caller.voter).run()
		}
		return json({ votes: (await count())?.n ?? 0, voted: false })
	}

	if (existing) {
		await upsertVoter(db, app, caller).run()
		return json({ votes: (await count())?.n ?? 0, voted: true, votedAt: existing.created_at })
	}
	const blocked = await refuseBlocked(db, app, caller.voter)
	if (blocked) return blocked
	const limit = await db
		.prepare("select vote_day, vote_count from voters where app = ?1 and voter = ?2")
		.bind(app, caller.voter)
		.first<{ vote_day: string | null; vote_count: number }>()
	if (limit?.vote_day === today && limit.vote_count >= VOTES_PER_DAY) {
		return refuse(429, "too_many_votes", `at most ${VOTES_PER_DAY} votes a day`)
	}
	await db.batch([
		db
			.prepare(
				"insert or ignore into votes (idea, voter, app, created_at) values (?1, ?2, ?3, ?4)",
			)
			.bind(id, caller.voter, app, now),
		db
			.prepare(
				`insert into voters (app, voter, device, version, country, vote_day, vote_count)
				values (?1, ?2, ?3, ?4, ?5, ?6, 1)
				on conflict (app, voter) do update set device = coalesce(excluded.device, device),
					version = coalesce(excluded.version, version), country = coalesce(excluded.country, country),
					vote_count = case when vote_day = excluded.vote_day then vote_count + 1 else 1 end,
					vote_day = excluded.vote_day`,
			)
			.bind(app, caller.voter, caller.device, caller.version, caller.country, today),
	])
	return json({ votes: (await count())?.n ?? 0, voted: true, votedAt: now })
}

/** POST /v1/:app/ideas/:id/report: one per voter per idea, a second one changes nothing */
async function report(request: Request, env: Bindings, app: string, id: string, caller: Caller) {
	const body = await bodyObject(request, true)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	const reason = body.reason
	if (reason !== undefined && reason !== null && typeof reason !== "string") {
		return refuse(400, "bad_reason", "reason must be a string")
	}
	const text = typeof reason === "string" ? reason.trim() : ""
	if (length(text) > 200) return refuse(400, "bad_reason", "reason must be at most 200 characters")
	const idea = await visibleIdea(env, app, id, caller.voter)
	if (!idea) return notFound()
	const blocked = await refuseBlocked(env.DB, app, caller.voter)
	if (blocked) return blocked
	await env.DB.batch([
		env.DB.prepare(
			"insert or ignore into reports (idea, voter, reason, created_at) values (?1, ?2, ?3, ?4)",
		).bind(id, caller.voter, text || null, Date.now()),
		upsertVoter(env.DB, app, caller),
	])
	return noContent()
}

/** POST /v1/:app/seen: today's check-in, kept only for a voter with a vote or a post here, and not
 * at all for an app that keeps none */
async function seen(env: Bindings, app: string, caller: Caller) {
	if (!rulesOf(app).checkIns) return noContent()
	await env.DB.prepare(
		`insert into seen (app, voter, day, version, device, country)
		select ?1, ?2, ?3, ?4, ?5, ?6
		where exists (select 1 from votes where app = ?1 and voter = ?2)
			or exists (select 1 from ideas where app = ?1 and author = ?2)
		on conflict (app, voter, day) do update set version = excluded.version,
			device = excluded.device, country = excluded.country`,
	)
		.bind(app, caller.voter, utcDay(Date.now()), caller.version, caller.device, caller.country)
		.run()
	return noContent()
}

type BugListRow = BugRow & { screenshots: number }

/** GET /v1/:app/bugs: the reports this install and its device pool sent, newest first */
async function bugs(env: Bindings, app: string, caller: Caller) {
	const db = env.DB
	const [, list] = await db.batch<BugListRow>([
		// only for an install that sent a report: the pool it's in now, so the pool sees its reports
		db
			.prepare("update reporters set pool = ?3 where app = ?1 and voter = ?2 and pool is not ?3")
			.bind(app, caller.voter, caller.pool),
		db
			.prepare(
				`select b.*, (select count(*) from bug_files f where f.bug = b.id) as screenshots from bugs b
				where b.app = ?1 and (b.reporter = ?2 or (?3 is not null and (b.pool = ?3
					or b.reporter in (select voter from reporters where app = ?1 and pool = ?3))))
				order by b.created_at desc, b.rowid desc limit 100`,
			)
			.bind(app, caller.voter, caller.pool),
	])
	return json({ bugs: list!.results.map((row) => appBug(row, row.screenshots, caller.voter)) })
}

/** POST /v1/:app/bugs: a new report. screenshots follow, one call each */
async function postBug(request: Request, env: Bindings, app: string, caller: Caller) {
	const body = await bodyObject(request)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	const text = bugText(body)
	if (typeof text === "string") return refuse(400, "bad_bug", text)
	const logs = logsOf(body.logs)
	if (logs instanceof Error) return refuse(400, "bad_bug", logs.message)
	const device = deviceData(body.device)

	const now = Date.now()
	const today = await env.DB.prepare(
		"select count(*) as n from bugs where app = ?1 and reporter = ?2 and created_at >= ?3",
	)
		.bind(app, caller.voter, startOfUtcDay(now))
		.first<{ n: number }>()
	if ((today?.n ?? 0) >= REPORTS_PER_DAY) {
		return refuse(429, "too_many_reports", `at most ${REPORTS_PER_DAY} reports a day`)
	}

	const history = JSON.stringify([{ status: "new", at: now }])
	const row: BugRow = {
		id: newIdeaId(),
		app,
		title: titleOf(text.body),
		body: text.body,
		steps: text.steps,
		email: text.email,
		status: "new",
		note: null,
		shipped_in: null,
		reporter: caller.voter,
		pool: caller.pool,
		device: JSON.stringify(device),
		logs,
		version: caller.version,
		country: caller.country,
		created_at: now,
		status_at: now,
		history,
		issue: null,
		email_token: null,
	}
	await env.DB.batch([
		env.DB.prepare(
			`insert into bugs (id, app, title, body, steps, email, status, reporter, pool, device, logs,
				version, country, created_at, status_at, history)
			values (?1, ?2, ?3, ?4, ?5, ?6, 'new', ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14)`,
		).bind(
			row.id,
			app,
			row.title,
			row.body,
			row.steps,
			row.email,
			caller.voter,
			caller.pool,
			row.device,
			logs,
			caller.version,
			caller.country,
			now,
			history,
		),
		env.DB.prepare(
			`insert into reporters (app, voter, pool) values (?1, ?2, ?3)
			on conflict (app, voter) do update set pool = excluded.pool`,
		).bind(app, caller.voter, caller.pool),
	])
	return json({ bug: appBug(row, 0, caller.voter) }, 201)
}

/** POST /v1/:app/bugs/:id/screenshots: a png or jpeg as the body, from the install that sent the
 * report, within an hour of it and while it's open: closing it deletes them */
async function screenshot(request: Request, env: Bindings, app: string, id: string, caller: Caller) {
	if (!ideaIdPattern.test(id)) return notFound()
	const bug = await env.DB.prepare(
		"select reporter, status, created_at from bugs where id = ?1 and app = ?2",
	)
		.bind(id, app)
		.first<{ reporter: string; status: BugStatus; created_at: number }>()
	if (!bug || bug.reporter !== caller.voter) return notFound()
	const closed = () => refuse(409, "closed", "the report is closed, it takes no more screenshots")
	if (isClosedBug(bug.status)) return closed()
	const now = Date.now()
	if (now - bug.created_at > SCREENSHOT_WINDOW_MS) {
		return refuse(409, "too_late", "screenshots go up within an hour of the report")
	}
	const declared = Number(request.headers.get("Content-Length") ?? "0")
	if (declared > SCREENSHOT_MAX_BYTES) return refuse(413, "too_big", "at most 1.5 MB a screenshot")
	const bytes = new Uint8Array(await request.arrayBuffer())
	if (bytes.length > SCREENSHOT_MAX_BYTES) return refuse(413, "too_big", "at most 1.5 MB a screenshot")
	const type = imageType(bytes)
	if (!type) return refuse(415, "bad_image", "a screenshot must be a png or a jpeg")

	// the status is checked again as it's stored: the report can close while the bytes come in
	const { meta } = await env.DB.prepare(
		`insert or ignore into bug_files (bug, n, type, size, data, created_at)
		select ?1, (select coalesce(max(n), 0) + 1 from bug_files where bug = ?1), ?2, ?3, ?4, ?5
		where (select count(*) from bug_files where bug = ?1) < ?6
			and exists (select 1 from bugs where id = ?1 and status not in (${CLOSED_BUG_SQL}))`,
	)
		.bind(id, type, bytes.length, bytes.buffer, now, SCREENSHOTS_MAX)
		.run()
	const count = await env.DB.prepare("select count(*) as n from bug_files where bug = ?1")
		.bind(id)
		.first<{ n: number }>()
	if (meta.changes === 0) {
		const after = await env.DB.prepare("select status from bugs where id = ?1").bind(id).first<{ status: BugStatus }>()
		if (!after) return notFound()
		if (isClosedBug(after.status)) return closed()
		return (count?.n ?? 0) >= SCREENSHOTS_MAX
			? refuse(409, "too_many_screenshots", `at most ${SCREENSHOTS_MAX} screenshots a report`)
			: refuse(409, "busy", "one screenshot at a time")
	}
	return json({ screenshots: count?.n ?? 1 }, 201)
}
