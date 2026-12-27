// /admin: the page (a shell, its script and styles are in ../public/admin) and the json it reads,
// all behind cloudflare access (./access.ts)

import { checkAccess, fromAdminPage } from "./access"
import { ideaText } from "./api"
import { rulesOf } from "./apps"
import { block, blockedIn, senderKey, senderKeyPattern, unblock } from "./blocked"
import {
	adminBugOrder,
	adminBugSummary,
	type AdminBug,
	BUG_STATUSES,
	type BugHistoryEntry,
	type BugRow,
	isBugStatus,
	isClosedBug,
	TITLE_MAX,
} from "./bugs"
import {
	followStatus,
	type GithubResult,
	isAccepted,
	issueFromUrl,
	type Item,
	openIssue,
	repoOf,
	syncIssues,
} from "./github"
import {
	appsOf,
	type Bindings,
	bodyObject,
	ideaIdPattern,
	json,
	length,
	newIdeaId,
	notFound,
	refuse,
	wrongMethod,
} from "./http"
import {
	adminIdea,
	APPROVED,
	blockedKey,
	type HistoryEntry,
	type IdeaRow,
	ideaStats,
	isApproved,
	similar,
	strip,
	voterCode,
} from "./ideas"
import { sendUpdate } from "./mail"
import { adminPage } from "./pages"

export async function admin(request: Request, env: Bindings, path: string[]) {
	const refused = await checkAccess(request, env)
	if (refused) return refused
	if (!fromAdminPage(request)) return refuse(403, "other_site", "make changes from the admin page")

	if (path.length === 0) {
		if (request.method !== "GET") return wrongMethod()
		return adminPage(appsOf(env), env.ADMIN_OPEN === "1")
	}
	if (path[0] !== "api") {
		// the page's script and styles, from the static assets
		return env.ASSETS ? env.ASSETS.fetch(request) : notFound()
	}

	const method = request.method
	// every app at once: an issue for each accepted idea and report that has none
	if (path[1] === "github" && path[2] === "sync" && path.length === 3) {
		return method === "POST" ? json(await syncIssues(env)) : wrongMethod()
	}
	const [, app, first, id, action, ...extra] = path
	if (!app || !appsOf(env).includes(app)) return notFound()
	if (first === "bugs") return bugRoutes(request, env, app, id, action, extra)
	if (extra.length > 0) return notFound()
	if (first === undefined) return method === "GET" ? overview(env, app) : wrongMethod()
	if (first === "blocked" && id !== undefined && action === undefined) {
		return method === "DELETE" ? unblockSender(env, app, id) : wrongMethod()
	}
	if (first !== "ideas") return notFound()
	if (id === undefined) return method === "POST" ? create(request, env, app) : wrongMethod()
	if (!ideaIdPattern.test(id)) return notFound()
	if (action === undefined) {
		if (method === "GET") return detail(env, app, id)
		if (method === "POST") return update(request, env, app, id)
		return wrongMethod()
	}
	if (method !== "POST") return wrongMethod()
	if (action === "approve") return approve(env, app, id)
	if (action === "reject") return reject(env, app, id)
	if (action === "merge") return merge(request, env, app, id)
	if (action === "issue") return ideaIssue(request, env, app, id)
	if (action === "block") return blockSender(request, env, app, id)
	return notFound()
}

/** an idea with its votes, as an issue is made from */
async function ideaItem(env: Bindings, row: IdeaRow): Promise<Item> {
	const votes = await env.DB.prepare("select count(*) as n from votes where idea = ?1")
		.bind(row.id)
		.first<{ n: number }>()
	return { kind: "idea", row, votes: votes?.n ?? 0 }
}

/** the answer to a change, with what went wrong with github when something did */
function withGithub(data: Record<string, unknown>, result: GithubResult, status = 200) {
	return json(result.error ? { ...data, github: { error: result.error } } : data, status)
}

