import { createHash } from 'node:crypto';
import { day } from '../config.ts';
import type { Sql } from '../index/db.ts';
import type { DojoEvent } from '../index/types.ts';
import { BudgetError, costUsd, inputOf, paidInputs, requireBudget, recordCall } from '../llm/budget.ts';
import { commit, type Ctx } from '../topics/apply.ts';
import { cite } from './cite.ts';
import { evidence, fmtEvidence, fmtMaterial, material, nodesWithMaterial } from './evidence.ts';
import { triage, type Check, type MemoryInput, type MemoryModel } from './model.ts';
import { facetOf, listSubjects, type Subject } from './facets.ts';

export type Memory = { subject: string; text: string; at: string; sources: string[] };

export async function getMemory(sql: Sql, subject: string): Promise<Memory | null> {
  return (
    (await sql.query<Memory>('select subject, text, at, sources from memories where subject = $1', [subject]))
      .rows[0] ?? null
  );
}

/** What the owner said that must hold: the kind's hand-written seed, then its standing statements. */
export async function standing(sql: Sql, s: Subject, until: string | null = null): Promise<string | undefined> {
  const f = await facetOf(sql, s);
  const seed = f.seed ? (await getMemory(sql, f.seed))?.text : undefined;
  const lines = (
    await sql.query<{ text: string; at: string }>(
      // The newest 200, shown oldest first: new corrections always reach the rewrite (and mark it stale).
      `select * from (select text, at from statements where node = $1 and facet = $2 and ($3::timestamptz is null or at <= $3)
     order by at desc limit 200) x order by at`,
      [s.key, s.facet, until],
    )
  ).rows.map((x) => `- ${day(x.at)} ${x.text}`);
  return (
    [seed && `The owner's own baseline:\n${seed}`, lines.length ? lines.join('\n') : ''].filter(Boolean).join('\n\n') ||
    undefined
  );
}

/** What rewriting a subject's memory as of a date reads: its evidence until then, its facet and the model's input. */
export async function asOf(sql: Sql, s: Subject, date: string) {
  const until = `${date}T23:59:59Z`;
  const [items, facet, extra] = await Promise.all([evidence(sql, s, until), facetOf(sql, s), standing(sql, s, until)]);
  const input = { kind: s.kind, facet, name: s.name, evidence: fmtEvidence(items), previous: null, asOf: date, extra };
  return { items, facet, input };
}

const tagged = (m: Memory | null, tag: string) => m?.sources.find((x) => x.startsWith(tag))?.slice(tag.length) ?? null;
/**
 * A summary's baseline: material dated before it is history the summary began from (it stays in
 * search); anything after is read unless already taken in (memory_covered). Older summaries: how far
 * they had read, or their write time.
 */
const baseline = (m: Memory | null) =>
  m ? (tagged(m, 'base:') ?? tagged(m, 'upto:') ?? new Date(m.at).toISOString()) : null;

/**
 * Bring one subject's summary up to date: the previous summary plus what arrived since (whole threads,
 * each with its goal) plus the owner's core facts, the way a wiki page is revised when a source is
 * ingested. Sources are cited by stable labels so carried-forward claims keep theirs. Budget-checked; spend recorded.
 */
export async function writeMemory(
  c: Ctx,
  m: MemoryModel,
  s: Subject,
  o: { fresh?: boolean; record?: (e: DojoEvent[]) => Promise<void> } = {},
): Promise<boolean> {
  const w = await routed(c, await prepareWrite(c.sql, s, o.fresh), m.check ?? (async () => 'material'));
  if (!w) return false; // nothing new, or nothing that matters
  if (!o.fresh && paidInputs(c.home, 'dream').has(inputOf(w.input))) return false; // rework: this exact input was paid for already
  return writeNow(c, m, w, o.record);
}

/** Write one prepared update with its writer and file it: budget-checked, spend recorded. */
async function writeNow(c: Ctx, m: MemoryModel, w: Prepared, record?: (e: DojoEvent[]) => Promise<void>) {
  requireBudget(c.home, 'dream', costUsd(w.input.facet.model, 12000, 4000)); // thinking is billed as output
  const out = await m.write(w.input);
  if (!out) return false;
  recordCall(c.home, 'dream', out, { subject: w.subject, input: inputOf(w.input) });
  const events = writeEvents(w.subject, w.done, out.memory);
  if (record) await record(events);
  else await commit(c.sql, c.archive, ...events);
  return true;
}

type Prepared = { subject: string; input: MemoryInput; done: Done };

/** An update is written only for a material change (triage in src/memory/model.ts); anything less is marked read, unpaid. */
export async function routed(c: Ctx, w: Prepared | null, check: Check = triage): Promise<Prepared | null> {
  if (!w) return null;
  const change = await check(c.home, w.input, w.done);
  if (change === 'material') return w;
  if (change === 'none') await commit(c.sql, c.archive, ...writeEvents(w.subject, w.done, w.input.previous ?? ''));
  return null; // a failed check leaves the material for the next run
}

/** What a summary update was written from, kept so a reply that comes back later (a batch) is filed the same way. */
export type Done = { prev: string[]; base: string; tag: string; items: { session: string; at: string }[] };

