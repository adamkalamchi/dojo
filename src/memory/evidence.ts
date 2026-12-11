import type { Sql } from '../index/db.ts';
import { cite } from './cite.ts';
import { evidenceSql, facetOf, rels, type Facet, type Subject } from './facets.ts';

export type Item = {
  n: number;
  session: string;
  at: string | null;
  provider: string;
  title: string | null;
  text: string;
};

const SESSIONS = 40;
const PER_SESSION = 700;
const TOTAL = 32_000; // characters of evidence per memory (~8k tokens)

/**
 * Evidence for a subject as of `until`: its most recent sessions, each reduced to the title, what the
 * owner said, and the outcome. Numbered so the memory can cite [n]. Capped, so cost stays flat.
 */
export async function evidence(sql: Sql, s: Subject, until: string | null = null): Promise<Item[]> {
  const { rows } = await sql.query<Omit<Item, 'n'>>( // the sessions on its timeline: the kind says where they live
    `with ids as (${evidenceSql(await facetOf(sql, s))}),
     ses as (select s.id, s.provider, s.title, s.last_at from sessions s join (select distinct id from ids) i on i.id = s.id
             where ($2::timestamptz is null or s.started_at <= $2) order by s.last_at desc nulls last limit $3)
     select ses.id session, ses.last_at at, ses.provider, ses.title,
       coalesce((select 'Card: ' || c.text from memories c where c.subject = 'record:' || ses.id and c.at >= ses.last_at and ($2::timestamptz is null or c.at <= $2)), coalesce((select string_agg(left(t.text, 300), ' | ' order by t.at) from (
         select text, at from turns t where t.session_id = ses.id and t.role in ('user', 'doc')
           and ($2::timestamptz is null or t.at <= $2 or t.at is null) order by t.at nulls last limit 2) t), '')
       || coalesce(' => ' || (select left(t.text, 300) from turns t where t.session_id = ses.id and t.role = 'assistant'
           and ($2::timestamptz is null or t.at <= $2 or t.at is null) order by t.at desc nulls last limit 1), '')) text
     from ses order by ses.last_at desc nulls last`,
    [s.key, until, SESSIONS],
  );
  const out: Item[] = [];
  let size = 0;
  for (const r of rows) {
    const text = r.text.slice(0, PER_SESSION);
    if (!text.trim() || size + text.length > TOTAL) continue;
    size += text.length;
    out.push({ ...r, text, n: out.length + 1 });
  }
  return out;
}

const IDLE_MIN = 30; // a conversation is material once it has been quiet this long
const PER_THREAD = 12_000; // a long thread keeps its opening (what it was for) and its end (where it landed)
const HEAD = 3_000;
const MATERIAL = 40_000; // characters per rewrite; the rest waits for the next one

export type Material = {
  session: string;
  at: string;
  provider: string;
  title: string | null;
  goal: string | null;
  text: string;
};

/**
 * What arrived on a subject since its summary was written: whole threads and records, oldest first, each
 * with the thread's goal. With no summary yet (`base` null), the newest that fit (older history stays in search).
 * New means finished, dated after the summary's baseline, and either never read or added to since. Arrival
 * order does not matter, so an email synced late or a chat filed overnight is still new.
 */
