// The server's model-driven work: the nightly pass ("dream"), the filing that runs every few minutes between
// them, and the morning digest. Each paid step needs its approved budget (src/llm/budget.ts).
import { openArchive } from './archive/store.ts';
import { type paths as Paths } from './config.ts';
import { graphHealth, healthLine } from './graph/health.ts';
import { refreshMentions } from './graph/graph.ts';
import { checkLinks } from './graph/links.ts';
import type { Sql } from './index/db.ts';
import { embedAll, embedRecent } from './index/embed-job.ts';
import { learnSources } from './index/learn.ts';
import { refreshLexicon } from './index/lexicon.ts';
import { warmSearch } from './index/warm.ts';
import { budgets } from './llm/budget.ts';
import { anthropicBatches, submitBatch } from './memory/batch.ts';
import { refreshMemories } from './memory/engine.ts';
import { anthropicMemoryModel } from './memory/model.ts';
import { digestText, sendTelegram, whatNeedsYou } from './notify/digest.ts';
import { deployBucket, publishHashes } from './privacy.ts';
import { applyPathRules, applyPromptRules } from './topics/apply.ts';
import { haikuClassifier, inferTopics } from './topics/infer.ts';

type P = ReturnType<typeof Paths>;

/** Morning digest: only when something needs the owner (people to settle, a silent source). */
export async function digest(sql: Sql, p: P): Promise<string> {
  const a = openArchive(p.archive);
  try {
    const text = digestText(await whatNeedsYou(sql, a));
    if (!text) return 'nothing needs the owner';
    return (await sendTelegram('needs-you', text)) ? 'sent' : 'not configured';
  } finally {
    a.close();
  }
}

/** The owner's filing rules: rules on the first prompt, then rules on paths. */
async function applyRules(sql: Sql) {
  const n = await applyPromptRules(sql);
  await applyPathRules(sql);
  return n;
}

/** Every summary with anything new: at the batch price when Anthropic answers; directly otherwise. */
async function synthesizeNight(sql: Sql, p: P) {
  const b = anthropicBatches();
  // Anthropic refusing the batch (its usage limit, an outage) must not skip the night: the direct path falls back across providers.
  const sent = b ? await submitBatch({ sql, ...p }, b).catch(() => null) : null; // refused: written directly below
  return sent === null ? synthesize(sql, p) : `${sent} sent as a batch`;
}

/**
 * Nightly, in order, so each step builds on the last: new text gets meaning (embeddings), new
 * conversations get a topic, nodes get linked to the chats that mention them, then every summary with
 * anything new (email, records, the owner's statements) is updated. The owner's corrections are read
 * where they made them, in the threads. Each step needs its approved budget; one failing never stops the rest.
 */
export async function nightly(sql: Sql, p: P, only?: string): Promise<string> {
  // async throughout, so a step that throws at once is skipped like one that rejects
  const steps: [string, () => Promise<unknown>][] = [
    ['lexicon', async () => refreshLexicon(sql)],
    ['embedded', async () => embedAll(sql, p.archive, p.home, () => {})],
    ['ruled', async () => applyRules(sql)],
    ['filed', async () => understand(sql, p, 5000)],
    ['linked', async () => refreshMentions(sql)],
    ['synthesized', async () => synthesizeNight(sql, p)],
    ['private names', async () => publishHashes(sql, deployBucket())], // CI's list of hashed private names
    ['warmed', async () => warmSearch(sql)], // last: the steps above push search out of memory
    ['health', async () => healthLine(await graphHealth(sql))],
  ];
  const out: string[] = [];
  for (const [name, run] of steps.filter(([n]) => !only || n === only)) // one step: the rerun that tests a fix to it
    out.push(
      `${name} ${await run().then(
        (n) => String(n ?? 'ok'),
        (e) => `skipped (${(e as Error).message})`,
      )}`,
    );
  return out.join('; ');
}

let synthesizing = false;
let understanding = false;
let learnedAt = 0,
  embeddedAt = 0;
const FILE_PER_TICK = 40;

/** A source dojo cannot read yet is learned, at most twice an hour; learning failing never holds up filing. */
async function learnNew(sql: Sql, p: P): Promise<string> {
  if (Date.now() - learnedAt <= 30 * 60_000) return '';
  learnedAt = Date.now();
  const l = await learnSources(sql, p.archive, p.home).catch((e) => [`not now (${(e as Error).message})`]);
  return l.length ? `learned ${l.join(', ')}` : '';
}

/** New chats, decisions and mail are found by meaning within minutes, not overnight (every 10 minutes at most). */
async function embedNew(sql: Sql, p: P): Promise<string> {
  if (Date.now() - embeddedAt <= 10 * 60_000) return '';
  embeddedAt = Date.now();
  // The next tick and the nightly pass embed what this one missed; the failure is said, so a hosted one reaches the owner.
  return embedRecent(sql, p.archive, p.home).then(
    () => '',
    (e) => `embeddings failed: ${(e as Error).message}`,
  );
}

/**
 * New data becomes intelligence within minutes, not overnight: a source dojo cannot read yet is learned (checked
 * at most twice an hour), and finished threads are filed by what they say.
 */
export async function understand(sql: Sql, p: P, limit = FILE_PER_TICK): Promise<string> {
  if (understanding && limit === FILE_PER_TICK) return ''; // a tick finds it busy: nothing to say
  while (understanding) await new Promise((r) => setTimeout(r, 5000)); // the nightly pass waits for the day's run
  understanding = true;
  try {
    const learned = await learnNew(sql, p);
    const embedded = await embedNew(sql, p);
    const n = await inferTopics({ sql, ...p }, haikuClassifier(), limit, () => {});
    const co = await checkLinks(sql, p.archive, p.home).catch((e) => `links not now (${(e as Error).message})`);
    return [learned, embedded, n ? `filed ${n}` : '', co ? `companies from links ${co}` : '']
      .filter(Boolean)
      .join('; ');
  } finally {
    understanding = false;
  }
}

/** Nightly, when the Anthropic batch is refused: every summary with anything new, directly. Budgeted. */
async function synthesize(sql: Sql, p: P): Promise<number> {
  if (synthesizing || !(budgets(p.home).dream?.max_usd > 0)) return 0; // frozen or not approved: not even the scan runs
  synthesizing = true;
  try {
    return await refreshMemories({ sql, ...p }, anthropicMemoryModel(), { log: () => {} });
  } finally {
    synthesizing = false;
  }
}
