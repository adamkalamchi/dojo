import { insertNew, type Sql } from '../index/db.ts';
import type { DojoEvent } from '../index/types.ts';
import { applyGraph, GRAPH_EVENTS, type GraphEvent } from '../graph/assert.ts';
import { dirname } from 'node:path';
import { recordEventsSoon } from './events.ts';
import { route, topicIndex } from './route.ts';
import { ownNames } from '../graph/names.ts';
import { applyAppData } from '../index/app-data.ts';

/** Where a job reads and writes: the index, the archive it commits decisions to, and DOJO_HOME (budgets, spool). */
export type Ctx = { sql: Sql; archive: string; home: string };

// Explicit filing (the owner said so) beats imported filing, which beats path rules;
// within a rank the newest wins, so replay order across synced segments does not matter.
const rank = (how: string) => `case ${how} when 'explicit' then 3 when 'import' then 2 else 1 end`;
const RANK = rank('$3'),
  CUR = rank('filing.how');

/**
 * A document rewrite: the newest version is current; every version is kept. A person's summary written
 * before two people were merged lands on the person they became (person_redirects survives rebuilds),
 * so a rebuild puts every summary where the live index has it.
 */
async function applyMemory(sql: Sql, w: Extract<DojoEvent, { type: 'memory.write' }>) {
  const m = /^person:(.+)$/.exec(w.subject);
  const now = m
    ? (await sql.query<{ new: string }>('select new from person_redirects where old = $1', [m[1]])).rows[0]?.new
    : undefined;
  if (now && (await sql.query('select 1 from memories where subject = $1', [`person:${now}`])).rows.length) return; // the survivor keeps its own
  const e = now ? { ...w, subject: `person:${now}` } : w;
  await sql.query(
    `insert into memories values ($1, $2, $3, $4) on conflict (subject) do update set text = $2, at = $3, sources = $4
    where memories.at <= $3`,
    [e.subject, e.text, e.at, e.sources],
  );
  await insertNew(sql, 'memory_versions', [e.subject, e.at, e.text, e.sources]);
  // What the summary has taken in, so material that arrives late with an older date is still new to it.
  if (e.covered?.length)
    await sql.query(
      `insert into memory_covered select $1, unnest($2::text[]), unnest($3::timestamptz[])
    on conflict (subject, session_id) do update set upto = greatest(memory_covered.upto, excluded.upto)`,
      [e.subject, e.covered.map((c) => c.session), e.covered.map((c) => c.at)],
    );
  // The newest 20 versions are kept here; every version stays in the archive.
  await sql.query(
    `delete from memory_versions where subject = $1 and at < (
    select at from memory_versions where subject = $1 order by at desc offset 19 limit 1)`,
    [e.subject],
  );
}

/** Graph assertions and document rewrites apply in their own functions. */
async function delegated(sql: Sql, e: DojoEvent): Promise<boolean> {
  if (GRAPH_EVENTS.has(e.type)) await applyGraph(sql, e as GraphEvent);
  else if (e.type === 'memory.write') await applyMemory(sql, e);
  else if (e.type === 'topic.retire') await applyRetire(sql, e);
  else if (e.type === 'topic.refile') await applyRefile(sql, e);
  else if (e.type === 'link.check')
    await insertNew(sql, 'link_checks', [e.key, e.domain, e.company, e.name, e.about, e.distinct, e.at], '(key)');
  else if (e.type === 'app.data') await applyAppData(sql, e);
  else if (e.type === 'source.spec')
    await sql.query(
      `insert into source_specs values ($1, $2, $3, $4) on conflict (source) do update set spec = $2, model = $3, at = $4 where source_specs.at <= $4`,
      [e.source, JSON.stringify(e.spec), e.model, e.at],
    );
  else return false;
  return true;
}

/** Replay events in archive order into topics, filing, facts and memory. */
export async function applyEvents(sql: Sql, events: DojoEvent[]) {
  for (const e of events) {
    if (await delegated(sql, e)) continue;
    if (e.type === 'topic.define') {
      await applyDefine(sql, e);
    } else if (e.type === 'session.file') {
      await applyFile(sql, e);
    } else if (e.type === 'fact.add') {
      await insertNew(sql, 'facts', [e.id, e.topic, e.text, e.session ?? null, e.at], '(id)');
    } else if (e.type === 'pref.add') {
      await sql.query(
        "insert into prefs values ($1, $2, $3, null, $4) on conflict (id) do update set text = $2 where prefs.text = ''",
        [e.id, e.text, e.at, e.place ?? null],
      );
    } else if (e.type === 'pref.remove') {
      // A tombstone: a removal replayed before its add still holds.
      await sql.query(`insert into prefs values ($1, '', $2, $2) on conflict (id) do update set removed_at = $2`, [
        e.id,
        e.at,
      ]);
    } else if (e.type === 'person.same' || e.type === 'person.different') {
      await applyLabel(sql, e);
    } else if (e.type === 'person.name') {
      await applyName(sql, e);
    } else if (e.type === 'topic.infer') {
      await applyInferred(sql, e);
    } // review.add / review.resolve: an old approval queue's history, kept in the archive and no longer applied
  }
}