/** The input for one subject's update, or null when nothing new arrived for it. */
export async function prepareWrite(sql: Sql, s: Subject, fresh = false): Promise<Prepared | null> {
  const prev = fresh ? null : await getMemory(sql, s.id); // fresh: written from its threads alone, as if it had no summary
  const items = await material(sql, s, baseline(prev));
  const extra = await standing(sql, s);
  if (!items.length && (prev ? prev.sources.includes(standingTag(extra)) : !extra)) return null;
  const previous = prev ? prev.text.replace(/ ?\[\d+(?:[,–-] ?\d+)*\]/g, '') : null; // old per-run numbers point nowhere now
  const base = baseline(prev) ?? items.reduce((a, i) => (i.at > a ? i.at : a), '');
  return {
    subject: s.id,
    input: {
      kind: s.kind,
      facet: await facetOf(sql, s),
      name: s.name,
      evidence: fmtMaterial(items),
      previous,
      asOf: null,
      extra,
    },
    done: {
      prev: prev?.sources ?? [],
      base,
      tag: standingTag(extra),
      items: items.map((i) => ({ session: i.session, at: i.at })),
    },
  };
}

/** The summary as an archive event: its citations resolved to sessions; the newest evidence wins, the version history keeps what it replaced. */
export function writeEvents(subject: string, d: Done, memory: string): DojoEvent[] {
  const known = new Map([...d.prev, ...d.items.map((i) => i.session)].map((id) => [cite(id), id]));
  const cited = [
    ...new Set(
      [...memory.matchAll(/[\[,] ?([0-9a-f]{6})(?=[\],])/g)].map((x) => known.get(x[1])).filter(Boolean) as string[],
    ),
  ];
  return [
    {
      type: 'memory.write',
      subject,
      text: memory,
      at: new Date().toISOString(),
      sources: [...cited, d.tag, ...(d.base ? [`base:${d.base}`] : [])],
      covered: d.items,
    },
  ];
}

/** Which standing statements a memory was written under: a new correction makes it stale. */
const standingTag = (extra?: string) =>
  `standing:${createHash('sha256')
    .update(extra ?? '')
    .digest('hex')
    .slice(0, 12)}`;

/**
 * Subjects with material since their summary or a new correction. `chats` (daytime): anything finished (a
 * chat quiet 30 minutes, a meeting, a message, an email; not newsletters) makes a summary stale within minutes;
 * corrections wait for the nightly pass.
 */
export async function stale(sql: Sql, subjects: Subject[], limit = Infinity, chats = false): Promise<Subject[]> {
  // New material, one query per facet rather than one per node.
  const fresh = new Set<string>();
  for (const g of Map.groupBy(subjects, (s) => `${s.kind}#${s.facet}`).values()) {
    const keys = await nodesWithMaterial(sql, await facetOf(sql, g[0]), g[0].facet, chats);
    for (const s of g) if (keys.has(s.key)) fresh.add(s.id);
  }
  // A new or withdrawn statement (nightly only): checked only where statements exist or once did.
  const maybe = chats
    ? new Set<string>()
    : new Set([
        ...(await sql.query<{ node: string }>('select distinct node from statements')).rows.map((r) => r.node),
        ...(
          await sql.query<{ subject: string }>(`select subject from memories where not ($1 = any(sources))`, [
            standingTag(undefined),
          ])
        ).rows.map((r) => r.subject.split('#')[0]),
      ]);
  const out: Subject[] = [];
  for (const s of subjects) {
    if (out.length >= limit) break;
    if (fresh.has(s.id)) {
      out.push(s);
      continue;
    }
    if (!maybe.has(s.key) && s.kind !== 'owner') continue;
    const [mem, extra] = [await getMemory(sql, s.id), await standing(sql, s)];
    if (mem ? !mem.sources.includes(standingTag(extra)) : !!extra) out.push(s);
  }
  return out;
}

export const overBudget = (e: unknown) => e instanceof BudgetError || /budget/.test((e as Error).message);

/** Which summaries a refresh looks at: at most `limit`, `chats` as in stale, `only` one subject and its facets. */
type Refresh = { log?: (s: string) => void; limit?: number; chats?: boolean; only?: string };

/** After material arrives: bring each stale summary up to date. Stops cleanly at the budget cap. */
export async function refreshMemories(
  c: Ctx,
  m: MemoryModel,
  { log = console.log, limit = Infinity, chats = false, only }: Refresh = {},
) {
  let n = 0;
  const subjects = (await listSubjects(c.sql, !!only)).filter(
    (s) => !only || s.id === only || s.id.startsWith(`${only}#`),
  );
  for (const s of await stale(c.sql, subjects, limit, chats)) {
    try {
      if (await writeMemory(c, m, s)) n++;
    } catch (e) {
      if (overBudget(e)) {
        log(`memories: budget reached after ${n}`);
        break;
      }
      log(`memories: ${s.id} failed: ${(e as Error).message}`);
    }
  }
  return n;
}

/**
 * What the next summary update would send, without calling a model: every subject with something new,
 * its kind, model and input size (previous summary, new material, standing statements, instructions).
 * `dojo quote` prices it from this, so a quote reads the same data the update will. `fresh`: every
 * subject, as if none had a summary yet (a rewrite from scratch).
 */
export async function pendingWrites(sql: Sql, fresh = false) {
  const out: { id: string; kind: string; model: string; chars: number }[] = [];
  const subjects = await listSubjects(sql);
  for (const s of fresh ? subjects : await stale(sql, subjects)) {
    const prev = fresh ? null : await getMemory(sql, s.id);
    const items = await material(sql, s, baseline(prev));
    const extra = (await standing(sql, s)) ?? '';
    const chars = 2_000 + (prev?.text.length ?? 0) + extra.length + items.reduce((n, i) => n + i.text.length + 200, 0);
    out.push({ id: s.id, kind: s.kind, model: (await facetOf(sql, s)).model, chars });
  }
  return out;
}
