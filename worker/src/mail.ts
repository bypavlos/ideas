// emails to whoever left an address on a bug report, when the owner moves the report or answers
// it: cloudflare's email sending (the EMAIL binding), from updates@ideas.quadcodes.dev. every email
// has a stop link, and the one-click unsubscribe headers mail apps show as a button. stopping
// forgets the address. nothing else ever goes to it

import { rulesOf } from "./apps"
import { type BugRow, type BugStatus, newEmailToken } from "./bugs"
import { appName, type Bindings, escapeHtml as e, ORIGIN } from "./http"

export const SENDER = "updates@ideas.quadcodes.dev"

/** the words the apps show for each status */
export const STATUS_WORDS: Record<BugStatus, string> = {
	new: "Received",
	planned: "Planned",
	working: "Working on",
	fixed: "Fixed",
	notbug: "Not a bug",
	rejected: "Closed",
}

/** what each status means, in a line */
const STATUS_LINES: Record<BugStatus, (name: string, version: string | null) => string> = {
	new: () => "It's back with the new reports, waiting for a look.",
	planned: () => "It's a bug, and fixing it is planned.",
	working: () => "It's being fixed now.",
	fixed: (name, version) => (version ? `It's fixed in ${name} ${version}.` : "It's fixed."),
	notbug: () => "It turned out not to be a bug.",
	rejected: () => "It's closed.",
}

export const tokenPattern = /^[0-9a-f]{32}$/

/** what happened with the email: sent, or why not. nothing when there was nothing to send */
export type MailResult = { sent?: true; error?: string }

export function stopLink(row: Pick<BugRow, "id">, token: string) {
	return `${ORIGIN}/stop/${row.id}/${token}`
}

/** the status as a person reads it, "Fixed in 1.16" */
export function statusText(row: Pick<BugRow, "status" | "shipped_in">) {
	return row.status === "fixed" && row.shipped_in ? `Fixed in ${row.shipped_in}` : STATUS_WORDS[row.status]
}

/** the email for a report that moved (`statusChanged`) or got a new note, or both */
export function updateEmail(row: BugRow, token: string, statusChanged: boolean) {
	const name = appName(row.app)
	const stop = stopLink(row, token)
	const subject = statusChanged
		? `Your ${name} bug report: ${statusText(row)}`
		: `A note on your ${name} bug report`
	const line = STATUS_LINES[row.status](name, row.shipped_in)
	const text = [
		`Your bug report to ${name}, "${row.title}", is now: ${statusText(row)}.`,
		line,
		row.note ? `From the developer:\n${row.note}` : null,
		`You can follow it in ${name}: Settings, then Report a bug.`,
		`You get this because you added your email to the report. Replies aren't read.\nStop emails about this report: ${stop}`,
	]
		.filter(Boolean)
		.join("\n\n")
	const p = (body: string, style = "") => `<p style="margin:0 0 16px;${style}">${body}</p>`
	const html = `<!doctype html><html><body style="margin:0;padding:24px;font:15px/1.5 -apple-system,system-ui,Helvetica,sans-serif;color:#1E1715">
<div style="max-width:520px">
${p(`Your bug report to ${e(name)}, <b>${e(row.title)}</b>, is now: <b>${e(statusText(row))}</b>.`)}
${p(e(line))}
${row.note ? p(`<span style="color:#7C716C">From the developer</span><br>${e(row.note).replace(/\n/g, "<br>")}`) : ""}
${p(`You can follow it in ${e(name)}: Settings, then Report a bug.`)}
${p(`You get this because you added your email to the report. Replies aren't read.<br><a href="${e(stop)}" style="color:#7C716C">Stop emails about this report</a>`, "font-size:13px;color:#7C716C")}
</div>
</body></html>`
	return {
		from: { name, email: SENDER },
		subject,
		text,
		html,
		headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
	}
}

/** why an email didn't go out, as the admin page shows it */
function mailError(error: unknown) {
	const code = error !== null && typeof error === "object" && "code" in error ? String(error.code) : null
	if (code === "E_RECIPIENT_PLAN_RESTRICTED") {
		return "not sent: the cloudflare plan only emails verified addresses (workers paid sends to anyone)"
	}
	const message = error instanceof Error ? error.message : String(error)
	return `not sent: ${code ? `${code}, ` : ""}${message}`
}

/** emails the report's sender, if they left an address, about where the report is now. an app without
 * updates (./apps.ts) asks for the address only for a question, so it sends none */
export async function sendUpdate(env: Bindings, row: BugRow, statusChanged: boolean): Promise<MailResult> {
	if (!row.email || !rulesOf(row.app).updates) return {}
	if (!env.EMAIL) return { error: "not sent: no EMAIL binding" }
	let token = row.email_token
	if (!token) {
		// reports from before the stop links had them
		token = newEmailToken()
		await env.DB.prepare("update bugs set email_token = ?1 where id = ?2").bind(token, row.id).run()
		row.email_token = token
	}
	try {
		await env.EMAIL.send({ to: row.email, ...updateEmail(row, token, statusChanged) })
		return { sent: true }
	} catch (error) {
		console.error("email", error)
		return { error: mailError(error) }
	}
}

/** the report a stop link is for, if the link is still good */
async function stopRow(env: Bindings, id: string, token: string) {
	if (!/^[a-z2-7]{10}$/.test(id) || !tokenPattern.test(token)) return null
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
