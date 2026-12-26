# dojo spec

## Layers: what goes where

Everything in dojo belongs to exactly one of four layers. This section is the one source for it: CLAUDE.md, README
and the customer setup point here, and the privacy check (`ci/pii.ts`) reads its rules from the block below, so a
change here changes every agent and the check in the same commit.

1. **Core product**: this repo, public, the same for everyone and the only code in a hosted image. Abstract code
   only: no person, company, place, account, device, reading or decision from anyone's life, and no operator's ids
   (they are configuration). Tests draw only on the invented world in `test/world.ts`.
2. **Personal apps**: each person's own code, in a private repo in their own GitHub account, loaded only by their own
   install (`docs/apps.md`). A feature for one person goes here, never in core.
3. **Configuration**: each install's private settings and decisions, backed up encrypted: Parameter Store
   `/dojo/secret/*` on a server, `DOJO_HOME` on a Mac, sealed on a hosted server; an operator's public settings on
   their own site. Names, ids, buckets, boards and term lists live here.
4. **Data**: the append-only archive and the index derived from it.

Release line: the owner runs `main`; customers' Macs and hosted images run `stable`, which `.github/workflows/stable.yml`
fast-forwards each hour to the newest main commit that has run cleanly for its set hours (deploy active, no server
alarm; none while fixes must reach customers fast, then a day).

The check runs on every commit over the whole tree, on the owner's Macs, in CI and on a customer's Mac, and blocks
the commit or push that adds a hit: gitleaks for secrets, the id patterns here, the private terms the install keeps
in its configuration (never in the repo), and the invented world for tests. The one public place a term may sit
inside is this repo's own GitHub address (its `origin`), which every clone already shows. A model reads each change to core for
anything personal the patterns miss (`ci/review.ts`, budget `review`).

```privacy
id: \bami-[0-9a-f]{8,17}\b
id: \b(buy|billing)\.stripe\.com/
id: \blambda-url\.[a-z0-9-]+\.on\.aws\b
id: \bacct_[A-Za-z0-9]{8,}
id: \bOv23[A-Za-z0-9]{10,}
id: (?<![\w.-])\d{12}(?![\w.-])
world: test/world.ts
terms: Dojo private terms
```

## What it is

A personal memory service in the cloud, served over MCP to Claude Code on laptop and phone. Each topic is one continuous conversation forever. No custom UI. Apps come later, on top.

## Model

- **Entities**: people, companies, places. Pulled automatically.
- **Topics**: seeded by the user. Every conversation is filed to exactly one topic (explicitly, by path or first-message rules, or by a model when confident); one no rule or model is sure of stays unfiled until the user names its topic.
- **Each topic**: a timeline of cited facts and a memory of conclusions and decisions. Resume = read the memory plus the recent timeline.
- **Data**: dojo seeks out all of it. Every source the owner grants is captured in full: all of its history and every kind it holds (mail, calendar, contacts, messages, docs, notes, calls), at once and with no setup beyond the grant. Every record then runs through the one pipeline into the graph and search. Every chat is fully processed. Everything is searchable by default (one `search` tool, keyword plus meaning, recent first); provider and dates narrow it only when the owner asks.

## Rules (each one enforced by code in CI)

1. Product and personal data never mix. The repo goes to GitHub with zero user data, and the PII scan fails the build if any appears.
2. Two data layers: an S3 archive (raw, append-only, canonical) and Postgres (derived, rebuilt with one command).
3. Never pay twice: embeddings are cached by text hash plus model.
4. Every capability is an MCP tool. The product map is generated from the code.
5. Size caps (`caps.json`, `ci/caps.ts`; see Size below). The caps only ratchet down.
6. Code writes every row. The LLM judges only ambiguous identity matches.
7. Learning rewrites fixed-budget documents nightly. Clear changes apply automatically; questionable ones go to the owner.
8. One graph, compounding through use. Everything with an identity is a node (the owner, people, companies, places, topics, and any type the owner defines in chat); every relationship is a typed, dated edge, including edges to the records that are evidence. What the owner said that must hold is a statement on a node; how they want an agent to work is a rule, a statement kept where it applies (every reply, a topic, a kind of work) and sent word for word, never through a summary. Each node carries documents (facets: "about", and for the owner also voice) rewritten from the records its edges reach plus its statements, only when either is newer. Raw data is the only thing appended. Every table declares its role in `src/graph/catalog.ts` and feeds the nodes, edges or statements view; CI fails on a table that doesn't.

## Size

Small is the goal; the caps only keep it honest. A cap must never be met by bending the code to the measure.

