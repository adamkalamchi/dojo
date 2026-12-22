import { join } from 'node:path';
import { openArchive, type Archive } from '../archive/store.ts';
import { sha256 } from '../archive/hash.ts';
import { readSegment } from '../archive/segment.ts';
import type { paths as Paths } from '../config.ts';
import { insertNew, kv, openSql, save, state, type Sql } from './db.ts';
import { learnable, normalize, setSpecs, versions } from './normalize/index.ts';
import { dropHandleThreads } from './normalize/imessage.ts';
import { textNames } from './normalize/texts.ts';
import type { SourceSpec } from './types.ts';
import { foldCopies } from './copies.ts';
import { countTurns } from './query.ts';
import { add, BATCH, BATCH_COST, flush, fresh, mergeSession } from './batch.ts';
import { linksIn } from '../graph/links.ts';
import { applyPathRules, applyPromptRules } from '../topics/apply.ts';

const TURN_CHARS = 200_000; // the index keeps the head of a turn; the archive keeps all of it

/** Normalize one sealed segment into the index and mark it derived. Re-running a segment is harmless. */
async function deriveSegment(sql: Sql, archiveRoot: string, seg: string, touched: Set<string>): Promise<number> {
  let b = fresh();
  let n = 0;
  for await (const r of readSegment(join(archiveRoot, 'segments', seg))) {
    const d = normalize(r);
    for (const t of d.turns) {
      if (t.text.length > TURN_CHARS)
        t.text = t.text.slice(0, TURN_CHARS) + `\n…[${t.text.length - TURN_CHARS} more characters in the archive]`;
      b.cost += t.text.length;
      b.turns.set(t.id, t);
      b.ids.push(...linksIn(t.session, t.provider, t.role, t.text));
      mergeSession(b, { id: t.session, provider: t.provider, at: t.at });
      touched.add(t.session);
    }
    for (const s of d.sessions) mergeSession(b, s);
    add(b, d);
    if (b.turns.size >= BATCH || b.cost >= BATCH_COST) {
      n += b.turns.size;
      await flush(sql, b);
      b = fresh();
    }
  }
  n += b.turns.size;
  await flush(sql, b);
  await insertNew(sql, 'derived_segments', [seg]);
  return n;
}

/** A normalizer whose version changed re-applies every segment holding its source (turn ids make it idempotent). */
async function redoChangedSources(sql: Sql, a: Archive, full: boolean): Promise<number> {
  const specs = await sql.query<{ source: string; spec: SourceSpec }>('select source, spec from source_specs');
  const learned = new Map(specs.rows.map((r) => [r.source, r.spec] as const));
  setSpecs(learned);
  // A learned source's version is its description: a new or corrected one re-reads it.
  const others = a.stats().filter((r) => learnable(r.source));
  const now: Record<string, number | string> = {
    ...versions(),
    ...Object.fromEntries(
      others.map(({ source: s }) => [s, `read:${sha256(JSON.stringify(learned.get(s) ?? null)).slice(0, 12)}`]),
    ),
  };
  const seen = await state<Record<string, number | string>>(sql, 'versions', {});
  const changed = full ? [] : Object.keys(now).filter((s) => (seen[s] ?? 0) !== now[s]);
  // Mail that arrives while they are read again goes first: a re-read must never hold up what is new.
  if (changed.length) await save(sql, 'redo_upto', a.segments().at(-1) ?? '');
  if (changed.length) await sql.query('delete from derived_segments where name = any($1)', [a.segmentsOf(changed)]);
  const reread = changed.filter(learnable); // a new description replaces what the last one (or the generic reader) wrote
  if (reread.length)
    for (const t of ['turns', 'sessions']) await sql.query(`delete from ${t} where provider = any($1)`, [reread]);
  await save(sql, 'versions', now);
  return changed.length;
}

/**
 * Every pass derives the segments not yet processed, until `maxMs` has passed. A second pass only when the first
 * taught a source (a description replayed mid-run): it is read again now.
 */
async function deriveSegments(sql: Sql, archiveRoot: string, full: boolean, log: typeof console.log, deadline: number) {
  const touched = new Set<string>(); // sessions this run indexed: incremental filing rules look only at these
  let n = 0,
    did = 0;
  for (let pass = 0; pass < 2; pass++) {
    const a = openArchive(archiveRoot);
    const redo = await redoChangedSources(sql, a, full && pass === 0);
    const names = await sql.query<{ name: string }>('select name from derived_segments');
    const done = new Set(names.rows.map((r) => r.name));
    const upto = await state(sql, 'redo_upto', '');
    const todo = a.segments().filter((s) => !done.has(s)); // pulled segments can sort before derived ones
    todo.sort((x, y) => +(x <= upto) - +(y <= upto)); // sealed since a re-read began: before what it reads again
    a.close();
    if (pass && !redo) break;
    for (const seg of todo) {
      if (Date.now() > deadline) break;
      n += await deriveSegment(sql, archiveRoot, seg, touched);
      did++;
      log(`derived ${seg} (${n} turns so far)`);
    }
  }
  return { n, did, touched };
}

/** After new segments: copies fold, filing rules and text names look at what was indexed. */
async function afterDerive(sql: Sql, did: number, touched: string[] | null) {
  if (did) await foldCopies(sql);
  if (did) await applyPromptRules(sql, touched); // first words before folder: what they typed wins
  await applyPathRules(sql, touched);
  if (did) await textNames(sql, touched);
  if (did) await dropHandleThreads(sql);
  if (did || !(await kv(sql, 'turn_counts'))) await countTurns(sql);
}

/**
 * Derive sealed segments not yet processed. `full` rebuilds from zero. `maxMs` stops starting
 * new segments after that long, so a big backlog never holds up capture; the rest waits a tick.
 */
export async function deriveInto(sql: Sql, archiveRoot: string, full = false, log = console.log, maxMs = Infinity) {
  // People, their identifiers and redirects are kept: they hold the stable person ids that owner links and
  // memories point at; the next people pass reconciles them with the rebuilt evidence.
  if (full)
    await sql.exec(
      `truncate turns, sessions, derive_state, derived_segments, topics, filing, facts, prefs, inferred, memories, session_ids, contact_cards, embeddings, er_review, person_labels, person_names, companies, places, co_edges, node_facts, edge_facts, node_types, legacy_ids, mentions, thread_goals, thread_seen, memory_versions, memory_covered, session_alias, app_data, statement_facts, card_lanes, refiled, source_specs`,
    );
  const start = Date.now();
  const { n, did, touched } = await deriveSegments(sql, archiveRoot, full, log, start + maxMs);
  await afterDerive(sql, did, full ? null : [...touched]);
  // The archive keeps every paid vector, including ones for records the import no longer indexes: a
  // vector with no record behind it only crowds real candidates out of a meaning search.
  if (full && Date.now() - start <= maxMs)
    await sql.query(
      'delete from embeddings e where not exists (select 1 from turns t where t.text_hash = e.text_hash)',
    );
  return n;
}

export async function deriveAll(p: ReturnType<typeof Paths>, full = false) {
  const sql = await openSql(p.pg);
  try {
    await deriveInto(sql, p.archive, full);
  } finally {
    await sql.close();
  }
}
