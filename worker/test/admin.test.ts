// the admin api, open as under `wrangler dev` (the lock itself is in access.test.ts)

import { describe, expect, it } from "vitest"
import { strip } from "../src/ideas"
import {
	admin,
	approvedIdea,
	DAY,
	daysAgo,
	db,
	Install,
	seedSeen,
	seedVote,
	traces,
	utcDay,
} from "./helpers"

const votesOf = (idea: string) =>
	db
		.prepare("select voter, created_at from votes where idea = ?1 order by voter")
		.bind(idea)
		.all<{ voter: string; created_at: number }>()
		.then((result) => result.results)

describe("approve, reject and merge", () => {
	it("approves a waiting idea onto everyone's board, once", async () => {
		const author = new Install()
		const other = new Install()
		const id = await author.idea("Bigger widget with all habits")
		const { status, body } = await admin("POST", `/kept/ideas/${id}/approve`)
		expect(status).toBe(200)
		expect(body.idea).toMatchObject({ id, status: "idea", votes: 1 })
		expect(body.idea.history).toEqual([{ status: "idea", at: body.idea.approvedAt }])
		expect(body.idea.statusAt).toBe(body.idea.approvedAt)

		const seen = (await other.ideas()).find((idea) => idea.id === id)
		expect(seen).toMatchObject({ status: "idea", votes: 1, voted: false, mine: false })
		expect(seen.history).toEqual([{ status: "idea", at: body.idea.approvedAt }])
		expect((await author.ideas()).find((idea) => idea.id === id).mine).toBe(true)
		expect((await other.vote(id)).body.votes).toBe(2)

		expect((await admin("POST", `/kept/ideas/${id}/approve`)).status).toBe(409)
		expect((await admin("POST", `/kept/ideas/${id}/reject`)).status).toBe(409)
	})

	it("rejects a waiting idea: it's gone, with its votes", async () => {
		const author = new Install()
		const id = await author.idea("Something off-topic")
		expect((await admin("POST", `/kept/ideas/${id}/reject`)).status).toBe(200)
		expect((await author.ideas()).some((idea) => idea.id === id)).toBe(false)
		expect(await votesOf(id)).toEqual([])
		expect((await admin("GET", `/kept/ideas/${id}`)).status).toBe(404)
		expect((await admin("POST", `/kept/ideas/${id}/approve`)).status).toBe(404)
		const overview = (await admin("GET", "/kept")).body
		expect(overview.waiting.some((idea: any) => idea.id === id)).toBe(false)
		expect(overview.ideas.some((idea: any) => idea.id === id)).toBe(false)
	})

	it("merges: votes move, the earliest per voter stays, nobody votes twice, the idea disappears", async () => {
		const target = await approvedIdea("kept", "Widget with more habits")
		const author = new Install()
		const source = await author.idea("Bigger widget with all habits")
		const both = crypto.randomUUID()
		const onlyTarget = crypto.randomUUID()
		const onlySource = crypto.randomUUID()
		const now = Date.now()
		// `both` voted on the source first, so that vote's time is the one kept
		await seedVote("kept", source, both, now - 10 * DAY)
		await seedVote("kept", target, both, now - 5 * DAY)
		await seedVote("kept", target, onlyTarget, now - 4 * DAY)
		await seedVote("kept", source, onlySource, now - 3 * DAY)
		const authorVote = (await votesOf(source)).find((vote) => vote.voter === author.voter)!

		const { status, body } = await admin("POST", `/kept/ideas/${source}/merge`, { into: target })
		expect(status).toBe(200)
		expect(body.idea).toMatchObject({ id: target, votes: 4 })
		expect(await votesOf(source)).toEqual([])
		const moved = await votesOf(target)
		expect(moved).toHaveLength(4)
		expect(new Set(moved.map((vote) => vote.voter)).size).toBe(4)
		const at = (voter: string) => moved.find((vote) => vote.voter === voter)?.created_at
		expect(at(both)).toBe(now - 10 * DAY)
		expect(at(onlyTarget)).toBe(now - 4 * DAY)
		expect(at(onlySource)).toBe(now - 3 * DAY)
		expect(at(author.voter)).toBe(authorVote.created_at)

		// gone for the author too, who now sees their vote on the target
		const board = await author.ideas()
		expect(board.some((idea) => idea.id === source)).toBe(false)
		expect(board.find((idea) => idea.id === target)).toMatchObject({ voted: true, votes: 4 })
		expect((await author.vote(source)).status).toBe(404)
		expect((await admin("GET", `/kept/ideas/${source}`)).status).toBe(404)
		const overview = (await admin("GET", "/kept")).body
		expect(overview.waiting.some((idea: any) => idea.id === source)).toBe(false)
		// a vote on the target again changes nothing
		expect((await author.vote(target)).body).toMatchObject({ votes: 4, votedAt: authorVote.created_at })
	})

	it("merges approved duplicates too, and refuses a merge into itself, a waiting or unknown idea", async () => {
		const a = await approvedIdea("kept", "Dark mode")
		const b = await approvedIdea("kept", "A dark theme")
		const waiting = await new Install().idea("Dark icons")
		expect((await admin("POST", `/kept/ideas/${a}/merge`, { into: a })).status).toBe(400)
		expect((await admin("POST", `/kept/ideas/${a}/merge`, {})).status).toBe(400)
		expect((await admin("POST", `/kept/ideas/${a}/merge`, { into: "abcdefghij" })).status).toBe(404)
		expect((await admin("POST", `/kept/ideas/${a}/merge`, { into: waiting })).status).toBe(409)
		expect((await admin("POST", `/kept/ideas/${b}/merge`, { into: a })).status).toBe(200)
		expect((await admin("POST", `/kept/ideas/${a}/merge`, { into: b })).status).toBe(404)
	})
})

