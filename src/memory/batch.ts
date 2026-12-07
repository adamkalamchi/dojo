// Nightly, every summary with something new is written through Anthropic's Message Batches API: half the price, back
// within the hour (a day at most). The nightly run submits; each tick collects a finished batch and files the replies
// exactly as a direct write would. A subject written by day after the batch went out keeps that newer summary.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { save, state, type Sql } from '../index/db.ts';
import { parse, type DojoEvent } from '../index/types.ts';
import { costUsd, inputOf, paidInputs, recordSpend, room, type PRICES } from '../llm/budget.ts';
import { secret } from '../secrets.ts';
import { commit, type Ctx } from '../topics/apply.ts';
import { prepareWrite, routed, stale, writeEvents, type Done } from './engine.ts';
import { listSubjects, type Subject } from './facets.ts';
import { memoryPrompt, Out as MemoryOut } from './model.ts';

const KEY = 'memory_batch';
type Model = keyof typeof PRICES;
type Pending = {
  id: string;
  at: string;
  reqs: Record<string, { subject: string; model: Model; done: Done; input?: string }>;
};
export type Batches = Pick<Anthropic['messages']['batches'], 'create' | 'retrieve' | 'results'>;

/** Anthropic's batch endpoint, or null without a key (the nightly run then writes directly). */
export function anthropicBatches(): Batches | null {
  const key = secret('ANTHROPIC_API_KEY', 'Anthropic API key');
  return key ? new Anthropic({ apiKey: key }).messages.batches : null;
}

/** The batch a job has out, if any (one per job, kept in derive_state under its key). */
export const pendingOf = <R>(sql: Sql, key: string) =>
  state<{ id: string; at?: string; reqs: R } | null>(sql, key, null);
const pending = (sql: Sql) => pendingOf<Pending['reqs']>(sql, KEY) as Promise<Pending | null>;
/** A job's sent batch, kept as its pending one with what each request was for. */
export async function keepBatch(sql: Sql, key: string, { id }: { id: string }, reqs: object) {
  await save(sql, key, { id, at: new Date().toISOString(), reqs });
}
/** A zod schema as a batch request's output format. */
export const jsonFormat = (s: z.ZodType) => {
  const { $schema: _, ...schema } = z.toJSONSchema(s) as Record<string, unknown>;
  return { type: 'json_schema' as const, schema };
};

/** Most valuable first: the owner's documents, topics, then people and companies by value tier, then the rest. */
const worth = (s: Subject) => (s.kind === 'owner' ? 0 : s.kind === 'topic' ? 1 : s.tier !== undefined ? 2 + s.tier : 4);

/**
 * How often a summary may be rewritten: topics and the owner's own documents carry "where things stand" and
 * are rewritten nightly when something new arrived; people, companies and other nodes change slowly and mostly gain detail,
 * which search already finds, so the valued ones weekly and the rest, with places, monthly.
 */
export const cadenceDays = (s: Subject) =>
  s.kind === 'owner' || s.kind === 'topic' ? 0 : s.tier !== undefined ? 7 : 30;

async function due(sql: Sql, subjects: Subject[]): Promise<Subject[]> {
  const last = new Map(
    (
      await sql.query<{ subject: string; at: string }>('select subject, at from memories where subject = any($1)', [
        subjects.map((s) => s.id),
      ])
    ).rows.map((r) => [r.subject, new Date(r.at).getTime()]),
  );
  return subjects.filter((s) => !last.has(s.id) || Date.now() - last.get(s.id)! >= cadenceDays(s) * 864e5 - 3600e3); // an hour's slack: nightly runs drift
}

/**
 * Send stale summaries as one batch, most valuable first, as many as today's budget allows (the rest wait for
 * tomorrow); 0 while an earlier batch is still out. Each passes the Haiku check first (triage in src/memory/model.ts).
 */
export async function submitBatch(c: Ctx, b: Batches): Promise<number> {
  const { sql, home } = c;
  if (await pending(sql)) return 0;
  const reqs: Pending['reqs'] = {},
    requests: Anthropic.Messages.BatchCreateParams.Request[] = [];
  let est = 0;
  const paid = paidInputs(home, 'dream');
  for (const s of (await due(sql, await stale(sql, await listSubjects(sql)))).sort((x, y) => worth(x) - worth(y))) {
    if (est >= room(home, 'dream')) break;
    const w = await routed(c, await prepareWrite(sql, s));
    if (!w || paid.has(inputOf(w.input))) continue; // nothing new, or this exact input was paid for already (rework)
    est += costUsd(w.input.facet.model, 8000, 2000, true);
    const id = `s${requests.length}`,
      model = w.input.facet.model as Model; // custom ids allow no colons
    requests.push({
      custom_id: id,
      params: {
        model,
        max_tokens: 16000,
        messages: [{ role: 'user', content: memoryPrompt(w.input) }],
        output_config: { effort: w.input.facet.effort, format: jsonFormat(MemoryOut) },
      },
    });
    reqs[id] = { subject: s.id, model, done: w.done, input: inputOf(w.input) };
  }
  if (requests.length) await keepBatch(sql, KEY, await b.create({ requests }), reqs);
  return requests.length;
}

/** File a finished batch's summaries; 0 while it runs. A failed or expired request stays stale for the next run. */
export async function collectBatch({ sql, archive, home }: Ctx, b: Batches): Promise<number> {
  const p = await pending(sql);
  if (!p || (await b.retrieve(p.id)).processing_status !== 'ended') return 0;
  const events: DojoEvent[] = [];
  for await (const r of await b.results(p.id)) {
    const q = p.reqs[r.custom_id];
    if (!q || r.result.type !== 'succeeded') continue;
    const m = r.result.message,
      u = m.usage;
    recordSpend(home, 'dream', costUsd(q.model, u.input_tokens, u.output_tokens, true), {
      subject: q.subject,
      input: q.input,
      kind: 'batch',
      in: u.input_tokens,
      out: u.output_tokens,
      cr: u.cache_read_input_tokens ?? 0,
      cw: u.cache_creation_input_tokens ?? 0,
    });
    const text = m.content.find((c) => c.type === 'text')?.text ?? '';
    const memory: unknown = parse(text)?.memory; // a reply that is not JSON writes nothing
    if (typeof memory !== 'string' || !memory.trim()) continue;
    if ((await sql.query('select 1 from memories where subject = $1 and at > $2', [q.subject, p.at])).rows.length)
      continue; // newer by day
    events.push(...writeEvents(q.subject, q.done, memory));
  }
  for (let i = 0; i < events.length; i += 50) await commit(sql, archive, ...events.slice(i, i + 50));
  await sql.query('delete from derive_state where k = $1', [KEY]);
  return events.length;
}
