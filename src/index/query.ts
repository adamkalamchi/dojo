import { save, state, type Sql } from './db.ts';

export type Hit = {
  session_id: string;
  provider: string;
  role: string;
  at: string | null;
  title: string | null;
  snippet: string;
  score: number;
};

// meaning: text to embed when it differs from the keyword query; sessions: search only these (a person's threads, one conversation)
export type SearchOpts = {
  query: string;
  provider?: string;
  since?: string;
  until?: string;
  limit?: number;
  meaning?: string;
  sessions?: string[];
  candidates?: number; // meaning candidates re-ranked exactly (default 20 per result)
};

/** Recent turns rank higher: a boost with a 30-day half-life, shared by keyword and meaning search. */
export const RECENCY = `(1 + 1 / (1 + extract(epoch from now() - coalesce(t.at, now() - interval '3 years')) / 2592000))`;

/** Full-text search over every turn, recent turns boosted; identical text from different sources collapses to one hit. */
export async function search(sql: Sql, o: SearchOpts): Promise<Hit[]> {
  const limit = Math.min(o.limit ?? 10, 50);
  return (
    await sql.query<Hit & { text: string }>(
      `with q as (select websearch_to_tsquery('english', $1) q),
     ranked as (
       select distinct on (t.text_hash) t.session_id, t.provider, t.role, t.at, t.text,
         ts_rank(t.tsv, q.q) * ${RECENCY} score
       from turns t, q where t.tsv @@ q.q
         and ($2::text is null or t.provider = $2)
         and ($3::timestamptz is null or t.at >= $3) and ($4::timestamptz is null or t.at < $4)
         and ($6::text[] is null or t.session_id = any($6))
       order by t.text_hash, score desc),
     top as (select * from ranked order by score desc limit $5)
     select top.session_id, top.provider, top.role, top.at, top.score, s.title,
       ts_headline('english', left(top.text, 20000), q.q, 'MaxFragments=2, MaxWords=35, MinWords=12') snippet
     from top cross join q left join sessions s on s.id = top.session_id
     order by top.score desc`,
      [o.query, o.provider ?? null, o.since ?? null, o.until ?? null, limit, o.sessions ?? null],
    )
  ).rows;
}

export type SessionRow = {
  id: string;
  provider: string;
  title: string | null;
  model: string | null;
  started_at: string | null;
  last_at: string | null;
  turns: number;
};

export async function recentSessions(sql: Sql, o: { provider?: string; title?: string; limit?: number }) {
  return (
    await sql.query<SessionRow>(
      `select s.id, s.provider, s.title, s.model, s.started_at, s.last_at,
       (select count(*)::int from turns t where t.session_id = s.id) turns
     from sessions s
     where ($1::text is null or s.provider = $1) and ($2::text is null or s.title ilike '%' || $2 || '%')
     order by s.last_at desc nulls last limit $3`,
      [o.provider ?? null, o.title ?? null, Math.min(o.limit ?? 20, 100)],
    )
  ).rows;
}

export async function sessionTurns(sql: Sql, cited: string, offset = 0, limit = 40) {
  // An id cited before its copy was folded resolves to the record it folded into.
  const id =
    (
      await sql.query<{ canonical: string }>(
        `select canonical from session_alias where alias = $1 and canonical <> ''
    and not exists (select 1 from sessions where id = $1)`,
        [cited],
      )
    ).rows[0]?.canonical ?? cited;
  const session = (await sql.query<SessionRow>('select *, 0 turns from sessions where id = $1', [id])).rows[0] ?? null;
  const { rows } = await sql.query<{ role: string; at: string | null; text: string; model: string | null }>(
    `select role, at, text, model from (
       select distinct on (text_hash) role, at, text, model, id from turns where session_id = $1
       order by text_hash, at nulls last, id) t
     order by at nulls first, id offset $2 limit $3`,
    [id, offset, Math.min(limit, 200)],
  );
  // Who is on it: each participant once, by the person's name where one holds the address or number.
  const members = (
    await sql.query<{ who: string }>(
      `select distinct coalesce(p.name, si.value) who from session_ids si
    left join person_ids pi on pi.kind = si.kind and pi.value = si.value left join people p on p.id = pi.person_id and not p.me
    where si.session_id = $1 and si.kind in ('email', 'phone') and (p.id is not null or pi.person_id is null) order by 1 limit 50`,
      [id],
    )
  ).rows.map((r) => r.who);
  return { session, members, turns: rows };
}

type TurnCount = { provider: string; sessions: number; turns: number; first: string; last: string };

/** Turns per provider, counted where turns are written or removed (it reads every turn), so a request only reads it. */
export async function countTurns(sql: Sql) {
  const q = `select provider, count(distinct session_id)::int sessions, count(*)::int turns, min(at)::date::text first,
    max(at)::date::text last from turns group by provider order by turns desc`;
  await save(sql, 'turn_counts', (await sql.query<TurnCount>(q)).rows);
}

export const indexStats = (sql: Sql) => state<TurnCount[]>(sql, 'turn_counts', []);