/** A filing decision, where it lands now (see landing), unless a higher-ranked or newer one holds. */
async function applyFile(sql: Sql, e: Extract<DojoEvent, { type: 'session.file' }>) {
  const topic = await landing(sql, e);
  if (!topic) return;
  await sql.query(
    `insert into filing (session_id, topic, how, at) values ($1, $2, $3, $4)
         on conflict (session_id) do update set topic = $2, how = $3, at = $4
         where ${RANK} > ${CUR} or (${RANK} = ${CUR} and coalesce($4::timestamptz, '-infinity') >= coalesce(filing.at, '-infinity'))`, // no time: never beats a timed decision
    [e.session, topic, e.how, e.at ?? null],
  );
}

/** The owner's identity labels: final, and replayed on every rebuild. */
async function applyLabel(sql: Sql, e: Extract<DojoEvent, { type: 'person.same' | 'person.different' }>) {
  await insertNew(sql, 'person_labels', [e.type.slice(7), e.a, e.b, e.at]);
}

/** The owner names a person; their own names are reapplied after. */
async function applyName(sql: Sql, e: Extract<DojoEvent, { type: 'person.name' }>) {
  await sql.query(
    `insert into person_names values ($1, $2, $3, $4) on conflict (node) do update set name = $2, aka = $3, at = $4
        where person_names.at <= $4`,
    [e.node, e.name, e.aka, e.at],
  );
  await ownNames(sql);
}

/** A topic definition: the newest wins whatever order replay sees; a define after a retire brings it back. It never sends
 * threads back to the model (no spend on a rare event); the user moves a thread themselves. */
async function applyDefine(sql: Sql, e: Extract<DojoEvent, { type: 'topic.define' }>) {
  await sql.query(
    `insert into topics (slug, name, parent, aliases, paths, defined_at, description, icon, ord, chats)
     values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, '-infinity'), $7, $8, $9, $10)
     on conflict (slug) do update set name = $2, parent = $3, aliases = $4, paths = $5, defined_at = coalesce($6::timestamptz, '-infinity'),
       description = $7, icon = $8, ord = $9, chats = $10,
       retired_at = case when topics.retired_at <= coalesce($6::timestamptz, '-infinity') then null else topics.retired_at end
     where topics.defined_at <= coalesce($6::timestamptz, '-infinity')`,
    [
      e.slug,
      e.name,
      e.parent ?? null,
      e.aliases ?? [],
      e.paths ?? [],
      e.at ?? null,
      e.description ?? null,
      e.icon ?? null,
      e.order ?? null,
      e.chats ?? true,
    ],
  );
}

/** A model's topic pick for one session: filed only when confident. */
async function applyInferred(sql: Sql, e: Extract<DojoEvent, { type: 'topic.infer' }>) {
  if (!(await landing(sql, { ...e, topic: 'x', how: 'rule' }))) return; // sent back to be re-filed after this decision
  if (e.topic && e.confident && !(await landing(sql, { ...e, how: 'rule' }))) return; // its topic was dissolved
  await insertNew(sql, 'inferred', [e.session, e.model, e.topic, e.confident, e.at], '(session_id)');
  if (e.topic && e.confident)
    await applyEvents(sql, [{ type: 'session.file', session: e.session, topic: e.topic, how: 'rule', at: e.at }]);
}

/** File unfiled sessions whose working folder matches a topic's path patterns. Free and repeatable. */
export async function applyPathRules(sql: Sql, only: string[] | null = null) {
  await sql.query(
    `insert into filing (session_id, topic, how)
     select distinct on (s.id) s.id, t.slug, 'rule' from sessions s
     join topics t on s.cwd like any (t.paths) and t.retired_at is null
     where s.cwd is not null and not exists (select 1 from filing f where f.session_id = s.id)
       and ($1::text[] is null or s.id = any($1))
     order by s.id, length(t.slug) desc
     on conflict (session_id) do nothing`,
    [only],
  );
}

