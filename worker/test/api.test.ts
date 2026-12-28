// the app calls, /v1/:app/..., as the kits make them

import { describe, expect, it } from "vitest"
import {
	admin,
	approvedIdea,
	BASE,
	call,
	DAY,
	db,
	get,
	Install,
	traces,
	utcDay,
	voterRow,
} from "./helpers"

const idPattern = /^[a-z2-7]{10}$/

describe("every app call", () => {
	it("is a 404 for an app that isn't on the list", async () => {
		const install = new Install("notes")
		expect((await install.board()).status).toBe(404)
		expect((await install.post("A fine idea")).status).toBe(404)
		expect((await install.vote("abcdefghij")).status).toBe(404)
		expect((await install.unvote("abcdefghij")).status).toBe(404)
		expect((await install.report("abcdefghij")).status).toBe(404)
		expect((await install.seen()).status).toBe(404)
	})

	it("is a 400 without a lowercase uuid v4 in X-Ideas-Voter", async () => {
		const bad = [
			"",
			"not-a-uuid",
			"3F9A1B2C-1D2E-4F3A-8B4C-5D6E7F8A9B0C",
			// version 1
			"3f9a1b2c-1d2e-1f3a-8b4c-5d6e7f8a9b0c",
			"3f9a1b2c1d2e4f3a8b4c5d6e7f8a9b0c",
		]
		const install = new Install()
		const valid = install.voter
		for (const voter of [...bad, null]) {
			const request = (method: string, path: string, body?: unknown) =>
				call(
					new Request(`${BASE}/v1/kept${path}`, {
						method,
						headers: voter === null ? {} : { "X-Ideas-Voter": voter },
						body: body === undefined ? undefined : JSON.stringify(body),
					}),
				)
			expect((await request("GET", "/ideas")).status).toBe(400)
			expect((await request("POST", "/ideas", { title: "A fine idea" })).status).toBe(400)
			expect((await request("PUT", "/ideas/abcdefghij/vote")).status).toBe(400)
			expect((await request("DELETE", "/ideas/abcdefghij/vote")).status).toBe(400)
			expect((await request("POST", "/ideas/abcdefghij/report")).status).toBe(400)
			expect((await request("POST", "/seen")).status).toBe(400)
		}
		expect((await install.board()).status).toBe(200)
		expect(valid).toMatch(/^[0-9a-f-]{36}$/)
	})

	it("is a 405 for a method the path doesn't take, and a 404 for a path that isn't one", async () => {
		const install = new Install()
		expect((await install.send("PATCH", "/ideas")).status).toBe(405)
		expect((await install.send("GET", "/ideas/abcdefghij/vote")).status).toBe(405)
		expect((await install.send("GET", "/seen")).status).toBe(405)
		expect((await install.send("GET", "/nothing")).status).toBe(404)
		expect((await install.send("GET", "/ideas/abcdefghij")).status).toBe(404)
	})

	it("doesn't record a voter who only reads the board, in any table", async () => {
		await approvedIdea("kept", "Something to read about")
		const reader = new Install()
		const { status, body } = await reader.board()
		expect(status).toBe(200)
		expect(Array.isArray(body.ideas)).toBe(true)
		expect(await traces(reader.voter)).toEqual([])
		// nor one who checks in without having voted or posted
		expect((await reader.seen()).status).toBe(204)
		expect(await traces(reader.voter)).toEqual([])
	})
})