describe("POST /admin/api/:app/ideas/:id", () => {
	it("changes the status, with history, and the note, shipped-in, title and body", async () => {
		const voter = new Install()
		const id = await approvedIdea("kept", "Apple Watch app")
		const first = (await admin("GET", `/kept/ideas/${id}`)).body.idea

		const planned = await admin("POST", `/kept/ideas/${id}`, {
			status: "planned",
			note: "  Next up.  ",
			shippedIn: "",
		})
		expect(planned.status).toBe(200)
		expect(planned.body.idea).toMatchObject({ status: "planned", note: "Next up.", shippedIn: null })
		expect(planned.body.idea.history.map((entry: any) => entry.status)).toEqual(["idea", "planned"])
		expect(planned.body.idea.statusAt).toBeGreaterThanOrEqual(first.statusAt)

		// the same status again adds nothing
		const same = await admin("POST", `/kept/ideas/${id}`, { status: "planned", title: "Apple Watch app, at last", body: "From the wrist." })
		expect(same.body.idea.history).toHaveLength(2)
		expect(same.body.idea).toMatchObject({ title: "Apple Watch app, at last", body: "From the wrist." })

		await admin("POST", `/kept/ideas/${id}`, { status: "working" })
		const done = await admin("POST", `/kept/ideas/${id}`, { status: "done", shippedIn: "1.16", note: null })
		expect(done.body.idea).toMatchObject({ status: "done", shippedIn: "1.16", note: null })
		expect(done.body.idea.history.map((entry: any) => entry.status)).toEqual([
			"idea",
			"planned",
			"working",
			"done",
		])

		const seen = (await voter.ideas()).find((idea) => idea.id === id)
		expect(seen).toMatchObject({ status: "done", shippedIn: "1.16", title: "Apple Watch app, at last" })
		expect(seen.note).toBeUndefined()
		expect(seen.history).toEqual(done.body.idea.history)
		expect(seen.statusAt).toBe(done.body.idea.history[3].at)
	})

	it("refuses bad fields, and a status for an idea still waiting", async () => {
		const id = await approvedIdea("kept", "Something to edit")
		for (const body of [
			{ status: "rejected" },
			{ status: "waiting" },
			{ status: "merged" },
			{ title: "no" },
			{ body: "x".repeat(601) },
			{ shippedIn: "x".repeat(17) },
			{ note: 5 },
		]) {
			expect((await admin("POST", `/kept/ideas/${id}`, body)).status, JSON.stringify(body)).toBe(400)
		}
		const waiting = await new Install().idea("Waiting to be edited")
		expect((await admin("POST", `/kept/ideas/${waiting}`, { status: "planned" })).status).toBe(409)
		// its words can be fixed before approving it
		const fixed = await admin("POST", `/kept/ideas/${waiting}`, { title: "Waiting, and edited" })
		expect(fixed.body.idea).toMatchObject({ status: "waiting", title: "Waiting, and edited" })
		expect((await admin("POST", "/kept/ideas/abcdefghij", { status: "planned" })).status).toBe(404)
		expect((await admin("POST", "/notes/ideas/abcdefghij", { status: "planned" })).status).toBe(404)
	})
})

