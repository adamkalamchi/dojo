# Sources: what the index is built from

Rule: the index holds primary data only, each real thing once. Everything stays in the archive either way, so any
verdict here can change with a rebuild and no data loss.

Status: **indexed** (primary, as is) · **merged** (primary, copies collapse to one record) · **dropped** (another
system's output, or a copy with nothing new: archive only) · **owner** (the owner's own statements, kept as graph
assertions).

## Captured directly

| Source | Verdict |
|---|---|
| claude-code, codex, cursor, grok-export | indexed; goal-loop prompts and subagent transcripts are not the owner's words: dropped |
| claude-desktop | archive only: the desktop app's metadata for Claude Code sessions, which are captured directly |
| gmail | merged: one email per message id across accounts and older copies |
| gcal, calendar (Apple) | merged: one event per iCalendar UID and start, across accounts and devices |
| imessage, whatsapp, contacts, notes (Apple), calls, granola, plaud, google-meet | indexed |
| dojo | owner events (decisions, filings, goals): applied |
| embedding | paid vectors, reused by text; never re-bought |

## Moving in from another system

An import from an earlier system is an app (SPEC.md, Layers): it reads that system's sources (`reads`, `read` in
`src/apps.ts`), keeps its copies of primary data so they fold into what is captured directly, and drops its own output
(logs, generated text, inferences), which dojo derives again from primary data. Which chats were not the owner's (a
test harness's runs, agents briefing agents) is the owner's setting `drop_chats`.

Tests: test/journeys/sources-map.test.ts.
