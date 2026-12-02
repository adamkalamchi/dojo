import type { Sql } from '../index/db.ts';

export type Row = [id: string, name: string | null, me: boolean, aka: string[]];
const chunks = <T>(xs: T[], n = 5000) =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

/** Swap people in one transaction (readers never see an empty table); follow redirects for memories and chains. */
export async function savePeople(
  sql: Sql,
  people: Row[],
  ids: [string, string, string][],
  redirects: [string, string][],
) {
  await sql.tx(async (t) => {
    await t.exec('delete from person_ids; delete from people');
    await insertPeople(t, people, ids);
    for (const [old, now] of redirects) await followRedirect(t, old, now);
  });
  await sql.exec(`update people p set sessions = x.n, last_at = x.last from (
    select pi.person_id, count(distinct si.session_id)::int n, max(s.last_at) last from person_ids pi
    join session_ids si on si.kind = pi.kind and si.value = pi.value left join sessions s on s.id = si.session_id
    group by 1) x where x.person_id = p.id`);
}

async function insertPeople(t: Sql, people: Row[], ids: [string, string, string][]) {
  for (const p of chunks(people))
    await t.query(
      `insert into people (id, name, me, aka) select i, n, m, coalesce(string_to_array(nullif(a, ''), chr(31)), '{}')
      from unnest($1::text[], $2::text[], $3::bool[], $4::text[]) u(i, n, m, a) on conflict do nothing`, // aka joined: unnest flattens 2-D arrays
      [p.map((x) => x[0]), p.map((x) => x[1]), p.map((x) => x[2]), p.map((x) => x[3].join('\x1f'))],
    );
  for (const p of chunks(ids))
    await t.query(
      'insert into person_ids select * from unnest($1::text[], $2::text[], $3::text[]) on conflict do nothing',
      [p.map((x) => x[0]), p.map((x) => x[1]), p.map((x) => x[2])],
    );
}

async function followRedirect(t: Sql, old: string, now: string) {
  await t.query('update person_redirects set new = $2 where new = $1', [old, now]); // chains collapse to the live id
  await t.query('insert into person_redirects values ($1, $2) on conflict (old) do update set new = $2', [old, now]);
  // The person's summary, what it has read and its versions follow them when the person they became has
  // none; when both have one, the survivor keeps its own and will read the merged person's threads
  // (applyMemory follows the same rule on a rebuild).
  const [from, to] = [`person:${old}`, `person:${now}`];
  if (!(await t.query('select 1 from memories where subject = $1', [to])).rows.length) {
    await t.query('update memories set subject = $2 where subject = $1', [from, to]);
    await t.query(
      `insert into memory_covered select $2, session_id, upto from memory_covered where subject = $1 on conflict do nothing`,
      [from, to],
    );
    await t.query(
      `insert into memory_versions select $2, at, text, sources from memory_versions where subject = $1 on conflict do nothing`,
      [from, to],
    );
  }
  for (const table of ['memories', 'memory_covered', 'memory_versions'])
    await t.query(`delete from ${table} where subject = $1`, [from]);
}
