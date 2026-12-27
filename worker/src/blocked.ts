// senders the admin blocked, per app, by the random id of their install. their new ideas, votes and
// idea reports are refused. reading the board, taking a vote back, check-ins and bug reports work as
// always, and what they sent before stays

import { refuse } from "./http"

/** a refusal when this voter is blocked, null when they aren't */
export async function refuseBlocked(db: D1Database, app: string, voter: string) {
	const row = await db
		.prepare("select 1 from blocked where app = ?1 and voter = ?2")
		.bind(app, voter)
		.first()
	return row ? refuse(403, "blocked", "this sender can't add ideas, votes or reports anymore") : null
}

/** what the admin page calls a sender by. it can't be turned back into the voter id, which alone is
 * enough to act as that install, so it never leaves the server */
export async function senderKey(app: string, voter: string) {
	const bytes = new TextEncoder().encode(`ideas-sender:${app}:${voter}`)
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
	return Array.from(hash.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")
}

export const senderKeyPattern = /^[0-9a-f]{16}$/

/** the app's blocked voters, each with its key */
export async function blockedIn(db: D1Database, app: string) {
	const { results } = await db
		.prepare("select voter from blocked where app = ?1")
		.bind(app)
		.all<{ voter: string }>()
	return new Map(
		await Promise.all(
			results.map(async ({ voter }) => [voter, await senderKey(app, voter)] as const),
		),
	)
}

export async function block(db: D1Database, app: string, voter: string) {
	await db
		.prepare("insert or ignore into blocked (app, voter, created_at) values (?1, ?2, ?3)")
		.bind(app, voter, Date.now())
		.run()
}

export async function unblock(db: D1Database, app: string, voter: string) {
	await db.prepare("delete from blocked where app = ?1 and voter = ?2").bind(app, voter).run()
}
