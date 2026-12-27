// ideas as stored, and as the apps and the admin page see them

import { type IssueLink, issueLink } from "./github"
import { DAY, lastDays, utcDay } from "./http"

/** the statuses apps see once an idea is approved */
export const APPROVED = ["idea", "planned", "working", "done", "declined"] as const
export type Approved = (typeof APPROVED)[number]
/** the ones a vote can still change */
export const OPEN = ["idea", "planned", "working"] as const

export type Status = "waiting" | Approved | "rejected" | "merged"
export type HistoryEntry = { status: Approved; at: number }

export function isApproved(status: string): status is Approved {
	return (APPROVED as readonly string[]).includes(status)
}

export function isOpen(status: string) {
	return (OPEN as readonly string[]).includes(status)
}

export type IdeaRow = {
	id: string
	app: string
	title: string
	body: string
	status: Status
	note: string | null
	shipped_in: string | null
	author: string | null
	created_at: number
	approved_at: number | null
	status_at: number
	history: string
	merged_into: string | null
	/** the github issue, "owner/repo#123", once it's accepted */
	issue: string | null
}

/** an idea for an app, the v1 contract's shape */
export type AppIdea = {
	id: string
	title: string
	body: string
	status: Status
	votes: number
	voted: boolean
	votedAt?: number
	note?: string
	shippedIn?: string
	createdAt: number
	statusAt: number
	history: HistoryEntry[]
	mine: boolean
}

export function appIdea(
	row: IdeaRow,
	votes: number,
	votedAt: number | null,
	voter: string,
): AppIdea {
	// in the contract's order, the optional ones only when there's something
	return {
		id: row.id,
		title: row.title,
		body: row.body,
		status: row.status,
		votes,
		voted: votedAt !== null,
		...(votedAt !== null ? { votedAt } : {}),
		...(row.note ? { note: row.note } : {}),
		...(row.shipped_in ? { shippedIn: row.shipped_in } : {}),
		createdAt: row.created_at,
		statusAt: row.status_at,
		history: JSON.parse(row.history) as HistoryEntry[],
		mine: row.author !== null && row.author === voter,
	}
}

// working, planned, ideas and the voter's waiting ones by votes, then done and declined by date
const GROUP: Record<string, number> = { working: 0, planned: 1, idea: 2, waiting: 3, done: 4, declined: 5 }

export function boardOrder(a: AppIdea, b: AppIdea) {
	const group = (GROUP[a.status] ?? 9) - (GROUP[b.status] ?? 9)
	if (group !== 0) return group
	if (a.status === "done" || a.status === "declined") return b.statusAt - a.statusAt
	return b.votes - a.votes || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
}

/** the first 4 characters of a voter id, all the admin page shows of one */
export function voterCode(voter: string | null) {
	return voter === null ? null : voter.slice(0, 4)
}

/** the key a blocked poster is unblocked with, null when they aren't blocked */
export function blockedKey(author: string | null, blocked: ReadonlyMap<string, string>) {
	return (author !== null && blocked.get(author)) || null
}

/** the numbers the admin page shows for an idea */
export type IdeaStats = {
	votes: number
	/** voters of it who opened the app in the last 14 days (a `seen` row) */
	active: number
	newestVote: number | null
	oldestVote: number | null
	/** votes per week for the last 8 weeks, oldest first, this week last */
	weekly: number[]
	reports: number
}

export const ACTIVE_DAYS = 14
export const WEEKS = 8

const noStats = (): IdeaStats => ({
	votes: 0,
	active: 0,
	newestVote: null,
	oldestVote: null,
	weekly: Array(WEEKS).fill(0),
	reports: 0,
})

