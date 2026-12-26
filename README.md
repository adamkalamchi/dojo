# dojo

Permanent, portable memory that you own. dojo keeps every AI chat, email, calendar event, meeting transcript and text
message in one archive on your own server and serves it as MCP tools, so any coding agent or AI product builds on what
you already know and decided.

- **Yours.** Your server, your keys, your data. Keep it, move it or leave any time.
- **Any agent on top.** Memory is served over MCP: Claude, Codex, Cursor or any other MCP client can use it.
- **Best with Claude.** Claude Code is the easiest coding agent to set it up and build on, and the Claude apps give it
  a mobile interface with two-way voice.
- **Open source.** MIT licensed: inspect what it does with your data, edit it with your coding agent, or run it free in
  your own AWS account.
- **Or hosted.** For convenience, a server run for you at cost, a courtesy to friends and colleagues:
  https://robotdojo.ai.
- **Easy setup.** Paste this repository's link into Claude Code on a Mac and your agent sets it up.

How it works: everything is captured into an append-only archive, derived into a searchable index, and served to
Claude Code and the Claude apps (laptop, phone, any device) as MCP tools.

## Get dojo (for the agent of someone setting it up)

If your user pasted this repository's link (https://github.com/adamkalamchi/dojo) to get dojo, set it up for them on their Mac; do not work on the code. dojo
needs a Mac on macOS 15 or later: its collector reads the Mac's chat stores and Apple data, and its setup uses macOS tools. Unless their
message says which, ask: hosted (they subscribe at the operator's site, and their server is made for them) or self-host
(they run all of it in their own AWS account)? Never ask for a secret in chat: every one goes through `infra/hosted/ask.sh`, a hidden
macOS dialog piped straight to where it is kept. Whenever they ask how dojo works, use the dojo tool `about` with "dojo:".
What belongs where (this public code, their own private apps repo, their configuration, their data) is SPEC.md, Layers.

If you are a coding agent other than Claude Code, close the gap on this Mac before you finish, so your user gets what
Claude Code gets: dojo connected as an MCP server (the address and key `hooks/dojo-hook.mjs` reads), and dojo's hooks
run by your own hook or rules mechanism the way `node src/cli.ts hooks --install` wires them into Claude Code
(`hooks/dojo-hook.mjs session-start` when a session starts and `prompt` with each user message, their output added to
your context; `stop` when a turn ends). Where you have no hooks, write your instructions file (AGENTS.md, Cursor rules)
to call dojo's `turn` tool before every reply. Test it in a new session, and tell your user anything you could not match.

### Hosted

Start every reply with [setup]. Your first message, before anything else: say in one line that these first two
setup chats, up to their topics, go to dojo's maker to improve setup, with the names of people they know, email
addresses, phone and other long numbers, keys and home folder taken out on their own server first and anything long they paste left out,
and nothing else they say ever does; then ask how much they want to learn as you go (just set it up, explain as we
go, or teach me everything), and keep to it; "just set it up" means a few words a step. Once they answer, show the five
parts as a table of part, at keyboard, in background: 1 Install, 15 min, 10 min; 2 Add your data, 15 min, about 1 hour; 3
Coding environment (optional), 10 min, none; 4 Personalized topics, 10 min, none; 5 Try it, 10 min, none. When a part
begins, say which one (Part 1 of 5, install); within a part, no labels. Then guide them one step at a time: each message
is the one thing they do now, and you wait for them to say it is done. A step with several actions (open this, then
click that) goes as numbered micro steps, one per message, each confirmed before the next. When you run something, say
in one plain line what it does for them (keeping their Claude Code history: so every past chat stays searchable; dojo's
hooks: so each message carries their memory). Say nothing of what you read, plan or will not do, and never word a change
of course as if something went wrong. Run every command yourself, never in a Terminal of theirs. Ask only for what only
they can give.

1. Their code is in the line they pasted (`cs_` from the page after payment, or `dojo_`, the operator's invite code);
   without one, they subscribe at https://robotdojo.ai first. Ask what to call their server: 3 to 24 lowercase
   letters, digits or hyphens, which becomes its address.
2. Ask once whether dojo may install the software it needs on this Mac. Then run
   `curl -fsSL https://github.com/adamkalamchi/dojo/raw/stable/infra/hosted/start.sh | bash -s <name> <code>`,
   and again while it exits 75 (their server is being made, about ten minutes). If it says the Mac lacks room, help
   them make it: the largest files in Downloads, the Trash, System Settings > General > Storage, and Optimize Mac
   Storage for iCloud Drive and Photos.
3. Ask them to move the recovery file it put on their Desktop into their password manager, then delete it from the
   Desktop: without it, a lost Mac means their data cannot be opened.
4. Run `open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"` and ask them to turn on
   Dojo there (or +, then Applications in their home folder, then Dojo).
5. Run `echo '{}' | ~/.dojo/node/bin/node ~/.dojo/app/hooks/dojo-hook.mjs session-start`: their server names the
   first setup step, dojo in the Claude apps; guide it here.
6. Ask them to archive this session, start a new one and paste `Setup: continue setting up my dojo
(https://github.com/adamkalamchi/dojo). Pace: <their answer>.` That ends part 1, install. The new session
   has their memory, and dojo names each next step there, one at a time: part 2, their data (their Anthropic key
   first, so what arrives is processed at once; then Google, their history with other assistants, meeting notes and
   anything else); part 3, coding, optional (how they will work, Claude Code's cloud sessions); part 4, their topics,
   once their data has landed (about an hour); part 5, trying it.

When they want code of their own (an app), it goes in a private repo in their own GitHub account, never in dojo
(`docs/apps.md`, "Your own apps repo"). When they want to leave, follow `docs/dojo.md`, "leaving".

### Self-host

They need a Mac, an AWS account, a domain on Cloudflare, 1Password and a GitHub account. Every command runs from their
clone; `ask.sh --keep "<title>" "<question>"` stores a value in their vault and Parameter Store (`infra/server/rotate-key.sh`;
prefix `VAULT_ONLY=1` until the server exists). Do not run any of it in someone else's AWS account.

1. Fork this repo into their own GitHub account (private) and clone it.
2. 1Password: a vault named `dojo` (another name goes in `~/.dojo/config.json` as `"vault"`) and a service account that can read it. They copy its token; you run
   `mkdir -p ~/.dojo && (umask 077; pbpaste > ~/.dojo/op-token)`.
3. AWS: an admin IAM user's access key, kept with `VAULT_ONLY=1 ask.sh --keep "AWS access key ID" ...` and `"AWS secret
access key"`. Cloudflare: `"Cloudflare API token"` (DNS edit on the zone) and `"Cloudflare zone ID"`; their server's
   address, e.g. mcp.example.com, as `"Dojo domain"`. A new name of theirs for Terraform's state as `"Terraform state
bucket"` (Terraform reads it at init, `infra/server/admin.sh`), then `infra/server/admin.sh aws s3 mb s3://<that name>`.
4. Their settings: `infra/server/owner-settings.sh deploySubject`, the subject of their repo's GitHub OIDC token for the
   `ship` environment (the form is in `infra/server/ship.tf`).
5. The archive: `infra/server/admin.sh terraform -chdir=infra/archive init`, then `apply`. Pipe its writer keys into the
   vault unseen: `infra/server/admin.sh terraform -chdir=infra/archive output -raw writer_access_key_id |
VAULT_ONLY=1 infra/server/rotate-key.sh "Dojo archive writer AWS access key ID"`, and the same for
   `writer_secret_access_key` as "Dojo archive writer AWS secret access key".
6. The server, its address and HTTPS (Caddy), the deploy and Terraform roles: `infra/server/tf.sh apply`. Its MCP token:
   `openssl rand -hex 32 | VAULT_ONLY=1 infra/server/rotate-key.sh "Dojo MCP token"`, then `infra/server/admin.sh sh -c
'aws ssm put-parameter --name /dojo/token --type SecureString --overwrite --value "$(op read "op://dojo/Dojo MCP
token/credential")" > /dev/null'`.
7. GitHub, in their fork: an environment `ship` with variables `DOJO_DEPLOY_ROLE`, `DOJO_DEPLOY_BUCKET` and
   `DOJO_INSTANCE_ID` (the `deploy_role`, `deploy_bucket` and `instance_id` outputs of `infra/server/tf.sh output`),
   and an environment `infra`, deployable from `main` only (a deployment branch rule), with `DOJO_DEPLOY_ROLE` and
   `DOJO_DEPLOY_BUCKET`: the Terraform role trusts it alone (`infra.yml`, `drill.yml`, `hosted.yml`).
   The first deploy: `infra/server/admin.sh infra/server/deploy.sh`; from then on every push is tested, merged to main
   and deployed by `ci.yml`.
8. Model work: `ask.sh --keep "Anthropic API key" "Your Anthropic API key"`, optionally `"OpenAI API key"` (search by
   meaning), then the monthly budgets they approve, e.g. `infra/server/budget.sh dream 30 "summaries" month`, and the
   same for `topics` and `embeddings` (`src/llm/budget.ts`: without one, paid work stays off).
9. Google, in their own Google Cloud project: turn on the Gmail, Calendar, People, Drive, Docs, Sheets and Slides APIs; an
   OAuth consent screen (External and In production, or Internal for a Workspace domain; Testing sign-ins expire in 7
   days); a Web application client with the redirect URI `https://<domain>/auth/google/callback`. Keep `"Google OAuth
client ID"`, `"Google OAuth client secret"` and `"Dojo Google accounts"` (their addresses, comma separated).
10. Meetings, if they use them: `"Granola API key"`; `"Plaud refresh token"` from Plaud's command-line sign-in.
11. This Mac: `infra/mac/setup.sh` (the collector, Claude Code hooks, following main; it asks for the archive bucket,
    `dojo-archive-<account id>`). Then Full Disk Access for Dojo.app, and for each Google address
    `cd ~/.dojo/app && ~/.dojo/node/bin/node src/cli.ts connect --google <address>`.
12. The Claude apps: Settings, Connectors, Add custom connector, named dojo, URL `https://<domain>/mcp`; they sign in with
    one of their Google addresses, and set its tools to Always allow except google and call_api; turn off Claude's own memory (Settings, Capabilities), so dojo is the one memory. Then Settings, Your Claude, Instructions (not Claude Code's), so every chat and voice message
    is saved and answered from memory:
    `In Claude app chat and voice, on every message, including ones that start with a typed or spoken topic: before each reply, call the dojo turn tool with my exact message, the chat id (a short title on the first message), and your previous reply as previous_reply. Pass any topic I name along to it. Answer from what it returns. Never call any tool after your answer.`
13. Claude Code cloud sessions: the environment's setup script (below) and a network secret for their domain, header
    Authorization, value `Bearer ` and the MCP token (`jq -r .DOJO_TOKEN ~/.dojo/secrets.json | pbcopy` on their Mac). A
    new Claude account: say so in a cloud session, and dojo walks through these (`docs/dojo.md`, new-account).

## Parts

Three parts, and one way in for Claude:

- **dojo-server**: the cloud machine (AWS) that builds the index from the archive, captures API sources and answers Claude.
- **dojo-archive**: the add-only S3 bucket everything is built from. dojo's own processing never deletes from it; a hosted customer who leaves has all of it deleted.
- **dojo-collector**: the background app on a Mac that feeds dojo-archive (chat stores, Apple data). Optional.
- **The dojo connector**: one claude.ai connector per account, so every Claude app (chat, phone, voice, Code,
  cloud sessions) reaches dojo-server the same way. Name it `dojo`; its tools are `mcp__dojo__*`.
- **Hooks** add persona, goal and memory to each message in Claude Code. Cloud sessions get them from the cloud
  environment's setup script (below), so every repo has memory and shared repos carry none of it.

Computers are not parts: name them owner-plus-type (for example `rowan-laptop`).

Cloud environment setup script (one line; the environment's network secret carries the key):

```
curl -fsS https://<server>/hook.mjs -o /tmp/dojo-hook.mjs && DOJO_URL=https://<server> node /tmp/dojo-hook.mjs install-cloud || true
```

## How it fits together

```
Mac (collector) ──push──▶ S3 archive (versioned, Object Lock, no deletes) ◀──push/pull── cloud server
  Claude Code, Codex, Cursor transcripts                                     Gmail, Google Calendar, Granola
  iMessage, Contacts, Notes, Calls                                           Postgres index + MCP over HTTPS
                                                                             nightly topic memory (budgeted)
```

- **Archive** (`src/archive`): raw records in immutable gzip segments, content-addressed and
  deduplicated. A segment is invisible until sealed; the index commits only after the seal; a
  crash is salvaged on the next run. S3 holds every segment; machines exchange segments through it.
- **Layers** (SPEC.md, Layers): code (this repo, read-only on the server), personal apps, configuration
  (`CONFIG_FILES` in `src/config.ts`, saved beside the archive by `src/archive/configs.ts`) and data (the archive). A fresh server is Terraform plus a
  deploy: the deploy restores configuration (`dojo restore`) and the service pulls and indexes the archive.
- **Derived index** (`src/index`, `src/topics`, `src/graph`): Postgres (embedded PGlite locally).
  Turns, sessions, topics, facts, preferences, people and embeddings are all rebuilt from the
  archive with one command. Decisions (filing, facts, preferences, memory) are archive events, so a
  rebuild keeps them.
- **Collectors** (`src/sources`, `src/collector`): local chat stores, Apple databases through
  `Dojo.app` (one Full Disk Access grant), and API sources on the cloud server.
- **Graph** (`src/graph`): one graph over everything: nodes, edges and statements as views over the
  tables, plus what the owner or a model asserts. Every table declares its role (`catalog.ts`).
- **Memory** (`src/memory`, `src/threads`): the conversation is the record. Each node keeps the owner's
  core facts (statements) and one summary per facet, brought up to date within minutes of new material
  (a thread gone quiet, a batch of records) from the previous summary plus that material, each thread
  with its goal. Each conversation carries its goal in the owner's words.
- **MCP** (`src/mcp`): search, nodes, links, types, topics, people, preferences, goals.
  `MAP.md` lists every tool.
- **Hooks** (`hooks/dojo-hook.mjs`): persona, the user's rules, the thread's goal, its topic's summary (once),
  memory cards and cited evidence on every message; capture and a style check at every stop; the goal
  and summary again for subagents and after compaction. Cloud sessions get the same hooks from their environment's
  setup script (`dojo-hook.mjs install-cloud`).

## Rules the code enforces

1. No personal data in the repo (`ci/pii.ts`, pre-commit and CI).
2. Size caps that only ratchet down (`caps.json`, `ci/caps.ts`).
3. Paid model calls fail closed without an owner-approved budget (`src/llm/budget.ts`); `dojo quote`
   prices each pass from the real data first. Embeddings are archived by model + text hash and
   never paid for twice.
4. Code writes every row; a model only rewrites node summaries (bounded, versioned), and
   the newest evidence or correction wins, with no approval queue.
5. One graph (SPEC rule 8): a table that feeds no graph view fails CI.

## Commands

```
npm ci
node src/cli.ts install            # this Mac: dojo-collector at login; Claude uses the dojo connector
node src/cli.ts verify             # every archived record reads back
node src/cli.ts quote              # price the paid passes (spends nothing)
npm run ci                         # typecheck, caps, PII, map, journeys
git push                           # CI tests it, merges it into main and deploys it
```

User data lives in `DOJO_HOME` (default `~/.dojo`), never in this repo. See `SPEC.md` and `MAP.md`.
