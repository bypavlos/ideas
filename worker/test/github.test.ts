// bug reports on the admin page, and the github issues for what's accepted, ideas and reports
// alike. github is stubbed: every call to api.github.com is recorded and answered here

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Bindings } from "../src/http"
import { admin, approvedIdea, db, Install, JPEG, PNG, poolTag } from "./helpers"

const TOKEN: Partial<Bindings> = { GITHUB_TOKEN: "test-token" }

type GithubCall = { method: string; path: string; body: any; auth: string | null }
let calls: GithubCall[] = []
let nextIssue = 100
let failWith: number | null = null

beforeEach(() => {
	calls = []
	failWith = null
	const realFetch = globalThis.fetch
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		if (url.host !== "api.github.com") return realFetch(input, init)
		calls.push({
			method: request.method,
			path: url.pathname,
			body: await request.json(),
			auth: request.headers.get("Authorization"),
		})
		if (failWith) return new Response("nope", { status: failWith })
		if (request.method === "POST") return Response.json({ number: nextIssue++ }, { status: 201 })
		return Response.json({})
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

const issueOf = async (table: "ideas" | "bugs", id: string) =>
	(await db.prepare(`select issue from ${table} where id = ?1`).bind(id).first<{ issue: string | null }>())!.issue

describe("reports on the admin page", () => {
	it("lists new reports first, oldest first, without their email or logs", async () => {
		const install = new Install()
		install.pool = poolTag()
		const older = await install.bug({ body: "Older problem", email: "a@example.com", logs: "secret log line" })
		const newer = await install.bug({ body: "Newer problem", device: { model: "iPhone 13 mini", os: "iOS 26.1" } })
		await install.screenshot(newer, PNG)
		const planned = await install.bug({ body: "Planned problem", steps: "tap it" })
		await admin("POST", `/kept/bugs/${planned}`, { status: "planned" })

		const { status, body } = await admin("GET", "/kept/bugs")
		expect(status).toBe(200)
		const ids = body.bugs.map((bug: any) => bug.id)
		expect(ids.indexOf(older)).toBeLessThan(ids.indexOf(newer))
		expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(planned))
		const listed = body.bugs.find((bug: any) => bug.id === newer)
		expect(listed).toMatchObject({
			status: "new",
			reporter: install.voter.slice(0, 4),
			pool: install.pool!.slice(0, 4),
			model: "iPhone 13 mini",
			os: "iOS 26.1",
			version: "1.16",
			screenshots: 1,
			hasLogs: false,
			hasEmail: false,
			issue: null,
		})
		expect(body.bugs.find((bug: any) => bug.id === older)).toMatchObject({ hasLogs: true, hasEmail: true })
		expect(body.bugs.find((bug: any) => bug.id === planned).hasSteps).toBe(true)
		expect(JSON.stringify(body)).not.toContain("secret log line")
		expect(JSON.stringify(body)).not.toContain("a@example.com")
	})

	it("shows a whole report, its screenshots and the pool's other reports", async () => {
		const install = new Install()
		install.pool = poolTag()
		const other = new Install()
		other.pool = install.pool
		const earlier = await other.bug({ body: "Earlier one from the pool" })
		const id = await install.bug({
			body: "Sync stops after a day",
			steps: "wait a day",
			email: "me@example.com",
			logs: "relay: 503",
			device: { ref: "00112233aabbccdd", model: "iPhone 16" },
		})
		await install.screenshot(id, PNG)
		await install.screenshot(id, JPEG, "image/jpeg")

		const { body } = await admin("GET", `/kept/bugs/${id}`)
		expect(body.bug).toMatchObject({
			id,
			body: "Sync stops after a day",
			steps: "wait a day",
			email: "me@example.com",
			logs: "relay: 503",
			device: { ref: "00112233aabbccdd", model: "iPhone 16" },
			files: [
				{ n: 1, type: "image/png", size: PNG.length },
				{ n: 2, type: "image/jpeg", size: JPEG.length },
			],
		})
		expect(body.bug.related.map((bug: any) => bug.id)).toEqual([earlier])

		const image = await adminRaw(`/kept/bugs/${id}/screenshots/2`)
		expect(image.status).toBe(200)
		expect(image.headers.get("Content-Type")).toBe("image/jpeg")
		expect(new Uint8Array(await image.arrayBuffer())).toEqual(JPEG)
		expect((await adminRaw(`/kept/bugs/${id}/screenshots/3`)).status).toBe(404)
		expect((await adminRaw(`/logged/bugs/${id}/screenshots/1`)).status).toBe(404)
		expect((await admin("GET", `/logged/bugs/${id}`)).status).toBe(404)
	})

	it("renames, notes and moves a report through its statuses, and refuses bad ones", async () => {
		const id = await new Install().bug()
		const renamed = await admin("POST", `/kept/bugs/${id}`, { title: "Streak resets early", note: "Looking" })
		expect(renamed.body.bug).toMatchObject({ title: "Streak resets early", note: "Looking", status: "new" })
		expect((await admin("POST", `/kept/bugs/${id}`, { status: "done" })).body.code).toBe("bad_status")
		expect((await admin("POST", `/kept/bugs/${id}`, { title: "x" })).body.code).toBe("bad_title")
		const notBug = await admin("POST", `/kept/bugs/${id}`, { status: "notbug", note: "Works as meant" })
		expect(notBug.body.bug.status).toBe("notbug")
		const rejected = await admin("POST", `/kept/bugs/${id}`, { status: "rejected" })
		expect(rejected.body.bug.history.map((entry: any) => entry.status)).toEqual(["new", "notbug", "rejected"])
		// nothing went to github without a token, and nothing had to: rejecting a new report opens nothing
		expect(rejected.body.github).toBeUndefined()
	})

	it("deletes a report with its screenshots", async () => {
		const install = new Install()
		const id = await install.bug()
		await install.screenshot(id, PNG)
		expect((await admin("DELETE", `/kept/bugs/${id}`)).status).toBe(200)
		expect((await admin("GET", `/kept/bugs/${id}`)).status).toBe(404)
		expect(await install.bugs()).toEqual([])
		const files = await db.prepare("select count(*) as n from bug_files where bug = ?1").bind(id).first<{ n: number }>()
		expect(files!.n).toBe(0)
	})
})

describe("github issues for reports", () => {
	it("opens an issue when a report is planned, without the email or logs, and follows it to fixed", async () => {
		const install = new Install()
		const id = await install.bug({
			body: "Crash when @someone renames a habit",
			steps: "rename a habit",
			email: "private@example.com",
			logs: "private log",
			device: { model: "iPhone 15", os: "iOS 26.2", build: "457" },
		})
		await install.screenshot(id, PNG)

		const planned = await admin("POST", `/kept/bugs/${id}`, { status: "planned" }, TOKEN)
		expect(planned.status).toBe(200)
		expect(calls).toHaveLength(1)
		const [open] = calls
		expect(open).toMatchObject({ method: "POST", path: "/repos/bypavlos/kept/issues", auth: "Bearer test-token" })
		expect(open!.body.labels).toEqual(["bug", "board"])
		expect(open!.body.title).toBe("Crash when @​someone renames a habit")
		expect(open!.body.body).toContain(`https://ideas.quadcodes.dev/admin#kept/bugs/${id}`)
		expect(open!.body.body).toContain("rename a habit")
		expect(open!.body.body).toContain("iPhone 15 · iOS 26.2 · Kept 1.16 (457)")
		expect(open!.body.body).toContain("1 screenshot and logs on the admin page")
		expect(open!.body.body).not.toContain("private@example.com")
		expect(open!.body.body).not.toContain("private log")

		const issue = await issueOf("bugs", id)
		expect(issue).toMatch(/^bypavlos\/kept#\d+$/)
		const number = Number(issue!.split("#")[1])
		expect(planned.body.bug.issue).toEqual({
			repo: "bypavlos/kept",
			number,
			url: `https://github.com/bypavlos/kept/issues/${number}`,
		})
		// the sender never sees it
		expect(JSON.stringify(await install.bugs())).not.toContain("github")

		// working on it: the issue stays as it is
		await admin("POST", `/kept/bugs/${id}`, { status: "working" }, TOKEN)
		expect(calls).toHaveLength(1)
		await admin("POST", `/kept/bugs/${id}`, { status: "fixed", shippedIn: "1.17" }, TOKEN)
		expect(calls[1]).toMatchObject({
			method: "PATCH",
			path: `/repos/bypavlos/kept/issues/${number}`,
			body: { state: "closed", state_reason: "completed" },
		})
		// it came back: the same issue opens again
		await admin("POST", `/kept/bugs/${id}`, { status: "planned" }, TOKEN)
		expect(calls[2]).toMatchObject({ method: "PATCH", body: { state: "open" } })
		await admin("POST", `/kept/bugs/${id}`, { status: "rejected" }, TOKEN)
		expect(calls[3]).toMatchObject({ method: "PATCH", body: { state: "closed", state_reason: "not_planned" } })
		// not a bug closes it the same way
		await admin("POST", `/kept/bugs/${id}`, { status: "working" }, TOKEN)
		await admin("POST", `/kept/bugs/${id}`, { status: "notbug" }, TOKEN)
		expect(calls[5]).toMatchObject({ method: "PATCH", body: { state: "closed", state_reason: "not_planned" } })
		expect(await issueOf("bugs", id)).toBe(issue)
	})

	it("accepts without a token or when github fails, says so, and opens the issue on a retry", async () => {
		const id = await new Install().bug()
		const withoutToken = await admin("POST", `/kept/bugs/${id}`, { status: "planned" })
		expect(withoutToken.status).toBe(200)
		expect(withoutToken.body.bug.status).toBe("planned")
		expect(withoutToken.body.github).toEqual({ error: "no github token yet" })
		expect(calls).toHaveLength(0)

		failWith = 500
		const failed = await admin("POST", `/kept/bugs/${id}/issue`, {}, TOKEN)
		expect(failed.body.github).toEqual({ error: "github said 500" })
		expect(await issueOf("bugs", id)).toBeNull()

		failWith = null
		const retried = await admin("POST", `/kept/bugs/${id}/issue`, {}, TOKEN)
		expect(retried.body.github).toBeUndefined()
		expect(retried.body.bug.issue.repo).toBe("bypavlos/kept")
		// a second ask keeps the issue it has
		await admin("POST", `/kept/bugs/${id}/issue`, {}, TOKEN)
		expect(calls.filter((call) => call.method === "POST")).toHaveLength(2)
	})

	it("links an existing issue by its url, and forgets a link", async () => {
		const id = await new Install().bug()
		const linked = await admin("POST", `/kept/bugs/${id}/issue`, { url: "https://github.com/bypavlos/kept/issues/42" })
		expect(linked.body.bug.issue).toMatchObject({ repo: "bypavlos/kept", number: 42 })
		expect((await admin("POST", `/kept/bugs/${id}/issue`, { url: "https://example.com/42" })).body.code).toBe("bad_url")
		const forgotten = await admin("POST", `/kept/bugs/${id}/issue`, { url: null })
		expect(forgotten.body.bug.issue).toBeNull()
		expect(calls).toHaveLength(0)
	})
})

describe("github issues for ideas", () => {
	it("opens one when an idea is planned, and closes it when it's done or declined", async () => {
		const voter = new Install()
		const id = await approvedIdea("kept", "Allow a self-hosted relay")
		await voter.vote(id)
		await admin("POST", `/kept/ideas/${id}`, { note: "Next after 1.16" })
		expect(calls).toHaveLength(0)

		const planned = await admin("POST", `/kept/ideas/${id}`, { status: "planned" }, TOKEN)
		expect(calls[0]).toMatchObject({ method: "POST", path: "/repos/bypavlos/kept/issues" })
		expect(calls[0]!.body).toMatchObject({ title: "Allow a self-hosted relay", labels: ["enhancement", "board"] })
		expect(calls[0]!.body.body).toContain("An idea from the Kept board, planned. 1 vote.")
		expect(calls[0]!.body.body).toContain(`https://ideas.quadcodes.dev/admin#kept/${id}`)
		expect(calls[0]!.body.body).toContain("Next after 1.16")
		expect(planned.body.idea.issue.repo).toBe("bypavlos/kept")
		// the apps never see it
		expect(JSON.stringify(await voter.ideas())).not.toContain("bypavlos")

		await admin("POST", `/kept/ideas/${id}`, { status: "done", shippedIn: "1.17" }, TOKEN)
		expect(calls[1]).toMatchObject({ method: "PATCH", body: { state: "closed", state_reason: "completed" } })

		const declined = await approvedIdea("kept", "Something we won't do", "planned", TOKEN)
		await admin("POST", `/kept/ideas/${declined}`, { status: "declined" }, TOKEN)
		expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: { state: "closed", state_reason: "not_planned" } })
	})

	it("files pooled's ideas in logged's repo, with its name and label", async () => {
		await approvedIdea("pooled", "Show battery levels", "working", TOKEN)
		expect(calls[0]).toMatchObject({ path: "/repos/bypavlos/logged/issues" })
		expect(calls[0]!.body).toMatchObject({
			title: "Pooled: Show battery levels",
			labels: ["enhancement", "board", "pooled"],
		})
	})

	it("leaves ideas that aren't accepted alone", async () => {
		const id = await approvedIdea("kept", "Just an idea", "idea", TOKEN)
		await admin("POST", `/kept/ideas/${id}`, { status: "done" }, TOKEN)
		expect(calls).toHaveLength(0)
		expect(await issueOf("ideas", id)).toBeNull()
	})
})