/** an idea of the app that's still around: waiting or approved, not rejected or merged */
async function findIdea(env: Bindings, app: string, id: string) {
	const row = await env.DB.prepare("select * from ideas where id = ?1 and app = ?2")
		.bind(id, app)
		.first<IdeaRow>()
	return row && (row.status === "waiting" || isApproved(row.status)) ? row : null
}

async function adminView(env: Bindings, app: string, id: string) {
	const row = await findIdea(env, app, id)
	if (!row) return null
	const stats = await ideaStats(env.DB, app, Date.now(), id)
	return adminIdea(row, stats.get(id), await blockedIn(env.DB, app))
}

/** what a voter's row says about their install */
type Install = { device: string | null; country: string | null; version: string | null }
type WaitingRow = IdeaRow & Install

/** GET /admin/api/:app: the ideas with their numbers, and the ones waiting for a check */
async function overview(env: Bindings, app: string) {
	const now = Date.now()
	const [ideas, waiting] = await env.DB.batch<IdeaRow & Partial<WaitingRow>>([
		env.DB.prepare(
			`select * from ideas where app = ?1 and status in (${APPROVED.map((s) => `'${s}'`).join(", ")})
			order by created_at`,
		).bind(app),
		env.DB.prepare(
			`select i.*, v.device, v.country, v.version from ideas i
			left join voters v on v.app = i.app and v.voter = i.author
			where i.app = ?1 and i.status = 'waiting' order by i.created_at`,
		).bind(app),
	])
	const stats = await ideaStats(env.DB, app, now)
	const blocked = await blockedIn(env.DB, app)
	const { results: senders } = await env.DB.prepare(
		`select b.voter, b.created_at, v.device, v.country, v.version from blocked b
		left join voters v on v.app = b.app and v.voter = b.voter
		where b.app = ?1 order by b.created_at desc`,
	)
		.bind(app)
		.all<Install & { voter: string; created_at: number }>()
	const approved = ideas!.results.map((row) => adminIdea(row, stats.get(row.id), blocked))
	const bugs = await env.DB.prepare(
		`select count(*) as total, coalesce(sum(status = 'new'), 0) as new,
			coalesce(sum(status in ('new', 'planned', 'working')), 0) as open
		from bugs where app = ?1`,
	)
		.bind(app)
		.first<{ total: number; new: number; open: number }>()
	return json({
		app,
		now,
		repo: repoOf(env, app),
		bugs: bugs ?? { total: 0, new: 0, open: 0 },
		ideas: approved,
		waiting: waiting!.results.map((row) => ({
			id: row.id,
			title: row.title,
			body: row.body,
			author: voterCode(row.author),
			blockedAuthor: blockedKey(row.author, blocked),
			device: row.device ?? null,
			country: row.country ?? null,
			version: row.version ?? null,
			createdAt: row.created_at,
			similar: similar(row.title, approved).map(({ id, title, status, votes }) => ({
				id,
				title,
				status,
				votes,
			})),
		})),
		blocked: senders.map((sender) => ({
			sender: blocked.get(sender.voter),
			code: voterCode(sender.voter),
			device: sender.device,
			country: sender.country,
			version: sender.version,
			blockedAt: sender.created_at,
		})),
	})
}

type VoterRow = Install & { voter: string; created_at: number }

// an idea's reports the admin page lists. all of them count
const REPORTS_SHOWN = 50

