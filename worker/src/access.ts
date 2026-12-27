// the lock on /admin. cloudflare access signs every request it lets through with a jwt in
// Cf-Access-Jwt-Assertion, and the worker checks it too, so a request that reaches the worker some
// other way (or a misconfigured access app) still gets nothing

import type { Bindings } from "./http"

// the team's public keys, kept for a while. an unknown key id fetches them again, at most this often
const CERTS_TTL_MS = 60 * 60_000
const REFETCH_MS = 60_000

type Certs = { at: number; keys: Map<string, CryptoKey> }
const certsByTeam = new Map<string, Certs>()

/** null when the request may go on, or the refusal */
export async function checkAccess(request: Request, env: Bindings): Promise<Response | null> {
	if (env.ADMIN_OPEN === "1") return null
	const team = env.ACCESS_TEAM?.trim()
	const aud = env.ACCESS_AUD?.trim()
	if (!team || !aud || !/^[a-z0-9-]+$/i.test(team)) {
		return new Response("not locked yet\n", { status: 503 })
	}
	const token = request.headers.get("Cf-Access-Jwt-Assertion")
	if (!token) return forbidden()
	const ok = await verify(token, team, aud, Date.now()).catch(() => false)
	return ok ? null : forbidden()
}

/** whether a call that changes something comes from the admin page, or from something that isn't a
 * page at all. browsers say where a call comes from, in Origin and Sec-Fetch-Site, and then it has
 * to be the address it goes to. a script sends neither and only needs the access check above */
export function fromAdminPage(request: Request) {
	if (request.method === "GET" || request.method === "HEAD") return true
	const site = request.headers.get("Sec-Fetch-Site")
	if (site !== null && site !== "same-origin") return false
	const origin = request.headers.get("Origin")
	return origin === null || origin === new URL(request.url).origin
}

function forbidden() {
	return new Response("forbidden\n", { status: 403 })
}

function base64url(text: string) {
	const base64 = text.replace(/-/g, "+").replace(/_/g, "/")
	return Uint8Array.from(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4)), (c) =>
		c.charCodeAt(0),
	)
}

function decodeJson(text: string): Record<string, unknown> {
	const value: unknown = JSON.parse(new TextDecoder().decode(base64url(text)))
	if (value === null || typeof value !== "object") throw new Error("not an object")
	return value as Record<string, unknown>
}

/** RS256, signed by one of the team's keys, for this application, and not expired */
async function verify(token: string, team: string, aud: string, now: number) {
	const parts = token.split(".")
	if (parts.length !== 3) return false
	const [head, body, signature] = parts as [string, string, string]
	const header = decodeJson(head)
	if (header.alg !== "RS256" || typeof header.kid !== "string") return false
	const key = await certKey(team, header.kid, now)
	if (!key) return false
	const signed = await crypto.subtle.verify(
		"RSASSA-PKCS1-v1_5",
		key,
		base64url(signature),
		new TextEncoder().encode(`${head}.${body}`),
	)
	if (!signed) return false

	const claims = decodeJson(body)
	const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
	if (!audiences.includes(aud)) return false
	if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return false
	if (typeof claims.nbf === "number" && claims.nbf * 1000 > now + 60_000) return false
	if (claims.iss !== undefined && claims.iss !== `https://${team}.cloudflareaccess.com`) return false
	return true
}

async function certKey(team: string, kid: string, now: number) {
	let certs = certsByTeam.get(team)
	const stale = !certs || now - certs.at > CERTS_TTL_MS
	const unknown = certs && !certs.keys.has(kid) && now - certs.at > REFETCH_MS
	if (stale || unknown) {
		certs = await fetchCerts(team, now)
		certsByTeam.set(team, certs)
	}
	return certs!.keys.get(kid) ?? null
}

async function fetchCerts(team: string, now: number): Promise<Certs> {
	const response = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`)
	if (!response.ok) throw new Error(`access certs: ${response.status}`)
	const { keys } = (await response.json()) as { keys?: (JsonWebKey & { kid?: string })[] }
	const imported = new Map<string, CryptoKey>()
	for (const jwk of keys ?? []) {
		if (!jwk.kid || jwk.kty !== "RSA") continue
		const key = await crypto.subtle.importKey(
			"jwk",
			jwk,
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		)
		imported.set(jwk.kid, key)
	}
	return { at: now, keys: imported }
}

/** for the tests: forget every team's keys */
export function forgetCerts() {
	certsByTeam.clear()
}
