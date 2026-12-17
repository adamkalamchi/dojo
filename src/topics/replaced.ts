// The newest decision on a subject is the current one (in a hard-question test, every wrong answer
// was an older decision ranked as current). No model calls: a saved decision that says it replaces something
// ("supersedes", "replaces", "instead of", "no longer", "removed", "dropped") replaces the older decisions in its topic
// that share the most words with it, counting a date it names as strong evidence ("the 03-11 rule"), and only when
// it echoes enough of what is distinctive in the old one.
import { day } from '../config.ts';
import type { Sql } from '../index/db.ts';
import type { Hit } from '../index/query.ts';

const MIN = 8; // shared words (dates aside) before a decision can be replaced, where naming the old decision's date adds 3:
// without a date, 5-7 shared words matched restatements, and 4 with one matched unrelated rules on real decisions
const NEAR = 0.75; // and this share of the best match's score, so one decision can replace a few
const COVER = 0.15; // and the share of the old decision's distinctive words (weighted by rarity in the topic) it echoes:
// a correction sharing only the topic's common words (studio, kiln, clay in a pottery topic) must not replace an unrelated decision
const GENERIC = `'{owner,rule,dojo,decis,decid,said,now,supersed,replac,remov,drop,date}'`;

export const REPLACED_SCHEMA = `
alter table facts add column if not exists w tsvector generated always as (to_tsvector('english', text)) stored;
create or replace view fact_replaced as
  with words as (
    select f.id, x, ln(n.n::float / count(*) over (partition by f.topic, x)) i
    from facts f join (select topic, count(*) n from facts group by topic) n using (topic), unnest(tsvector_to_array(f.w)) x
    where x !~ '^-?[0-9]{2}$|^[0-9]{4}' and x <> all(${GENERIC}::text[])),
  weight as (select id, sum(i) t from words group by id),
  pairs as (
    select a.id, b.id by_id, b.at by_at, b.text by_text, sum(m.i) / max(t.t) cover,
      count(*) + case when to_char(a.at, 'MM-DD') <> to_char(b.at, 'MM-DD') and strpos(b.text, to_char(a.at, 'MM-DD')) > 0 then 3 else 0 end s
    from facts b join facts a on a.topic = b.topic and a.at < b.at join weight t on t.id = a.id
    join words m on m.id = a.id join words o on o.id = b.id and o.x = m.x
    where b.text ~* '(supersed|replac|instead of|no longer|removed|dropped|is gone)' group by a.id, b.id)
  select distinct on (id) id, by_id, by_at, by_text from (select *, max(s) over (partition by by_id) best from pairs) p
  where s >= ${MIN} and cover >= ${COVER} and s >= best * ${NEAR} order by id, s desc, by_at desc;`;

type Newer = { id: string; by_id: string; by_at: string; by_text: string };

/**
 * Search results with each replaced decision swapped for the newest one on its subject, which says what it replaced;
 * when that newest decision is already in the results, the old one just goes.
 */
export async function current(sql: Sql, hits: Hit[]): Promise<Hit[]> {
  const newer = new Map<string, Newer>();
  for (let ids = hits.filter((h) => h.provider === 'decision').map((h) => h.session_id.slice(9)); ids.length; ) {
    const rows = (await sql.query<Newer>('select * from fact_replaced where id = any($1)', [ids])).rows.filter(
      (r) => !newer.has(r.id),
    );
    rows.forEach((r) => newer.set(r.id, r));
    ids = rows.map((r) => r.by_id); // a chain: the 03-10 rule replaced on 03-11, that one on 03-12
  }
  const out: Hit[] = [];
  for (const h of hits) {
    let n = newer.get(h.session_id.slice(9));
    while (n && newer.has(n.by_id)) n = newer.get(n.by_id)!;
    const id = `decision:${n?.by_id}`;
    if (!n) out.push(h);
    else if (!hits.some((x) => x.session_id === id) && !out.some((x) => x.session_id === id))
      out.push({
        ...h,
        session_id: id,
        at: n.by_at,
        snippet: `${n.by_text} (replaces the ${h.at ? day(h.at) : 'older'} decision: ${h.snippet.replace(/<\/?b>/g, '').slice(0, 160)})`,
      });
  }
  return out;
}
