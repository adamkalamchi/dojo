# Working on dojo

Someone who pasted this repo's link to get dojo (hosted or self-host) is not working on it: follow README.md, "Get dojo",
instead of this file.

Read `SPEC.md` first: its Layers section says what belongs in this public repo and what goes to apps,
configuration or data, and the privacy check enforces it. `README.md` is how dojo fits together, `MAP.md` every MCP
tool, source and table (generated). This file is how to work here.

## The system in one breath

Macs capture (chat stores, Apple data) into an append-only archive and push its sealed segments to S3. The
cloud server pulls them, captures API sources (Google, Granola, Meet, Plaud), derives a Postgres index and
serves it as MCP over HTTPS, plus the Claude Code hooks that add persona, goal and memory to every turn.
Decisions (filing, notes, goals, preferences) are archive events, so a rebuild keeps them.

## Before you change anything

- The goal of the whole platform is compounding intelligence. A change ships only if it makes what dojo knows compound
  (more of it linked and reused by what comes next) without adding noise, cost or rework; otherwise it is not made.
  Every change moves in that one direction.
- Derived data is a function of the archive and the code, so a wrong record is a product bug, fixed generally: change
  the code that made it, test from the wrong stored state the code must repair, and let the product redo the data. A
  step reconciles what it stored with what its code says now, never applies a change once; a stored model output
  carries a version that a fix bumps. The fix is tested live at once, never left for the nightly run: its commit
  message names the one step it fixed, `[rerun: dojo dream --step linked]`, never the whole pipeline (its cost) or an
  id, and the deploy reruns that step on the server's data, failing the run if it fails. Done is the live record
  after that rerun. A hand edit, or an answer restated so the data comes out right, is never the fix.
- The owner runs exactly the customer setup, with maximum data, and a change reaches every customer at once across the
  whole product (Mac, server image, setup). Done means it runs on a customer server, not only the owner's: stable
  moving is not done until the customer image that holds it is released and servers are on it.
- Read the board for the topic (`board` tool) and keep it current with `card`: doing when you start, done
  only once deployed and verified.
- Search memory (`search`, `resume_topic`) for what was already decided. Don't redo verified work.
- Place each piece of a change in its SPEC.md layer before you write it. Names, dates, ids, decisions and one-off runs
  (trials, backfills, a fix for one record) are configuration (`owner()`) or a personal app, never core; tests and
  comments use only `test/world.ts`. The pre-commit and CI reviews are the last net, not the design step.
- Prefer an existing library or standard over new code. Tight code is the bar: size caps only go down, and they are
  met by removing code, never by bending it to the measure (`SPEC.md`, Size). Run `npm run format` before committing.

## How to write code here

Beautiful code is the point, because it works better: clean structure leaves less to confuse a reader or an agent, so
fewer bugs. Write it right the first time; nothing comes back later to clean it up. `npm run caps` checks the countable
parts.

- Reuse before writing: search for a helper that already does it. A second copy of anything means extract one.
- One concern per function and per module, named for what it means (`fileSession`, not `handle2`). Split by
  concern, never to fit a count.
- Flat control flow: return early; no block nested more than 3 deep.
- A function takes at most 4 parameters; past that, pass the context object (`Ctx`, `Paths`) it belongs to.
- Imports go at the top. An inline `import()` only defers a heavy or optional module, and says so.
- Every error is handled, surfaced, or dropped with a comment saying why it is safe to drop.
- A change deletes what it replaces, in the same commit.
- Comments say why, never what.
- Leave every file you touch passing these rules: the counts in `caps.json` only go down.

## How changes ship

Push your branch. CI (`.github/workflows/ci.yml`) merges main into it, runs every gate, pushes the result to
main and deploys it to the server through the `dojo-deploy` role. No pull requests. A run whose main moved
merges again and re-tests. Every Mac follows main on its own (`infra/mac/follow.sh`).

Before a change is committed (the pre-commit hook, through the server's `review_change` tool) and again before it lands,
a model reads what it adds for anything personal (`ci/review.ts`, SPEC.md, Layers); `[full review]`
in a commit message has it read the whole tree once. Gates, all in `npm run ci`: formatting (Prettier), typecheck, size caps (`caps.json`), PII scan (no personal data in the repo, ever),
`MAP.md` current (`npm run map`), journeys. The people tests need Python with Splink
(`er/requirements.txt` in `~/.dojo/py`); without it they fail locally and pass in CI.

## The server

- Code at `/opt/dojo/current` (systemd unit `dojo`), data in `DOJO_HOME=/var/lib/dojo`, Postgres local.
- Reach it only over SSM, never SSH: `infra/server/admin.sh infra/server/ssm.sh '<command>'` from a Mac.
  `admin.sh` reads the admin keys from the 1Password vault (service-account token in `~/.dojo/op-token`).
- Terraform: `infra/server/tf.sh plan|apply`. Rotate a key everywhere: `infra/server/rotate-key.sh`.
- Nightly pipeline at 3am in the owner's time zone (their Mac's clock, else the `timezone` setting; "dream" in the log); filing and summaries also run every few minutes.

## Keys and money

- Keys live in the vault (on Macs) and in Parameter Store under `/dojo/secret/` (the server, and GitHub
  through the shared `github-keys` role). Never in the repo, a file you commit, or a chat.
- Model calls go through the tiers in `src/llm/models.ts` (Anthropic, then xAI, Google, OpenAI, unless the `providers` setting chooses and orders them) and fail
  closed without an approved budget (`src/llm/budget.ts`, `DOJO_HOME/budgets.json`).

## Data

What may enter this repo is SPEC.md, Layers. The owner's own names and settings are configuration (Parameter Store
`/dojo/secret/Dojo_owner_settings`, read with `owner()` in `src/config.ts`); a feature for one person is an app in their own repo.

User data lives in `DOJO_HOME` (`~/.dojo` on a Mac), never in this repo. The archive is never deleted from;
derived data is rebuilt from it (`node src/cli.ts derive --full`).
