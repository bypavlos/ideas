// the ideas board: feature requests and votes for Kept, Logged, Pooled and Cropped, one vote per
// app install, no accounts. the apps call /v1 (./api.ts), the owner has /admin (./admin.ts) and
// everyone /:app (./pages.ts). everything is in one d1 database, ../migrations

import { admin } from "./admin"
import { api } from "./api"
import { syncIssues } from "./github"
import { appsOf, type Bindings, notFound, wrongMethod } from "./http"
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

async function route(request: Request, env: Bindings) {
	const url = new URL(request.url)
	const path = url.pathname.split("/").filter(Boolean)
	const apps = appsOf(env)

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
