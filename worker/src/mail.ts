// the stop page. the board used to email whoever left an address on a bug report when it moved, and
// every one of those emails has a stop link. nothing is sent anymore, and the links keep working:
// stopping forgets the address

import type { BugRow } from "./bugs"
import { appName, type Bindings, escapeHtml as e, ideaIdPattern } from "./http"

const tokenPattern = /^[0-9a-f]{32}$/

/** the report a stop link is for, if the link is still good */
async function stopRow(env: Bindings, id: string, token: string) {
	if (!ideaIdPattern.test(id) || !tokenPattern.test(token)) return null
	const row = await env.DB.prepare("select id, app, email_token from bugs where id = ?1")
		.bind(id)
		.first<Pick<BugRow, "id" | "app" | "email_token">>()
	return row?.email_token === token ? row : null
}

const STOP_CSS = `body{margin:0;padding:48px 24px;font:16px/1.5 -apple-system,system-ui,Helvetica,sans-serif;background:#FBF8F6;color:#1E1715}
@media (prefers-color-scheme:dark){body{background:#141110;color:#F4EDEA}}
main{max-width:440px;margin:0 auto}h1{font-size:24px;margin:0 0 12px}p{margin:0 0 20px}
button{font:inherit;font-weight:600;padding:12px 20px;border-radius:12px;border:0;background:#E8492A;color:#fff;cursor:pointer}`

function stopPage(title: string, body: string, status = 200) {
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="robots" content="noindex"><title>${e(title)}</title><style>${STOP_CSS}</style></head><body><main><h1>${e(title)}</h1>${body}</main></body></html>`,
		{
			status,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
			},
		},
	)
}

/** /stop/:id/:token. GET asks, so link checkers that open every link stop nothing. POST stops: the
 * page's button, or a mail app's one-click unsubscribe */
export async function stop(request: Request, env: Bindings, id: string, token: string) {
	const row = await stopRow(env, id, token)
	if (request.method === "GET") {
		if (!row) {
			return stopPage("Already stopped", "<p>No emails go out about this report anymore.</p>")
		}
		return stopPage(
			`Stop emails about your ${appName(row.app)} bug report?`,
			`<p>You won't hear when it moves, and the email address is deleted from the report. You can still follow it in ${e(appName(row.app))}.</p><form method="post"><button type="submit">Stop emails</button></form>`,
		)
	}
	if (request.method !== "POST") {
		return new Response("method not allowed", { status: 405, headers: { Allow: "GET, POST" } })
	}
	if (row) {
		await env.DB.prepare("update bugs set email = null, email_token = null where id = ?1 and email_token = ?2")
			.bind(row.id, token)
			.run()
	}
	return stopPage("Emails stopped", "<p>No more emails about this report, and the address is deleted.</p>")
}
