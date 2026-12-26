// bug reports as stored, and as the apps and the admin page see them

import { rulesOf } from "./apps"
import { type IssueLink, issueLink } from "./github"
import { length } from "./http"
import { voterCode } from "./ideas"

/** notbug and rejected both close a report: "not a bug" and "closed" in the apps */
export const BUG_STATUSES = ["new", "planned", "working", "fixed", "notbug", "rejected"] as const
export type BugStatus = (typeof BUG_STATUSES)[number]
export type BugHistoryEntry = { status: BugStatus; at: number }

export function isBugStatus(status: unknown): status is BugStatus {
	return typeof status === "string" && (BUG_STATUSES as readonly string[]).includes(status)
}

/** the statuses that close a report. its screenshots and log are deleted the moment it gets one */
export const CLOSED_BUG = ["fixed", "notbug", "rejected"] as const satisfies readonly BugStatus[]
/** the same, for an sql `in (...)` */
export const CLOSED_BUG_SQL = CLOSED_BUG.map((status) => `'${status}'`).join(", ")

export function isClosedBug(status: BugStatus) {
	return (CLOSED_BUG as readonly BugStatus[]).includes(status)
}

// what a report may hold
export const BODY_MAX = 2000
export const STEPS_MAX = 2000
export const EMAIL_MAX = 254
/** logs keep their newest part, the last this many bytes */
export const LOGS_MAX_BYTES = 256 * 1024
export const DEVICE_KEYS_MAX = 30
export const DEVICE_VALUE_MAX = 200
export const SCREENSHOTS_MAX = 3
export const SCREENSHOT_MAX_BYTES = 1_500_000
/** screenshots go up right after the report, by the same install, within this long */
export const SCREENSHOT_WINDOW_MS = 60 * 60 * 1000
export const REPORTS_PER_DAY = 5
export const TITLE_MAX = 80

export const poolPattern = /^[0-9a-f]{64}$/
/** a device's code in its pool, which the pool's devices turn back into its name. never the name */
export const deviceRefPattern = /^[0-9a-f]{16}$/
/** the device data keys that are never kept: a device's name stays in its pool */
const DEVICE_KEYS_DROPPED = new Set(["name", "deviceName"])

export type BugRow = {
	id: string
	app: string
	title: string
	body: string
	steps: string
	email: string | null
	status: BugStatus
	note: string | null
	shipped_in: string | null
	reporter: string
	pool: string | null
	device: string
	logs: string | null
	version: string | null
	country: string | null
	created_at: number
	status_at: number
	history: string
	issue: string | null
	/** the stop link's token, while there's an email */
	email_token: string | null
}