/** stats for every idea of an app, or just one */
export async function ideaStats(db: D1Database, app: string, now: number, only?: string) {
	const since = utcDay(now - (ACTIVE_DAYS - 1) * DAY)
	const week = 7 * DAY
	const [votes, weeks, reports] = await db.batch<Record<string, number | string | null>>([
		db
			.prepare(
				`with active as (select distinct voter from seen where app = ?1 and day >= ?2)
				select v.idea, count(*) as votes, count(a.voter) as active,
					max(v.created_at) as newest, min(v.created_at) as oldest
				from votes v left join active a on a.voter = v.voter
				where v.app = ?1 and (?3 is null or v.idea = ?3)
				group by v.idea`,
			)
			.bind(app, since, only ?? null),
		db
			.prepare(
				`select idea, cast((?2 - created_at) / ?3 as integer) as ago, count(*) as n from votes
				where app = ?1 and created_at > ?2 - ?3 * ${WEEKS} and (?4 is null or idea = ?4)
				group by idea, ago`,
			)
			.bind(app, now, week, only ?? null),
		db
			.prepare(
				`select r.idea, count(*) as n from reports r join ideas i on i.id = r.idea
				where i.app = ?1 and (?2 is null or r.idea = ?2) group by r.idea`,
			)
			.bind(app, only ?? null),
	])
	const stats = new Map<string, IdeaStats>()
	const of = (idea: string) => {
		let found = stats.get(idea)
		if (!found) stats.set(idea, (found = noStats()))
		return found
	}
	for (const row of votes!.results) {
		const s = of(row.idea as string)
		s.votes = row.votes as number
		s.active = row.active as number
		s.newestVote = row.newest as number
		s.oldestVote = row.oldest as number
	}
	for (const row of weeks!.results) {
		const ago = Math.min(WEEKS - 1, Math.max(0, Math.floor(row.ago as number)))
		of(row.idea as string).weekly[WEEKS - 1 - ago]! += row.n as number
	}
	for (const row of reports!.results) of(row.idea as string).reports = row.n as number
	return { get: (idea: string) => stats.get(idea) ?? noStats() }
}

/** an idea for the admin page */
export type AdminIdea = IdeaStats & {
	id: string
	title: string
	body: string
	status: Status
	note: string | null
	shippedIn: string | null
	/** the poster's voter code, null for one the admin added */
	author: string | null
	/** the key to unblock the poster with (./blocked.ts), null when they aren't blocked */
	blockedAuthor: string | null
	createdAt: number
	approvedAt: number | null
	statusAt: number
	history: HistoryEntry[]
	/** only on the admin page, never in the apps */
	issue: IssueLink | null
}

/** `blocked`: the app's blocked voters, each with its key */
export function adminIdea(
	row: IdeaRow,
	stats: IdeaStats,
	blocked: ReadonlyMap<string, string>,
): AdminIdea {
	return {
		id: row.id,
		title: row.title,
		body: row.body,
		status: row.status,
		note: row.note,
		shippedIn: row.shipped_in,
		author: voterCode(row.author),
		blockedAuthor: blockedKey(row.author, blocked),
		createdAt: row.created_at,
		approvedAt: row.approved_at,
		statusAt: row.status_at,
		history: JSON.parse(row.history) as HistoryEntry[],
		issue: issueLink(row.issue),
		...stats,
	}
}

/** whether each of the last 30 days has a `seen` row, oldest first, today last */
export function strip(days: Iterable<string>, now: number, count = 30) {
	const seen = new Set(days)
	return lastDays(now, count).map((day) => seen.has(day))
}

// words that say nothing about what an idea is
const STOPWORDS = new Set(
	"the and for with from that this into your you can when what all more some any app add new use get let make way also just like able have has are was not but about each".split(
		" ",
	),
)

/** an idea's title as a set of words, for spotting the same idea asked twice */
export function words(text: string) {
	const found = new Set<string>()
	for (const raw of text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u)) {
		if (raw.length < 3 || STOPWORDS.has(raw)) continue
		// habits and habit are the same word here
		found.add(raw.length > 4 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw)
	}
	return found
}

/** up to 2 approved ideas sharing the most title words with `title`, most votes first on a tie */
export function similar<T extends { title: string; votes: number }>(title: string, ideas: T[]) {
	const mine = words(title)
	return ideas
		.map((idea) => ({ idea, shared: [...words(idea.title)].filter((w) => mine.has(w)).length }))
		.filter((match) => match.shared > 0)
		.sort((a, b) => b.shared - a.shared || b.idea.votes - a.idea.votes)
		.slice(0, 2)
		.map((match) => match.idea)
}
