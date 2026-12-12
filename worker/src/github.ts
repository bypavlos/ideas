// github issues for what the owner accepts: an idea that's planned or being worked on, a bug report
// that's planned or being fixed. the issue links to the admin page, and the admin page to the
// issue. the apps never see it. without GITHUB_TOKEN nothing goes out, and the daily cron (or the
// admin's sync) catches up once there is one

import { appName, type Bindings, ORIGIN } from "./http"
import type { BugRow } from "./bugs"
import type { IdeaRow } from "./ideas"

/** the statuses that want an open issue, the same words for both */
const ACCEPTED = new Set(["planned", "working"])
/** the statuses that close one, and why */
const CLOSING: Record<string, "completed" | "not_planned"> = {
	done: "completed",
	fixed: "completed",
	declined: "not_planned",
	rejected: "not_planned",
	notbug: "not_planned",
}

export function isAccepted(status: string) {
	return ACCEPTED.has(status)
}

/** an idea with its votes, or a report with its screenshots: what an issue is made from */
export type Item =
	| { kind: "idea"; row: IdeaRow; votes: number }
	| { kind: "bug"; row: BugRow; screenshots: number }

/** what happened with github: the issue it has now, or why it has none */
export type GithubResult = { issue?: string; error?: string }

const TABLE = { idea: "ideas", bug: "bugs" } as const

/** the repo an app's issues go to, from GITHUB_REPOS */
export function repoOf(env: Bindings, app: string) {
	for (const pair of (env.GITHUB_REPOS ?? "").split(",")) {
		const [name, repo] = pair.split(":").map((part) => part.trim())
		if (name === app && repo && /^[\w.-]+\/[\w.-]+$/.test(repo)) return repo
	}
	return null
}

/** an app that shares its repo with another (pooled, in logged's) says so in the title and a label */
function sharesRepo(app: string, repo: string) {
	return repo.split("/")[1]!.toLowerCase() !== app
}

/** text people wrote, as it goes in an issue: an @ can't mention anyone on github */
function quiet(text: string) {
	return text.replace(/@(?=[\w-])/g, "@​")
}

export function adminLink(item: Item) {
	const { app, id } = item.row
	return item.kind === "idea" ? `${ORIGIN}/admin#${app}/${id}` : `${ORIGIN}/admin#${app}/bugs/${id}`
}

export function issueTitle(item: Item, repo: string) {
	const title = quiet(item.row.title)
	return sharesRepo(item.row.app, repo) ? `${appName(item.row.app)}: ${title}` : title
}

export function issueLabels(item: Item, repo: string) {
	const labels = [item.kind === "idea" ? "enhancement" : "bug", "board"]
	if (sharesRepo(item.row.app, repo)) labels.push(item.row.app)
	return labels
}

export function issueBody(item: Item) {
	const name = appName(item.row.app)
	const kind = item.kind === "idea" ? "idea" : "report"
	const footer = `---\n[On the admin page](${adminLink(item)}) · ${kind} \`${item.row.id}\``
	if (item.kind === "idea") {
		const { row, votes } = item
		return [
			`An idea from the ${name} board, ${row.status}. ${votes} ${votes === 1 ? "vote" : "votes"}.`,
			row.body ? quiet(row.body) : "_No description._",
			row.note ? `**Note on the board:** ${quiet(row.note)}` : null,
			footer,
		]
			.filter(Boolean)
			.join("\n\n")
	}
	const { row, screenshots } = item
	const device = JSON.parse(row.device) as Record<string, string>
	const build = device.build ? `(${device.build})` : null
	const app = [name, row.version ?? device.version, build].filter(Boolean).join(" ")
	const extras = [
		screenshots > 0 ? `${screenshots} ${screenshots === 1 ? "screenshot" : "screenshots"}` : null,
		row.logs !== null ? "logs" : null,
	].filter(Boolean)
	return [
		`A bug report from ${name}, ${row.status}.`,
		`**What went wrong**\n\n${quiet(row.body)}`,
		`**Steps to make it happen again**\n\n${row.steps ? quiet(row.steps) : "_None given._"}`,
		`**Device:** ${[device.model, device.os, app]
			.filter((part): part is string => Boolean(part))
			.map(quiet)
			.join(" · ")}`,
		extras.length > 0 ? `${extras.join(" and ")} on the admin page.` : null,
		footer,
	]
		.filter(Boolean)
		.join("\n\n")
}

