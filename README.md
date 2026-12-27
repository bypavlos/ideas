# ideas

Feature requests and votes inside the apps: Kept first, then Logged, Pooled and Cropped. No
accounts. Each app install gets a random voter id, has one vote per idea, and can post ideas. A new
idea waits for the owner to approve it before anyone else sees it. Then the board shows what's
planned, what's being worked on and what shipped.

The apps also send bug reports, with device data, logs and screenshots, and each device pool follows
the reports it sent. The owner triages them on the same admin page, in a Bugs tab next to Ideas.
Someone who leaves an email gets one when their report moves (not in Cropped). Accepted ideas and
reports get a GitHub issue in the app's repo, linked both ways; the apps never see it.

Three parts, one contract:

- **`worker/`**: the server. A Cloudflare Worker with D1 at `ideas.bypavlos.dev`. It has the app API
  (`/v1/:app/...`), the admin page (`/admin`, behind Cloudflare Access) and a public page per app
  (`/kept`, `/logged`, `/pooled`, `/cropped`). The API contract the kits build against is in
  [`worker/README.md`](worker/README.md). It was at `ideas.quadcodes.dev`, which still answers the apps
  that call it: see [Two addresses](worker/README.md#two-addresses).
- **`apple/`**: IdeasKit, a Swift package with the client and the SwiftUI board (iOS 17+). The
  package manifest is `Package.swift` at the root, so an app adds this repo by its URL and a tag.
- **`android/`** (to come): a Kotlin library with the Compose board.

## Working on the Swift kit

```bash
swift test   # the client against a stubbed server, on the Mac

# the screenshots need UIKit, so they're tested on a simulator
xcodebuild test -scheme IdeasKit -destination 'platform=iOS Simulator,name=iPhone 17'
```

In an app (Kept's `project.yml`, with XcodeGen):

```yaml
packages:
  IdeasKit:
    url: https://github.com/bypavlos/ideas
    exactVersion: 0.4.0
```

`Ideas(app: "kept", appName: "Kept", version:, deviceName:, sharesActivity:)` holds the board.
`IdeasBoard(ideas:)` is the screen, `IdeasBadge(ideas:)` the pill for the row that leads to it, and
`IdeasNoticeCard(ideas:onOpen:)` the one-time card for people who had the app before the board came.

Bug reports hang off the same `Ideas`:

```swift
let bugs = BugReports(
  ideas: ideas,
  pool: { /* the device pool: its key, this device's id, the pool's names, the last sync */ },
  log: { await Task.detached { BugReports.recentLog(subsystem: "com.example.app", categories: ["sync"]) }.value },
  logNote: "What the app noted in the last day. No names.",
  logPageNote: "The last day. No names.",                     // optional: "See what's in it" opens the log
  screenshotsNote: "They can show other people's names.",      // optional: under the screenshots
  emailNote: "Only if we may write to you with a question about this report.",
  model: "iPhone 16 Pro"
)
```

`BugReportsList(bugs:)` is the screen (the button to report one, and the pool's reports),
`BugReportsBadge(bugs:)` the pill for its row. Call `bugs.appOpened()` when the app comes to the front,
so news shows without opening the list. The pool's key never leaves the device: the server gets a tag
made from it, and device names become a short code per device that the pool turns back into names.

An app with a report screen of its own fills in a `BugReports.Draft` and calls `bugs.send(_:)`:
`BugReports.screenshot(from:)` makes a picture one the server takes, and `BugLogPage(bugs:)` shows the
log.

## Working on the worker

```bash
cd worker
bun install
bun run test       # vitest in workerd, against a local d1 with the migrations applied
bun run typecheck  # generates worker-configuration.d.ts, then tsc
bun run dev        # applies the migrations locally, then wrangler dev on http://127.0.0.1:8798
```

`bun run dev` sets `ADMIN_OPEN=1`, so `/admin` opens without signing in. Never set it on the deployed
worker. The local database lives in `worker/.wrangler/`.

## Deploying

Once:

```bash
cd worker
bunx wrangler d1 create ideas    # copy the id it prints into wrangler.jsonc, d1_databases[0].database_id
```

Then, for every schema change and every release:

```bash
bunx wrangler d1 migrations apply ideas --remote
bunx wrangler deploy
```

`wrangler deploy` also adds the custom domains, `ideas.bypavlos.dev` and `ideas.quadcodes.dev`, and the
daily cron (03:30 UTC), which deletes check-ins older than 90 days, the emails on reports closed that
long ago, any screenshots and logs closed reports still have and those on Cropped's reports older than
90 days, and opens the GitHub issues still missing. Both domains have to be active zones in the same
Cloudflare account as the worker first.

The emails about bug reports go out with Cloudflare's email sending, from
`updates@ideas.bypavlos.dev`. Once:

```bash
bunx wrangler email sending enable ideas.bypavlos.dev   # adds the sending records to the zone
```

On Workers Free it only sends to the account's own verified addresses; everyone else needs Workers
Paid. Until then a report still moves, and the admin page says the email wasn't sent.

GitHub issues for accepted ideas and bug reports need a token, once:

```bash
bunx wrangler secret put GITHUB_TOKEN   # fine-grained, Issues read and write on the repos in GITHUB_REPOS
```

Without it everything works, and nothing goes to GitHub. Once it's set, `POST /admin/api/github/sync`
(or the next cron) opens the issues that are missing.

`/admin` answers 503 "not locked yet" until it's locked:

1. In Cloudflare Zero Trust, add a self-hosted Access application with two public hostnames,
   `ideas.bypavlos.dev/admin` and `ideas.quadcodes.dev/admin` (each covers everything under it), and a
   policy that lets in only the owner's sign-in. It has to be one application: each has its own audience
   tag, and the worker takes one.
2. In `wrangler.jsonc`, set `ACCESS_TEAM` to the team name (the `<team>` in
   `<team>.cloudflareaccess.com`) and `ACCESS_AUD` to the application's audience (AUD) tag, then deploy.

The worker then checks the `Cf-Access-Jwt-Assertion` header on every `/admin` request itself, so a
mistake in the Access setup fails closed (403).