describe("GET /v1/:app/ideas", () => {
	// a board of its own, so nothing from other tests is on it
	const bindings = { APPS: "kept,logged,pooled,sorting" }
	const add = (title: string, status = "idea") => approvedIdea("sorting", title, status, bindings)

	it("sorts working, planned, ideas by votes, the voter's waiting ones, then done and declined by date", async () => {
		const reader = new Install("sorting", "ipad", "1.16", "US", bindings)
		const ideaFew = await add("Idea with one vote")
		const ideaMany = await add("Idea with two votes")
		const planned = await add("Planned thing", "planned")
		const working = await add("Working thing", "working")
		const doneOld = await add("Done a while ago", "done")
		const doneNew = await add("Done lately", "done")
		const declined = await add("Not doing that", "declined")
		const doneGone = await add("Done long ago", "done")
		const declinedGone = await add("Declined long ago", "declined")
		const now = Date.now()
		const setStatusAt = (id: string, at: number) =>
			db.prepare("update ideas set status_at = ?2 where id = ?1").bind(id, at).run()
		await setStatusAt(doneOld, now - 30 * DAY)
		await setStatusAt(doneNew, now - DAY)
		await setStatusAt(doneGone, now - 366 * DAY)
		await setStatusAt(declinedGone, now - 400 * DAY)

		for (const install of [new Install("sorting", "iphone", "1", "US", bindings), reader]) {
			expect((await install.vote(ideaMany)).status).toBe(200)
		}
		expect((await new Install("sorting", "iphone", "1", "US", bindings).vote(ideaFew)).status).toBe(200)
		const waiting = await reader.idea("My own waiting one")
		// someone else's waiting idea, rejected and merged ones never show
		await new Install("sorting", "iphone", "1", "US", bindings).idea("Someone else's idea")
		const rejected = await reader.idea("Rejected idea")
		await admin("POST", `/sorting/ideas/${rejected}/reject`, undefined, bindings)
		const merged = await new Install("sorting", "iphone", "1", "US", bindings).idea("Merged idea")
		await admin("POST", `/sorting/ideas/${merged}/merge`, { into: ideaMany }, bindings)

		const ideas = await reader.ideas()
		expect(ideas.map((idea) => idea.id)).toEqual([
			working,
			planned,
			ideaMany,
			ideaFew,
			waiting,
			doneNew,
			doneOld,
			declined,
		])
		expect(ideas.find((idea) => idea.id === ideaFew).votes).toBe(1)
		// two votes, and the merged idea's
		expect(ideas.find((idea) => idea.id === ideaMany)).toMatchObject({ votes: 3, voted: true })
	})

	it("gives each idea the contract's fields", async () => {
		const other = new Install()
		const id = await approvedIdea("kept", "Shortcuts and Siri")
		await admin("POST", `/kept/ideas/${id}`, { status: "done", note: "In 1.16.", shippedIn: "1.16" })
		const plain = await approvedIdea("kept", "Notes on a check-off")
		const voted = await other.vote(plain)

		const ideas = await other.ideas()
		const done = ideas.find((idea) => idea.id === id)
		expect(Object.keys(done)).toEqual([
			"id",
			"title",
			"body",
			"status",
			"votes",
			"voted",
			"note",
			"shippedIn",
			"createdAt",
			"statusAt",
			"history",
			"mine",
		])
		expect(done).toMatchObject({
			id,
			title: "Shortcuts and Siri",
			body: "",
			status: "done",
			votes: 0,
			voted: false,
			note: "In 1.16.",
			shippedIn: "1.16",
			mine: false,
		})
		expect(done.history.map((entry: any) => entry.status)).toEqual(["idea", "done"])
		expect(done.history[0].at).toBe(done.createdAt)
		expect(done.statusAt).toBe(done.history[1].at)

		const mine = ideas.find((idea) => idea.id === plain)
		expect(Object.keys(mine)).toEqual([
			"id",
			"title",
			"body",
			"status",
			"votes",
			"voted",
			"votedAt",
			"createdAt",
			"statusAt",
			"history",
			"mine",
		])
		expect(mine).toMatchObject({ status: "idea", votes: 1, voted: true, votedAt: voted.body.votedAt })
		expect(typeof mine.votedAt).toBe("number")
	})
})

