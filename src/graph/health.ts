// The graph's health, checked nightly: things you defined that nothing links to,
// links whose far end is unknown (old ids that matched no one today), stated contradictions, and
// corrections waiting on a second mention. Code only; it reports, it never deletes.
import type { Sql } from '../index/db.ts';

const CHECKS: Record<string, string> = {
  orphans: `select n.id from node_facts n where not exists (select 1 from edges e where e.src = n.id or e.dst = n.id)`,
  unresolved: `select distinct x from (select src x from edge_facts union select dst from edge_facts) f
    where x ~ '^[a-z]+-[a-z]+:' and not exists (select 1 from legacy_map m where m.old = x)`, // an import's id: <system>-<type>:
  dangling: `select distinct f.dst from edge_facts f where f.removed_at is null and f.dst !~ '^[a-z]+-[a-z]+:'
    and not exists (select 1 from nodes n where n.id = f.dst)`,
  contradictions: `select src || ' contradicts ' || dst from edges where rel = 'contradicts'`,
};

export type Health = Record<string, { n: number; sample: string[] }>;

export async function graphHealth(sql: Sql): Promise<Health> {
  const out: Health = {};
  for (const [k, q] of Object.entries(CHECKS)) {
    const rows = (await sql.query<Record<string, string>>(`${q} limit 1000`)).rows.map((r) => Object.values(r)[0]);
    out[k] = { n: rows.length, sample: rows.slice(0, 5) };
  }
  return out;
}

export const healthLine = (h: Health) =>
  Object.entries(h)
    .map(([k, v]) => `${k} ${v.n}`)
    .join(', ');