/** GET /admin/api/:app/ideas/:id: an idea, its voters and its reports, each newest first */
async function detail(env: Bindings, app: string, id: string) {
	const row = await findIdea(env, app, id)
	if (!row) return notFound()
	const now = Date.now()
	const stats = await ideaStats(env.DB, app, now, id)
	const blocked = await blockedIn(env.DB, app)
	const [voters, seen, reports] = await env.DB.batch<Record<string, unknown>>([
		env.DB.prepare(
			`select v.voter, v.created_at, r.device, r.country, r.version from votes v
			left join voters r on r.app = v.app and r.voter = v.voter
			where v.idea = ?1 order by v.created_at desc`,
		).bind(id),
		env.DB.prepare(
			`select voter, day from seen
			where app = ?1 and voter in (select voter from votes where idea = ?2) order by day`,
		).bind(app, id),
		env.DB.prepare(
			`select p.voter, p.reason, p.created_at, v.device, v.country, v.version from reports p
			left join voters v on v.app = ?1 and v.voter = p.voter
			where p.idea = ?2 order by p.created_at desc limit ${REPORTS_SHOWN}`,
		).bind(app, id),
	])
	const days = new Map<string, string[]>()
	for (const { voter, day } of seen!.results as { voter: string; day: string }[]) {
		days.set(voter, [...(days.get(voter) ?? []), day])
	}
	return json({
		idea: adminIdea(row, stats.get(id), blocked),
		voters: (voters!.results as VoterRow[]).map((voter) => {
			const seenDays = days.get(voter.voter) ?? []
			return {
				code: voterCode(voter.voter),
				device: voter.device,
				country: voter.country,
				version: voter.version,
				votedAt: voter.created_at,
				// null: never checked in, so stats are off (or the app has no switch)
				lastSeen: seenDays.at(-1) ?? null,
				days: strip(seenDays, now),
				posted: voter.voter === row.author,
			}
		}),
		reports: await Promise.all(
			(reports!.results as (VoterRow & { reason: string | null })[]).map(async (report) => ({
				sender: await senderKey(app, report.voter),
				code: voterCode(report.voter),
				device: report.device,
				country: report.country,
				version: report.version,
				reason: report.reason,
				reportedAt: report.created_at,
				blocked: blocked.has(report.voter),
			})),
		),
	})
}

/** a nullable text field: missing leaves it, null or blank clears it */
function optionalText(value: unknown, max: number, name: string): string | null | undefined | Error {
	if (value === undefined) return undefined
	if (value === null) return null
	if (typeof value !== "string") return new Error(`${name} must be a string`)
	const text = value.trim()
	if (length(text) > max) return new Error(`${name} must be at most ${max} characters`)
	return text === "" ? null : text
}

/** POST /admin/api/:app/ideas: an idea the admin adds, approved from the start, with no author */
async function create(request: Request, env: Bindings, app: string) {
	const body = await bodyObject(request)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	const text = ideaText(body)
	if (typeof text === "string") return refuse(400, "bad_idea", text)
	const status = body.status ?? "idea"
	if (typeof status !== "string" || !isApproved(status)) {
		return refuse(400, "bad_status", `status must be one of ${APPROVED.join(", ")}`)
	}
	const note = optionalText(body.note, 600, "note")
	if (note instanceof Error) return refuse(400, "bad_note", note.message)

	const id = newIdeaId()
	const now = Date.now()
	const history: HistoryEntry[] = [{ status, at: now }]
	await env.DB.prepare(
		`insert into ideas (id, app, title, body, status, note, author, created_at, approved_at, status_at, history)
		values (?1, ?2, ?3, ?4, ?5, ?6, null, ?7, ?7, ?7, ?8)`,
	)
		.bind(id, app, text.title, text.body, status, note ?? null, now, JSON.stringify(history))
		.run()
	let github: GithubResult = {}
	if (isAccepted(status)) {
		const row = await findIdea(env, app, id)
		if (row) github = await openIssue(env, await ideaItem(env, row))
	}
	return withGithub({ idea: await adminView(env, app, id) }, github, 201)
}

