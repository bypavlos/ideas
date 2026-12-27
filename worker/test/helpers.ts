// calls straight into the worker's handler, with the bindings from wrangler.jsonc and whatever a
// test changes, against the local d1 the migrations made (./setup.ts)

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test"
import { env } from "cloudflare:workers"
import type { Bindings } from "../src/http"
import worker from "../src/index"

export const BASE = "https://ideas.bypavlos.dev"
export const OLD_BASE = "https://ideas.quadcodes.dev"
export const DAY = 86_400_000
export const db = env.DB

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
export const daysAgo = (n: number, now = Date.now()) => utcDay(now - n * DAY)

/** the worker's answer to a request */
export async function call(request: Request, bindings: Partial<Bindings> = {}) {
	const ctx = createExecutionContext()
	const response = await worker.fetch(
		request as Parameters<typeof worker.fetch>[0],
		{ ...env, ...bindings } as Bindings,
	)
	await waitOnExecutionContext(ctx)
	return response
}

export async function get(path: string, bindings: Partial<Bindings> = {}, headers?: HeadersInit) {
	return call(new Request(BASE + path, { headers }), bindings)
}

type Answer = { status: number; body: any }

async function answer(response: Response): Promise<Answer> {
	const text = await response.text()
	return { status: response.status, body: text ? JSON.parse(text) : null }
}

/** one install of an app: a voter id, and the headers its kit sends */
export class Install {
	voter = crypto.randomUUID()
	/** the address it calls */
	base = BASE

	constructor(
		public app = "kept",
		public device: string | null = "iphone",
		public version: string | null = "1.16",
		public country: string | null = "GR",
		public bindings: Partial<Bindings> = {},
	) {}

	async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
		const init: RequestInit & { cf?: { country: string } } = {
			method,
			headers: {
				"X-Ideas-Voter": this.voter,
				...(this.device ? { "X-Ideas-Device": this.device } : {}),
				...(this.version ? { "X-Ideas-Version": this.version } : {}),
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
				...headers,
			},
			body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
		}
		if (this.country) init.cf = { country: this.country }
		return answer(await call(new Request(`${this.base}/v1/${this.app}${path}`, init), this.bindings))
	}

	board() {
		return this.send("GET", "/ideas")
	}

	async ideas(): Promise<any[]> {
		const { status, body } = await this.board()
		if (status !== 200) throw new Error(`board: ${status}`)
		return body.ideas
	}

	post(title: string, body = "") {
		return this.send("POST", "/ideas", { title, body })
	}

	/** posts an idea and gives back its id */
	async idea(title = "An idea worth having", body = "") {
		const { status, body: answer } = await this.post(title, body)
		if (status !== 201) throw new Error(`post: ${status} ${JSON.stringify(answer)}`)
		return answer.idea.id as string
	}

	vote(id: string) {
		return this.send("PUT", `/ideas/${id}/vote`)
	}

	unvote(id: string) {
		return this.send("DELETE", `/ideas/${id}/vote`)
	}

	report(id: string, body?: unknown) {
		return this.send("POST", `/ideas/${id}/report`, body)
	}

	seen() {
		return this.send("POST", "/seen")
	}

	/** the device pool's tag this install sends with bug report calls, if it's in one */
	pool: string | null = null

	private poolHeaders(): Record<string, string> {
		return this.pool ? { "X-Ideas-Pool": this.pool } : {}
	}

	sendBug(body: unknown) {
		return this.send("POST", "/bugs", body, this.poolHeaders())
	}

	/** sends a report and gives back its id */
	async bug(body: Record<string, unknown> = {}) {
		const { status, body: answer } = await this.sendBug({ body: "The streak resets at midnight", ...body })
		if (status !== 201) throw new Error(`bug: ${status} ${JSON.stringify(answer)}`)
		return answer.bug.id as string
	}

	async bugs(): Promise<any[]> {
		const { status, body } = await this.send("GET", "/bugs", undefined, this.poolHeaders())
		if (status !== 200) throw new Error(`bugs: ${status}`)
		return body.bugs
	}

	async screenshot(id: string, bytes: Uint8Array, type = "image/png") {
		const request = new Request(`${this.base}/v1/${this.app}/bugs/${id}/screenshots`, {
			method: "POST",
			headers: { "X-Ideas-Voter": this.voter, "Content-Type": type },
			body: bytes,
		})
		return answer(await call(request, this.bindings))
	}
}

/** the stop link in the emails about a report, from when the board sent them: the report has its token */
export async function stopLink(id: string, base = BASE) {
	const token = crypto.randomUUID().replaceAll("-", "")
	await db.prepare("update bugs set email_token = ?2 where id = ?1").bind(id, token).run()
	return `${base}/stop/${id}/${token}`
}

/** a random device pool tag, as an app derives one from its pool's key */
export function poolTag() {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** a tiny png and jpeg: only their first bytes matter here */
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8])

/** the admin api, open as under `wrangler dev` with ADMIN_OPEN=1 */
export async function admin(method: string, path: string, body?: unknown, bindings: Partial<Bindings> = {}) {
	return answer(
		await call(
			new Request(`${BASE}/admin/api${path}`, {
				method,
				headers: body === undefined ? {} : { "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			{ ADMIN_OPEN: "1", ...bindings },
		),
	)
}

/** an approved idea, added by the admin */
export async function approvedIdea(app: string, title: string, status = "idea", bindings: Partial<Bindings> = {}) {
	const { status: code, body } = await admin("POST", `/${app}/ideas`, { title, status }, bindings)
	if (code !== 201) throw new Error(`admin add: ${code} ${JSON.stringify(body)}`)
	return body.idea.id as string
}

/** a vote put straight into the database, at a given time */
export async function seedVote(app: string, idea: string, voter: string, at: number) {
	await db
		.prepare("insert into votes (idea, voter, app, created_at) values (?1, ?2, ?3, ?4)")
		.bind(idea, voter, app, at)
		.run()
}

/** `seen` rows put straight into the database, `days` ago each */
export async function seedSeen(app: string, voter: string, days: number[], now = Date.now()) {
	for (const n of days) {
		await db
			.prepare("insert or ignore into seen (app, voter, day) values (?1, ?2, ?3)")
			.bind(app, voter, daysAgo(n, now))
			.run()
	}
}

/** every row in every table of ours that mentions `text` */
export async function traces(text: string) {
	const { results: tables } = await db
		.prepare(
			"select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%' and name != 'd1_migrations'",
		)
		.all<{ name: string }>()
	if (tables.length < 5) throw new Error("expected the five tables")
	const found: string[] = []
	for (const { name } of tables) {
		const { results } = await db.prepare(`select * from ${name}`).all()
		for (const row of results) if (JSON.stringify(row).includes(text)) found.push(name)
	}
	return found
}

export async function voterRow(app: string, voter: string) {
	return db
		.prepare("select * from voters where app = ?1 and voter = ?2")
		.bind(app, voter)
		.first<Record<string, unknown>>()
}