describe("POST /v1/:app/ideas", () => {
	it("makes a waiting idea with the poster's vote, and a voter row", async () => {
		const install = new Install("logged", "android", "1.15", "DE")
		const before = Date.now()
		const { status, body } = await install.post("  Bigger widget with all habits  ", " Every habit. ")
		expect(status).toBe(201)
		const idea = body.idea
		expect(idea.id).toMatch(idPattern)
		expect(idea).toMatchObject({
			title: "Bigger widget with all habits",
			body: "Every habit.",
			status: "waiting",
			votes: 1,
			voted: true,
			history: [],
			mine: true,
		})
		expect(idea.votedAt).toBeGreaterThanOrEqual(before)
		expect(idea.createdAt).toBe(idea.votedAt)
		expect(idea.statusAt).toBe(idea.createdAt)
		expect(idea.note).toBeUndefined()
		expect(await voterRow("logged", install.voter)).toMatchObject({
			device: "android",
			version: "1.15",
			country: "DE",
		})
		const board = await install.ideas()
		expect(board.find((it) => it.id === idea.id)).toEqual(idea)
	})

	it("takes titles of 3 to 80 characters and bodies up to 600, and is a 400 otherwise", async () => {
		const bad: unknown[] = [
			{ title: "ab" },
			{ title: "  ab   " },
			{ title: "x".repeat(81) },
			{ title: "A fine idea", body: "x".repeat(601) },
			{ title: 42 },
			{ body: "no title" },
			{ title: "A fine idea", body: 7 },
			[],
			"not json",
		]
		for (const body of bad) {
			const install = new Install()
			const { status, body: answer } = await install.send("POST", "/ideas", body)
			expect(status, JSON.stringify(body)).toBe(400)
			expect(typeof answer.code).toBe("string")
			// a refused post leaves no voter behind
			expect(await voterRow("kept", install.voter)).toBeNull()
		}
		const good = [
			{ title: "abc" },
			{ title: "x".repeat(80), body: "y".repeat(600) },
			// characters, not utf-16 units
			{ title: "🙂".repeat(80), body: "🙂".repeat(600) },
			{ title: "No body at all", body: null },
		]
		for (const body of good) {
			expect((await new Install().send("POST", "/ideas", body)).status, JSON.stringify(body)).toBe(201)
		}
	})

	it("allows 3 waiting ideas at once, then 429", async () => {
		const install = new Install()
		for (let i = 0; i < 3; i++) await install.idea(`Waiting idea ${i}`)
		const { status, body } = await install.post("One too many")
		expect(status).toBe(429)
		expect(body.code).toBe("too_many_waiting")
		// once one is approved there's room again
		const waiting = (await install.ideas()).filter((idea) => idea.status === "waiting")
		await admin("POST", `/kept/ideas/${waiting[0].id}/approve`)
		expect((await install.post("Now there's room")).status).toBe(201)
	})

	it("allows 5 posts a day, then 429, rejected and approved ones counting too", async () => {
		const install = new Install()
		for (let i = 0; i < 5; i++) {
			const id = await install.idea(`Post number ${i}`)
			await admin("POST", `/kept/ideas/${id}/${i % 2 ? "approve" : "reject"}`)
		}
		const { status, body } = await install.post("The sixth today")
		expect(status).toBe(429)
		expect(body.code).toBe("too_many_posts")
		// another app is another board, with its own limits
		const logged = new Install("logged")
		logged.voter = install.voter
		expect((await logged.post("Fine in Logged")).status).toBe(201)
	})
})

describe("waiting ideas", () => {
	it("only show to their author, who can vote on them, while others get a 404", async () => {
		const author = new Install()
		const other = new Install()
		const id = await author.idea("Sync with Apple Health")

		const mine = (await author.ideas()).find((idea) => idea.id === id)
		expect(mine).toMatchObject({ status: "waiting", mine: true, voted: true, votes: 1 })
		expect((await other.ideas()).some((idea) => idea.id === id)).toBe(false)

		expect((await other.vote(id)).status).toBe(404)
		expect((await other.unvote(id)).status).toBe(404)
		expect((await other.report(id)).status).toBe(404)
		expect(await voterRow("kept", other.voter)).toBeNull()

		const again = await author.vote(id)
		expect(again.status).toBe(200)
		expect(again.body).toEqual({ votes: 1, voted: true, votedAt: mine.votedAt })
		expect((await author.unvote(id)).body).toEqual({ votes: 0, voted: false })
		expect((await author.vote(id)).body).toMatchObject({ votes: 1, voted: true })
	})
})