1. One formatter decides layout: Prettier (`.prettierrc.json`, 120 wide). CI fails on unformatted code, so a line cannot be packed to dodge a count.
2. Core and each app are measured in code lines: comments and blank lines are free, so an explanation is never cut to fit. Files are at most 300 lines and functions at most 40.
3. Shrink by removing: dead paths, duplicates folded into one function, hand-written code replaced by the standard library or a dependency already in use, features the owner drops. Not by cramming expressions, dropping names a reader needs, or merging unrelated code into one file.
4. Imports sit at the top of the file. An inline `import()` defers a heavy or optional module, and the count of them is capped like the rest.
5. A split follows concern: a long function becomes named steps, a long file becomes modules a reader would expect.
6. Shape counts (`ci/shape.ts`): blocks nested past 3, functions taking more than 4 parameters, errors dropped without a comment. Each is capped at its count and only goes down, so a change can only leave the code cleaner.

## Cost

1. Recompute only when information changes. A model reads each new record once, when it arrives, and its result is kept. A derived result (a filing, a summary, a card) is redone only when its own inputs change: never by a trigger, a schedule, an edited setting, topic or prompt. Redoing past work happens only when the owner asks, with a price first.
2. Every model job earns its cost. Before it is built it states its cost per record and per month and the value it buys, and the owner says yes. A mechanical rule (a test rate, a cadence, a check) exists only when its expected saving or value beats its own cost; a regular spend review drops any job or rule that does not.
3. Budgets are a backstop, not the plan: a job that reaches its budget is a design bug to fix, not a reason to raise it.

## Apps

An app is a topic with its own data, such as a garden log or a reading list. It takes the topic's name, lives in its owner's own private apps repo (never in core), loads through core's one contract (`src/apps.ts`, `docs/apps.md`), and follows one pattern. Its settings are configuration, never constants in its code.

1. **Sources are kept whole.** Every input the owner hands over (an API, a sheet, a tax return, an export) goes into the archive as received, originals included (`keep_file`, source `files`). The archive is the canonical copy; the app rebuilds from it alone.
2. **Rules are decisions.** What the owner decides while the data is cleaned in the topic's chat (a reviewed figure, how a thing is classified, what is left out) is an archive event with its reason and the originals it cites (`app_record`, event `app.data`), or a statement on the topic. Never a constant in code, a one-off migration or a hand edit to a table. A rebuild reapplies them; the newest wins.
3. **Tables are derived, with provenance.** Code turns sources and decisions into the app's rows (`app_data`), each citing the records it came from. When sources overlap, every source that reported a value is kept and a conflict stays visible; nothing is deleted to dedupe. The owner retires a row with a null decision on its key; every version stays in the archive. Rows rebuild with `derive`.
4. **One tool serves them.** Chat on the topic and the app's view read the same tool (`garden`), so they show the same numbers. A correction lands in the rows, never only in a view. A view keeps no data of its own.
5. **Every input is accounted for.** An import reports where each item landed (kept, mapped, or waiting for review); nothing is dropped silently.
6. **Writing back** to a source goes through that source's own API, and only when its history already agrees with the rule.

## Parts

- **Server** (one AWS instance): `archive/`, `index/`, `graph/`, `memory/`, `threads/`, `topics/`, `mcp/`.
- **Collector** (laptop): `sources/` for Claude Code transcripts, iMessage, Notes, Contacts, Calls, Gmail and Calendar. Pushes raw records to the archive.
- **Hooks** (Claude Code): session start sends the persona, the user's rules, who the owner is, the thread anchor and the topic; each message re-sends the persona, the rules for every reply and the thread's goal and state, sends its topic's and kind of work's rules when they start or change, routes the topic, and adds memory cards for what it names; subagents and post-compaction restarts get the rules and the anchor; each reply is checked against the measurable style rules. Hook writes spool locally and never wait on the archive.
- **Home repo** (private, config only): `.claude/settings.json` hooks and `.mcp.json`. Phone cloud sessions open it, so they get the same persona, routing and capture as the laptop.
- **Chat capture** (every provider): a per-turn hook where the client has one (Claude Code Stop, Cursor stop, Codex notify). The collector also tails local transcript stores as a backstop. Records are deduplicated by hash, and each turn is tagged with its provider and model.
- **Persona**: Miyagi is the product's agent and ships in the repo. The user's rules and voice are user data.
- **AWS**: a standalone account. S3 (versioned, object lock), one EC2 r7g.large with local Postgres and pgvector, SSM for secrets and the token, auto-recovery and daily snapshots. The install's monthly cap across infrastructure and model jobs is its configuration (budgets.json).

## Done = journeys pass in CI

1. A fresh install with synthetic data passes every journey.
2. Resume any topic cold and get the right state.
3. Find a person and see the relevant history.
4. A fact remembered on the laptop is retrieved from the phone.
5. A correction made today changes tomorrow's behavior: about a fact, the next summary update takes the newest as the truth; about how to work, it becomes one rule where it applies, from the user's own words (checked where dojo hears them; an agent without its hooks tells them what it saved), replacing any it repeats or contradicts, in every thread it concerns from the next message.
6. A rebuild from the archive costs near-zero embedding spend.
7. Caps hold, and the PII scan is clean.

## Moving in from another system

1. Build the new install while the old one keeps running.
2. Import the old data into the archive (an importer is an app: `reads`, `read`) and derive it.
3. The owner compares the result and accepts it.
4. Retire the old system from an approved inventory.