/** POST /admin/api/:app/ideas/:id: change any of status, note, shippedIn, title, body */
async function update(request: Request, env: Bindings, app: string, id: string) {
	const body = await bodyObject(request)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	const row = await findIdea(env, app, id)
	if (!row) return notFound()

	const sets: string[] = []
	const values: unknown[] = []
	const set = (column: string, value: unknown) => {
		values.push(value)
		sets.push(`${column} = ?${values.length}`)
	}
	if (body.title !== undefined || body.body !== undefined) {
		const text = ideaText({ title: body.title ?? row.title, body: body.body ?? row.body })
		if (typeof text === "string") return refuse(400, "bad_idea", text)
		set("title", text.title)
		set("body", text.body)
	}
	const note = optionalText(body.note, 600, "note")
	if (note instanceof Error) return refuse(400, "bad_note", note.message)
	if (note !== undefined) set("note", note)
	const shippedIn = optionalText(body.shippedIn, 16, "shippedIn")
	if (shippedIn instanceof Error) return refuse(400, "bad_shipped_in", shippedIn.message)
	if (shippedIn !== undefined) set("shipped_in", shippedIn)
	if (body.status !== undefined) {
		const status = body.status
		if (typeof status !== "string" || !isApproved(status)) {
			return refuse(400, "bad_status", `status must be one of ${APPROVED.join(", ")}`)
		}
		if (row.status === "waiting") {
			return refuse(409, "waiting", "approve, merge or reject a waiting idea first")
		}
		if (status !== row.status) {
			const now = Date.now()
			const history = JSON.parse(row.history) as HistoryEntry[]
			history.push({ status, at: now })
			set("status", status)
			set("status_at", now)
			set("history", JSON.stringify(history))
		}
	}
	if (sets.length > 0) {
		values.push(id)
		await env.DB.prepare(`update ideas set ${sets.join(", ")} where id = ?${values.length}`)
			.bind(...values)
			.run()
	}
	let github: GithubResult = {}
	const changed = await findIdea(env, app, id)
	if (changed && changed.status !== row.status) {
		github = await followStatus(env, await ideaItem(env, changed), row.status)
	}
	return withGithub({ idea: await adminView(env, app, id) }, github)
}

/** POST .../issue: {} opens an issue now (an item with one keeps it), { url } links an existing
 * one, { url: null } forgets the link. for ideas and reports alike */
async function linkIssue(
	request: Request,
	env: Bindings,
	item: Item,
): Promise<GithubResult | Response> {
	const body = await bodyObject(request, true)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	if (body.url === undefined) return openIssue(env, item)
	let issue: string | null = null
	if (body.url !== null) {
		issue = typeof body.url === "string" ? issueFromUrl(body.url) : null
		if (!issue) {
			return refuse(400, "bad_url", "url must be a github issue's, https://github.com/owner/repo/issues/123")
		}
	}
	await env.DB.prepare(`update ${item.kind === "idea" ? "ideas" : "bugs"} set issue = ?1 where id = ?2`)
		.bind(issue, item.row.id)
		.run()
	return issue ? { issue } : {}
}

async function ideaIssue(request: Request, env: Bindings, app: string, id: string) {
	const row = await findIdea(env, app, id)
	if (!row) return notFound()
	const result = await linkIssue(request, env, await ideaItem(env, row))
	if (result instanceof Response) return result
	return withGithub({ idea: await adminView(env, app, id) }, result)
}

/** POST .../approve: a waiting idea goes on the board as an idea */
async function approve(env: Bindings, app: string, id: string) {
	const row = await findIdea(env, app, id)
	if (!row) return notFound()
	if (row.status !== "waiting") return refuse(409, "not_waiting", "only a waiting idea can be approved")
	const now = Date.now()
	const history: HistoryEntry[] = [{ status: "idea", at: now }]
	await env.DB.prepare(
		`update ideas set status = 'idea', approved_at = ?2, status_at = ?2, history = ?3 where id = ?1`,
	)
		.bind(id, now, JSON.stringify(history))
		.run()
	return json({ idea: await adminView(env, app, id) })
}

/** POST .../reject: a waiting idea is turned down. it stays, unseen, so it still counts for the
 * poster's limits, and its votes go */
