# ideas worker

The server at `ideas.bypavlos.dev`: a Cloudflare Worker and one D1 database (`migrations/`). Running,
testing and deploying it is in the [root README](../README.md).

- `src/index.ts`: routing and the daily cron. It exports only `default`, because workerd treats every
  export of the entry module as a handler.
- `src/api.ts`: the app calls, `/v1/:app/...`.
- `src/admin.ts`: the admin API, `/admin/api/...`. `src/access.ts` is the Access check in front of it.
- `src/pages.ts`: the public page `/:app`, the app list at `/`, and the admin page's HTML shell.
- `public/admin/`: the admin page's script and styles, plain JS with no build step. `public/fonts/`
  has Iosevka.
- `src/blocked.ts`: the senders the owner blocked (see Blocked senders).
- `src/bugs.ts`: bug reports as stored and as the apps and the admin page see them.
- `src/github.ts`: the GitHub issues for accepted ideas and reports.
- `src/mail.ts`: the emails to people who left an address on a report, and the stop page.
- `src/apps.ts`: what's different per app. Cropped keeps no country, emails nobody, and drops
  screenshots and logs 90 days after the report came. An app that isn't listed there has none of this.
- `src/ideas.ts`, `src/http.ts`, `src/prune.ts`: shared pieces.

No IP address is stored anywhere. The country comes only from `request.cf.country`, and isn't stored
for Cropped.

## Two addresses

The board is at `ideas.bypavlos.dev`. It was at `ideas.quadcodes.dev`, and that one stays for as long as
an installed app calls it or a sent email links to it. Both are custom domains of this one worker, with
the same database. At the old address (`moved` in `src/index.ts`):

- `/v1/...` is answered as at the new one, never redirected: a redirect can drop the body of a POST.
- `/stop/...` too: mail apps don't follow a redirect when they unsubscribe.
- `/admin` and every other page redirect (301, kept for an hour) to the same path at the new address.
  The browser keeps the `#kept/<id>` part, so an old link opens the same item.
- `/admin/api/...` and the admin page's script and styles are answered, behind the same lock, so an
  admin page that was open there keeps working.

New links, in GitHub issues and emails, are always to the new address (`ORIGIN` in `src/http.ts`).

## API contract (v1)

This is what the kits build against. Base URL `https://ideas.bypavlos.dev`. The apps are `kept`,
`logged`, `pooled` and `cropped` (the `APPS` var); any other app is a 404. JSON in and out. Times are
numbers in ms since the epoch. Ids are 10 characters of lowercase base32 (`a-z`, `2-7`).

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
| 400    | `bad_body`, `bad_idea`, `bad_reason`, `bad_bug`            | not a JSON object, bad idea, reason or report |
| 403    | `blocked`                                                  | a new idea, a new vote or an idea report from a blocked sender |
| 404    | `not_found`                                                | unknown app, path or idea, or not visible to this voter |
| 405    | `method_not_allowed`                                       | wrong method on a known path                |
| 409    | `closed`                                                   | voting on a `done` or `declined` idea, a screenshot for a closed report |
| 409    | `too_late`, `too_many_screenshots`, `busy`                 | a screenshot after the hour, a fourth, two at once |
| 413    | `too_big`                                                  | a screenshot over 1.5 MB                    |
| 415    | `bad_image`                                                | a screenshot that isn't a PNG or JPEG       |
| 429    | `too_many_waiting`, `too_many_posts`, `too_many_votes`, `too_many_reports` | the limits below |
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
newer). It also takes the emails, screenshots and logs closed bug reports shouldn't have any more (see
Bug reports and Emails).

### Blocked senders

The owner can block an install, one app at a time. From then on its new ideas, new votes and idea
reports are a 403 `blocked`, and nothing of them is stored, not even in `voters`.

- Everything else works as before: reading the board, a repeat PUT of a vote it has, taking a vote
  back, checking in, and bug reports with their screenshots. So nobody loses the way to reach the owner.
- What it sent before stays, votes included.
- The check comes after the ones for the text and the idea, and before the limits. So a bad idea is
  still a 400, an idea it can't see a 404, and a vote on a `done` one a 409 `closed`.
- IdeasKit up to 0.4.0 doesn't know the code. It shows its answer for any other refusal: "That didn't go
  through. Try again in a bit."
- A block is on the random voter id, so a new install of the app is a new sender.

### Bug reports

A report comes from one install (its voter id) and the device pool it's in. The app sends the pool as
`X-Ideas-Pool`: 64 lowercase hex characters, the SHA-256 of `ideas-pool:` and the pool's key, so the
server can't get back to the key and nobody outside the pool can guess the tag. Leave it out when the
device isn't in a pool. A malformed one is ignored, as if left out. Only the two bug calls read it.

