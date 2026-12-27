// blocking a sender: what the admin does, and what a blocked install can and can't do then

import { describe, expect, it } from "vitest"
import { admin, approvedIdea, db, Install, PNG, traces, voterRow } from "./helpers"

const blockAuthor = (app: string, idea: string) => admin("POST", `/${app}/ideas/${idea}/block`)
const reportsOf = async (app: string, idea: string) =>
	(await admin("GET", `/${app}/ideas/${idea}`)).body.reports as any[]
const blockedOf = async (app: string) => (await admin("GET", `/${app}`)).body.blocked as any[]
const count = (table: string, app: string, voter: string) =>
	db
		.prepare(`select count(*) as n from ${table} where app = ?1 and ${table === "ideas" ? "author" : "voter"} = ?2`)
		.bind(app, voter)
		.first<{ n: number }>()
		.then((row) => row!.n)

/** an install with an idea on the board, blocked for it */
async function blockedInstall(app = "kept") {
	const install = new Install(app)
	const idea = await install.idea("Something to block for")
	await admin("POST", `/${app}/ideas/${idea}/approve`)
	const { status, body } = await blockAuthor(app, idea)
	expect(status).toBe(200)
	return { install, idea, sender: body.sender as string }
}

const REFUSED = { status: 403, body: { code: "blocked", message: expect.any(String) } }

describe("a blocked sender", () => {
	it("can't post, vote or report an idea, and nothing of it is stored", async () => {
		const other = await approvedIdea("kept", "Someone else's idea")
		const { install } = await blockedInstall()
		const row = await voterRow("kept", install.voter)
		install.version = "9.9"

		expect(await install.post("One more")).toEqual(REFUSED)
		expect(await install.vote(other)).toEqual(REFUSED)
		expect(await install.report(other, { reason: "spam" })).toEqual(REFUSED)

		expect(await count("ideas", "kept", install.voter)).toBe(1)
		expect(await count("votes", "kept", install.voter)).toBe(1)
		expect(await reportsOf("kept", other)).toEqual([])
		expect(await voterRow("kept", install.voter)).toEqual(row)
		expect((await install.ideas()).find((idea) => idea.id === other)).toMatchObject({ votes: 0, voted: false })
	})

	it("keeps what it sent before, reads the board, and can take a vote back but not give it again", async () => {
		const { install, idea } = await blockedInstall()
		const before = (await install.ideas()).find((entry) => entry.id === idea)
		expect(before).toMatchObject({ status: "idea", votes: 1, voted: true, mine: true })
		// a repeat of a vote it has changes nothing, so it's answered as always
		expect(await install.vote(idea)).toEqual({
			status: 200,
			body: { votes: 1, voted: true, votedAt: before.votedAt },
		})
		expect(await install.unvote(idea)).toEqual({ status: 200, body: { votes: 0, voted: false } })
		expect(await install.vote(idea)).toEqual(REFUSED)
		expect((await install.seen()).status).toBe(204)
	})

	it("still gets the other answers where they fit: a bad idea, a closed one, one that's gone", async () => {
		const done = await approvedIdea("kept", "Done already", "done")
		const { install } = await blockedInstall()
		expect((await install.post("x")).status).toBe(400)
		expect((await install.vote(done)).body.code).toBe("closed")
		expect((await install.vote("abcdefghij")).status).toBe(404)
		expect((await install.report("abcdefghij")).status).toBe(404)
	})

	it("can still report bugs, with a screenshot, and follow them", async () => {
		const { install } = await blockedInstall()
		const bug = await install.bug({ body: "The widget is blank" })
		expect((await install.screenshot(bug, PNG)).status).toBe(201)
		expect(await install.bugs()).toEqual([expect.objectContaining({ id: bug, screenshots: 1, mine: true })])
	})

	it("is blocked in that app only, and nobody else is", async () => {
		const { install } = await blockedInstall("kept")
		const elsewhere = new Install("cropped")
		elsewhere.voter = install.voter
		expect((await elsewhere.post("The same id in another app")).status).toBe(201)
		expect((await new Install("kept").post("Someone else in the same app")).status).toBe(201)
		expect((await blockedOf("cropped")).length).toBe(0)
	})

	it("gets through again once it's unblocked", async () => {
		const other = await approvedIdea("kept", "To vote on later")
		const { install, sender } = await blockedInstall()
		expect((await install.vote(other)).status).toBe(403)
		expect(await admin("DELETE", `/kept/blocked/${sender}`)).toEqual({ status: 200, body: { ok: true } })
		expect((await install.vote(other)).status).toBe(200)
		expect((await install.report(other)).status).toBe(204)
		expect((await install.post("Back again")).status).toBe(201)
		expect((await blockedOf("kept")).some((entry) => entry.sender === sender)).toBe(false)
	})
})

