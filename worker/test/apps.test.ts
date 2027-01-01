// what's different per app (../src/apps.ts): cropped and tracked keep no country, and drop the
// screenshots and logs of reports that were never closed after 90 days. kept keeps no country.
// the others don't change

import { createScheduledController } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import worker from "../src/index"
import { admin, DAY, db, Install, JPEG, PNG, utcDay, voterRow } from "./helpers"

const countryOf = async (table: "bugs" | "voters", app: string, voter: string) =>
	(
		await db
			.prepare(`select country from ${table} where app = ?1 and ${table === "bugs" ? "reporter" : "voter"} = ?2`)
			.bind(app, voter)
			.first<{ country: string | null }>()
	)!.country

describe.each(["cropped", "tracked"])("%s", (app) => {
	it("has a board and a bug form like the others", async () => {
		const install = new Install(app, "iphone", "1.1")
		const idea = await install.idea(`Something ${app} could do`)
		expect((await admin("POST", `/${app}/ideas/${idea}/approve`)).status).toBe(200)
		expect((await install.ideas()).map((entry) => entry.id)).toContain(idea)
		const bug = await install.bug({ body: "Did too much", logs: "opened: ok" })
		expect((await install.screenshot(bug, PNG)).status).toBe(201)
		expect((await admin("GET", `/${app}/bugs`)).body.repo).toBe(`bypavlos/${app}`)
		// its things aren't on another app's board
		expect((await new Install("kept").ideas()).map((entry) => entry.id)).not.toContain(idea)
		expect((await admin("GET", `/kept/bugs/${bug}`)).status).toBe(404)
	})

	it("keeps no country, which the others do", async () => {
		for (const [name, country] of [
			[app, null],
			["logged", "GR"],
		] as const) {
			const install = new Install(name)
			await install.idea("Something new")
			await install.bug()
			await install.seen()
			expect(await countryOf("voters", name, install.voter), name).toBe(country)
			expect(await countryOf("bugs", name, install.voter), name).toBe(country)
			const day = await db
				.prepare("select country from seen where app = ?1 and voter = ?2")
				.bind(name, install.voter)
				.first<{ country: string | null }>()
			expect(day!.country, name).toBe(country)
			// the rest of what comes with a call stays
			expect(await voterRow(name, install.voter)).toMatchObject({ device: "iphone", version: "1.16" })
		}
	})

	it("drops the screenshots and log of a report nobody closed after 90 days, and the others keep theirs", async () => {
		const now = Date.UTC(2026, 11, 12, 3, 30)
		const make = async (name: string, days: number, status = "new") => {
			const install = new Install(name)
			const id = await install.bug({ steps: "1. Open it", logs: "opened: ok", email: "me@example.com" })
			await install.screenshot(id, PNG)
			await install.screenshot(id, JPEG, "image/jpeg")
			await db
				.prepare("update bugs set created_at = ?2, status_at = ?2, status = ?3 where id = ?1")
				.bind(id, now - days * DAY, status)
				.run()
			return id
		}
		const old = [await make(app, 91), await make(app, 200, "working")]
		const kept = [
			await make(app, 89),
			await make("kept", 91),
			await make("kept", 400, "working"),
			await make("logged", 91),
			await make("pooled", 91, "planned"),
		]
		await worker.scheduled(createScheduledController({ scheduledTime: now, cron: "30 3 * * *" }), env)

		const has = async (id: string) =>
			db
				.prepare(
					`select (select count(*) from bug_files where bug = b.id) as files, logs, steps, email, status
					from bugs b where id = ?1`,
				)
				.bind(id)
				.first()
		for (const id of old) expect(await has(id)).toMatchObject({ files: 0, logs: null })
		// what was written stays, and so does the status: it isn't closed
		expect(await has(old[1]!)).toMatchObject({ steps: "1. Open it", email: "me@example.com", status: "working" })
		for (const id of kept) expect(await has(id)).toMatchObject({ files: 2, logs: "opened: ok" })
	})
})

describe("kept", () => {
	it("keeps no country, and the rest as before: the days, last seen and active votes too", async () => {
		const install = new Install("kept", "iphone", "1.17", "GR")
		const idea = await install.idea("Bigger widget")
		await admin("POST", `/kept/ideas/${idea}/approve`)
		const bug = await install.bug({ logs: "sync: ok" })
		expect(await install.seen()).toEqual({ status: 204, body: null })

		const days = await db
			.prepare("select day, version, device, country from seen where app = 'kept' and voter = ?1")
			.bind(install.voter)
			.all()
		expect(days.results).toEqual([{ day: utcDay(Date.now()), version: "1.17", device: "iphone", country: null }])
		expect(await countryOf("voters", "kept", install.voter)).toBeNull()
		expect(await countryOf("bugs", "kept", install.voter)).toBeNull()

		expect(await voterRow("kept", install.voter)).toMatchObject({ device: "iphone", version: "1.17" })
		const { body } = await admin("GET", `/kept/ideas/${idea}`)
		expect(body.idea).toMatchObject({ votes: 1, active: 1 })
		expect(body.voters[0]).toMatchObject({ country: null, lastSeen: utcDay(Date.now()) })
		expect((await admin("GET", `/kept/bugs/${bug}`)).body.bug).toMatchObject({ version: "1.17", country: null })
	})
})