export async function material(sql: Sql, s: Subject, since: string | null): Promise<Material[]> {
  const { rows } = await sql.query<
    Omit<Material, 'text'> & { card: string | null; turns: { role: string; text: string }[] | null }
  >(
    `with ids as (${evidenceSql(await facetOf(sql, s))})
     select s.id session, s.last_at at, s.provider, s.title || coalesce(' (replaced on ' || r.by_at::date || ': ' || r.by_text || ')', '') title,
       (select goal from thread_goals g where g.session_id = s.id order by g.at desc limit 1) goal,
       (select c.text from memories c where c.subject = 'record:' || s.id and c.at >= s.last_at) card, -- a card older than the record misses what came after
       (select json_agg(json_build_object('role', t.role, 'text', left(t.text, 2000)) order by t.at nulls last, t.id)
          from turns t where t.session_id = s.id and t.role in ('user', 'assistant', 'doc')) turns
     from sessions s join (select distinct id from ids) i on i.id = s.id left join fact_replaced r on s.id = 'decision:' || r.id -- a decision a newer one replaced says so (topics/replaced.ts)
     where s.last_at is not null and s.last_at <= now() - make_interval(mins => $3)
       and exists (select 1 from turns t where t.session_id = s.id and t.role in ('user', 'assistant', 'doc') and btrim(t.text) <> '')
       and ($2::timestamptz is null or (s.last_at > $2 and not exists (
         select 1 from memory_covered c where c.subject = $4 and c.session_id = s.id and c.upto >= s.last_at)))
     order by s.last_at ${since ? 'asc' : 'desc'} limit 60`,
    [s.key, since, IDLE_MIN, s.id],
  );
  const out: Material[] = [];
  let size = 0;
  for (const r of rows) {
    const text = threadText(r);
    if (!text.trim()) continue;
    if (size + text.length > MATERIAL) break;
    size += text.length;
    out.push({
      session: r.session,
      at: new Date(r.at).toISOString(),
      provider: r.provider,
      title: r.title,
      goal: r.goal,
      text,
    });
  }
  return since ? out : out.reverse();
}

/** A long record's card holds the whole of it, written with its context; without one, the thread's ends. */
function threadText(r: { card: string | null; turns: { role: string; text: string }[] | null }) {
  if (r.card) return `Record card: ${r.card}`;
  const text = (r.turns ?? [])
    .map((t) => `${t.role === 'user' ? 'Owner' : t.role === 'doc' ? 'Record' : 'Agent'}: ${t.text}`)
    .join('\n');
  return text.length > PER_THREAD ? `${text.slice(0, HEAD)}\n…\n${text.slice(-(PER_THREAD - HEAD))}` : text;
}

export const fmtMaterial = (items: Material[]) =>
  items
    .map(
      (i) =>
        `[${cite(i.session)}] ${i.at.slice(0, 10)} ${i.provider} — ${i.title ?? '(untitled)'}${i.goal ? `\nThread goal: ${i.goal}` : ''}\n${i.text}`,
    )
    .join('\n\n---\n\n');

export const fmtEvidence = (items: Item[]) =>
  items
    .map(
      (i) =>
        `[${i.n}] ${i.at ? new Date(i.at).toISOString().slice(0, 10) : '????'} ${i.provider} — ${i.title ?? '(untitled)'}: ${i.text}`,
    )
    .join('\n');

/** A summary's baseline in SQL (see engine.ts baseline): its base tag, an older summary's upto tag, or its write time. */
const BASELINE = `coalesce((select substr(x, 6)::timestamptz from unnest(m.sources) x where x like 'base:%' limit 1),
  (select substr(x, 6)::timestamptz from unnest(m.sources) x where x like 'upto:%' limit 1), m.at)`;

/**
 * Every node of one facet whose summary has unread material, in one query (one node at a time, over a
 * few thousand nodes, outlasts the tick). Same rules: finished threads and records only,
 * after the summary's baseline, not yet taken in, with readable text; `chats` for the daytime pass.
 */
export async function nodesWithMaterial(sql: Sql, f: Facet, facet: string, chats = false): Promise<Set<string>> {
  const doc = facet === 'about' ? 'c.node' : `c.node || '#${facet.replace(/[^a-z_]/g, '')}'`;
  const { rows } = await sql.query<{ node: string }>(
    `with c as (select distinct e.src node, s.id sid, s.last_at from edges e join sessions s on s.id = e.dst
       where e.rel = any(${rels(f)}) and s.last_at is not null and s.last_at <= now() - make_interval(mins => $1)
       ${chats ? `and s.provider <> 'newsletter'` : ''})
     select distinct c.node from c left join memories m on m.subject = ${doc}
     where (m.subject is null or c.last_at > ${BASELINE})
       and not exists (select 1 from memory_covered v where v.subject = ${doc} and v.session_id = c.sid and v.upto >= c.last_at)
       and exists (select 1 from turns t where t.session_id = c.sid and t.role in ('user', 'assistant', 'doc') and btrim(t.text) <> '')`,
    [IDLE_MIN],
  );
  return new Set(rows.map((r) => r.node));
}
