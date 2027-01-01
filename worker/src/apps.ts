// what's different per app. an app that isn't here has none of this: it's what its own privacy page
// says, so it changes together with that page

type Rules = {
	/** keep the country cloudflare says a call comes from */
	country: boolean
	/** screenshots and logs go this many days after the report came, open or not. null: they stay
	 * until the report closes */
	filesDays: number | null
}

const SHARED: Rules = { country: true, filesDays: null }

const RULES: Record<string, Partial<Rules>> = {
	kept: { country: false },
	cropped: { country: false, filesDays: 90 },
	tracked: { country: false, filesDays: 90 },
}

export function rulesOf(app: string): Rules {
	return { ...SHARED, ...RULES[app] }
}

/** the apps whose screenshots and logs go after some days, and how many */
export function filesDays(): { app: string; days: number }[] {
	return Object.keys(RULES).flatMap((app) => {
		const days = rulesOf(app).filesDays
		return days === null ? [] : [{ app, days }]
	})
}