describe("POST /admin/api/:app/ideas", () => {
	it("adds an approved idea with no author and no vote, its history starting at its status", async () => {
		const { status, body } = await admin("POST", "/kept/ideas", {
			title: "  Shortcuts and Siri ",
			body: "Hey Siri, I went for a run.",
		})
		expect(status).toBe(201)
		const idea = body.idea
		expect(idea.id).toMatch(/^[a-z2-7]{10}$/)
		expect(idea).toMatchObject({
			title: "Shortcuts and Siri",
			body: "Hey Siri, I went for a run.",
			status: "idea",
			author: null,
			votes: 0,
			note: null,
		})
		expect(idea.history).toEqual([{ status: "idea", at: idea.createdAt }])
		expect(idea.approvedAt).toBe(idea.createdAt)
		expect(await votesOf(idea.id)).toEqual([])

		const planned = await admin("POST", "/kept/ideas", { title: "Notes on a check-off", status: "planned", note: "Soon." })
		expect(planned.status).toBe(201)
		expect(planned.body.idea.history).toEqual([{ status: "planned", at: planned.body.idea.createdAt }])

		const board = await new Install().ideas()
		expect(board.find((entry) => entry.id === idea.id)).toMatchObject({
			status: "idea",
			votes: 0,
			mine: false,
			voted: false,
		})
		expect(board.find((entry) => entry.id === planned.body.idea.id)).toMatchObject({
			status: "planned",
			note: "Soon.",
		})
	})

	it("refuses a bad title or status", async () => {
		expect((await admin("POST", "/kept/ideas", { title: "ab" })).status).toBe(400)
		expect((await admin("POST", "/kept/ideas", { title: "Fine title", status: "waiting" })).status).toBe(400)
		expect((await admin("POST", "/kept/ideas", { title: "Fine title", note: "x".repeat(601) })).status).toBe(400)
		expect((await admin("POST", "/kept/ideas", "nope")).status).toBe(400)
		expect((await admin("POST", "/notes/ideas", { title: "Fine title" })).status).toBe(404)
	})
})

describe("GET /admin/api/:app", () => {
	it("counts votes, active voters (14 days), newest and oldest vote, votes per week and reports", async () => {
		const id = await approvedIdea("kept", "Pause a habit for a trip")
		const now = Date.now()
		const voters = Array.from({ length: 6 }, () => crypto.randomUUID())
		const [a, b, c, d, e, f] = voters as [string, string, string, string, string, string]
		// votes this week (2), 1 week ago, 3 weeks ago, 7 weeks ago, and 9 weeks ago (outside)
		await seedVote("kept", id, a, now - 1 * DAY)
		await seedVote("kept", id, b, now - 2 * DAY)
		await seedVote("kept", id, c, now - 8 * DAY)
		await seedVote("kept", id, d, now - 22 * DAY)
		await seedVote("kept", id, e, now - 50 * DAY)
		await seedVote("kept", id, f, now - 64 * DAY)
		// active: seen today, 13 days ago (the last of the 14). not: 14 days ago, or another app
		await seedSeen("kept", a, [0])
		await seedSeen("kept", b, [13, 40])
		await seedSeen("kept", c, [14])
		await seedSeen("logged", d, [0])
		await new Install().report(id, { reason: "duplicate" })

		const { status, body } = await admin("GET", "/kept")
		expect(status).toBe(200)
		const idea = body.ideas.find((it: any) => it.id === id)
		expect(idea).toMatchObject({
			votes: 6,
			active: 2,
			newestVote: now - 1 * DAY,
			oldestVote: now - 64 * DAY,
			reports: 1,
			status: "idea",
		})
		// oldest week first, this week last
		expect(idea.weekly).toEqual([1, 0, 0, 0, 1, 0, 1, 2])
	})

	it("lists waiting ideas with the author's code, device, country and similar approved ideas", async () => {
		const bindings = { APPS: "kept,logged,pooled,similar" }
		const widget = await approvedIdea("similar", "Widget with more habits", "idea", bindings)
		const habits = await approvedIdea("similar", "Archive old habits", "planned", bindings)
		await approvedIdea("similar", "Apple Watch app", "idea", bindings)
		await new Install("similar", "iphone", "1", "US", bindings).vote(habits)
		const author = new Install("similar", "ipad", "1.16", "CA", bindings)
		const id = await author.idea("Bigger widget with all habits", "So I can see them all.")
		const health = await new Install("similar", "iphone", "1.16", "US", bindings).idea("Sync with Apple Health")

		const { body } = await admin("GET", "/similar", undefined, bindings)
		expect(body.waiting).toHaveLength(2)
		const waiting = body.waiting.find((entry: any) => entry.id === id)
		expect(waiting).toMatchObject({
			id,
			title: "Bigger widget with all habits",
			body: "So I can see them all.",
			author: author.voter.slice(0, 4),
			device: "ipad",
			country: "CA",
			version: "1.16",
		})
		expect(typeof waiting.createdAt).toBe("number")
		// widget and habit(s) beat habits alone
		expect(waiting.similar.map((entry: any) => entry.id)).toEqual([widget, habits])
		const other = body.waiting.find((entry: any) => entry.id === health)
		expect(other.similar.map((entry: any) => entry.title)).toEqual(["Apple Watch app"])
		expect(body.ideas.map((entry: any) => entry.status).sort()).toEqual(["idea", "idea", "planned"])
		// the voter id itself never leaves, just its first 4 characters
		expect(JSON.stringify(body)).not.toContain(author.voter)
	})

	it("is a 404 for an app that isn't on the list", async () => {
		expect((await admin("GET", "/notes")).status).toBe(404)
	})
})