async function reject(env: Bindings, app: string, id: string) {
	const row = await findIdea(env, app, id)
	if (!row) return notFound()
	if (row.status !== "waiting") return refuse(409, "not_waiting", "only a waiting idea can be rejected")
	await env.DB.batch([
		env.DB.prepare("update ideas set status = 'rejected', status_at = ?2 where id = ?1").bind(
			id,
			Date.now(),
		),
		env.DB.prepare("delete from votes where idea = ?1").bind(id),
	])
	return json({ ok: true })
}

/** POST .../block: whoever posted the idea, or with { report: <sender> } whoever sent that report of
 * it. a rejected or merged idea still says who posted it */
async function blockSender(request: Request, env: Bindings, app: string, id: string) {
	const body = await bodyObject(request, true)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	const { report } = body
	if (report !== undefined && (typeof report !== "string" || !senderKeyPattern.test(report))) {
		return refuse(400, "bad_report", "report must be the sender of one of the idea's reports")
	}
	const idea = await env.DB.prepare("select author from ideas where id = ?1 and app = ?2")
		.bind(id, app)
		.first<{ author: string | null }>()
	if (!idea) return notFound()
	let voter = idea.author
	if (report !== undefined) {
		const { results } = await env.DB.prepare("select voter from reports where idea = ?1")
			.bind(id)
			.all<{ voter: string }>()
		const keys = await Promise.all(results.map((sent) => senderKey(app, sent.voter)))
		const found = results[keys.indexOf(report)]
		if (!found) return notFound()
		voter = found.voter
	}
	if (!voter) return refuse(409, "no_sender", "this idea was added here, nobody sent it")
	await block(env.DB, app, voter)
	return json({ sender: await senderKey(app, voter), code: voterCode(voter) })
}

/** DELETE /admin/api/:app/blocked/:sender: what they send gets through again */
async function unblockSender(env: Bindings, app: string, sender: string) {
	const found = [...(await blockedIn(env.DB, app))].find(([, key]) => key === sender)
	if (!found) return notFound()
	await unblock(env.DB, app, found[0])
	return json({ ok: true })
}

/** POST .../merge { into }: the idea's votes move to `into`, keeping each voter's earliest, and
 * the idea is gone from everywhere */
async function merge(request: Request, env: Bindings, app: string, id: string) {
	const body = await bodyObject(request)
	const into = body?.into
	if (typeof into !== "string" || !ideaIdPattern.test(into) || into === id) {
		return refuse(400, "bad_into", "into must be another idea's id")
	}
	const row = await findIdea(env, app, id)
	if (!row) return notFound()
	const target = await findIdea(env, app, into)
	if (!target) return notFound()
	if (!isApproved(target.status)) {
		return refuse(409, "not_approved", "merge into an approved idea")
	}
	const db = env.DB
	await db.batch([
		db
			.prepare(
				`update votes set created_at = min(created_at,
					(select m.created_at from votes m where m.idea = ?1 and m.voter = votes.voter))
				where idea = ?2 and voter in (select voter from votes where idea = ?1)`,
			)
			.bind(id, into),
		db
			.prepare(
				`insert or ignore into votes (idea, voter, app, created_at)
				select ?2, voter, app, created_at from votes where idea = ?1`,
			)
			.bind(id, into),
		db.prepare("delete from votes where idea = ?1").bind(id),
		db
			.prepare("update ideas set status = 'merged', merged_into = ?2, status_at = ?3 where id = ?1")
			.bind(id, into, Date.now()),
	])
	return json({ idea: await adminView(env, app, into) })
}

// ---------- bug reports ----------

function bugRoutes(
	request: Request,
	env: Bindings,
	app: string,
	id: string | undefined,
	action: string | undefined,
	extra: string[],
) {
	const method = request.method
	if (id === undefined) return method === "GET" ? bugList(env, app) : wrongMethod()
	if (!ideaIdPattern.test(id)) return notFound()
	if (action === "screenshots" && extra.length === 1) {
		return method === "GET" ? bugScreenshot(env, app, id, extra[0]!) : wrongMethod()
	}
	if (extra.length > 0) return notFound()
	if (action === undefined) {
		if (method === "GET") return bugDetail(env, app, id)
		if (method === "POST") return bugUpdate(request, env, app, id)
		if (method === "DELETE") return bugDelete(env, app, id)
		return wrongMethod()
	}
	if (action === "issue") return method === "POST" ? bugIssue(request, env, app, id) : wrongMethod()
	return notFound()
}

