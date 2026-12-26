// the daily cron: check-ins older than 90 days go, votes and voters stay. what it takes from closed
// reports is in ./closing.test.ts and ./mail.test.ts. and the entry module itself

import { createScheduledController } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { expect, it } from "vitest"
import * as entry from "../src/index"
import worker from "../src/index"
import { approvedIdea, daysAgo, db, Install, seedSeen, voterRow } from "./helpers"

it("keeps the last 90 days of check-ins and drops the rest, leaving votes and voters", async () => {
	const now = Date.UTC(2026, 11, 11, 3, 30)
	const install = new Install()
	const id = await approvedIdea("kept", "Something to vote on")
	await install.vote(id)
	await seedSeen("kept", install.voter, [0, 1, 89, 90, 91, 200], now)
	await seedSeen("logged", install.voter, [95], now)

	await worker.scheduled(createScheduledController({ scheduledTime: now, cron: "30 3 * * *" }), env)

	const { results } = await db
		.prepare("select app, day from seen where voter = ?1 order by day desc")
		.bind(install.voter)
		.all<{ app: string; day: string }>()
	expect(results.map((row) => row.day)).toEqual([0, 1, 89, 90].map((n) => daysAgo(n, now)))
	expect(daysAgo(90, now)).toBe("2026-09-12")
	expect(results.every((row) => row.app === "kept")).toBe(true)

	// votes and voters stay: only the check-ins age out
	const votes = await db.prepare("select count(*) as n from votes where voter = ?1").bind(install.voter).first<{ n: number }>()
	expect(votes!.n).toBe(1)
	expect(await voterRow("kept", install.voter)).not.toBeNull()
})

it("is the only export of the entry module, besides the handler", () => {
	// workerd takes every export of the main module for an entrypoint and won't start otherwise
	expect(Object.keys(entry)).toEqual(["default"])
})