/** File unfiled sessions whose first user message starts with a topic name ("kiln studio: ..."). Free. */
export async function applyPromptRules(sql: Sql, only: string[] | null = null): Promise<number> {
  const index = await topicIndex(sql);
  if (!index.size) return 0;
  const { rows } = await sql.query<{ id: string; first: string }>(
    `select s.id, (select left(t.text, 200) from turns t where t.session_id = s.id and t.role = 'user'
       order by t.at nulls last limit 1) first
     from sessions s where not exists (select 1 from filing f where f.session_id = s.id)
       and ($1::text[] is null or s.id = any($1))`,
    [only],
  ); // incremental runs look only at the sessions just indexed
  const hits = rows.map((r) => ({ id: r.id, r: route(r.first ?? '', index) })).filter((x) => x.r.kind !== 'none');
  for (let i = 0; i < hits.length; i += 2000) {
    const b = hits.slice(i, i + 2000);
    await sql.query(
      `insert into filing (session_id, topic, how) select * from unnest($1::text[], $2::text[], $3::text[]) on conflict do nothing`,
      [b.map((x) => x.id), b.map((x) => (x.r as { topic: { slug: string } }).topic.slug), b.map(() => 'rule')],
    );
  }
  return hits.length;
}

/**
 * Spool first (on disk at once), then apply so the answer is current. The move into the archive is
 * waited for briefly; a long job holding the archive lock never makes a save time out: the spool keeps it.
 */
export async function commit(sql: Sql, archive: string, ...events: DojoEvent[]) {
  const archived = recordEventsSoon(dirname(archive), archive, events);
  await applyEvents(sql, events);
  await Promise.race([archived, new Promise((r) => setTimeout(r, 3000).unref())]);
}

// The owner reshapes the topic tree: a topic is retired (merged into another, or dissolved so its
// conversations are filed again against the new tree), and chosen conversations can be sent back to be
// re-filed. Both are dated and order-free: a filing replayed after a retire or refile it predates
// still lands where the owner's later decision says.
async function applyRetire(sql: Sql, e: Extract<DojoEvent, { type: 'topic.retire' }>) {
  await sql.query(
    `insert into topics (slug, name, retired_at, retired_into) values ($1, $1, $2, $3)
    on conflict (slug) do update set retired_at = $2, retired_into = $3
    where topics.defined_at <= $2 and coalesce(topics.retired_at, '-infinity') <= $2`,
    [e.slug, e.at, e.into ?? null],
  );
  await sql.query('update topics set parent = $2 where parent = $1 and defined_at <= $3', [
    e.slug,
    e.into ?? null,
    e.at,
  ]);
  if (e.into) await sql.query('update filing set topic = $2 where topic = $1', [e.slug, e.into]);
  else {
    await sql.query('delete from filing where topic = $1', [e.slug]);
    await sql.query('delete from inferred where topic = $1', [e.slug]); // decided again against the new tree
  }
}

async function applyRefile(sql: Sql, e: Extract<DojoEvent, { type: 'topic.refile' }>) {
  await sql.query(
    `insert into refiled select unnest($1::text[]), $2 on conflict (session_id) do update set at = greatest(refiled.at, $2)`,
    [e.sessions, e.at],
  );
  await sql.query(
    `delete from filing where session_id = any($1) and how <> 'explicit' and coalesce(at, '-infinity') <= $2`,
    [e.sessions, e.at],
  );
  await sql.query('delete from inferred where session_id = any($1) and at <= $2', [e.sessions, e.at]);
}

/**
 * Where a filing decision lands now: its topic, or what that topic was merged into; null when the
 * topic was dissolved, or when the owner sent the conversation back to be re-filed after it.
 */
async function landing(
  sql: Sql,
  { session, topic, how, at }: { session: string; topic: string | null; how: string; at?: string | null },
): Promise<string | null> {
  const refiled =
    how !== 'explicit' &&
    (
      await sql.query("select 1 from refiled where session_id = $1 and at >= coalesce($2::timestamptz, '-infinity')", [
        session,
        at ?? null,
      ])
    ).rows.length;
  if (refiled || !topic) return null;
  const t = (
    await sql.query<{ retired_at: string | null; retired_into: string | null }>(
      'select retired_at, retired_into from topics where slug = $1',
      [topic],
    )
  ).rows[0];
  return t?.retired_at ? t.retired_into : topic;
}
