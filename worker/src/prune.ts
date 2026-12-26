// the daily cron's work. check-ins (`seen`) age out: they only exist to tell whether voters still
// use the app, and 90 days is plenty for the 14-day and 30-day numbers. so do the email addresses on
// bug reports, 90 days after the report closed: by then there's nothing left to tell. screenshots
// and logs go the moment a report closes (./admin.ts), and here if one was left behind. an app can
// also have them go some days after the report came, open or not (./apps.ts)

import { filesDays } from "./apps"
import { CLOSED_BUG_SQL } from "./bugs"
import { type Bindings, DAY, utcDay } from "./http"

export const SEEN_DAYS = 90
export const EMAIL_DAYS = 90

/** deletes `seen` rows from before the last 90 days, the emails of reports closed before them, and
 * the screenshots and logs of every report that's closed or too old for its app */
export async function prune(env: Bindings, now: number) {
	const done = [
		`status in (${CLOSED_BUG_SQL})`,
		...filesDays().map(({ app, days }) => `(app = '${app}' and created_at < ${now - days * DAY})`),
	].join(" or ")
	const [seen, emails, files, logs] = await env.DB.batch([
		env.DB.prepare("delete from seen where day < ?1").bind(utcDay(now - SEEN_DAYS * DAY)),
		env.DB.prepare(
			`update bugs set email = null, email_token = null
			where email is not null and status in (${CLOSED_BUG_SQL}) and status_at < ?1`,
		).bind(now - EMAIL_DAYS * DAY),
		env.DB.prepare(`delete from bug_files where bug in (select id from bugs where ${done})`),
		env.DB.prepare(`update bugs set logs = null where logs is not null and (${done})`),
	])
	console.log(
		`pruned ${seen!.meta.changes} check-ins, ${emails!.meta.changes} emails, ` +
			`${files!.meta.changes} screenshots, ${logs!.meta.changes} logs`,
	)
}
