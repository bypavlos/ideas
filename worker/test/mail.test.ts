// emails about bug reports: who gets one and when, what it says, the stop link, and how long an
// address stays. the EMAIL binding is a stub that keeps what it's given

import { createScheduledController } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import type { Bindings } from "../src/http"
import worker from "../src/index"
import { SENDER } from "../src/mail"
import { admin, BASE, call, DAY, db, get, Install } from "./helpers"

/** an EMAIL binding that keeps every message, or throws what it's given */
function mailbox(fail?: Error) {
	const sent: any[] = []
	const EMAIL = {
		async send(message: any) {
			if (fail) throw fail
			sent.push(message)
			return { messageId: `m${sent.length}` }
		},
	} as unknown as SendEmail
	return { sent, bindings: { EMAIL } as Partial<Bindings> }
}

const stored = (id: string) =>
	db.prepare("select email, email_token from bugs where id = ?1").bind(id).first<{
		email: string | null
		email_token: string | null
	}>()

const stopUrl = (text: string) => text.match(/https:\/\/ideas\.quadcodes\.dev\/stop\/\S+/)![0]

function post(url: string, body = "List-Unsubscribe=One-Click") {
	return call(
		new Request(url, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body,
		}),
	)
}

describe("emails to the sender", () => {
	it("emails when the report moves or gets a new note, with a stop link", async () => {
		const { sent, bindings } = mailbox()
		const id = await new Install().bug({ body: "The streak resets at midnight", email: "me@example.com" })
		const update = (body: Record<string, unknown>) => admin("POST", `/kept/bugs/${id}`, body, bindings)

		const planned = await update({ status: "planned" })
		expect(planned.body.email).toEqual({ sent: true })
		expect(sent).toHaveLength(1)
		const [first] = sent
		const { email_token: token } = (await stored(id))!
		const link = `${BASE}/stop/${id}/${token}`
		expect(first).toMatchObject({
			to: "me@example.com",
			from: { name: "Kept", email: SENDER },
			subject: "Your Kept bug report: Planned",
			headers: { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
		})
		expect(first.text).toContain(`"The streak resets at midnight", is now: Planned.`)
		expect(first.text).toContain("Settings, then Report a bug")
		expect(stopUrl(first.text)).toBe(link)
		expect(first.html).toContain(`href="${link}"`)

		// a note on its own
		await update({ note: "Found it: it's the time zone." })
		expect(sent[1].subject).toBe("A note on your Kept bug report")
		expect(sent[1].text).toContain("From the developer:\nFound it: it's the time zone.")
		// the same note again, a rename, or a version without a move: nothing new to tell
		await update({ note: "Found it: it's the time zone.", title: "Streak resets early" })
		await update({ shippedIn: "1.17" })
		expect(sent).toHaveLength(2)

		const fixed = await update({ status: "fixed" })
		expect(fixed.body.email).toEqual({ sent: true })
		expect(sent[2].subject).toBe("Your Kept bug report: Fixed in 1.17")
		expect(sent[2].text).toContain("It's fixed in Kept 1.17.")

		// back to new isn't news, and notify: false sends nothing
		await update({ status: "new" })
		const quiet = await update({ status: "working", notify: false })
		expect(quiet.body.email).toBeUndefined()
		expect(sent).toHaveLength(3)

		await update({ status: "notbug", note: "Midnight is when the day ends." })
		expect(sent[3].subject).toBe("Your Kept bug report: Not a bug")
		expect(sent[3].text).toContain("It turned out not to be a bug.")
		await update({ status: "rejected" })
		expect(sent[4].subject).toBe("Your Kept bug report: Closed")
		// it's named after the app it's about
		const logged = await new Install("logged").bug({ email: "me@example.com" })
		await admin("POST", `/logged/bugs/${logged}`, { status: "planned" }, bindings)
		expect(sent[5]).toMatchObject({ from: { name: "Logged" }, subject: "Your Logged bug report: Planned" })
	})

	it("sends nothing without an address, and says why when an email doesn't go out", async () => {
		const { sent, bindings } = mailbox()
		const none = await new Install().bug()
		const moved = await admin("POST", `/kept/bugs/${none}`, { status: "planned" }, bindings)
		expect(moved.body.email).toBeUndefined()
		expect(sent).toHaveLength(0)

		const id = await new Install().bug({ email: "me@example.com" })
		const plan = Object.assign(new Error("recipient not verified"), { code: "E_RECIPIENT_PLAN_RESTRICTED" })
		const restricted = await admin("POST", `/kept/bugs/${id}`, { status: "planned" }, mailbox(plan).bindings)
		// the move happens anyway
		expect(restricted.status).toBe(200)
		expect(restricted.body.bug.status).toBe("planned")
		expect(restricted.body.email.error).toContain("only emails verified addresses")
		const other = Object.assign(new Error("too many"), { code: "E_RATE_LIMIT_EXCEEDED" })
		const limited = await admin("POST", `/kept/bugs/${id}`, { status: "working" }, mailbox(other).bindings)
		expect(limited.body.email.error).toBe("not sent: E_RATE_LIMIT_EXCEEDED, too many")
		const unbound = await admin("POST", `/kept/bugs/${id}`, { status: "fixed" }, { EMAIL: undefined })
		expect(unbound.body.email.error).toBe("not sent: no EMAIL binding")
	})

	it("gives a report from before the stop links a token on its first email", async () => {
		const { sent, bindings } = mailbox()
		const id = await new Install().bug({ email: "me@example.com" })
		await db.prepare("update bugs set email_token = null where id = ?1").bind(id).run()
		await admin("POST", `/kept/bugs/${id}`, { status: "planned" }, bindings)
		const { email_token: token } = (await stored(id))!
		expect(token).toMatch(/^[0-9a-f]{32}$/)
		expect(stopUrl(sent[0].text)).toBe(`${BASE}/stop/${id}/${token}`)
	})
})

describe("the stop link", () => {
	it("asks on GET, and stops and forgets the address on POST", async () => {
		const { sent, bindings } = mailbox()
		const id = await new Install().bug({ email: "me@example.com" })
		await admin("POST", `/kept/bugs/${id}`, { status: "planned" }, bindings)
		const link = stopUrl(sent[0].text)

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

		await admin("POST", `/kept/bugs/${id}`, { status: "working", note: "On it" }, bindings)
		expect(sent).toHaveLength(1)
		expect(await (await get(new URL(link).pathname)).text()).toContain("Already stopped")
		expect((await post(link)).status).toBe(200)
	})

	it("does nothing with a wrong token or a malformed link", async () => {
		const id = await new Install().bug({ email: "me@example.com" })
		const { email_token: token } = (await stored(id))!
		const wrong = token!.replace(/^./, (c) => (c === "a" ? "b" : "a"))
		expect(await (await get(`/stop/${id}/${wrong}`)).text()).toContain("Already stopped")
		await post(`${BASE}/stop/${id}/${wrong}`)
		await post(`${BASE}/stop/${id}/not-a-token`)
		await post(`${BASE}/stop/NOT-AN-ID!/${token}`)
		expect((await stored(id))!.email).toBe("me@example.com")
		const put = await call(new Request(`${BASE}/stop/${id}/${token}`, { method: "PUT" }))
		expect(put.status).toBe(405)
		expect((await get(`/stop/${id}`)).status).toBe(404)
	})
})

describe("how long an address stays", () => {
	it("forgets it 90 days after the report closed, and keeps it on open reports", async () => {
		const now = Date.UTC(2026, 11, 12, 3, 30)
		const install = new Install()
		const make = async (status: string, daysAgo: number) => {
			const id = await install.bug({ email: "me@example.com" })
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
