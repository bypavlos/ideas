// the html: an app's public page (approved ideas and vote counts, nothing about voters), the list of
// apps, and the admin page's shell with its script and styles from the static assets

import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { admin, approvedIdea, BASE, call, DAY, db, get, Install } from "./helpers"

const bindings = { APPS: "kept,logged,pooled,cropped,tracked,showcase" }

async function html(path: string, extra = {}) {
	const response = await get(path, { ...bindings, ...extra })
	return { status: response.status, type: response.headers.get("Content-Type"), text: await response.text() }
}

describe("GET /:app", () => {
	it("shows what's being worked on, planned and done lately, and nothing about voters", async () => {
		const add = async (title: string, status: string, fields: Record<string, unknown> = {}) => {
			const id = await approvedIdea("showcase", title, status, bindings)
			if (Object.keys(fields).length > 0) await admin("POST", `/showcase/ideas/${id}`, fields, bindings)
			return id
		}
		const working = await add("Sync over Wi-Fi", "working", { note: "Testing it now." })
		const plannedFew = await add("Planned with one vote", "planned")
		const plannedMany = await add("Planned with two votes", "planned", { body: "A body nobody sees here." })
		const shipped = await add("Shipped one", "done", { shippedIn: "2.1" })
		await db.prepare("update ideas set status_at = ?2 where id = ?1").bind(shipped, Date.now() - 2 * DAY).run()
		await add("Shipped long ago", "done")
		await add("Just an idea", "idea")
		await add("Not doing it", "declined")
		const old = await db
			.prepare("select id from ideas where title = 'Shipped long ago' and app = 'showcase'")
			.first<{ id: string }>()
		await db.prepare("update ideas set status_at = ?2 where id = ?1").bind(old!.id, Date.now() - 91 * DAY).run()
		await add("Shipped quietly", "done")

		const poster = new Install("showcase", "ipad", "2.0", "CA", bindings)
		const waiting = await poster.idea("Waiting for a look")
		const rejected = await poster.idea("Turned down")
		await admin("POST", `/showcase/ideas/${rejected}/reject`, undefined, bindings)
		const merged = await poster.idea("Merged away")
		await admin("POST", `/showcase/ideas/${merged}/merge`, { into: plannedMany }, bindings)
		const voter = new Install("showcase", "android", "2.0", "BR", bindings)
		await voter.vote(plannedFew)
		await voter.vote(working)
		await voter.vote(plannedMany)
		await voter.seen()

		const { status, type, text } = await html("/showcase")
		expect(status).toBe(200)
		expect(type).toContain("text/html")
		expect(text).toContain("Showcase · what's next")
		const section = (name: string) => text.slice(text.indexOf(`>${name}<`), text.indexOf("</section>", text.indexOf(`>${name}<`)))
		const workingOn = section("Working on")
		expect(workingOn).toContain("Sync over Wi-Fi")
		expect(workingOn).toContain("1 vote<")
		expect(workingOn).toContain("Testing it now.")
		const planned = section("Planned")
		// most votes first: one of the two came with the merge
		expect(planned.indexOf("Planned with two votes")).toBeLessThan(planned.indexOf("Planned with one vote"))
		expect(planned).toContain(">2 votes<")
		expect(planned).toContain(">1 vote<")
		const done = section("Done lately")
		expect(done).toContain("Shipped one")
		expect(done).toContain("Showcase 2.1")
		expect(done).toContain("Shipped quietly")
		expect(done.indexOf("Shipped quietly")).toBeLessThan(done.indexOf("Shipped one"))

		for (const hidden of [
			"Shipped long ago",
			"Just an idea",
			"Not doing it",
			"Waiting for a look",
			"Turned down",
			"Merged away",
			"A body nobody sees here.",
		]) {
			expect(text, hidden).not.toContain(hidden)
		}
		for (const id of [working, plannedFew, plannedMany, waiting, rejected, merged]) expect(text).not.toContain(id)
		for (const install of [poster, voter]) {
			expect(text).not.toContain(install.voter)
			expect(text).not.toContain(install.voter.slice(0, 4))
		}
		for (const trace of ["ipad", "android", ">CA<", ">BR<", "<script"]) expect(text).not.toContain(trace)
	})

	it("escapes what posters wrote", async () => {
		const id = await approvedIdea("showcase", `<script>alert("hi")</script> & more`, "working", bindings)
		await admin("POST", `/showcase/ideas/${id}`, { note: "<img src=x onerror=alert(1)>" }, bindings)
		const { text } = await html("/showcase")
		expect(text).toContain("&lt;script&gt;alert(&quot;hi&quot;)&lt;/script&gt; &amp; more")
		expect(text).toContain("&lt;img src=x onerror=alert(1)&gt;")
		expect(text).not.toContain("<script>")
		expect(text).not.toContain("<img")
	})

	it("says so when a column is empty", async () => {
		const { status, text } = await html("/empty", { APPS: "kept,empty" })
		expect(status).toBe(200)
		expect(text).toContain("Empty · what's next")
		expect(text.match(/Nothing right now\./g)).toHaveLength(3)
	})

	it("is a 404 for an app that isn't on the list, or a path below one", async () => {
		expect((await html("/notes")).status).toBe(404)
		expect((await html("/kept/ideas")).status).toBe(404)
		expect((await html("/kept/")).status).toBe(200)
	})
})

describe("GET /", () => {
	it("lists the apps", async () => {
		const { status, text } = await html("/")
		expect(status).toBe(200)
		for (const app of ["kept", "logged", "pooled", "cropped", "tracked"]) expect(text).toContain(`href="/${app}"`)
		expect(text).toContain("Kept")
	})
})

describe("GET /admin", () => {
	it("is a shell that loads its script and styles, which the assets serve", async () => {
		const page = await html("/admin", { ADMIN_OPEN: "1" })
		expect(page.status).toBe(200)
		expect(page.text).toContain(`data-apps="kept,logged,pooled,cropped,tracked,showcase"`)
		expect(page.text).toContain(`src="/admin/admin.js"`)
		expect(page.text).toContain(`href="/admin/admin.css"`)

		for (const [path, type] of [
			["/admin/admin.js", "javascript"],
			["/admin/admin.css", "text/css"],
		] as const) {
			const response = await call(new Request(BASE + path), { ADMIN_OPEN: "1" })
			expect(response.status, path).toBe(200)
			expect(response.headers.get("Content-Type"), path).toContain(type)
			expect((await response.text()).length).toBeGreaterThan(1000)
		}
		// the fonts are plain static assets, served before the worker runs
		for (const weight of [400, 500, 600, 800]) {
			const font = await env.ASSETS.fetch(`${BASE}/fonts/iosevka-latin-${weight}-normal.woff2`)
			expect(font.status, `${weight}`).toBe(200)
			expect((await font.arrayBuffer()).byteLength).toBeGreaterThan(10_000)
		}
	})
})
