// the lock on /admin: a cloudflare access jwt, checked against the team's keys (stubbed here)

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { forgetCerts } from "../src/access"
import type { Bindings } from "../src/http"
import { BASE, call } from "./helpers"

const TEAM = "quadcodes"
const AUD = "4f1c0a9e7d2b4c8e9a1f3b5d7c9e0a2b4c6d8e0f1a3b5c7d9e1f3a5b7c9d1e3f"
const CERTS = `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`
const LOCKED: Partial<Bindings> = { ACCESS_TEAM: TEAM, ACCESS_AUD: AUD }

const RSA = {
	name: "RSASSA-PKCS1-v1_5",
	modulusLength: 2048,
	publicExponent: new Uint8Array([1, 0, 1]),
	hash: "SHA-256",
}

let key: CryptoKeyPair
let stranger: CryptoKeyPair
let certFetches = 0

beforeAll(async () => {
	key = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair
	stranger = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair
})

beforeEach(async () => {
	forgetCerts()
	certFetches = 0
	const jwk = (await crypto.subtle.exportKey("jwk", key.publicKey)) as JsonWebKey
	const certs = { keys: [{ kid: "good", kty: "RSA", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] }
	const realFetch = globalThis.fetch
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input)
		if (url !== CERTS) return realFetch(input, init)
		certFetches++
		return Response.json(certs)
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

const encode = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "")
const encodeJson = (value: unknown) => encode(new TextEncoder().encode(JSON.stringify(value)))

const seconds = () => Math.floor(Date.now() / 1000)

async function token(
	claims: Record<string, unknown> = {},
	header: Record<string, unknown> = {},
	signer: CryptoKey = key.privateKey,
) {
	const head = encodeJson({ alg: "RS256", kid: "good", typ: "JWT", ...header })
	const body = encodeJson({
		aud: [AUD],
		email: "owner@example.com",
		iss: `https://${TEAM}.cloudflareaccess.com`,
		iat: seconds(),
		nbf: seconds(),
		exp: seconds() + 600,
		...claims,
	})
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(`${head}.${body}`))
	return `${head}.${body}.${encode(new Uint8Array(signature))}`
}

function request(path: string, jwt?: string, bindings: Partial<Bindings> = LOCKED) {
	return call(
		new Request(BASE + path, { headers: jwt === undefined ? {} : { "Cf-Access-Jwt-Assertion": jwt } }),
		bindings,
	)
}

const PATHS = ["/admin", "/admin/api/kept", "/admin/admin.js", "/admin/api/kept/ideas/abcdefghij"]

describe("before access is set up", () => {
	it("is a 503 for everything under /admin", async () => {
		const jwt = await token()
		for (const bindings of [
			{ ACCESS_TEAM: "", ACCESS_AUD: "" },
			{ ACCESS_TEAM: TEAM, ACCESS_AUD: "" },
			{ ACCESS_TEAM: "", ACCESS_AUD: AUD },
			{ ACCESS_TEAM: "not a team/", ACCESS_AUD: AUD },
		]) {
			for (const path of PATHS) {
				const response = await request(path, jwt, bindings)
				expect(response.status, `${path} ${JSON.stringify(bindings)}`).toBe(503)
				expect(await response.text()).toBe("not locked yet\n")
			}
		}
		expect(certFetches).toBe(0)
	})

	it("leaves the app api and the public pages alone", async () => {
		expect((await call(new Request(`${BASE}/kept`))).status).toBe(200)
		expect((await call(new Request(`${BASE}/`))).status).toBe(200)
		const board = await call(
			new Request(`${BASE}/v1/kept/ideas`, { headers: { "X-Ideas-Voter": crypto.randomUUID() } }),
		)
		expect(board.status).toBe(200)
	})
})

describe("once access is set up", () => {
	it("is locked with the shipped wrangler.jsonc", async () => {
		for (const path of PATHS) {
			const response = await request(path, undefined, {})
			expect(response.status, path).toBe(403)
			expect(await response.text()).toBe("forbidden\n")
		}
	})

	it("is a 403 with no token", async () => {
		for (const path of PATHS) {
			const response = await request(path)
			expect(response.status, path).toBe(403)
			expect(await response.text()).toBe("forbidden\n")
		}
	})

	it("is a 403 for a token that isn't right", async () => {
		const now = seconds()
		const bad: Record<string, Promise<string> | string> = {
			garbage: "garbage",
			"two parts": "a.b",
			"not json": "bm90.anNvbg.c2ln",
			"wrong audience": token({ aud: ["someone-else"] }),
			"wrong audience, as a string": token({ aud: "someone-else" }),
			"no audience": token({ aud: undefined }),
			expired: token({ exp: now - 1 }),
			"no expiry": token({ exp: undefined }),
			"not yet valid": token({ nbf: now + 600 }),
			"another team": token({ iss: "https://elsewhere.cloudflareaccess.com" }),
			"signed by another key": token({}, {}, stranger.privateKey),
			"an unknown key": token({}, { kid: "other" }, stranger.privateKey),
			"no key id": token({}, { kid: undefined }),
			"not rs256": token({}, { alg: "none" }),
			"hs256": token({}, { alg: "HS256" }),
			"no signature": token().then((jwt) => jwt.slice(0, jwt.lastIndexOf(".") + 1)),
			"changed claims": token().then((jwt) => {
				const [head, , signature] = jwt.split(".")
				return `${head}.${encodeJson({ aud: [AUD], exp: now + 600, email: "intruder@example.com" })}.${signature}`
			}),
		}
		for (const [name, jwt] of Object.entries(bad)) {
			expect((await request("/admin/api/kept", await jwt)).status, name).toBe(403)
		}
	})

	it("lets a valid token through, fetching the team's keys once", async () => {
		const jwt = await token()
		const page = await request("/admin", jwt)
		expect(page.status).toBe(200)
		expect(page.headers.get("Content-Type")).toContain("text/html")
		const overview = await request("/admin/api/kept", jwt)
		expect(overview.status).toBe(200)
		expect(await overview.json()).toMatchObject({ app: "kept", ideas: expect.any(Array), waiting: expect.any(Array) })
		// an audience as a plain string, with no issuer, is fine too
		expect((await request("/admin/api/kept", await token({ aud: AUD, iss: undefined }))).status).toBe(200)
		expect(certFetches).toBe(1)
	})

	it("is a 403 when the team's keys can't be fetched", async () => {
		vi.restoreAllMocks()
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 502 }))
		expect((await request("/admin/api/kept", await token())).status).toBe(403)
	})

	it("is open with ADMIN_OPEN=1, as under wrangler dev", async () => {
		const response = await request("/admin/api/kept", undefined, { ...LOCKED, ADMIN_OPEN: "1" })
		expect(response.status).toBe(200)
		expect((await request("/admin/api/kept", undefined, { ADMIN_OPEN: "1" })).status).toBe(200)
		expect((await request("/admin/api/kept", undefined, { ...LOCKED, ADMIN_OPEN: "true" })).status).toBe(403)
	})
})