async function findBug(env: Bindings, app: string, id: string) {
	return env.DB.prepare("select * from bugs where id = ?1 and app = ?2").bind(id, app).first<BugRow>()
}

async function screenshotsOf(env: Bindings, id: string) {
	const { results } = await env.DB.prepare(
		"select n, type, size from bug_files where bug = ?1 order by n",
	)
		.bind(id)
		.all<{ n: number; type: string; size: number }>()
	return results
}

async function bugView(env: Bindings, row: BugRow): Promise<AdminBug> {
	const files = await screenshotsOf(env, row.id)
	const { results: related } = await env.DB.prepare(
		`select id, title, status, created_at from bugs
		where app = ?1 and id != ?2 and (reporter = ?3 or (?4 is not null and pool = ?4))
		order by created_at desc, rowid desc limit 10`,
	)
		.bind(row.app, row.id, row.reporter, row.pool)
		.all<{ id: string; title: string; status: BugRow["status"]; created_at: number }>()
	return {
		...adminBugSummary(row, files.length),
		body: row.body,
		steps: row.steps,
		email: row.email,
		note: row.note,
		shippedIn: row.shipped_in,
		device: JSON.parse(row.device) as Record<string, string>,
		logs: row.logs,
		history: JSON.parse(row.history) as BugHistoryEntry[],
		files,
		related: related.map((bug) => ({
			id: bug.id,
			title: bug.title,
			status: bug.status,
			createdAt: bug.created_at,
		})),
	}
}

/** GET /admin/api/:app/bugs: every report, new ones first. without the logs, which can be long */
async function bugList(env: Bindings, app: string) {
	const { results } = await env.DB.prepare(
		`select id, app, title, '' as body, case when steps = '' then '' else '.' end as steps,
			case when email is null then null else '' end as email, status, note, shipped_in, reporter,
			pool, device, case when logs is null then null else '' end as logs, version, country,
			created_at, status_at, history, issue,
			(select count(*) from bug_files f where f.bug = b.id) as screenshots
		from bugs b where app = ?1`,
	)
		.bind(app)
		.all<BugRow & { screenshots: number }>()
	return json({
		app,
		now: Date.now(),
		repo: repoOf(env, app),
		emails: rulesOf(app).updates,
		bugs: results.map((row) => adminBugSummary(row, row.screenshots)).sort(adminBugOrder),
	})
}

/** GET /admin/api/:app/bugs/:id: the whole report, with email, device data and logs */
async function bugDetail(env: Bindings, app: string, id: string) {
	const row = await findBug(env, app, id)
	if (!row) return notFound()
	return json({ bug: await bugView(env, row) })
}

/** GET .../screenshots/:n: one screenshot, as the image it is */
async function bugScreenshot(env: Bindings, app: string, id: string, n: string) {
	if (!/^[1-9]\d?$/.test(n)) return notFound()
	const file = await env.DB.prepare(
		`select f.type, f.data from bug_files f join bugs b on b.id = f.bug
		where f.bug = ?1 and f.n = ?2 and b.app = ?3`,
	)
		.bind(id, Number(n), app)
		.first<{ type: string; data: ArrayBuffer | number[] }>()
	if (!file) return notFound()
	const bytes = Array.isArray(file.data) ? Uint8Array.from(file.data) : new Uint8Array(file.data)
	return new Response(bytes, {
		headers: {
			"Content-Type": file.type,
			"Cache-Control": "private, max-age=3600",
			"X-Content-Type-Options": "nosniff",
		},
	})
}