describe("PUT and DELETE /v1/:app/ideas/:id/vote", () => {
	it("votes and takes a vote back, both idempotent", async () => {
		const id = await approvedIdea("kept", "Pause a habit for a trip")
		const install = new Install()
		const first = await install.vote(id)
		expect(first.status).toBe(200)
		expect(Object.keys(first.body)).toEqual(["votes", "voted", "votedAt"])
		expect(first.body).toMatchObject({ votes: 1, voted: true })
		const second = await install.vote(id)
		expect(second.body).toEqual(first.body)
		expect((await new Install().vote(id)).body.votes).toBe(2)

		const back = await install.unvote(id)
		expect(back.status).toBe(200)
		expect(back.body).toEqual({ votes: 1, voted: false })
		expect((await install.unvote(id)).body).toEqual({ votes: 1, voted: false })
	})

	it("is a 409 on done and declined ideas, and a 404 on unknown, rejected, merged or other apps' ones", async () => {
		const install = new Install()
		const done = await approvedIdea("kept", "Done thing", "done")
		const declined = await approvedIdea("kept", "Declined thing", "declined")
		for (const id of [done, declined]) {
			expect((await install.vote(id)).status).toBe(409)
			expect((await install.unvote(id)).status).toBe(409)
		}

		const target = await approvedIdea("kept", "Merge target")
		const author = new Install()
		const rejected = await author.idea("To be rejected")
		const merged = await author.idea("To be merged")
		await admin("POST", `/kept/ideas/${rejected}/reject`)
		await admin("POST", `/kept/ideas/${merged}/merge`, { into: target })
		const logged = await approvedIdea("logged", "A Logged idea")
		for (const id of ["abcdefghij", "not-an-id", rejected, merged, logged]) {
			expect((await install.vote(id)).status, id).toBe(404)
			expect((await install.unvote(id)).status, id).toBe(404)
			expect((await author.vote(id)).status, id).toBe(404)
		}
	})

	it("updates the voter row on a vote, and leaves it alone when a vote is taken back", async () => {
		const id = await approvedIdea("logged", "Export my history")
		const install = new Install("logged", "iphone", "1.15", "US")
		await install.vote(id)
		expect(await voterRow("logged", install.voter)).toMatchObject({
			device: "iphone",
			version: "1.15",
			country: "US",
			vote_day: utcDay(Date.now()),
			vote_count: 1,
		})
		const later = new Install("logged", "ipad", "1.16", "GB")
		later.voter = install.voter
		await later.unvote(id)
		expect(await voterRow("logged", install.voter)).toMatchObject({
			device: "iphone",
			version: "1.15",
			country: "US",
			vote_count: 1,
		})
		await later.vote(id)
		expect(await voterRow("logged", install.voter)).toMatchObject({
			device: "ipad",
			version: "1.16",
			country: "GB",
			vote_count: 2,
		})
	})

	it("drops a device or version that isn't one, rather than refusing", async () => {
		const id = await approvedIdea("kept", "Odd headers")
		const install = new Install("kept", "toaster", "x".repeat(17), null)
		expect((await install.vote(id)).status).toBe(200)
		expect(await voterRow("kept", install.voter)).toMatchObject({
			device: null,
			version: null,
			country: null,
		})
	})

	it("allows 100 votes a day per app, then 429", async () => {
		const id = await approvedIdea("kept", "Vote toggling")
		const install = new Install()
		for (let i = 0; i < 100; i++) {
			expect((await install.vote(id)).status).toBe(200)
			expect((await install.unvote(id)).status).toBe(200)
		}
		const { status, body } = await install.vote(id)
		expect(status).toBe(429)
		expect(body.code).toBe("too_many_votes")
		// taking votes back is never limited
		expect((await install.unvote(id)).status).toBe(200)
		// a new day starts over
		await db
			.prepare("update voters set vote_day = ?3 where app = ?1 and voter = ?2")
			.bind("kept", install.voter, utcDay(Date.now() - DAY))
			.run()
		expect((await install.vote(id)).status).toBe(200)
		expect((await voterRow("kept", install.voter))?.vote_count).toBe(1)
	})
})