describe("GET /admin/api/:app/ideas/:id", () => {
	it("lists voters, newest vote first, with last seen and the 30-day strip", async () => {
		const author = new Install("logged", "ipad", "1.15", "GR")
		const id = await author.idea("Search old entries")
		await admin("POST", `/logged/ideas/${id}/approve`)
		const regular = new Install("logged", "iphone", "1.16", "US")
		const gone = new Install("logged", "android", "1.12", "GB")
		const statsOff = new Install("logged", "android", "1.16", "DE")
		for (const install of [gone, statsOff, regular]) await install.vote(id)
		const now = Date.now()
		await db.prepare("update votes set created_at = ?2 where voter = ?1").bind(gone.voter, now - 40 * DAY).run()
		await db.prepare("update votes set created_at = ?2 where voter = ?1").bind(statsOff.voter, now - 39 * DAY).run()
		await db.prepare("update votes set created_at = ?2 where voter = ?1").bind(author.voter, now - 20 * DAY).run()
		await seedSeen("logged", regular.voter, [0, 1, 2, 29, 30, 45])
		await seedSeen("logged", author.voter, [3])
		await seedSeen("logged", gone.voter, [34, 60])

		const { status, body } = await admin("GET", `/logged/ideas/${id}`)
		expect(status).toBe(200)
		expect(body.idea).toMatchObject({ id, votes: 4, active: 2, author: author.voter.slice(0, 4) })
		expect(body.voters.map((v: any) => v.code)).toEqual(
			[regular, author, statsOff, gone].map((install) => install.voter.slice(0, 4)),
		)
		const [r, a, s, g] = body.voters
		expect(r).toMatchObject({ device: "iphone", country: "US", version: "1.16", lastSeen: daysAgo(0), posted: false })
		expect(a).toMatchObject({ device: "ipad", country: "GR", lastSeen: daysAgo(3), posted: true, votedAt: now - 20 * DAY })
		expect(s).toMatchObject({ device: "android", lastSeen: null, posted: false })
		expect(g).toMatchObject({ lastSeen: daysAgo(34), votedAt: now - 40 * DAY })

		// 30 days, oldest first: today is the last, 29 days ago the first, 30 days ago isn't in it
		expect(r.days).toHaveLength(30)
		const on = (days: boolean[]) => days.flatMap((day, i) => (day ? [29 - i] : []))
		expect(on(r.days)).toEqual([29, 2, 1, 0])
		expect(on(a.days)).toEqual([3])
		expect(on(s.days)).toEqual([])
		expect(on(g.days)).toEqual([])
		expect(JSON.stringify(body)).not.toContain(regular.voter)
	})

	it("is a 404 for an unknown idea or one in another app", async () => {
		const id = await approvedIdea("logged", "A Logged idea")
		expect((await admin("GET", `/kept/ideas/${id}`)).status).toBe(404)
		expect((await admin("GET", "/kept/ideas/abcdefghij")).status).toBe(404)
		expect((await admin("GET", "/kept/ideas/nope")).status).toBe(404)
		expect((await admin("GET", `/logged/ideas/${id}`)).status).toBe(200)
	})
})

describe("strip", () => {
	it("marks which of the last 30 utc days have a row, today last", () => {
		const now = Date.UTC(2026, 11, 11, 23, 59)
		const days = strip(["2026-12-11", "2026-11-12", "2026-11-11", "2026-12-01", "2027-01-01"], now)
		expect(days).toHaveLength(30)
		expect(days[29]).toBe(true)
		expect(days[0]).toBe(true)
		expect(days[29 - 10]).toBe(true)
		expect(days.filter(Boolean)).toHaveLength(3)
		expect(utcDay(now - 29 * DAY)).toBe("2026-11-12")
	})
})

describe("the admin api", () => {
	it("never shows a voter id beyond its code", async () => {
		const install = new Install()
		const id = await install.idea("Codes only")
		const overview = await admin("GET", "/kept")
		const detail = await admin("GET", `/kept/ideas/${id}`)
		expect(JSON.stringify(overview.body)).not.toContain(install.voter)
		expect(JSON.stringify(detail.body)).not.toContain(install.voter)
		expect(await traces(install.voter)).toEqual(["ideas", "votes", "voters"])
	})
})
