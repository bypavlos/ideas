// /admin: the page (a shell, its script and styles are in ../public/admin) and the json it reads,
// all behind cloudflare access (./access.ts)

import { checkAccess } from "./access"
import { ideaText } from "./api"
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
	type HistoryEntry,
	type IdeaRow,
	ideaStats,
	isApproved,
	similar,
	strip,
	voterCode,
} from "./ideas"
import { adminPage } from "./pages"

export async function admin(request: Request, env: Bindings, path: string[]) {
	const refused = await checkAccess(request, env)
	if (refused) return refused

	if (path.length === 0) {
		if (request.method !== "GET") return wrongMethod()
		return adminPage(appsOf(env), env.ADMIN_OPEN === "1")
	}
	if (path[0] !== "api") {
		// the page's script and styles, from the static assets
		return env.ASSETS ? env.ASSETS.fetch(request) : notFound()
	}

	const [, app, first, id, action, ...extra] = path
	if (!app || !appsOf(env).includes(app) || extra.length > 0) return notFound()
	const method = request.method
	if (first === undefined) return method === "GET" ? overview(env, app) : wrongMethod()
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
	return notFound()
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
	return adminIdea(row, stats.get(id))
}

type WaitingRow = IdeaRow & { device: string | null; country: string | null; version: string | null }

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
	const approved = ideas!.results.map((row) => adminIdea(row, stats.get(row.id)))
	return json({
		app,
		now,
		ideas: approved,
		waiting: waiting!.results.map((row) => ({
			id: row.id,
			title: row.title,
			body: row.body,
			author: voterCode(row.author),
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
	})
}

type VoterRow = {
	voter: string
	created_at: number
	device: string | null
	country: string | null
	version: string | null
}

/** GET /admin/api/:app/ideas/:id: an idea and its voters, newest vote first */
async function detail(env: Bindings, app: string, id: string) {
	const row = await findIdea(env, app, id)
	if (!row) return notFound()
	const now = Date.now()
	const stats = await ideaStats(env.DB, app, now, id)
	const [voters, seen] = await env.DB.batch<Record<string, unknown>>([
		env.DB.prepare(
			`select v.voter, v.created_at, r.device, r.country, r.version from votes v
			left join voters r on r.app = v.app and r.voter = v.voter
			where v.idea = ?1 order by v.created_at desc`,
		).bind(id),
		env.DB.prepare(
			`select voter, day from seen
			where app = ?1 and voter in (select voter from votes where idea = ?2) order by day`,
		).bind(app, id),
	])
	const days = new Map<string, string[]>()
	for (const { voter, day } of seen!.results as { voter: string; day: string }[]) {
		days.set(voter, [...(days.get(voter) ?? []), day])
	}
	return json({
		idea: adminIdea(row, stats.get(id)),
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
	return json({ idea: await adminView(env, app, id) }, 201)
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
	return json({ idea: await adminView(env, app, id) })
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