```json
{ "id", "title", "body", "steps", "status", "note"?, "shippedIn"?, "deviceRef"?, "screenshots",
  "withLog", "createdAt", "statusAt", "history": [{ "status", "at" }], "mine" }
```

- `status`: `new` | `planned` | `working` | `fixed` | `notbug` | `rejected`. `notbug` ("Not a bug")
  and `rejected` ("Closed") both close a report.
- Closing a report (`fixed`, `notbug` or `rejected`) deletes its screenshots and log in the same step.
  What was written and the device data stay. Reopening it doesn't bring them back. The daily cron
  deletes any a closed report still has. Cropped's go 90 days after the report came, open or not.
- `title` is the body's first line, cut at a word to 80 characters, until the owner renames it.
- `deviceRef` is `device.ref` from the report, when it had a good one: the sending device's code in
  its pool, which the pool's devices turn back into its name. The name itself never reaches the
  server. `mine`: this install sent it.
- `screenshots` is how many it has, `withLog` whether it has a log: 0 and false once they're deleted.
- The email, the log itself, the rest of the device data and the GitHub issue never come back to the apps.

**`POST /v1/:app/bugs`** with `{ "body", "steps"?, "email"?, "logs"?, "device"? }` returns 201
`{ "bug": Bug }`.

- `body` (what went wrong) is trimmed, 3–2000 characters. `steps` (how to make it happen again) 0–2000.
- `email` is optional, so the sender gets updates (see Emails below), or for Cropped only so the owner
  can write with a question. Only the admin page shows it.
  One that doesn't look like an address is a 400 `bad_bug`, like any other bad field.
- `logs` is text. Over 256 KB, only the newest 256 KB are kept, from a line start.
- `device` is an object of short values: up to 30 keys of `A-Z a-z 0-9 _ . -` (up to 32 characters),
  each a string, number or boolean of at most 200 characters. Anything else is dropped, not refused.
  `name` and `deviceName` are always dropped, and so is a `ref` that isn't 16 lowercase hex
  characters. The kits send `model`, `os`, `version`, `build`, `language`, `poolSize`, `lastSync`,
  `ref` and what the app adds.
- At most 5 reports per install and app per UTC day (429 `too_many_reports`).

**`POST /v1/:app/bugs/:id/screenshots`** with a PNG or JPEG as the body returns 201
`{ "screenshots": n }`.

- Only the install that sent the report, within an hour of it. Anyone else gets a 404, a late one a
  409 `too_late`, and one for a report that's closed by then a 409 `closed`.
- At most 3 a report (409 `too_many_screenshots`), each at most 1.5 MB (413 `too_big`). Anything but
  a PNG or JPEG, by its first bytes, is a 415 `bad_image`.

**`GET /v1/:app/bugs`** returns 200 `{ "bugs": [Bug] }`, newest first, at most 100.

- The reports this install sent, and with a pool, every report sent from that pool, plus the reports
  of any install whose pool is that pool now. So after the pool's key changes, the older reports come
  along as each device opens the list.
- For an install that sent a report, this updates which pool it's in. Nothing else is recorded.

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
- A call that changes something has to come from the admin page. When the browser says it comes from
  somewhere else (`Origin` isn't the address the call goes to, or `Sec-Fetch-Site` isn't
  `same-origin`), the answer is 403 `other_site`. A script sends neither header and goes through with
  a valid sign-in. Reading isn't checked.
- `/fonts/` is not behind the lock: it's only the font files.

The admin calls:

- `GET /admin`: the page. Each app has two tabs: Ideas (waiting, all ideas, the open one with its
  reports and voters, and the blocked senders) and Bugs (new reports with quick moves, all reports, the
  open one with its device data, log, screenshots and the other reports from its pool). Both show the
  GitHub issue, with links to open, link or unlink one.
- `GET /admin/api/:app`: the overview, `{ app, now, repo, bugs, ideas, waiting, blocked }`.
  - `repo` is the app's GitHub repo from `GITHUB_REPOS`, or null.
  - `bugs` counts the reports: `{ total, new, open }`, where open is new, planned or working.
  - Each approved idea has its stats:
    - `votes`
    - `active`: its voters with a `seen` row in the last 14 UTC days, today included
    - `newestVote` and `oldestVote`
    - `weekly`: 8 numbers, oldest first. The last one is the 7 days up to now, not calendar weeks.
    - `reports`
  - Each waiting idea has the author's code (the first 4 characters of the voter id), device,
    country, version and age, and up to 2 `similar` approved ideas by shared title words.
  - `blocked` has the blocked senders, newest first: `{ sender, code, device, country, version,
    blockedAt }`.
