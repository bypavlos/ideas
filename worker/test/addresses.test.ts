// the board's two addresses: everything is at the new one. at the old one the apps, the stop links and
// an open admin page are still answered, and a page someone opens goes to the new one

import { describe, expect, it } from "vitest"
import { BASE, call, db, Install, OLD_BASE, PNG } from "./helpers"

const open = (url: string, init?: RequestInit) => call(new Request(url, { redirect: "manual", ...init }))

describe.each([
	["the new address", BASE],
	["the old address", OLD_BASE],
])("the apps' calls at %s", (_, base) => {
	it("read every app's board", async () => {
		for (const app of ["kept", "logged", "pooled", "cropped"]) {
			const install = new Install(app)
			install.base = base
			const { status, body } = await install.board()
			expect(status, app).toBe(200)
			expect(body.ideas, app).toEqual(expect.any(Array))
		}
	})

	it("take what's sent, body and all, and take a vote back", async () => {
		const install = new Install()
		install.base = base
		const id = await install.idea("Sent to either address", "Με όλο το κείμενο")
		expect(await db.prepare("select title, body from ideas where id = ?1").bind(id).first()).toEqual({
			title: "Sent to either address",
			body: "Με όλο το κείμενο",
		})
		await db.prepare("update ideas set status = 'idea' where id = ?1").bind(id).run()

		const voter = new Install()
		voter.base = base
		const votes = () => db.prepare("select count(*) as n from votes where idea = ?1 and voter = ?2").bind(id, voter.voter).first("n")
		expect((await voter.vote(id)).status).toBe(200)
		expect(await votes()).toBe(1)
		expect((await voter.unvote(id)).status).toBe(200)
		expect(await votes()).toBe(0)
		expect((await voter.seen()).status).toBe(204)
	})

	it("take a bug report with its screenshot", async () => {
		const install = new Install("cropped")
		install.base = base
		const id = await install.bug({ body: "The crop is one pixel off" })
		expect(await install.screenshot(id, PNG)).toEqual({ status: 201, body: { screenshots: 1 } })
		expect(await db.prepare("select body from bugs where id = ?1").bind(id).first("body")).toBe("The crop is one pixel off")
	})
})

describe("pages at the old address", () => {
	it("go to the same path at the new one", async () => {
		for (const path of ["/", "/kept", "/cropped?from=settings", "/admin", "/admin/", "/nothing/here"]) {
			const response = await open(OLD_BASE + path)
			expect(response.status, path).toBe(301)
			// with no # of its own, so the browser keeps the link's: /admin#kept/<id>
			expect(response.headers.get("Location"), path).toBe(BASE + path)
			expect(response.headers.get("Cache-Control"), path).toBe("max-age=3600")
		}
	})

	it("never lead to another site", async () => {
		for (const path of ["//example.com", "//example.com/admin", "/\\example.com", "/@example.com"]) {
			const location = (await open(OLD_BASE + path)).headers.get("Location")!
			expect(new URL(location).origin, path).toBe(BASE)
		}
	})

	it("are only moved when they're opened", async () => {
		expect((await open(`${OLD_BASE}/kept`, { method: "POST" })).status).toBe(405)
		expect((await open(`${OLD_BASE}/admin`, { method: "POST" })).status).toBe(403)
	})

	it("aren't moved at the new address", async () => {
		expect((await open(`${BASE}/`)).status).toBe(200)
		expect((await open(`${BASE}/kept`)).status).toBe(200)
		expect((await open(`${BASE}/admin`)).status).toBe(403)
	})
})

describe("an admin page still open at the old address", () => {
	it("can read and save there, and only there", async () => {
		const save = (origin: string, site: string) =>
			call(
				new Request(`${OLD_BASE}/admin/api/kept/ideas`, {
					method: "POST",
					headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": site },
					body: JSON.stringify({ title: `Saved from ${origin}` }),
				}),
				{ ADMIN_OPEN: "1" },
			)
		expect((await call(new Request(`${OLD_BASE}/admin/api/kept`), { ADMIN_OPEN: "1" })).status).toBe(200)
		expect((await save(OLD_BASE, "same-origin")).status).toBe(201)
		expect((await save(BASE, "cross-site")).status).toBe(403)
	})
})

describe("a stop link from an email sent before the move", () => {
	it("asks and stops at the old address, with no redirect", async () => {
		const id = await new Install().bug({ email: "me@example.com" })
		const address = () => db.prepare("select email, email_token from bugs where id = ?1").bind(id).first()
		const link = `${OLD_BASE}/stop/${id}/${(await address())!.email_token}`

		const asked = await open(link)
		expect(asked.status).toBe(200)
		expect(await asked.text()).toContain("Stop emails about your Kept bug report?")
		const stopped = await open(link, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: "List-Unsubscribe=One-Click",
		})
		expect(stopped.status).toBe(200)
		expect(await stopped.text()).toContain("Emails stopped")
		expect(await address()).toEqual({ email: null, email_token: null })
	})
})