/** POST /admin/api/:app/bugs/:id: change any of status, note, shippedIn, title. a status that
 * accepts it opens a github issue, one that closes it closes the issue and deletes the report's
 * screenshots and log. a move or a new note emails the sender, if they left an address and the app
 * sends updates, unless the body says notify: false */
async function bugUpdate(request: Request, env: Bindings, app: string, id: string) {
	const body = await bodyObject(request)
	if (!body) return refuse(400, "bad_body", "expected a json object")
	const row = await findBug(env, app, id)
	if (!row) return notFound()

	const sets: string[] = []
	const values: unknown[] = []
	let closes = false
	const set = (column: string, value: unknown) => {
		values.push(value)
		sets.push(`${column} = ?${values.length}`)
	}
	if (body.title !== undefined) {
		const title = typeof body.title === "string" ? body.title.trim() : ""
		if (length(title) < 3 || length(title) > TITLE_MAX) {
			return refuse(400, "bad_title", `title must be 3 to ${TITLE_MAX} characters`)
		}
		set("title", title)
	}
	const note = optionalText(body.note, 600, "note")
	if (note instanceof Error) return refuse(400, "bad_note", note.message)
	if (note !== undefined) set("note", note)
	const shippedIn = optionalText(body.shippedIn, 16, "shippedIn")
	if (shippedIn instanceof Error) return refuse(400, "bad_shipped_in", shippedIn.message)
	if (shippedIn !== undefined) set("shipped_in", shippedIn)
	if (body.status !== undefined) {
		if (!isBugStatus(body.status)) {
			return refuse(400, "bad_status", `status must be one of ${BUG_STATUSES.join(", ")}`)
		}
		if (body.status !== row.status) {
			const now = Date.now()
			const history = JSON.parse(row.history) as BugHistoryEntry[]
			history.push({ status: body.status, at: now })
			set("status", body.status)
			set("status_at", now)
			set("history", JSON.stringify(history))
			closes = isClosedBug(body.status)
			if (closes) set("logs", null)
		}
	}
	if (sets.length > 0) {
		values.push(id)
		// one batch: a report is never closed with its screenshots still there
		await env.DB.batch([
			env.DB.prepare(`update bugs set ${sets.join(", ")} where id = ?${values.length}`).bind(...values),
			...(closes ? [env.DB.prepare("delete from bug_files where bug = ?1").bind(id)] : []),
		])
	}
	const changed = (await findBug(env, app, id))!
	let github: GithubResult = {}
	if (changed.status !== row.status) {
		const files = await screenshotsOf(env, id)
		github = await followStatus(env, { kind: "bug", row: changed, screenshots: files.length }, row.status)
	}
	// the sender hears about a move (back to new isn't one) and about a new note, unless notify: false
	const moved = changed.status !== row.status && changed.status !== "new"
	const noted = changed.note !== null && changed.note !== row.note
	const mail = body.notify !== false && (moved || noted) ? await sendUpdate(env, changed, moved) : {}
	const data = { bug: await bugView(env, (await findBug(env, app, id))!), ...(mail.sent || mail.error ? { email: mail } : {}) }
	return withGithub(data, github)
}

/** DELETE /admin/api/:app/bugs/:id: the report and its screenshots, gone for good. an issue stays */
async function bugDelete(env: Bindings, app: string, id: string) {
	const row = await findBug(env, app, id)
	if (!row) return notFound()
	await env.DB.batch([
		env.DB.prepare("delete from bug_files where bug = ?1").bind(id),
		env.DB.prepare("delete from bugs where id = ?1").bind(id),
	])
	return json({ ok: true })
}

async function bugIssue(request: Request, env: Bindings, app: string, id: string) {
	const row = await findBug(env, app, id)
	if (!row) return notFound()
	const files = await screenshotsOf(env, id)
	const result = await linkIssue(request, env, { kind: "bug", row, screenshots: files.length })
	if (result instanceof Response) return result
	return withGithub({ bug: await bugView(env, (await findBug(env, app, id))!) }, result)
}