async function github(env: Bindings, method: string, path: string, body: unknown) {
	return fetch(`https://api.github.com${path}`, {
		method,
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${env.GITHUB_TOKEN}`,
			"Content-Type": "application/json",
			"User-Agent": "ideas-worker",
			"X-GitHub-Api-Version": "2022-11-28",
		},
		body: JSON.stringify(body),
	})
}

/** a new issue for the item, saved on it. an item that has one already keeps it */
export async function openIssue(env: Bindings, item: Item): Promise<GithubResult> {
	if (item.row.issue) return { issue: item.row.issue }
	const repo = repoOf(env, item.row.app)
	if (!repo) return { error: `no github repo for ${item.row.app} in GITHUB_REPOS` }
	if (!env.GITHUB_TOKEN) return { error: "no github token yet" }
	let response: Response
	try {
		response = await github(env, "POST", `/repos/${repo}/issues`, {
			title: issueTitle(item, repo),
			body: issueBody(item),
			labels: issueLabels(item, repo),
		})
	} catch (error) {
		return { error: `github didn't answer: ${String(error)}` }
	}
	if (!response.ok) return { error: `github said ${response.status}` }
	const { number } = (await response.json()) as { number: number }
	const issue = `${repo}#${number}`
	// only if it has none still: two accepts at once keep the first issue
	await env.DB.prepare(`update ${TABLE[item.kind]} set issue = ?1 where id = ?2 and issue is null`)
		.bind(issue, item.row.id)
		.run()
	item.row.issue = issue
	return { issue }
}

/** opens or closes an existing issue */
async function setState(env: Bindings, issue: string, open: boolean, reason?: "completed" | "not_planned") {
	const [repo, number] = issue.split("#")
	if (!env.GITHUB_TOKEN) return { issue, error: "no github token yet" }
	try {
		const response = await github(env, "PATCH", `/repos/${repo}/issues/${number}`, {
			state: open ? "open" : "closed",
			...(open ? {} : { state_reason: reason }),
		})
		return response.ok ? { issue } : { issue, error: `github said ${response.status}` }
	} catch (error) {
		return { issue, error: `github didn't answer: ${String(error)}` }
	}
}

/** what a status change means for the item's issue. accepted: open one, or reopen it. done, fixed,
 * declined, rejected or not a bug: close it. anything else leaves it be */
export async function followStatus(env: Bindings, item: Item, from: string): Promise<GithubResult> {
	const to = item.row.status
	if (to === from) return item.row.issue ? { issue: item.row.issue } : {}
	if (isAccepted(to)) {
		if (!item.row.issue) return openIssue(env, item)
		if (CLOSING[from]) return setState(env, item.row.issue, true)
		return { issue: item.row.issue }
	}
	const reason = CLOSING[to]
	if (reason && item.row.issue) return setState(env, item.row.issue, false, reason)
	return item.row.issue ? { issue: item.row.issue } : {}
}

/** an issue for every accepted idea and report that has none, a few at a time */
export async function syncIssues(env: Bindings, limit = 20) {
	const opened: string[] = []
	const failed: { id: string; error: string }[] = []
	if (!env.GITHUB_TOKEN) return { opened, failed, error: "no github token yet" }
	const [ideas, bugs] = await env.DB.batch<Record<string, unknown>>([
		env.DB.prepare(
			`select i.*, (select count(*) from votes v where v.idea = i.id) as votes from ideas i
			where i.status in ('planned', 'working') and i.issue is null order by i.created_at limit ?1`,
		).bind(limit),
		env.DB.prepare(
			`select b.*, (select count(*) from bug_files f where f.bug = b.id) as screenshots from bugs b
			where b.status in ('planned', 'working') and b.issue is null order by b.created_at limit ?1`,
		).bind(limit),
	])
	const items: Item[] = [
		...(ideas!.results as (IdeaRow & { votes: number })[]).map(
			(row): Item => ({ kind: "idea", row, votes: row.votes }),
		),
		...(bugs!.results as (BugRow & { screenshots: number })[]).map(
			(row): Item => ({ kind: "bug", row, screenshots: row.screenshots }),
		),
	]
	for (const item of items.slice(0, limit)) {
		const result = await openIssue(env, item)
		if (result.issue) opened.push(result.issue)
		else failed.push({ id: item.row.id, error: result.error ?? "unknown" })
	}
	return { opened, failed }
}

/** a github issue as stored, "owner/repo#123", for the admin page */
export type IssueLink = { repo: string; number: number; url: string }

export function issueLink(issue: string | null): IssueLink | null {
	const match = issue?.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/)
	if (!match) return null
	return { repo: match[1]!, number: Number(match[2]), url: `https://github.com/${match[1]}/issues/${match[2]}` }
}

/** "owner/repo#123" from an issue's url, or null */
export function issueFromUrl(url: string) {
	const match = url.trim().match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/)
	return match ? `${match[1]}#${match[2]}` : null
}
