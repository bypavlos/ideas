# ideas worker

The server at `ideas.quadcodes.dev`: a Cloudflare Worker and one D1 database (`migrations/`). Running,
testing and deploying it is in the [root README](../README.md).

- `src/index.ts`: routing and the daily cron. It exports only `default`, because workerd treats every
  export of the entry module as a handler.
- `src/api.ts`: the app calls, `/v1/:app/...`.
- `src/admin.ts`: the admin API, `/admin/api/...`. `src/access.ts` is the Access check in front of it.
- `src/pages.ts`: the public page `/:app`, the app list at `/`, and the admin page's HTML shell.
- `public/admin/`: the admin page's script and styles, plain JS with no build step. `public/fonts/`
  has Iosevka.
- `src/ideas.ts`, `src/http.ts`, `src/prune.ts`: shared pieces.

No IP address is stored anywhere. The country comes only from `request.cf.country`.

## API contract (v1)

This is what the kits build against. Base URL `https://ideas.quadcodes.dev`. The apps are `kept`,
`logged` and `pooled` (the `APPS` var); any other app is a 404. JSON in and out. Times are numbers in
ms since the epoch. Ids are 10 characters of lowercase base32 (`a-z`, `2-7`).

Every app call sends these headers:

- `X-Ideas-Voter`: a random UUID v4 per install, in lowercase. A missing or malformed one is a 400 on
  every call, `POST /seen` included.
- `X-Ideas-Device`: `iphone` | `ipad` | `mac` | `android` | `tablet`.
- `X-Ideas-Version`: the app version, e.g. `1.16`, at most 16 printable ASCII characters.

A bad device or version is not refused. It's stored as null.

Only the writes that make someone a participant (post, vote, report) create or update the
`voters(app, voter)` row, with device, version and country. Reading the board, taking a vote back and
checking in never create or update one. Nothing records a plain fetch.

A refusal is `{ "code": "...", "message": "..." }` with the status code. The `message` is for
people. Kits should branch on the status and the `code`:

| status | code                                                       | when                                        |
| ------ | ---------------------------------------------------------- | ------------------------------------------- |
| 400    | `bad_voter`                                                | missing or malformed `X-Ideas-Voter`        |
| 400    | `bad_body`, `bad_idea`, `bad_reason`                       | not a JSON object, bad title/body, bad reason |
| 404    | `not_found`                                                | unknown app, path or idea, or not visible to this voter |
| 405    | `method_not_allowed`                                       | wrong method on a known path                |
| 409    | `closed`                                                   | voting on a `done` or `declined` idea       |
| 429    | `too_many_waiting`, `too_many_posts`, `too_many_votes`     | the limits below                            |
| 500    | `internal`                                                 | a bug                                       |

### Idea

```json
{ "id", "title", "body", "status", "votes", "voted", "votedAt"?, "note"?, "shippedIn"?,
  "createdAt", "statusAt", "history": [{ "status", "at" }], "mine" }
```

- `status`: `waiting` | `idea` | `planned` | `working` | `done` | `declined`. Apps never see rejected
  or merged ideas.
- `voted` / `votedAt`: this voter's vote. `votedAt` is left out when there's no vote.
- `note` (the developer's public note) and `shippedIn` (e.g. `1.17`) are left out when empty.
- `mine`: this voter posted it. False for ideas the owner added.
- `history`: status changes, oldest first, starting with `{ "status": "idea", "at": <approved at> }`.
  It's `[]` while the idea is waiting. An idea the owner added starts at the status it was added with.

### Calls

**`GET /v1/:app/ideas`** returns 200 `{ "ideas": [Idea] }`.

- It has approved ideas (`idea`, `planned`, `working`, plus `done` and `declined` with `statusAt` in
  the last 365 days), and this voter's own `waiting` ideas.
- Order: `working`, `planned`, `idea`, then the voter's `waiting` ones, each by votes (most first, ties
  by `createdAt`). Then `done`, then `declined`, each by `statusAt`, newest first.

**`POST /v1/:app/ideas`** with `{ "title", "body"? }` returns 201 `{ "idea": Idea }`.

- The new idea is `waiting` and has the poster's vote, so `votes: 1, voted: true, mine: true`.
- `title` is trimmed and must be 3–80 characters. `body` is trimmed and may be 0–600 characters.
  Missing or null counts as empty. Lengths are in Unicode code points. Anything else is a 400.
- Limits, per voter and app, checked in this order: at most 3 ideas waiting at once
  (`too_many_waiting`), and at most 5 posts per UTC day (`too_many_posts`). Rejected and merged posts
  still count toward the day.

**`PUT /v1/:app/ideas/:id/vote`** returns 200 `{ "votes", "voted": true, "votedAt" }`.
**`DELETE`** on the same path returns 200 `{ "votes", "voted": false }`.

