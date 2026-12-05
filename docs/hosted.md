# Hosted dojo

One small locked server per customer, in the operator's AWS account, that the operator cannot read.

## Trust

A customer's data is encrypted on their own server: its disk opens only with a share from their KMS key, released
only to an attested published image (`releases.json`), and a share their Mac hands only to that image; their copy in
the bucket is sealed under their share. The operator has no admin path in: no SSH, no SSM, and `proof` tries every
one with full admin and fails. The code is public to every customer here and their Mac follows main
(`infra/mac/follow.sh`, fast-forward only), so a release is published code. Every request their Mac makes to their
server goes through one client that sends only to the TLS key their attested server reported (`send`,
`hooks/dojo-hook.mjs`), and nothing before it. Anyone who wants zero trust in the operator self-hosts.

## How a customer joins (no step by the owner after the invitation)

1. Any GitHub account signs up by claiming a name: one unpaid server per account, made stopped (`unpaid` and
   `suspended` in its `customers.json` entry). Once dojo is installed on their Mac, join.sh opens the operator's
   payment link (the operator's monthly price, `price_usd_month`, whatever size their server becomes), naming that
   account (`client_reference_id`); its next run asks the join service (`/paid`), which finds the paid checkout in Stripe
   (a restricted key: read checkout sessions and customers, write subscriptions), keeps the subscription and starts the
   server. A day unpaid, the watch deletes everything of theirs (`leave`), and the account can sign up again. One who
   paid on the payment page first is invited by the watch within five minutes, with its GitHub username field
   (`join/watch.mjs`). The owner
   invites test users without payment: workflow `hosted`, action `onboard`, with an email and a GitHub handle.
2. An invitation is kept in the hosted bucket (`invites/`), never in the repo; it is what lets their GitHub sign-in
   claim a server. The code is public, so nothing at GitHub changes for them. No id, email or handle appears
   in a run's log either: the workflow reads them from the run's event inside a step and masks
   them before anything prints, and a run's concurrency group names a customer only by a hash.
3. They paste the repo's link into Claude Code on their Mac. The agent follows README "Get dojo": has them name
   their server, and runs `infra/hosted/join.sh <name>`.
4. join.sh signs them in to dojo's GitHub app with no scopes (GitHub's device flow: a code they enter at github.com;
   the app's client id is the operator's `github_client_id`), a token that shows their username and reaches nothing
   else, and sends it to the join service (`join.tf`, a Lambda behind the operator's public `join_url`), which asks
   GitHub whose it is, refuses one with any scope, and keeps nothing of it. A request in the wrong shape is refused in
   milliseconds, before GitHub or the bucket is asked anything, and a refusal is only a line in the function's log.
   The watch is its own function on a schedule, whose invocations a flood delays (queued and retried) but cannot drop. An invited
   handle claims the name (`<name>.<zone>`; common names and any address already in the zone are kept for the operator): the invitation is spent first, written only over the copy read, so
   one invitation makes one server; the name joins `customers.json` (also a conditional write), and the service
   dispatches `apply`. Their
   Mac then fetches its S3 keys with the claim secret it chose: the service makes them in IAM and hands them straight
   to the Mac, with the product's Google sign-in app (a Desktop OAuth client; Google treats its secret as public).
5. join.sh installs the collector, hooks and release-following (`infra/mac/setup.sh`), seals their token and the
   Google app to their server, writes their recovery file, and waits until their Mac has pinned the server's key. Secrets (their Anthropic key, budget, Granola key) go
   through `infra/hosted/ask.sh`, a hidden macOS dialog piped straight into the sealing command: never the chat.
6. From the next Claude Code session, every session start names the next open step (`src/hosted/setup.ts`): their
   model key and budget, Google accounts (signed in on their Mac through a loopback address with PKCE, so the
   refresh token goes to their server sealed), Granola or Plaud, the Claude connector (it signs in with their dojo
   key, which their Mac puts on the clipboard), and the Claude Code cloud environment. `about("dojo:")` explains dojo
   from its one source, `docs/dojo.md`.

## What the owner sees (telemetry)

Content-free events in each customer's place in the bucket (`telemetry/`): setup steps started, finished or failed
with error kind and duration (from the join service, the Mac and the server); each hour the release, record counts
per source, memory, swap, CPU count and load, database size and disk use; each resize (from, to, why, how long it was
locked) and the disk growing into it. Their Mac overwrites `telemetry/mac-answering.json` every five minutes. The
customer sees the same events with `dojo telemetry`. The owner reads them from their own Mac: `infra/server/admin.sh
infra/hosted/telemetry.sh` (who each server belongs to, their newest events, how many times each was sized up and
down, invitations not yet claimed, the join service's refusals from its log). Nothing in them is their data, a name or text.

## Size (the customer chooses, on dojo's recommendation)

Every server starts as an m7g.medium with a 50 GB disk and stays on around the clock. Each size has its own price, held
in Stripe and named by the "Stripe prices" setting ({instance type: price id}): Small m7g.medium, Medium m7g.large,
Large m7g.xlarge. A paying customer's server changes size only when they accept an offer: the join service writes
`offer.json` (`join/watch.mjs`) once 3 of the last 6 hours used three quarters of memory or more, swapped, or ran near
its processors, before it slows; or, for the size down, after 3 roomy days. Their agent tells them both prices
(`offerNews`), and `infra/hosted/resize-mac.sh` accepts: `/resize` moves their subscription to the new price (Stripe
prorates) and only then dispatches the resize. An invited test user pays nothing, so theirs changes size on its own as
below. Each hour the join service reads each server's health (`join/rules.mjs`) and the hosted workflow carries out what
it decides (`infra/hosted/resize.sh`):

- **Up** a size (m7g.medium, large, xlarge: memory and processors double) when 3 of the last 6 hours were short of
  memory, swapping or busier than its processors; **down** one after 3 days that would fit in half. At most one change
  every two hours, judged only on hours since the last one, and only on the server's own health events: the
  customer's Mac user cannot write those (nor the operator's, the join service's, share A, unlock requests or TLS
  reports), so a Mac cannot steer a resize.
- **The disk** grows by half at 80% full, online: the volume is enlarged and the server grows into it (`dojo-grow` in
  the image) while it serves. Disks never shrink.
- **On its own only up to what the price pays for**: an m7g.medium (about $30 a month) with a disk up to 150 GB
  (`join/rules.mjs`, AUTO). Beyond that the owner is asked on Telegram, once a day, and approves with `resize`.
- **A new machine size restarts the server**, so it starts only right after the customer's Mac says it is answering
  (it answers unlock requests every minute), and the server unlocks about two minutes later; with the Mac away nothing
  changes and the next hour tries again. A size that cannot start goes back to the one it had.
- **Their agent tells them** at their next session what changed and why, in words
  dojo builds from the change's fields (`resizeNews`), never text from the operator.
- **A resize never leaves it off.** A size that fails to start, or does not serve within 20 minutes, goes back to the
  size it had. A runner that dies between stopping and starting leaves it stopped: the join service's watch starts
  any server stopped half an hour outside a resize (and not stopped for payment) once its Mac is answering. The
  workflow's `resize` action sets a size by hand; a size outside the ladder is never changed automatically.

## Running it (workflow `hosted`, by hand)

1. `image`: builds the image from stable's commit on a throwaway builder (the pinned builder image in
   `image/inputs.json`; `list` shows it beside the newest) and adds its release line to main's `releases.json` (its
   own `release` job, the only one that pushes). The two newest lines are the approved ones.