describe("POST /v1/:app/ideas/:id/report", () => {
	it("is a 204, one per voter per idea", async () => {
		const id = await approvedIdea("kept", "Something reportable")
		const install = new Install()
		expect((await install.report(id, { reason: "spam" })).status).toBe(204)
		expect((await install.report(id, { reason: "spam again" })).status).toBe(204)
		expect((await new Install().report(id)).status).toBe(204)
		// the first install's report first (both can land in the same millisecond)
		const { results } = await db
			.prepare("select voter, reason from reports where idea = ?1 order by voter = ?2 desc")
			.bind(id, install.voter)
			.all()
		expect(results).toEqual([
			{ voter: install.voter, reason: "spam" },
			expect.objectContaining({ reason: null }),
		])
		expect(await voterRow("kept", install.voter)).not.toBeNull()
		const overview = await admin("GET", "/kept")
		expect(overview.body.ideas.find((idea: any) => idea.id === id).reports).toBe(2)
	})

	it("is a 400 for a reason past 200 characters or not text, and a 404 for an unknown idea", async () => {
		const id = await approvedIdea("kept", "Another reportable one")
		const install = new Install()
		expect((await install.report(id, { reason: "x".repeat(201) })).status).toBe(400)
		expect((await install.report(id, { reason: 5 })).status).toBe(400)
		expect((await install.report(id, "nope")).status).toBe(400)
		expect((await install.report("abcdefghij", { reason: "spam" })).status).toBe(404)
		expect(await voterRow("kept", install.voter)).toBeNull()
		expect((await install.report(id, { reason: "x".repeat(200) })).status).toBe(204)
	})
})

describe("POST /v1/:app/seen", () => {
	const seenRows = (app: string, voter: string) =>
		db
			.prepare("select day, version, device, country from seen where app = ?1 and voter = ?2")
			.bind(app, voter)
			.all()
			.then((result) => result.results)

	it("is a 204 always, and stores a day only for a voter who voted or posted", async () => {
		const id = await approvedIdea("logged", "Photos in an entry")
		const install = new Install("logged", "iphone", "1.15", "GR")
		expect((await install.seen()).status).toBe(204)
		expect(await seenRows("logged", install.voter)).toEqual([])

		await install.vote(id)
		expect((await install.seen()).status).toBe(204)
		const today = utcDay(Date.now())
		expect(await seenRows("logged", install.voter)).toEqual([
			{ day: today, version: "1.15", device: "iphone", country: "GR" },
		])
		// one row a day, the latest version
		install.version = "1.16"
		expect((await install.seen()).status).toBe(204)
		expect(await seenRows("logged", install.voter)).toEqual([
			{ day: today, version: "1.16", device: "iphone", country: "GR" },
		])
		// and never in another app's board
		const pooled = new Install("pooled")
		pooled.voter = install.voter
		expect((await pooled.seen()).status).toBe(204)
		expect(await seenRows("pooled", install.voter)).toEqual([])
	})

	it("stores a day for a voter who only posted, and not after the last vote is taken back", async () => {
		const poster = new Install("logged")
		const id = await poster.idea("An entry for a few days")
		await poster.unvote(id)
		await poster.seen()
		expect(await seenRows("logged", poster.voter)).toHaveLength(1)

		const target = await approvedIdea("logged", "A short-lived vote")
		const voter = new Install("logged")
		await voter.vote(target)
		await voter.unvote(target)
		await voter.seen()
		expect(await seenRows("logged", voter.voter)).toEqual([])
	})

	it("never makes or changes a voter row", async () => {
		const id = await approvedIdea("logged", "Seen and voters")
		const install = new Install("logged", "iphone", "1.15", "GR")
		await install.vote(id)
		const later = new Install("logged", "ipad", "1.17", "US")
		later.voter = install.voter
		await later.seen()
		expect(await voterRow("logged", install.voter)).toMatchObject({ device: "iphone", version: "1.15", country: "GR" })
	})
})

describe("the public and index pages", () => {
	it("answer GET only", async () => {
		expect((await get("/")).status).toBe(200)
		expect((await call(new Request(`${BASE}/kept`, { method: "POST" }))).status).toBe(405)
		expect((await get("/notes")).status).toBe(404)
	})
})
