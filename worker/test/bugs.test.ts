// bug reports from the apps: sending one, screenshots, and the list a device pool sees

import { describe, expect, it } from "vitest"
import { LOGS_MAX_BYTES, SCREENSHOT_MAX_BYTES, titleOf } from "../src/bugs"
import { admin, db, Install, JPEG, PNG, poolTag } from "./helpers"

const row = (id: string) =>
	db.prepare("select * from bugs where id = ?1").bind(id).first<Record<string, any>>()

describe("sending a report", () => {
	it("stores the report, and answers with what the sender may see", async () => {
		const install = new Install()
		install.pool = poolTag()
		const { status, body } = await install.sendBug({
			body: "Checking off a habit on the widget\ndoesn't show in the app until a restart",
			steps: "1. check off on the widget\n2. open the app",
			email: " someone@example.com ",
			logs: "12:00 widget tapped\n12:01 app opened",
			device: { name: "Purple Daisy", model: "iPhone 15 Pro", os: "iOS 26.2", build: 457, poolSize: 3 },
		})
		expect(status).toBe(201)
		expect(body.bug).toMatchObject({
			title: "Checking off a habit on the widget",
			steps: "1. check off on the widget\n2. open the app",
			status: "new",
			deviceName: "Purple Daisy",
			screenshots: 0,
			mine: true,
		})
		expect(body.bug.history).toEqual([{ status: "new", at: body.bug.createdAt }])
		// what only the admin sees stays out of the answer
		for (const key of ["email", "logs", "device", "issue", "pool", "reporter"]) expect(body.bug).not.toHaveProperty(key)

		const stored = await row(body.bug.id)
		expect(stored).toMatchObject({
			app: "kept",
			email: "someone@example.com",
			reporter: install.voter,
			pool: install.pool,
			version: "1.16",
			country: "GR",
			logs: "12:00 widget tapped\n12:01 app opened",
			issue: null,
		})
		expect(JSON.parse(stored!.device)).toEqual({
			name: "Purple Daisy",
			model: "iPhone 15 Pro",
			os: "iOS 26.2",
			build: "457",
			poolSize: "3",
		})
	})

	it("refuses a report without enough text, a bad email or overlong steps", async () => {
		const install = new Install()
		expect((await install.sendBug("not json")).body.code).toBe("bad_body")
		expect((await install.sendBug({})).body.code).toBe("bad_bug")
		expect((await install.sendBug({ body: " a " })).body.code).toBe("bad_bug")
		expect((await install.sendBug({ body: "x".repeat(2001) })).status).toBe(400)
		expect((await install.sendBug({ body: "It crashes", email: "nope" })).body.code).toBe("bad_bug")
		expect((await install.sendBug({ body: "It crashes", steps: "x".repeat(2001) })).status).toBe(400)
		expect((await install.sendBug({ body: "It crashes", logs: 12 })).status).toBe(400)
		expect((await install.sendBug({ body: "It crashes", email: "", steps: null })).status).toBe(201)
	})

	it("keeps simple device data and drops the rest", async () => {
		const install = new Install()
		const id = await install.bug({
			device: { model: "Pixel 9", "bad key": "x", long: "x".repeat(201), nested: { a: 1 }, empty: " ", on: true },
		})
		expect(JSON.parse((await row(id))!.device)).toEqual({ model: "Pixel 9", on: "true" })
		const none = await install.bug({ device: ["not", "an", "object"] })
		expect((await row(none))!.device).toBe("{}")
	})

	it("keeps the newest part of logs that are too long", async () => {
		const install = new Install()
		const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i} ${"·".repeat(10)}`).join("\n")
		const id = await install.bug({ logs: lines })
		const logs = (await row(id))!.logs as string
		expect(new TextEncoder().encode(logs).length).toBeLessThanOrEqual(LOGS_MAX_BYTES + 30)
		expect(logs.startsWith("[older lines left out]\nline ")).toBe(true)
		expect(logs.endsWith("line 19999 ··········")).toBe(true)
	})

	it("makes a title from the first line, cut at a word", () => {
		expect(titleOf("\n  Crash on launch  \nmore")).toBe("Crash on launch")
		const long = titleOf(`${"word ".repeat(30)}end`)
		expect([...long].length).toBeLessThanOrEqual(80)
		expect(long.endsWith("word…")).toBe(true)
	})

	it("takes 5 reports a day from an install", async () => {
		const install = new Install()
		for (let i = 0; i < 5; i++) await install.bug()
		const { status, body } = await install.sendBug({ body: "One more" })
		expect(status).toBe(429)
		expect(body.code).toBe("too_many_reports")
		expect((await new Install().sendBug({ body: "Someone else's" })).status).toBe(201)
	})
})

describe("the reports a device pool sees", () => {
	it("shows a pool its devices' reports, newest first, and nobody else's", async () => {
		const pool = poolTag()
		const phone = new Install()
		phone.pool = pool
		const tablet = new Install("kept", "ipad")
		tablet.pool = pool
		const stranger = new Install()
		stranger.pool = poolTag()

		const first = await phone.bug({ body: "First problem" })
		const second = await tablet.bug({ body: "Second problem" })
		const theirs = await stranger.bug({ body: "Not in the pool" })

		const seen = await phone.bugs()
		expect(seen.map((bug) => bug.id)).toEqual([second, first])
		expect(seen.map((bug) => bug.mine)).toEqual([false, true])
		expect((await tablet.bugs()).map((bug) => bug.id)).toEqual([second, first])
		expect((await stranger.bugs()).map((bug) => bug.id)).toEqual([theirs])
		// in logged, the same pool has nothing yet
		const logged = new Install("logged")
		logged.pool = pool
		expect(await logged.bugs()).toEqual([])
	})

	it("shows an install out of a pool only its own, and ignores a malformed pool", async () => {
		const pool = poolTag()
		const inPool = new Install()
		inPool.pool = pool
		const theirs = await inPool.bug()
		const alone = new Install()
		const mine = await alone.bug()
		expect((await alone.bugs()).map((bug) => bug.id)).toEqual([mine])
		alone.pool = "ABC"
		expect((await alone.bugs()).map((bug) => bug.id)).toEqual([mine])
		alone.pool = pool
		expect((await alone.bugs()).map((bug) => bug.id)).toEqual([mine, theirs])
	})

	it("still shows the pool's older reports after its key changes", async () => {
		const before = poolTag()
		const after = poolTag()
		const phone = new Install()
		const watch = new Install()
		phone.pool = before
		watch.pool = before
		const old = await phone.bug({ body: "From before the new key" })

		// the new key: the watch has moved on, the phone hasn't opened the list yet
		watch.pool = after
		expect(await watch.bugs()).toEqual([])
		phone.pool = after
		expect((await phone.bugs()).map((bug) => bug.id)).toEqual([old])
		expect((await watch.bugs()).map((bug) => bug.id)).toEqual([old])
	})

	it("shows the status, the note and the version it was fixed in, as the admin sets them", async () => {
		const install = new Install()
		const id = await install.bug()
		await admin("POST", `/kept/bugs/${id}`, { status: "fixed", note: "Thanks, found it.", shippedIn: "1.17" })
		const [bug] = await install.bugs()
		expect(bug).toMatchObject({ id, status: "fixed", note: "Thanks, found it.", shippedIn: "1.17" })
		expect(bug.history.map((entry: any) => entry.status)).toEqual(["new", "fixed"])
		expect(bug).not.toHaveProperty("issue")
	})
})

describe("screenshots", () => {
	it("takes up to 3 pngs or jpegs from the sender", async () => {
		const install = new Install()
		const id = await install.bug()
		expect(await install.screenshot(id, PNG)).toEqual({ status: 201, body: { screenshots: 1 } })
		expect((await install.screenshot(id, JPEG, "image/jpeg")).body.screenshots).toBe(2)
		expect((await install.screenshot(id, PNG)).body.screenshots).toBe(3)
		const fourth = await install.screenshot(id, PNG)
		expect(fourth.status).toBe(409)
		expect(fourth.body.code).toBe("too_many_screenshots")
		expect((await install.bugs())[0].screenshots).toBe(3)
	})

	it("refuses other files, big ones, other installs and late ones", async () => {
		const install = new Install()
		const id = await install.bug()
		const gif = new TextEncoder().encode("GIF89a........")
		expect((await install.screenshot(id, gif, "image/gif")).status).toBe(415)
		const big = new Uint8Array(SCREENSHOT_MAX_BYTES + 1)
		big.set(PNG)
		expect((await install.screenshot(id, big)).status).toBe(413)
		expect((await new Install().screenshot(id, PNG)).status).toBe(404)
		expect((await install.screenshot("aaaaaaaaaa", PNG)).status).toBe(404)
		await db.prepare("update bugs set created_at = created_at - 2 * 3600000 where id = ?1").bind(id).run()
		const late = await install.screenshot(id, PNG)
		expect(late.status).toBe(409)
		expect(late.body.code).toBe("too_late")
	})
})
