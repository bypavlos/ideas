// what's different per app (../src/apps.ts): cropped keeps no country, emails nobody, and drops the
// screenshots and logs of reports that were never closed after 90 days. the others don't change

import { createScheduledController } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import type { Bindings } from "../src/http"
import worker from "../src/index"
import { admin, DAY, db, Install, JPEG, PNG, voterRow } from "./helpers"

const countryOf = async (table: "bugs" | "voters", app: string, voter: string) =>
	(
		await db
			.prepare(`select country from ${table} where app = ?1 and ${table === "bugs" ? "reporter" : "voter"} = ?2`)
			.bind(app, voter)
			.first<{ country: string | null }>()
	)!.country

describe("cropped", () => {
	it("has a board and a bug form like the others", async () => {
		const install = new Install("cropped", "iphone", "1.1")
		const idea = await install.idea("Crop several at once")
		expect((await admin("POST", `/cropped/ideas/${idea}/approve`)).status).toBe(200)
		expect((await install.ideas()).map((entry) => entry.id)).toContain(idea)
		const bug = await install.bug({ body: "Cut too much off", logs: "crop 1206×2622" })
		expect((await install.screenshot(bug, PNG)).status).toBe(201)
		expect((await admin("GET", "/cropped/bugs")).body.repo).toBe("bypavlos/cropped")
		// its things aren't on another app's board
		expect((await new Install("kept").ideas()).map((entry) => entry.id)).not.toContain(idea)
		expect((await admin("GET", `/kept/bugs/${bug}`)).status).toBe(404)
	})

	it("keeps no country, which the others do", async () => {
		for (const [app, country] of [
			["cropped", null],
			["kept", "GR"],
		] as const) {
			const install = new Install(app)
			await install.idea("Something new")
			await install.bug()
			await install.seen()
			expect(await countryOf("voters", app, install.voter), app).toBe(country)
			expect(await countryOf("bugs", app, install.voter), app).toBe(country)
			const day = await db
				.prepare("select country from seen where app = ?1 and voter = ?2")
				.bind(app, install.voter)
				.first<{ country: string | null }>()
			expect(day!.country, app).toBe(country)
			// the rest of what comes with a call stays
			expect(await voterRow(app, install.voter)).toMatchObject({ device: "iphone", version: "1.16" })
		}
	})

	it("emails nobody when a report moves, and the admin page doesn't promise it", async () => {
		const sent: unknown[] = []
		const EMAIL = { send: async (message: unknown) => void sent.push(message) } as unknown as SendEmail
		const bindings: Partial<Bindings> = { EMAIL }
		for (const [app, emails] of [
			["cropped", false],
			["kept", true],
		] as const) {
			const id = await new Install(app).bug({ email: "me@example.com" })
			const before = sent.length
			const { body } = await admin("POST", `/${app}/bugs/${id}`, { status: "planned", note: "Found it" }, bindings)
			expect(sent.length - before, app).toBe(emails ? 1 : 0)
			expect(body.email, app).toEqual(emails ? { sent: true } : undefined)
			// the address is still there, for a question
			expect(body.bug, app).toMatchObject({ email: "me@example.com", hasEmail: true, emails })
			expect((await admin("GET", `/${app}/bugs`)).body.emails, app).toBe(emails)
		}
	})

	it("drops the screenshots and log of a report nobody closed after 90 days, and the others keep theirs", async () => {
		const now = Date.UTC(2026, 11, 12, 3, 30)
		const make = async (app: string, days: number, status = "new") => {
			const install = new Install(app)
			const id = await install.bug({ steps: "1. Crop it", logs: "crop: ok", email: "me@example.com" })
			await install.screenshot(id, PNG)
			await install.screenshot(id, JPEG, "image/jpeg")
			await db
				.prepare("update bugs set created_at = ?2, status_at = ?2, status = ?3 where id = ?1")
				.bind(id, now - days * DAY, status)
				.run()
			return id
		}
		const old = [await make("cropped", 91), await make("cropped", 200, "working")]
		const kept = [
			await make("cropped", 89),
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
		expect(await has(old[1]!)).toMatchObject({ steps: "1. Crop it", email: "me@example.com", status: "working" })
		for (const id of kept) expect(await has(id)).toMatchObject({ files: 2, logs: "crop: ok" })
	})
})