describe("catching up", () => {
	it("opens an issue for every accepted idea and report without one, and only those", async () => {
		const plannedIdea = await approvedIdea("kept", "Planned before the token", "planned")
		const workingIdea = await approvedIdea("logged", "Worked on before the token", "working")
		const plainIdea = await approvedIdea("kept", "Not accepted", "idea")
		const linkedIdea = await approvedIdea("kept", "Linked already", "planned")
		await admin("POST", `/kept/ideas/${linkedIdea}/issue`, { url: "https://github.com/bypavlos/kept/issues/7" })
		const plannedBug = await new Install().bug({ body: "Planned report" })
		await admin("POST", `/kept/bugs/${plannedBug}`, { status: "planned" })
		const newBug = await new Install().bug({ body: "Still new" })
		expect(calls).toHaveLength(0)

		const noToken = await admin("POST", "/github/sync")
		expect(noToken.body.error).toBe("no github token yet")

		const { status, body } = await admin("POST", "/github/sync", undefined, TOKEN)
		expect(status).toBe(200)
		expect(body.failed).toEqual([])
		expect(await issueOf("ideas", plannedIdea)).toMatch(/^bypavlos\/kept#/)
		expect(await issueOf("ideas", workingIdea)).toMatch(/^bypavlos\/logged#/)
		expect(await issueOf("bugs", plannedBug)).toMatch(/^bypavlos\/kept#/)
		expect(await issueOf("ideas", plainIdea)).toBeNull()
		expect(await issueOf("ideas", linkedIdea)).toBe("bypavlos/kept#7")
		expect(await issueOf("bugs", newBug)).toBeNull()

		// a second run has nothing left to do
		const again = await admin("POST", "/github/sync", undefined, TOKEN)
		expect(again.body).toEqual({ opened: [], failed: [] })
		expect((await admin("GET", "/github/sync")).status).toBe(405)
	})
})

/** an admin call that answers with something other than json */
async function adminRaw(path: string) {
	const { call, BASE } = await import("./helpers")
	return call(new Request(`${BASE}/admin/api${path}`), { ADMIN_OPEN: "1" })
}
