// Teach dojo a new source: the small model tier reads a sample of its records once and says where the text,
// speaker, time and thread sit; the description is checked on that sample, archived as a source.spec event, and
// from then on read the same way into every record (normalize/index.ts). One call per source, not per record.
import { join } from 'node:path';
import { z } from 'zod';
import { readSegment } from '../archive/segment.ts';
import { openArchive } from '../archive/store.ts';
import type { Stored } from '../archive/types.ts';
import { costUsd, requireBudget, recordCall } from '../llm/budget.ts';
import { ask } from '../llm/models.ts';
import { commit } from '../topics/apply.ts';
import { save, state, type Sql } from './db.ts';
import { learnable, read } from './normalize/index.ts';

const SAMPLE = 20;
const MIN_RECORDS = 5;
const MUST_READ = 0.6; // share of the sample the description must turn into words
const WORDS = /\p{L}{2,}\s+\p{L}{2,}/u; // words, not an id or a timestamp
const RETRY_H = (tries: number) => Math.min(2 ** tries, 168); // a source that would not learn is asked again after 1, 2, 4… hours, at most weekly

const Spec = z.object({
  text: z
    .array(z.string())
    .describe(
      'dot paths to the human-readable words (message, transcript, notes), in order; "." for a record that is plain text',
    ),
  role: z.string().optional().describe('dot path to who spoke (user/assistant/name)'),
  at: z.string().optional().describe('dot path to the time'),
  session: z.string().optional().describe('dot path to the conversation, thread or meeting id that groups records'),
  title: z.string().optional().describe('dot path to a title'),
  skip: z
    .object({ path: z.string(), equals: z.array(z.string()) })
    .optional()
    .describe('records to ignore (tool calls, system lines): a dot path and its values'),
});

async function sample(archiveRoot: string, source: string): Promise<Stored[]> {
  const a = openArchive(archiveRoot);
  const segs = a.segmentsOf([source]).slice(-3);
  a.close();
  const out: Stored[] = [];
  for (const seg of segs)
    for await (const r of readSegment(join(archiveRoot, 'segments', seg)))
      if (r.source === source && out.length < SAMPLE) out.push(r);
  return out;
}

const prompt = (source: string, recs: Stored[]) =>
  `These are ${recs.length} raw records from "${source}", a source in a person's memory archive. ` +
  `Say where each record keeps the words a person would want to search and remember, who said them, when, and which conversation they belong to. ` +
  `Paths are dot paths into each record's JSON (array indexes as numbers).\n\n${recs.map((r, i) => `#${i + 1} key=${r.key}\n${String(r.body).slice(0, 1500)}`).join('\n\n')}`;

type Tries = Record<string, { n: number; at: number }>;

/** Learnable sources with enough records, no description yet, and no failed attempt still waiting out its retry. */
async function dueSources(sql: Sql, archiveRoot: string, tries: Tries): Promise<string[]> {
  const a = openArchive(archiveRoot);
  const counts = a.db.prepare('select source, count(*) n from records group by source').all() as {
    source: string;
    n: number;
  }[];
  a.close();
  const known = new Set(
    (await sql.query<{ source: string }>('select source from source_specs')).rows.map((r) => r.source),
  );
  const due = (s: string) => !tries[s] || Date.now() - tries[s].at > RETRY_H(tries[s].n) * 3600_000;
  return counts
    .filter((c) => learnable(c.source) && !known.has(c.source) && c.n >= MIN_RECORDS && due(c.source))
    .map((c) => c.source);
}

/** The small tier's description of one source from its sample, within the budget; null when it gave none. */
async function describe(home: string, source: string, recs: Stored[], asker: typeof ask) {
  requireBudget(home, 'topics', costUsd('claude-haiku-5-5', 12_000, 300));
  const ans = await asker('small', Spec, { job: 'topics', maxTokens: 600, prompt: prompt(source, recs) });
  if (!ans) return null;
  recordCall(home, 'topics', ans, { learn: source });
  return ans;
}

/** Whether a description turns enough of its own sample into words to be kept. */
function readsSample(source: string, recs: Stored[], spec: z.infer<typeof Spec>, log: typeof console.log): boolean {
  const reads = recs.filter((r) => read(r, spec).turns.some((t) => WORDS.test(t.text))).length;
  if (reads >= recs.length * MUST_READ) return true;
  log(`learn: ${source}: the description read ${reads} of ${recs.length}; not kept`);
  return false;
}

/** The model call and the log, injected so a test can stand in for both. */
type LearnIo = { log: typeof console.log; ask: typeof ask };

/** Every learnable source with records and no description yet, described now if the description reads its sample. */
export async function learnSources(
  sql: Sql,
  archiveRoot: string,
  home: string,
  io: LearnIo = { log: console.log, ask },
): Promise<string[]> {
  const tries = await state<Tries>(sql, 'learn_tries', {});
  const learned: string[] = [];
  for (const source of await dueSources(sql, archiveRoot, tries)) {
    tries[source] = { n: (tries[source]?.n ?? 0) + 1, at: Date.now() };
    await save(sql, 'learn_tries', tries);
    const recs = await sample(archiveRoot, source);
    const ans = await describe(home, source, recs, io.ask);
    if (!ans || !readsSample(source, recs, ans.object, io.log)) continue;
    await commit(sql, archiveRoot, {
      type: 'source.spec',
      source,
      spec: ans.object,
      model: ans.model,
      at: new Date().toISOString(),
    });
    learned.push(source);
  }
  return learned;
}
