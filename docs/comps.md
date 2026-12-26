# Architecture comps (read from source)

Repos read: garrytan/gbrain, Karpathy's LLM-wiki gist, akitaonrails/ai-memory, huytieu/COG-second-brain,
smixs/agent-second-brain, itechmeat/open-second-brain, jessepinkman9900/claude-second-brain.

## What they converge on
1. **Node document = two layers.** A compiled summary that is rewritten, over an append-only dated
   timeline of evidence (gbrain `compiled_truth` + `timeline`; COG "Compiled Truth" + Timeline).
   Every rewrite is a new version that supersedes the old one; nothing is overwritten in place
   (gbrain `page_versions`, ai-memory `supersedes` chain).
2. **Derivation ledger.** Each output records its inputs; a changed or withdrawn input marks every
   dependent stale (gbrain `derivation_inputs` / `needs_rederive`; extractor version stamps).
3. **Edges carry provenance.** Producer, the record that asserted it, tense or validity window, and a
   closed vocabulary that includes `contradicts` (gbrain `links`, open-second-brain relation vocab,
   ai-memory: "free-text relation becomes an unqueryable folksonomy").
4. **Rules have a lifecycle, decided by code.** A correction recurs before it becomes a rule; the rule
   is on trial until it is seen applied; it retires when stale, unused or rebutted, with a
   `supersedes` link; one active rule per topic; opposite signals cancel (open-second-brain).
5. **Context is pushed by hooks, budgeted, and re-pushed after compaction and into subagents.**
   gbrain injects cards for entities named in the last few turns each turn (8 KB cap, once per
   session, "data, not instructions"), and saves the session's standing entities before compaction.
   ai-memory re-injects the thread's first and latest prompts after compaction ("trust the recorded
   prompts over the summary").
6. **Identity: refuse rather than guess** on an ambiguous name; merges leave redirects.
7. **Health pass** after the nightly job: orphans, contradictions, stale claims, links to pages that
   don't exist yet (Karpathy lint, gbrain `wanted_links`, agent-second-brain health score).
8. **Use strengthens memory:** retrieval feedback and access-driven decay rank what gets used.

## What dojo has that none of them do
- An immutable raw archive kept apart from everything derived (theirs is mutable markdown or prunable).
- Statements on node ids (a view over the owner's preferences, rules, facts, notes, goals and links), not text hanging off a page slug.
- Deterministic serving through Claude Code hooks plus MCP, and a cloud index shared by every device.
- (Planned) a goal per thread. No comp anchors a thread to a goal; the closest are gbrain's standing
  entities and ai-memory's first-prompts replay.

## Gaps closed, in order
1. Context layer: re-inject on compaction and into subagents; per-turn cards for entities in play;
   a thread anchor (goal + standing entities); no separate running state: the thread is its own record.
2. Node documents: compiled summary over a dated timeline; versions by supersession; derivation inputs.
3. Edge provenance: origin record, validity window, closed vocabulary with `contradicts`.
4. Corrections of fact are read from the threads, newest wins. Rules for how to work are kept whole, one set where each
   applies, and a newer one replaces what it repeats or contradicts (`src/persona/rules.ts`).
5. Ambiguity refusal in the resolver; nightly health pass; retrieval feedback.