/** a random token for a report's stop link */
export function newEmailToken() {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** a report's text from a request, trimmed and checked, or why not */
export function bugText(
	body: Record<string, unknown>,
): { body: string; steps: string; email: string | null } | string {
	if (typeof body.body !== "string") return "body must be a string"
	for (const key of ["steps", "email"] as const) {
		const value = body[key]
		if (value !== undefined && value !== null && typeof value !== "string") return `${key} must be a string`
	}
	const text = body.body.trim()
	const steps = typeof body.steps === "string" ? body.steps.trim() : ""
	const email = typeof body.email === "string" ? body.email.trim() : ""
	if (length(text) < 3 || length(text) > BODY_MAX) return `body must be 3 to ${BODY_MAX} characters`
	if (length(steps) > STEPS_MAX) return `steps must be at most ${STEPS_MAX} characters`
	if (email !== "" && (email.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
		return "email doesn't look like an email address"
	}
	return { body: text, steps, email: email || null }
}

/** a title from the body: its first line, cut at a word to fit */
export function titleOf(text: string) {
	const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? text.trim()
	const chars = [...line]
	if (chars.length <= TITLE_MAX) return line
	const cut = chars.slice(0, TITLE_MAX - 1).join("")
	const space = cut.lastIndexOf(" ")
	return `${(space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** the device data an app sends: short strings under simple keys. anything else is dropped, and
 * so is a device name, and a device code that isn't one */
export function deviceData(value: unknown): Record<string, string> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {}
	const found: Record<string, string> = {}
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		if (Object.keys(found).length >= DEVICE_KEYS_MAX) break
		if (!/^[A-Za-z0-9_.-]{1,32}$/.test(key) || DEVICE_KEYS_DROPPED.has(key)) continue
		const text =
			typeof raw === "string"
				? raw.trim()
				: typeof raw === "number" || typeof raw === "boolean"
					? String(raw)
					: null
		if (text === null || text === "" || length(text) > DEVICE_VALUE_MAX) continue
		if (key === "ref" && !deviceRefPattern.test(text)) continue
		found[key] = text
	}
	return found
}

/** logs as text, keeping the newest part when they're too long */
export function logsOf(value: unknown): string | null | Error {
	if (value === undefined || value === null) return null
	if (typeof value !== "string") return new Error("logs must be a string")
	if (value.trim() === "") return null
	const bytes = new TextEncoder().encode(value)
	if (bytes.length <= LOGS_MAX_BYTES) return value
	// a cut in the middle of a character becomes a replacement character, and goes with the first line
	const tail = new TextDecoder().decode(bytes.slice(bytes.length - LOGS_MAX_BYTES))
	const newline = tail.indexOf("\n")
	return `[older lines left out]\n${newline >= 0 ? tail.slice(newline + 1) : tail}`
}

/** a screenshot's type from its first bytes: png or jpeg, nothing else */
export function imageType(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
	const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
	if (bytes.length > 8 && png.every((byte, i) => bytes[i] === byte)) return "image/png"
	if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
	return null
}

/** a report for an app: what its sender sees. no email, no log text, no device data, no issue */
export type AppBug = {
	id: string
	title: string
	body: string
	steps: string
	status: BugStatus
	note?: string
	shippedIn?: string
	/** the device it was sent from, as its code in the pool: the app knows its name */
	deviceRef?: string
	screenshots: number
	/** the app's log went with it: the log itself stays with the admin */
	withLog: boolean
	createdAt: number
	statusAt: number
	history: BugHistoryEntry[]
	/** this install sent it, rather than another device of the pool */
	mine: boolean
}

export function appBug(row: BugRow, screenshots: number, voter: string): AppBug {
	const device = JSON.parse(row.device) as Record<string, string>
	return {
		id: row.id,
		title: row.title,
		body: row.body,
		steps: row.steps,
		status: row.status,
		...(row.note ? { note: row.note } : {}),
		...(row.shipped_in ? { shippedIn: row.shipped_in } : {}),
		...(device.ref && deviceRefPattern.test(device.ref) ? { deviceRef: device.ref } : {}),
		screenshots,
		withLog: row.logs !== null,
		createdAt: row.created_at,
		statusAt: row.status_at,
		history: JSON.parse(row.history) as BugHistoryEntry[],
		mine: row.reporter === voter,
	}
}

/** a report in the admin page's list */
export type AdminBugSummary = {
	id: string
	title: string
	status: BugStatus
	createdAt: number
	statusAt: number
	/** the sender's voter code, and the pool's first 4 characters */
	reporter: string
	pool: string | null
	version: string | null
	country: string | null
	model: string | null
	os: string | null
	screenshots: number
	hasLogs: boolean
	hasEmail: boolean
	/** the sender is emailed when the report moves: they left an address, and their app does that */
	emails: boolean
	hasSteps: boolean
	issue: IssueLink | null
}

export function adminBugSummary(row: BugRow, screenshots: number): AdminBugSummary {
	const device = JSON.parse(row.device) as Record<string, string>
	return {
		id: row.id,
		title: row.title,
		status: row.status,
		createdAt: row.created_at,
		statusAt: row.status_at,
		reporter: voterCode(row.reporter)!,
		pool: row.pool ? row.pool.slice(0, 4) : null,
		version: row.version,
		country: row.country,
		model: device.model ?? null,
		os: device.os ?? null,
		screenshots,
		hasLogs: row.logs !== null,
		hasEmail: row.email !== null,
		emails: row.email !== null && rulesOf(row.app).updates,
		hasSteps: row.steps !== "",
		issue: issueLink(row.issue),
	}
}

/** a report on its own page in admin: everything */
export type AdminBug = AdminBugSummary & {
	body: string
	steps: string
	email: string | null
	note: string | null
	shippedIn: string | null
	device: Record<string, string>
	logs: string | null
	history: BugHistoryEntry[]
	files: { n: number; type: string; size: number }[]
	/** other reports from the same device pool, or the same install out of a pool */
	related: { id: string; title: string; status: BugStatus; createdAt: number }[]
}

// new ones first, oldest first, so the queue reads in order. then the rest by when it last moved
const GROUP: Record<BugStatus, number> = { new: 0, working: 1, planned: 2, fixed: 3, notbug: 4, rejected: 4 }

export function adminBugOrder(a: AdminBugSummary, b: AdminBugSummary) {
	const group = GROUP[a.status] - GROUP[b.status]
	if (group !== 0) return group
	if (a.status === "new") return a.createdAt - b.createdAt
	return b.statusAt - a.statusAt
}