- Both are idempotent. A repeat PUT keeps the original `votedAt`.
- Voting works on `idea`, `planned` and `working`, and on the voter's own `waiting` idea. It's a 409
  `closed` on `done` and `declined`. An unknown id, or someone else's waiting idea, is a 404. DELETE
  follows the same rules.
- A voter can cast at most 100 new votes per app per UTC day (`too_many_votes`). Repeat PUTs and
  DELETEs don't count and are never limited.

**`POST /v1/:app/ideas/:id/report`** with `{ "reason"? }` (at most 200 characters, may be empty) returns
204.

- One report per voter per idea. A second one changes nothing and also returns 204.
- Works on any idea the voter can see, `done` and `declined` included.

**`POST /v1/:app/seen`** (the body is ignored) returns 204.

- Stores `seen(app, voter, UTC day, version, device, country)` only when this voter has a vote or a
  post in this app. Otherwise it's dropped silently.
- One row per day. A second check-in the same day updates it.

A daily cron at 03:30 UTC deletes `seen` rows more than 90 days old (it keeps `today − 90` and
newer).

## Admin

Everything under `/admin`, including its static files, goes through `src/access.ts`:

- With `ACCESS_TEAM` or `ACCESS_AUD` unset, it answers 503 `not locked yet`.
- Otherwise it needs a valid `Cf-Access-Jwt-Assertion` header, or it answers 403:
  - signed RS256 by a key from `https://<ACCESS_TEAM>.cloudflareaccess.com/cdn-cgi/access/certs`
    (cached for an hour, fetched again for an unknown key id at most once a minute)
  - `aud` matches `ACCESS_AUD` (a string or an array)
  - `exp` and `nbf` hold, with 60 s of leeway
  - `iss` is the team's domain, when present
- If the certs can't be fetched, that's a 403 too.
- `ADMIN_OPEN=1` skips the check, only for `wrangler dev` (`bun run dev` sets it). Never set it on the
  deployed worker.
- `/fonts/` is not behind the lock: it's only the font files.

The admin calls:

- `GET /admin`: the page.
- `GET /admin/api/:app`: the overview, `{ app, now, ideas, waiting }`.
  - Each approved idea has its stats:
    - `votes`
    - `active`: its voters with a `seen` row in the last 14 UTC days, today included
    - `newestVote` and `oldestVote`
    - `weekly`: 8 numbers, oldest first. The last one is the 7 days up to now, not calendar weeks.
    - `reports`
  - Each waiting idea has the author's code (the first 4 characters of the voter id), device,
    country, version and age, and up to 2 `similar` approved ideas by shared title words.
- `GET /admin/api/:app/ideas/:id`: the idea, and its voters, newest vote first. Each voter has:
  - `code`, `device`, `country`, `version`, `votedAt`
  - `lastSeen`: a `YYYY-MM-DD` day, or null, which means stats are off
  - `days`: 30 booleans, oldest first, today last
  - `posted`
- `POST /admin/api/:app/ideas` with `{ title, body?, status?, note? }` returns 201. It adds an approved
  idea with no author and no vote. `status` defaults to `idea`, and the history starts there.
- `POST /admin/api/:app/ideas/:id` with `{ status?, note?, shippedIn?, title?, body? }`.
  - A field that's left out stays as it is. Null or blank clears `note` (up to 600 characters) and
    `shippedIn` (up to 16).
  - Changing the status appends to the history.
  - The status of a waiting idea can't be set this way (409 `waiting`): approve, merge or reject it
    first. Its text can be edited.
- `POST .../approve`: a waiting idea becomes `idea`, and its history starts.
- `POST .../reject`: only for a waiting idea. Its votes are deleted. The row stays, hidden, so it still
  counts toward the poster's daily limit.
- `POST .../merge` with `{ into }`: a waiting or approved idea merges into another approved idea.
  - The votes move over. A voter who voted for both keeps a single vote with the earlier date.
  - The merged idea is gone everywhere (404), and its row stays as `merged`.

## Public pages

- `GET /:app`: "Kept · what's next", with three columns:
  - Working on and Planned, by votes, with the vote count and the public note.
  - Done lately: done in the last 90 days, newest first, with "Kept 1.17" (or "Done" without a
    version).
- The description, voters, ids and anything about who voted never appear.
- It's server-rendered HTML with no script, and follows light and dark.
- `GET /`: links to each app's page.

## Where the spec was silent

The simplest choice was taken each time:

- "Per day" means a UTC day, for the limits, the check-ins and the strips.
- A malformed voter header is a 400 even on `POST /seen`, which otherwise always answers 204.
- An unknown device or an overlong version is stored as null instead of refused.
- On the board, the voter's own waiting ideas come after `idea`, and `declined` comes after `done`.
- Merging into a `done` or `declined` idea is allowed, so a duplicate of something shipped can be
  folded into it.
- The public page shows the note, not the description, since the description is the poster's text.
