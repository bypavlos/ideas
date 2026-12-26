// what goes when a report closes: its screenshots and its log, in the same step. what was written
// stays. a screenshot that comes in later is refused, and the daily cron takes what was left behind

import { createScheduledController } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import worker from "../src/index"
import { admin, BASE, call, db, Install, JPEG, PNG } from "./helpers"

const CLOSED = ["fixed", "notbug", "rejected"]
const OPEN = ["new", "planned", "working"]

/** a report with a log and two screenshots */
async function fullReport(install = new Install()) {
	const id = await install.bug({ steps: "1. Wait for midnight", logs: "sync: ok\nrelay: up" })
	await install.screenshot(id, PNG)
	await install.screenshot(id, JPEG, "image/jpeg")
	return { install, id }
}

async function left(id: string) {
	const files = await db.prepare("select count(*) as n from bug_files where bug = ?1").bind(id).first<{ n: number }>()
	const row = await db.prepare("select logs from bugs where id = ?1").bind(id).first<{ logs: string | null }>()
	return { screenshots: files!.n, logs: row!.logs }
}

const KEPT = { screenshots: 2, logs: "sync: ok\nrelay: up" }
const GONE = { screenshots: 0, logs: null }

describe("closing a report", () => {
	it.each(CLOSED)("deletes its screenshots and log when it becomes %s, and keeps what was written", async (status) => {
		const { install, id } = await fullReport()
		const other = await fullReport(install)
		const { status: code, body } = await admin("POST", `/kept/bugs/${id}`, { status, note: "Thanks" })
		expect(code).toBe(200)
		expect(await left(id)).toEqual(GONE)
		expect(body.bug).toMatchObject({
			status,
			note: "Thanks",
			body: "The streak resets at midnight",
			steps: "1. Wait for midnight",
			logs: null,
			files: [],
		})
		expect((await call(new Request(`${BASE}/admin/api/kept/bugs/${id}/screenshots/1`), { ADMIN_OPEN: "1" })).status).toBe(404)
		// the sender's page says neither went with it any more, and their other report is as it was
		const mine = (await install.bugs()).find((bug) => bug.id === id)
		expect(mine).toMatchObject({ status, screenshots: 0, withLog: false })
		expect(await left(other.id)).toEqual(KEPT)
	})

	it("leaves an open report's alone, whatever else changes", async () => {
		const { id } = await fullReport()
		for (const status of ["planned", "working", "new"]) await admin("POST", `/kept/bugs/${id}`, { status })
		await admin("POST", `/kept/bugs/${id}`, { note: "Looking", title: "Streak resets early" })
		expect((await admin("POST", `/kept/bugs/${id}`, { status: "fixed", title: "x" })).status).toBe(400)
		expect(await left(id)).toEqual(KEPT)
	})

	it("refuses a screenshot after that, and takes one again when the report is reopened", async () => {
		const { install, id } = await fullReport()
		await admin("POST", `/kept/bugs/${id}`, { status: "notbug" })
		const late = await install.screenshot(id, PNG)
		expect(late.status).toBe(409)
		expect(late.body.code).toBe("closed")
		expect(await left(id)).toEqual(GONE)
		await admin("POST", `/kept/bugs/${id}`, { status: "new" })
		expect(await install.screenshot(id, PNG)).toEqual({ status: 201, body: { screenshots: 1 } })
	})

	it.each(["closes", "is deleted"])("refuses a screenshot still on its way when the report %s", async (what) => {
		const { install, id } = await fullReport()
		// the last bytes only come once the report is closed or gone
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (what === "closes") await admin("POST", `/kept/bugs/${id}`, { status: "fixed" })
				else await admin("DELETE", `/kept/bugs/${id}`)
				controller.enqueue(PNG)
				controller.close()
			},
		}, { highWaterMark: 0 })
		const response = await call(
			new Request(`${BASE}/v1/kept/bugs/${id}/screenshots`, {
				method: "POST",
				headers: { "X-Ideas-Voter": install.voter, "Content-Type": "image/png" },
				body,
			}),
		)
		expect(response.status).toBe(what === "closes" ? 409 : 404)
		const files = await db.prepare("select count(*) as n from bug_files where bug = ?1").bind(id).first<{ n: number }>()
		expect(files!.n).toBe(0)
	})
})

describe("the daily clean-up", () => {
	it("takes what closed reports still have, and nothing from open ones", async () => {
		const make = async (status: string) => {
			const { id } = await fullReport()
			// closed behind the admin page's back, so nothing was deleted
			await db.prepare("update bugs set status = ?2 where id = ?1").bind(id, status).run()
			return id
		}
		const closed = await Promise.all(CLOSED.map(make))
		const open = await Promise.all(OPEN.map(make))
		await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: "30 3 * * *" }), env)
		for (const id of closed) expect(await left(id)).toEqual(GONE)
		for (const id of open) expect(await left(id)).toEqual(KEPT)
	})
})