2. `apply`: every customer in the bucket's `customers.json` on the newest release, and the join service. Each server
   starts small, an m7g.medium with a 50 GB data disk; `"type"` and `"disk_gb"` in their entry hold the size a resize
   gave it. The join service runs this itself when a customer claims a name.
3. `resize`: one customer's server to a size (`size`: an m7g type, or a disk in GB), as the join service does hourly.
4. `signups`: what the join service reads from Stripe, read-only: sessions, paid sign-ups, how many it would invite.
5. `trial`: the whole journey with a fictional customer (an invitation, a claim through the join service, the
   server the dispatched apply makes, the Mac's keys, unlock, HTTPS, a search, telemetry, the disk grown online, a
   larger size while the Mac answers, a reboot it unlocks again, the privacy proof) and leaving.
6. `proof`: with full admin, tries KMS, SSM and the bucket for that customer; every attempt must fail.

## Runs, payment and costs

- **No run is lost.** Each run the join service starts is a job in the bucket (`jobs/`), marked started and finished
  by the run. Runs that change Terraform's customers (apply, leave, rebuild, drop, image) wait their turn in one lane, so
  a leave never deletes a disk an apply is attaching; a resize waits in its customer's own; none cancels another. A
  leave also ends any server an interrupted apply left outside Terraform's state.
  A run GitHub dropped anyway (not started in 20 minutes) is dispatched again, up to three times; one that failed,
  never started or never finished reaches the owner on Telegram (`join/jobs.mjs`).
