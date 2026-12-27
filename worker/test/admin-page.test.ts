// where the admin's changes come from: the admin page, or something that isn't a page

import { describe, expect, it } from "vitest"
import type { Bindings } from "../src/http"
import { admin, approvedIdea, BASE, call, db, Install } from "./helpers"

const OPEN: Partial<Bindings> = { ADMIN_OPEN: "1" }

// what a browser says about a call, by where it comes from
const PAGE = { Origin: BASE, "Sec-Fetch-Site": "same-origin" }
const OTHERS: Record<string, Record<string, string>> = {
	"another site": { Origin: "https://example.com", "Sec-Fetch-Site": "cross-site" },
	"another site, in a browser without Sec-Fetch-Site": { Origin: "https://example.com" },
	"another site that hides its address": { Origin: "null", "Sec-Fetch-Site": "cross-site" },
	"another site, with no Origin": { "Sec-Fetch-Site": "cross-site" },
	"another subdomain": { Origin: "https://www.quadcodes.dev", "Sec-Fetch-Site": "same-site" },
	"the same host without https": { Origin: "http://ideas.quadcodes.dev" },
	"the same host on another port": { Origin: `${BASE}:8443`, "Sec-Fetch-Site": "same-site" },
	"a page whose Origin was dropped on the way": { "Sec-Fetch-Site": "none" },
}

async function send(method: string, path: string, headers: Record<string, string>, body?: unknown, base = BASE) {
	const response = await call(
		new Request(`${base}/admin/api${path}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		OPEN,
	)
	return { status: response.status, body: (await response.json()) as any }
}

/** every row of the tables the admin changes */
async function everything() {
	const tables = ["ideas", "votes", "reports", "bugs", "bug_files", "blocked"]
	const rows = await db.batch(tables.map((table) => db.prepare(`select * from ${table} order by rowid`)))
	return JSON.stringify(rows.map((table) => table.results))
}

/** a waiting idea, an approved one, a report and a blocked sender, and every call that changes something */
async function board() {
	const app = "kept"
	const waiting = await new Install().idea("Sort done items to the bottom")
	const approved = await approvedIdea(app, "A bigger widget")
	const bug = await new Install().bug()
	const troll = await new Install().idea("Buy cheap watches")
	const { body } = await admin("POST", `/${app}/ideas/${troll}/block`, {})
	const calls: [string, string, unknown?][] = [
		["POST", `/${app}/ideas`, { title: "Added from the page" }],
		["POST", `/${app}/ideas/${approved}`, { note: "Coming soon" }],
		["POST", `/${app}/ideas/${approved}/issue`, { url: null }],
		["POST", `/${app}/ideas/${waiting}/block`, {}],
		["POST", `/${app}/ideas/${waiting}/approve`],
		["POST", `/${app}/ideas/${waiting}/merge`, { into: approved }],
		["POST", `/${app}/ideas/${troll}/reject`],
		["DELETE", `/${app}/blocked/${body.sender}`],
		["POST", `/${app}/bugs/${bug}`, { note: "Found it", notify: false }],
		["POST", `/${app}/bugs/${bug}/issue`, { url: null }],
		["DELETE", `/${app}/bugs/${bug}`],
		["POST", "/github/sync"],
	]
	return calls
}

describe("a change in the admin", () => {
	it("goes through from the admin page", async () => {
		for (const [method, path, body] of await board()) {
			const { status } = await send(method, path, PAGE, body)
			expect([method, path, status < 300]).toEqual([method, path, true])
		}
	})

	it("goes through with only an Origin, as from an older browser", async () => {
		const { status } = await send("POST", "/kept/ideas", { Origin: BASE }, { title: "From an older browser" })
		expect(status).toBe(201)
	})

	it("goes through with neither header: that's a script, not a page", async () => {
		for (const [method, path, body] of await board()) {
			const { status } = await send(method, path, {}, body)
			expect([method, path, status < 300]).toEqual([method, path, true])
		}
	})

	it("is refused from anywhere else, and changes nothing", async () => {
		const calls = await board()
		const before = await everything()
		for (const [from, headers] of Object.entries(OTHERS)) {
			for (const [method, path, body] of calls) {
				const { status, body: answer } = await send(method, path, headers, body)
				expect([from, method, path, status, answer.code]).toEqual([from, method, path, 403, "other_site"])
			}
		}
		expect(await everything()).toBe(before)
	})

	it("goes by the address the call goes to, not by a fixed one", async () => {
		const other = "https://ideas.example.com"
		const body = { title: "From the page at another address" }
		expect((await send("POST", "/kept/ideas", { ...PAGE, Origin: other }, body, other)).status).toBe(201)
		expect((await send("POST", "/kept/ideas", { ...PAGE, Origin: BASE }, body, other)).status).toBe(403)
	})
})

describe("reading", () => {
	it("doesn't ask where the call comes from", async () => {
		const idea = await approvedIdea("kept", "A bigger widget")
		for (const headers of [PAGE, {}, ...Object.values(OTHERS)]) {
			expect((await send("GET", "/kept", headers)).status).toBe(200)
			expect((await send("GET", `/kept/ideas/${idea}`, headers)).status).toBe(200)
		}
		// a link to the page from somewhere else, like a github issue
		const page = await call(new Request(`${BASE}/admin`, { headers: { "Sec-Fetch-Site": "cross-site" } }), OPEN)
		expect(page.status).toBe(200)
	})

	it("leaves the apps' calls alone", async () => {
		const install = new Install()
		const answer = await install.send("POST", "/ideas", { title: "From an app" }, { Origin: "https://example.com" })
		expect(answer.status).toBe(201)
	})
})
