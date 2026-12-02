// How close each person is to the owner, from the graph: family edges first (spouse and children, then parents and
// siblings, then wider family), then how often they share small threads, meetings and invites with them.
import type { Sql } from '../index/db.ts';

const FAMILY = ['spouse', 'partner', 'parent', 'child', 'sibling', 'grandparent', 'grandchild', 'relative'];

/**
 * The tier of the other end of a family edge, as [owner is the edge's source, owner is its target]; any other
 * family is 1. "A parent B": A is B's parent, so when the owner is A, B is their child.
 */
const TIERS: Record<string, [number, number]> = {
  spouse: [3, 3],
  partner: [3, 3],
  parent: [3, 2],
  child: [2, 3],
  sibling: [2, 2],
};
const tier = (rel: string, ownerIsSrc: boolean) => TIERS[rel]?.[ownerIsSrc ? 0 : 1] ?? 1;

type Row = { name: string; aka?: string[]; rel: string | null; owner_src: boolean | null; n: number };

/**
 * An edge end as person ids: 'me' (as the link tool writes the owner), 'person:<id>' or a merged person's new id, or an
 * old-system id, which reaches every person sharing its email or phone (one human may still be several records).
 */
const persons = (col: string) => `(select id from people where me and ${col} = 'me'
  union select coalesce((select new from person_redirects where old = substr(${col}, 8)), substr(${col}, 8)) where ${col} like 'person:%'
  union select pi.person_id from legacy_ids l join person_ids pi on pi.kind = l.kind and pi.value = l.value where l.old = ${col} and l.kind in ('email', 'phone'))`;

/** Everyone tied to the owner by a family edge or a shared small thread, with both signals. */
async function ties(sql: Sql): Promise<Row[]> {
  return (
    await sql.query<Row>(
      `with me as (select id from people where me limit 1),
     ends as (select f.rel, s.id s, d.id d from edge_facts f cross join lateral ${persons('f.src')} s cross join lateral ${persons('f.dst')} d
       where f.removed_at is null and f.rel = any($1)),
     fam as (select case when s = me.id then d else s end id, rel, s = me.id owner_src from ends cross join me where me.id in (s, d) and s <> d),
     co as (select e.b id, e.n from co_edges e join me on e.a = me.id union all select e.a, e.n from co_edges e join me on e.b = me.id)
     select p.name, p.aka, fam.rel, fam.owner_src, coalesce(co.n, 0)::int n from people p
       left join fam on fam.id = p.id left join co on co.id = p.id
     where (fam.id is not null or co.id is not null) and p.name is not null`,
      [FAMILY],
    )
  ).rows;
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * A name as another source holds it ("Kit Lane", "KL", "Mom") matches a graph name that equals it, or, both being full names,
 * when one holds all the other's words ("ollie fenn hale" and "Ollie Hale", "ollie hale" and "Ollie Fenn Hale").
 */
const within = (a: string[], b: string[]) => a.every((w) => b.includes(w));
const matches = (asked: string[], name: string[]) =>
  asked.join(' ') === name.join(' ') ||
  (asked.length > 1 && name.length > 1 && (within(asked, name) || within(name, asked)));

/** Closeness 0 to about 4 for each name: family tier plus shared-thread volume scaled 0 to 1; unknown names get 0. */
export function closenessOf(rows: Row[], names: string[]): Record<string, number> {
  const max = Math.log1p(rows.reduce((m, r) => Math.max(m, r.n), 1));
  const byWord = new Map<string, { w: string[]; s: number }[]>(); // candidates by word, so each name checks a few rows, not all
  for (const r of rows) {
    const s = (r.rel ? tier(r.rel, !!r.owner_src) : 0) + Math.log1p(r.n) / max;
    for (const name of [r.name, ...(r.aka ?? [])]) {
      // every name the person went by: "oh" finds "ollie hale"
      const x = { w: words(name), s };
      for (const w of new Set(x.w)) byWord.get(w)?.push(x) ?? byWord.set(w, [x]);
    }
  }
  return Object.fromEntries(
    names.map((n) => {
      const a = words(n);
      return [n, (byWord.get(a[0]) ?? []).filter((x) => matches(a, x.w)).reduce((m, x) => Math.max(m, x.s), 0)];
    }),
  );
}

export const closeness = async (sql: Sql, names: string[]) => (names.length ? closenessOf(await ties(sql), names) : {});
