// small helpers every handler uses: the bindings, json in and out, refusals, times and ids

/** what the worker gets from wrangler.jsonc, plus ADMIN_OPEN for `wrangler dev` */
export type Bindings = {
	DB: D1Database
	ASSETS?: Fetcher
	/** the apps with a board, comma separated */
	APPS?: string
	ACCESS_TEAM?: string
	ACCESS_AUD?: string
	/** "1" skips the access check on /admin. for `wrangler dev` only, never on the deployed worker */
	ADMIN_OPEN?: string
	/** where each app's issues go, "kept:owner/repo,logged:owner/repo" */
	GITHUB_REPOS?: string
	/** a secret: a token that may write issues in those repos. without it nothing goes to github */
	GITHUB_TOKEN?: string
	/** cloudflare's email sending, for the emails about bug reports (./mail.ts) */
	EMAIL?: SendEmail
}

/** where the board is, for the pages and the links in github issues and emails */
export const ORIGIN = "https://ideas.bypavlos.dev"

/** where it was. installed apps call it and sent emails link to it, so it stays */
export const OLD_HOST = "ideas.quadcodes.dev"

export const DAY = 86_400_000

/** the utc day of a time, yyyy-mm-dd */
export function utcDay(ms: number) {
	return new Date(ms).toISOString().slice(0, 10)
}

/** the last `count` utc days up to and including today's, oldest first */
export function lastDays(now: number, count: number) {
	return Array.from({ length: count }, (_, i) => utcDay(now - (count - 1 - i) * DAY))
}

export function startOfUtcDay(ms: number) {
	return ms - (ms % DAY)
}

/** apps answer with json the kits read, never cached on the way */
export function json(data: unknown, status = 200) {
	return Response.json(data, { status, headers: { "Cache-Control": "no-store" } })
}

export function noContent() {
	return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })
}

/** a refusal: the status, and a code a kit can act on */
export function refuse(status: number, code: string, message: string) {
	return Response.json({ code, message }, { status, headers: { "Cache-Control": "no-store" } })
}

export const notFound = () => refuse(404, "not_found", "not found")
export const wrongMethod = () => refuse(405, "method_not_allowed", "method not allowed")

/** a json object body. an empty body is {} when `emptyIsEmpty`, anything else not an object is null */
export async function bodyObject(
	request: Request,
	emptyIsEmpty = false,
): Promise<Record<string, unknown> | null> {
	const text = await request.text()
	if (text.trim() === "") return emptyIsEmpty ? {} : null
	try {
		const value: unknown = JSON.parse(text)
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null
	} catch {
		return null
	}
}

/** length in characters as people count them, not utf-16 units */
export function length(text: string) {
	return [...text].length
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567"
export const ideaIdPattern = /^[a-z2-7]{10}$/

/** an idea's id: 10 characters of lowercase base32, 50 random bits */
export function newIdeaId() {
	return Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => BASE32[byte & 31]).join(
		"",
	)
}

/** the boards this deployment serves, from APPS */
export function appsOf(env: Bindings) {
	return (env.APPS ?? "")
		.split(",")
		.map((app) => app.trim())
		.filter((app) => /^[a-z0-9-]+$/.test(app))
}

/** "kept" as people write it */
export function appName(app: string) {
	return app.charAt(0).toUpperCase() + app.slice(1)
}

export function escapeHtml(text: string) {
	return text.replace(
		/[&<>"']/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
	)
}