describe("POST /admin/api/:app/ideas/:id/block", () => {
	it("blocks who posted a waiting idea, once, and the idea stays where it is", async () => {
		const install = new Install("logged", "iphone", "1.2")
		const id = await install.idea("Waiting and rude")
		const first = await blockAuthor("logged", id)
		expect(first).toEqual({
			status: 200,
			body: { sender: expect.stringMatching(/^[0-9a-f]{16}$/), code: install.voter.slice(0, 4) },
		})
		const [entry] = await blockedOf("logged")
		expect(entry).toEqual({
			...first.body,
			device: "iphone",
			country: "GR",
			version: "1.2",
			blockedAt: expect.any(Number),
		})
		expect(await blockAuthor("logged", id)).toEqual(first)
		expect(await blockedOf("logged")).toEqual([entry])

		const { body } = await admin("GET", "/logged")
		expect(body.waiting).toEqual([expect.objectContaining({ id, blockedAuthor: entry.sender })])
		const approved = await admin("POST", `/logged/ideas/${id}/approve`)
		expect(approved.body.idea.blockedAuthor).toBe(entry.sender)
		await admin("DELETE", `/logged/blocked/${entry.sender}`)
		expect((await admin("GET", `/logged/ideas/${id}`)).body.idea.blockedAuthor).toBeNull()
	})

	it("blocks who sent a report of an idea, and not who posted it", async () => {
		const [author, reporter, bystander] = [new Install(), new Install("kept", "ipad", "1.17"), new Install()]
		const id = await author.idea("Reported for nothing")
		await admin("POST", `/kept/ideas/${id}/approve`)
		await reporter.report(id, { reason: "rude words here" })
		await bystander.report(id)

		const reports = await reportsOf("kept", id)
		expect(reports).toHaveLength(2)
		const rude = reports.find((report) => report.reason === "rude words here")
		expect(rude).toEqual({
			sender: expect.stringMatching(/^[0-9a-f]{16}$/),
			code: reporter.voter.slice(0, 4),
			device: "ipad",
			country: "GR",
			version: "1.17",
			reason: "rude words here",
			reportedAt: expect.any(Number),
			blocked: false,
		})
		expect(await admin("POST", `/kept/ideas/${id}/block`, { report: rude.sender })).toEqual({
			status: 200,
			body: { sender: rude.sender, code: rude.code },
		})
		const after = await reportsOf("kept", id)
		expect(after.filter((report) => report.blocked).map((report) => report.sender)).toEqual([rude.sender])
		expect((await reporter.post("Not anymore")).status).toBe(403)
		expect((await author.post("Another one")).status).toBe(201)
		expect((await bystander.post("Me too")).status).toBe(201)
	})

	it("still knows who posted a rejected idea", async () => {
		const install = new Install()
		const id = await install.idea("Rejected first")
		await admin("POST", `/kept/ideas/${id}/reject`)
		expect((await blockAuthor("kept", id)).status).toBe(200)
		expect((await install.post("Again")).status).toBe(403)
	})

	it("is refused when there's nobody to block", async () => {
		const mine = await approvedIdea("kept", "Added by the admin")
		const install = new Install()
		const theirs = await install.idea("Not reported by anyone")
		expect(await blockAuthor("kept", mine)).toMatchObject({ status: 409, body: { code: "no_sender" } })
		expect((await blockAuthor("kept", "abcdefghij")).status).toBe(404)
		expect((await blockAuthor("cropped", theirs)).status).toBe(404)
		const report = (value: unknown) => admin("POST", `/kept/ideas/${theirs}/block`, { report: value })
		expect((await report("0123456789abcdef")).status).toBe(404)
		expect((await report(install.voter)).status).toBe(400)
		expect((await report(null)).status).toBe(400)
		expect((await admin("GET", `/kept/ideas/${theirs}/block`)).status).toBe(405)
		expect((await install.post("Not blocked by any of it")).status).toBe(201)
	})
})

describe("DELETE /admin/api/:app/blocked/:sender", () => {
	it("is a 404 for a sender who isn't blocked there, and takes no other method", async () => {
		const { install, sender } = await blockedInstall()
		expect((await admin("DELETE", "/kept/blocked/0123456789abcdef")).status).toBe(404)
		expect((await admin("DELETE", `/kept/blocked/${install.voter}`)).status).toBe(404)
		expect((await admin("DELETE", `/cropped/blocked/${sender}`)).status).toBe(404)
		expect((await admin("GET", `/kept/blocked/${sender}`)).status).toBe(405)
		expect((await admin("DELETE", "/kept/blocked")).status).toBe(404)
		expect((await install.post("Still blocked")).status).toBe(403)
	})
})

describe("a blocked sender's id", () => {
	it("is only in the blocked table on top of what was there, and never on the admin page", async () => {
		const { install, idea, sender } = await blockedInstall()
		const other = await approvedIdea("kept", "Reported by the same one")
		await admin("DELETE", `/kept/blocked/${sender}`)
		await install.report(other, { reason: "spam" })
		const answer = await admin("POST", `/kept/ideas/${other}/block`, { report: sender })
		expect(answer.body.sender).toBe(sender)
		for (const path of ["/kept", `/kept/ideas/${idea}`, `/kept/ideas/${other}`]) {
			expect(JSON.stringify((await admin("GET", path)).body)).not.toContain(install.voter)
		}
		expect(JSON.stringify(answer.body)).not.toContain(install.voter)
		expect((await traces(install.voter)).sort()).toEqual(["blocked", "ideas", "reports", "voters", "votes"])
		await admin("DELETE", `/kept/blocked/${sender}`)
		expect(await traces(install.voter)).not.toContain("blocked")
	})
})