- `GET /admin/api/:app/ideas/:id`: the idea, and its voters, newest vote first. Each voter has:
  - `code`, `device`, `country`, `version`, `votedAt`
  - `lastSeen`: a `YYYY-MM-DD` day, or null, which means stats are off
  - `days`: 30 booleans, oldest first, today last
  - `posted`

  And its `reports`, the newest 50, newest first: `{ sender, code, device, country, version, reason,
  reportedAt, blocked }`.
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
- `POST .../block`: `{}` blocks who posted the idea, a rejected or merged one included (409 `no_sender`
  for an idea the owner added). `{ report }` blocks who sent that report of it, by its `sender`. Both
  answer `{ sender, code }`. Blocking someone twice changes nothing.
- `DELETE /admin/api/:app/blocked/:sender` unblocks. A 404 when that sender isn't blocked.
- `sender` is 16 hex characters of a SHA-256 of the app and the voter id. The full voter id is enough
  to act as that install, so it never leaves the server. Every admin view of an idea has
  `blockedAuthor`: its poster's `sender` while they're blocked, or null.

Bug reports:

- `GET /admin/api/:app/bugs`: `{ app, now, repo, emails, bugs }`, every report, new ones first (oldest
  first), then working, planned, fixed, and not a bug and closed, each by when it last moved. Without
  the email, logs and body; `hasEmail`, `hasLogs`, `hasSteps` say what's there. `emails` says whether
  the app emails senders at all, and on a report whether this one's sender would get one.
- `GET /admin/api/:app/bugs/:id`: the whole report, with `email`, `device`, `logs`, `files` and up to
  10 `related` reports from the same pool or install.
- `GET /admin/api/:app/bugs/:id/screenshots/:n`: a screenshot, as the image.
- `POST /admin/api/:app/bugs/:id` with `{ status?, note?, shippedIn?, title?, notify? }`, as for
  ideas. A status that closes the report deletes its screenshots and log. A move (back to `new`
  isn't one) or a new note emails the sender, when they left an address and the app sends updates,
  unless `notify` is false. The answer then has `email: { sent: true }` or `email: { error }`.
- `DELETE /admin/api/:app/bugs/:id`: the report and its screenshots, for good. An issue stays.

GitHub issues, for ideas and reports alike. The repo for each app is in `GITHUB_REPOS` (pooled's go in
logged's repo, with "Pooled:" in the title and a `pooled` label), the token is the `GITHUB_TOKEN`
secret:

- Setting the status to `planned` or `working` opens an issue, when there's none, labelled
  `enhancement` or `bug`, and `board`. Back to one of those from a closed status opens it again.
- `done` and `fixed` close it as completed, `declined`, `notbug` and `rejected` as not planned.
- The issue links to the item on the admin page. It has the text, steps and device, never the email
  or logs. An @ in what people wrote can't mention anyone.
- Every admin view of an idea or a report has `issue`: `{ repo, number, url }` or null.
- When GitHub fails or there's no token, the change still happens, and the answer has
  `github: { error }`.
- `POST .../ideas/:id/issue` and `POST .../bugs/:id/issue`: `{}` opens one now (an item with one
  keeps it), `{ url }` links an existing issue, `{ url: null }` forgets the link.
- `POST /admin/api/github/sync` opens an issue for every accepted idea and report without one, 20 at a
  time, and answers `{ opened, failed }`. The daily cron does the same.

## Emails

Someone who left an address on a report hears when it moves or gets a new note, and nothing else.
Cropped sends none of these (`src/apps.ts`): its form asks for the address only for a question.

- From `updates@ideas.bypavlos.dev`, with Cloudflare's email sending (the `EMAIL` binding). The
  subject says the app and the status ("Your Kept bug report: Fixed in 1.17"), or "A note on your Kept
  bug report". The text has the report's title, the status in a line, the note, and where to follow
  it in the app. Never the logs or device data.
- Every email has a stop link, `/stop/:id/:token`, and the one-click unsubscribe headers that mail
  apps show as a button. GET asks first, so link checkers stop nothing; POST stops, deletes the address
  and answers "Emails stopped". A link that's used up or wrong says "Already stopped".
- The daily cron deletes the address 90 days after a report closed (fixed, not a bug or closed).
- On the Workers Free plan, Cloudflare only sends to the account's own verified addresses: anyone
  else is `email: { error }` with "not sent". Sending to everyone needs Workers Paid.
- `wrangler dev` doesn't send: it writes each email to `.wrangler/tmp/email/`.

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
