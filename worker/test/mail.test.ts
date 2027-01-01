// the address someone leaves on a bug report: nothing is ever sent to it, the stop links in the emails
// the board used to send still work, and how long it stays

import { createScheduledController } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import worker from "../src/index"
import { admin, BASE, call, DAY, db, get, Install, stopLink } from "./helpers"

const stored = (id: string) =>
	db.prepare("select email, email_token from bugs where id = ?1").bind(id).first<{
		email: string | null
		email_token: string | null
	}>()

function post(url: string, body = "List-Unsubscribe=One-Click") {
	return call(
		new Request(url, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body,
		}),
	)
}

describe("a report with an address", () => {
	it("emails nobody when it moves or gets a note, and keeps the address for a question", async () => {
		// the worker has nothing to send with
		expect(env).not.toHaveProperty("EMAIL")
		for (const app of ["kept", "logged", "pooled", "cropped", "tracked"]) {
			const id = await new Install(app).bug({ email: "me@example.com" })
			// an admin page from before the change still asks for the email
			for (const change of [{ status: "planned", notify: true }, { note: "Found it", notify: true }, { status: "fixed" }]) {
				const { status, body } = await admin("POST", `/${app}/bugs/${id}`, change)
				expect(status, app).toBe(200)
				expect(body, app).not.toHaveProperty("email")
				expect(body.bug, app).toMatchObject({ email: "me@example.com", hasEmail: true })
			}
			expect(await stored(id), app).toEqual({ email: "me@example.com", email_token: null })
		}
	})
})

describe("the stop link of an email that was sent", () => {
	it("asks on GET, and stops and forgets the address on POST", async () => {
		const id = await new Install().bug({ email: "me@example.com" })
		const link = await stopLink(id)

		// a link checker opening it stops nothing
		const asked = await get(new URL(link).pathname)
		expect(asked.status).toBe(200)
		const page = await asked.text()
		expect(page).toContain("Stop emails about your Kept bug report?")
		expect(page).toContain(`<form method="post">`)
		expect((await stored(id))!.email).toBe("me@example.com")

		// a mail app's one-click unsubscribe
		const stopped = await post(link)
		expect(stopped.status).toBe(200)
		expect(await stopped.text()).toContain("Emails stopped")
		expect(await stored(id)).toEqual({ email: null, email_token: null })

		expect(await (await get(new URL(link).pathname)).text()).toContain("Already stopped")
		expect((await post(link)).status).toBe(200)
	})

	it("does nothing with a wrong token or a malformed link", async () => {
		const id = await new Install().bug({ email: "me@example.com" })
		const link = await stopLink(id)
		const token = link.split("/").at(-1)!
		const wrong = token.replace(/^./, (c) => (c === "a" ? "b" : "a"))
		expect(await (await get(`/stop/${id}/${wrong}`)).text()).toContain("Already stopped")
		await post(`${BASE}/stop/${id}/${wrong}`)
		await post(`${BASE}/stop/${id}/not-a-token`)
		await post(`${BASE}/stop/NOT-AN-ID!/${token}`)
		expect((await stored(id))!.email).toBe("me@example.com")
		const put = await call(new Request(link, { method: "PUT" }))
		expect(put.status).toBe(405)
		expect((await get(`/stop/${id}`)).status).toBe(404)
	})

	it("isn't there for a report that never had one", async () => {
		const id = await new Install().bug({ email: "me@example.com" })
		for (const token of ["null", "", "0".repeat(32)]) await post(`${BASE}/stop/${id}/${token}`)
		expect((await stored(id))!.email).toBe("me@example.com")
	})
})

describe("how long an address stays", () => {
	it("forgets it 90 days after the report closed, and keeps it on open reports", async () => {
		const now = Date.UTC(2026, 11, 12, 3, 30)
		const install = new Install()
		const make = async (status: string, daysAgo: number) => {
			const id = await install.bug({ email: "me@example.com" })
			await stopLink(id)
			await db
				.prepare("update bugs set status = ?2, status_at = ?3 where id = ?1")
				.bind(id, status, now - daysAgo * DAY)
				.run()
			return id
		}
		const oldFixed = await make("fixed", 91)
		const oldNotBug = await make("notbug", 120)
		const oldClosed = await make("rejected", 91)
		const recentFixed = await make("fixed", 89)
		const oldPlanned = await make("planned", 200)

		await worker.scheduled(createScheduledController({ scheduledTime: now, cron: "30 3 * * *" }), env)

		for (const id of [oldFixed, oldNotBug, oldClosed]) {
			expect(await stored(id)).toEqual({ email: null, email_token: null })
		}
		for (const id of [recentFixed, oldPlanned]) expect((await stored(id))!.email).toBe("me@example.com")
	})
})
