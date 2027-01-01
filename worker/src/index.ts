// the ideas board: feature requests and votes for Kept, Logged, Pooled, Cropped and Tracked, one
// vote per app install, no accounts. the apps call /v1 (./api.ts), the owner has /admin (./admin.ts)
// and everyone /:app (./pages.ts). everything is in one d1 database, ../migrations

import { admin } from "./admin"
import { api } from "./api"
import { syncIssues } from "./github"
import { appsOf, type Bindings, notFound, OLD_HOST, ORIGIN, wrongMethod } from "./http"
import { stop } from "./mail"
import { indexPage, publicPage } from "./pages"
import { prune } from "./prune"

// only the default export: workerd takes every export of this module for a handler
export default {
	async fetch(request, env) {
		try {
			return await route(request, env)
		} catch (error) {
			console.error(error)
			return Response.json({ code: "internal", message: "something went wrong" }, { status: 500 })
		}
	},

	// daily: forget check-ins older than 90 days, the emails on reports closed that long ago and the
	// screenshots and logs that shouldn't be there anymore, and catch up on github issues for what's
	// accepted
	async scheduled(controller, env) {
		await prune(env, controller.scheduledTime)
		const { opened, failed } = await syncIssues(env)
		if (opened.length + failed.length > 0) console.log(`github: opened ${opened.length}, failed ${failed.length}`)
	},
} satisfies ExportedHandler<Bindings>

/** on the old address, a page someone opens goes to the same path on the new one, and the browser
 * keeps the #part. the rest is answered there as here: a redirect can drop the body of what an app
 * sends (/v1), mail apps don't follow one when they unsubscribe (/stop), and an admin page still open
 * there can't call another address (/admin/api) */
function moved(request: Request, url: URL, path: string[]) {
	if (url.hostname !== OLD_HOST || request.method !== "GET") return null
	if (path[0] === "v1" || path[0] === "stop" || (path[0] === "admin" && path.length > 1)) return null
	return new Response(null, {
		status: 301,
		// an hour, so it can still be taken back
		headers: { Location: ORIGIN + url.pathname + url.search, "Cache-Control": "max-age=3600" },
	})
}

async function route(request: Request, env: Bindings) {
	const url = new URL(request.url)
	const path = url.pathname.split("/").filter(Boolean)
	const apps = appsOf(env)

	const redirect = moved(request, url, path)
	if (redirect) return redirect

	if (path[0] === "v1") {
		const app = path[1]
		if (!app || !apps.includes(app)) return notFound()
		return api(request, env, app, path.slice(2))
	}
	if (path[0] === "admin") return admin(request, env, path.slice(1))
	if (path[0] === "stop" && path.length === 3) return stop(request, env, path[1]!, path[2]!)

	if (path.length > 1) return notFound()
	if (request.method !== "GET") return wrongMethod()
	if (path.length === 0) return indexPage(apps)
	if (apps.includes(path[0]!)) return publicPage(env, path[0]!)
	return notFound()
}
