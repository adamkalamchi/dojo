import type { Sql } from '../index/db.ts';

export type TopicSummary = {
  slug: string;
  name: string;
  parent: string | null;
  sessions: number;
  facts: number;
  last_at: string | null;
};

export async function listTopics(sql: Sql): Promise<TopicSummary[]> {
  return (
    await sql.query<TopicSummary>(
      `select t.slug, t.name, t.parent,
       (select count(*)::int from filing f join sessions s on s.id = f.session_id where f.topic = t.slug) sessions,
       (select count(*)::int from facts x where x.topic = t.slug) facts,
       (select max(s.last_at) from filing f join sessions s on s.id = f.session_id where f.topic = t.slug) last_at
     from topics t where t.retired_at is null order by last_at desc nulls last, t.slug`,
    )
  ).rows;
}

export type Resume = {
  topic: { slug: string; name: string; parent: string | null; memory: string | null; memory_at: string | null } | null;
  facts: { text: string; at: string; session_id: string | null }[];
  sessions: {
    id: string;
    provider: string;
    title: string | null;
    last_at: string | null;
    last_prompt: string | null;
  }[];
};

/** Cold resume: the topic's memory, its newest cited facts, and its most recent sessions. No model calls. */
export async function resumeTopic(
  sql: Sql,
  slug: string,
  o: { facts?: number; sessions?: number } = {},
): Promise<Resume> {
  const merged = (
    await sql.query<{ into: string }>(
      'select retired_into "into" from topics where slug = $1 and retired_at is not null and retired_into is not null',
      [slug],
    )
  ).rows[0];
  if (merged && merged.into !== slug) return resumeTopic(sql, merged.into, o); // a merged topic resumes as the one it joined
  const topic =
    (
      await sql.query<NonNullable<Resume['topic']>>(
        `select t.slug, t.name, t.parent, m.text memory, m.at memory_at
     from topics t left join memories m on m.subject = 'topic:' || t.slug where t.slug = $1`,
        [slug],
      )
    ).rows[0] ?? null;
  if (!topic) return { topic, facts: [], sessions: [] };
  const facts = (
    await sql.query<Resume['facts'][number]>(
      `select text || coalesce(' [replaced ' || r.by_at::date || ']', '') text, at, session_id from facts
     left join fact_replaced r using (id) where topic = $1 order by at desc limit $2`,
      [slug, o.facts ?? 30],
    )
  ).rows;
  const sessions = (
    await sql.query<Resume['sessions'][number]>(
      `select s.id, s.provider, s.title, s.last_at,
       (select left(t.text, 300) from turns t where t.session_id = s.id and t.role = 'user' order by t.at desc nulls last limit 1) last_prompt
     from filing f join sessions s on s.id = f.session_id where f.topic = $1
     order by s.last_at desc nulls last limit $2`,
      [slug, o.sessions ?? 8],
    )
  ).rows;
  return { topic, facts, sessions };
}

/** The topic a session is filed under, if any. */
export async function sessionTopic(sql: Sql, session: string): Promise<string | null> {
  return (
    (await sql.query<{ topic: string }>('select topic from filing where session_id = $1', [session])).rows[0]?.topic ??
    null
  );
}
