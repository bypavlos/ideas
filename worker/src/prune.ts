// the daily cron's work. check-ins (`seen`) are the only rows that age out: they only exist to tell
// whether voters still use the app, and 90 days is plenty for the 14-day and 30-day numbers

import { type Bindings, DAY, utcDay } from "./http"

export const SEEN_DAYS = 90

/** deletes `seen` rows from before the last 90 days */
export async function prune(env: Bindings, now: number) {
	const { meta } = await env.DB.prepare("delete from seen where day < ?1")
		.bind(utcDay(now - SEEN_DAYS * DAY))
		.run()
	console.log(`pruned ${meta.changes} check-ins`)
}
