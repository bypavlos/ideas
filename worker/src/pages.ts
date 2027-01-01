// the html pages: an app's public "what's next" (no script, only approved ideas and vote
// counts, nothing about voters), the list of apps at /, and the admin page's shell

import { appName, type Bindings, DAY, escapeHtml as e } from "./http"
import type { IdeaRow } from "./ideas"

// done ideas show this long under "Done lately"
const DONE_LATELY_MS = 90 * DAY

// each app's own accent, light and dark
const ACCENTS: Record<string, [string, string]> = {
	kept: ["#E8492A", "#FF6B4A"],
	logged: ["#2F4A7A", "#93ABD8"],
	pooled: ["#A84808", "#FF9A3C"],
	cropped: ["#D9421F", "#FF7A5C"],
	tracked: ["#8A5A00", "#FFC53D"],
}

const PAGE_CSS = `
:root{--bg:#FBF8F6;--card:#FFFFFF;--ink:#1E1715;--dim:#7C716C;--line:#EAE1DC;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#141110;--card:#221C1A;--ink:#F4EDEA;--dim:#A39893;--line:#3A302D}}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--ink);font-family:-apple-system,"SF Pro Text",system-ui,Helvetica,sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
.pin{max-width:1020px;margin:0 auto;padding:34px 40px 40px}
.ptitle{font-size:34px;font-weight:800;letter-spacing:-.6px}
.psub{font-size:16px;margin-top:6px;color:var(--dim)}
.pcols{display:grid;grid-template-columns:repeat(3,1fr);gap:20px;margin-top:28px}
.ph3{font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;margin-bottom:10px;color:var(--dim)}
.ph3.on{color:var(--accent)}
.pi{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin-bottom:10px;font-size:14px}
.pi b{font-size:16px;display:block;margin-bottom:3px}
.pi .v{color:var(--dim)}
.pn{margin-top:8px;line-height:1.4}
.none{color:var(--dim);font-size:14px;padding:4px 2px}
.apps{list-style:none;margin-top:28px;display:grid;gap:10px;max-width:420px}
.apps a{display:block;text-decoration:none}
@media (max-width:760px){.pin{padding:28px 20px}.pcols{grid-template-columns:1fr}}
`

function page(title: string, body: string, style = "") {
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${e(title)}</title>
<style>${PAGE_CSS}${style}</style>
</head>
<body>
${body}
</body>
</html>
`,
		{
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
			},
		},
	)
}

const votes = (n: number) => `${n} ${n === 1 ? "vote" : "votes"}`

type Row = Pick<IdeaRow, "title" | "status" | "note" | "shipped_in" | "status_at"> & { votes: number }

/** GET /:app, made from the same data the apps read, so it's always current */
export async function publicPage(env: Bindings, app: string) {
	const { results } = await env.DB.prepare(
		`select i.title, i.status, i.note, i.shipped_in, i.status_at,
			(select count(*) from votes v where v.idea = i.id) as votes
		from ideas i
		where i.app = ?1 and (i.status in ('working', 'planned') or (i.status = 'done' and i.status_at >= ?2))`,
	)
		.bind(app, Date.now() - DONE_LATELY_MS)
		.all<Row>()
	const name = appName(app)
	const byVotes = (a: Row, b: Row) => b.votes - a.votes
	const item = (row: Row, line: string) =>
		`<div class="pi"><b>${e(row.title)}</b><div class="v">${e(line)}</div>${row.note ? `<div class="pn">${e(row.note)}</div>` : ""}</div>`
	const column = (title: string, rows: Row[], line: (row: Row) => string, on = false) =>
		`<section class="pc"><h2 class="ph3${on ? " on" : ""}">${title}</h2>${
			rows.length > 0
				? rows.map((row) => item(row, line(row))).join("")
				: `<p class="none">Nothing right now.</p>`
		}</section>`
	const of = (status: string) => results.filter((row) => row.status === status)
	const [light, dark] = ACCENTS[app] ?? ACCENTS.kept!
	return page(
		`${name} · what's next`,
		`<main class="pin">
<h1 class="ptitle">${e(name)} · what's next</h1>
<p class="psub">Vote and suggest in the app: Settings → Ideas. Updated live.</p>
<div class="pcols">
${column("Working on", of("working").sort(byVotes), (row) => votes(row.votes), true)}
${column("Planned", of("planned").sort(byVotes), (row) => votes(row.votes))}
${column(
	"Done lately",
	of("done").sort((a, b) => b.status_at - a.status_at),
	(row) => (row.shipped_in ? `${name} ${row.shipped_in}` : "Done"),
)}
</div>
</main>`,
		`:root{--accent:${light}}@media (prefers-color-scheme:dark){:root{--accent:${dark}}}`,
	)
}

/** GET /: the apps with a board */
export function indexPage(apps: string[]) {
	return page(
		"Ideas",
		`<main class="pin">
<h1 class="ptitle">Ideas</h1>
<p class="psub">What's next in each app. Vote and suggest in the app itself.</p>
<ul class="apps">
${apps.map((app) => `<li><a class="pi" href="/${e(app)}"><b>${e(appName(app))}</b><span class="v">what's next →</span></a></li>`).join("\n")}
</ul>
</main>`,
	)
}

/** GET /admin: the shell. ../public/admin/admin.js fills it from /admin/api */
export function adminPage(apps: string[], open: boolean) {
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>Ideas · admin</title>
<link rel="stylesheet" href="/admin/admin.css">
<script src="/admin/admin.js" defer></script>
</head>
<body>
<div class="adm" id="admin" data-apps="${e(apps.join(","))}" data-open="${open ? "1" : ""}">
<div class="atop"><span><b>IDEAS</b> · ADMIN</span></div>
<p class="legend">LOADING…</p>
</div>
</body>
</html>
`,
		{
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy":
					"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
			},
		},
	)
}