- **Payment stops, the server stops** (`join/billing.mjs`). Each hour the watch reads each paying customer's Stripe
  subscription: cancelled or unpaid (after Stripe's own retries and emails) stops their server, keeps their sealed
  data, and their agent tells them at their next session (their Mac reads `telemetry/billing.json`); the stop is `suspended` in their customers.json entry, which every
  apply keeps and a resize refuses; paying again
  starts it; after 30 days stopped, everything is deleted (`leave`). dojo sends no email of its own; Stripe emails
  them about the payment. Owner-invited test users have no subscription and are never stopped.
- **Bounded costs.** The bucket keeps an overwritten object's old versions 30 days and the job records 30 days. Each
  customer's place is held to 200 GB (the owner hears past it, once a day), and the watch gives each customer at most
  40 seconds and a bounded number of objects, so one cannot stall the others.

## Keeping it running

- **A new release.** Build an `image`; its line lands in `releases.json` on main. Every customer's Mac follows stable
  (`infra/mac/follow.sh`), so it learns the new fingerprint once stable has it. Then `apply`: each server is replaced by one on the new
  image; the data disk is detached cleanly and attached to the new server, which asks the Mac again and reopens it.
  Terraform never replaces or destroys a data disk (`prevent_destroy`); the server follows the disk's zone.
- **A restart.** Each boot asks the Mac afresh (`unlock/<instance>-<boot>.cbor`). The Mac's collector (launchd) answers within
  a minute; while it is away the server waits with its disk closed and nothing served. AWS reboots
  a hung server and moves one off failed hardware (alarms per customer). `reboot` tests it.
- **Down and cost alerts.** The join service checks each customer's `/health` every five minutes and tells the owner
  on Telegram once it has stayed down 30 minutes, and never when it heals (`join/watch.mjs`); nothing of their data is read. Each
  customer has an AWS budget on their `dojo-customer` tag that emails the owner when the month is forecast past the
  operator's `alert_usd_month`.
- **A lost server or disk.** `rebuild` makes a new server, and a new disk when the old one is gone (`drop` deletes a
  disk on purpose, to test this). The new disk opens with the same two shares, the service restores the
  configuration and secrets from the sealed copy (`dojo restore`) and pulls and indexes the archive. The customer
  signs in to the Claude connector again.
- **A lost Mac.** On a new Mac, `infra/hosted/join.sh <recovery-file>`: the same share, a new dojo key, and new S3 keys
  from the join service (the recovery file holds the claim secret), so the server carries on; the connector signs in
  again. Without the recovery file their data cannot be opened by anyone.
- **A new dojo key.** `dojo rotate-token` on their Mac: their hooks use it at once, their server takes it within a
  minute and signs every connector out; the connector and a cloud environment's network secret take the new key.
- **A customer leaves.** Nothing of theirs is kept. They ask their agent (`about("dojo:leaving")`:
  `infra/hosted/leave-mac.sh` posts their Mac's claim secret to the join service, which dispatches `leave`, then removes
  dojo from the Mac once they agree), or the owner runs `leave`. Both run
  `infra/hosted/leave.sh`: the data disk (the one path that deletes one), then off the list and `apply` (server,
  address, alarms, budget, the Mac's user and keys; Terraform schedules their KMS key's deletion in AWS's shortest
  window, 7 days), then every version of every object in their place in the bucket (sealed archive, configuration,
  secrets, telemetry), their claim, their invitation and their Parameter Store entries. It ends by printing the objects
  left (0) and the key's state (PendingDeletion). Leaving first cancels their subscription in Stripe (`cancel`, the key's one
  write); if that fails, their agent gives them the billing portal's link (the operator's `portal_link`); once deleted, their name can be taken again.

Price, payment link, billing portal, join service and GitHub sign-in app are the operator's
settings, served by the operator's site (`infra/hosted/operator.sh`, `robotdojo.ai/hosted.json`), never kept here. The code is MIT licensed (`LICENSE`).
