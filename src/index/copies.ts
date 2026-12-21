// One real thing, one record. The same email, meeting or conversation often reaches the archive more
// than once: several accounts and devices, another system's copy of a chat, an export of it. Where a
// record's id already names the real thing (an email's Gmail id), copies land on the same row. Where
// it cannot (an Apple attendee row knows only its own event; an imported message only its conversation),
// the reader records "this session is a copy of that one" and this pass folds the copy in: its new
// messages and links move over, its repeats go, and a merged document keeps its fullest text. A
// session marked DROP (canonical '': a run that was not the owner's) goes entirely.
import type { Sql } from './db.ts';
import { owner } from '../config.ts';
import { DRAFT } from './normalize/email.ts';

export const COPIES_SCHEMA = `
create table if not exists session_alias (alias text primary key, canonical text not null);
create index if not exists session_alias_canonical on session_alias (canonical);`;

/** The tables that link to a session, each with its columns besides the session. */
const LINK_COLS: Record<string, string> = {
  session_ids: 'kind, value, role, name',
  filing: 'topic, how, at',
  mentions: 'node',
  inferred: 'model, topic, confident, at',
  thread_seen: 'node, at',
};
const LINKED = [...Object.keys(LINK_COLS), 'memory_covered'];

/** Where a turn came from, in SQL: its id up to the second colon (batch.ts's origin). */
export const ORIGIN_SQL = (col: string) => `split_part(${col}, ':', 1) || ':' || split_part(${col}, ':', 2)`;

/**
 * Links that arrive after their copy was folded (an Apple attendee row, an old filing) name a copy that no
 * longer has a session: they move to the canonical session too, so the live index matches a rebuild.
 */
async function moveLateLinks(t: Sql): Promise<number> {
  let n = 0;
  for (const table of ['session_ids', 'filing', 'mentions']) {
    const cols = LINK_COLS[table];
    const moved = await t.query<{
      n: number;
    }>(`with m as (select x.*, a.canonical from ${table} x join session_alias a on a.alias = x.session_id
        where a.canonical <> '' and a.canonical <> a.alias and not exists (select 1 from sessions s where s.id = x.session_id)),
      ins as (insert into ${table} (session_id, ${cols}) select canonical, ${cols} from m on conflict do nothing)
      select count(*)::int n from m`);
    await t.query(`delete from ${table} x using session_alias a where a.alias = x.session_id and a.canonical <> '' and a.canonical <> a.alias
      and not exists (select 1 from sessions s where s.id = x.session_id)`);
    n += moved.rows[0].n;
  }
  return n;
}

/**
 * One email received in several of the owner's accounts has a Gmail id per account. Copies are one email when
 * they share a Message-ID, or (an imported copy may keep no Message-ID) the same sender, subject and second unless
 * their Message-IDs say they differ: measured on emails that carry one, that guard removes every wrong match. They fold into one survivor, which keeps every account's recipients: the session already holding
 * copies (so an id once cited keeps resolving), else a plain Gmail id, else the first.
 */
const SURVIVOR = `exists (select 1 from session_alias a where a.canonical = e.id) desc, e.id ~ '^email:[^:]+:', e.id`;
async function sameEmails(t: Sql) {
  await t.query(`create temp table em on commit drop as select s.id,
      (select min(value) from session_ids i where i.session_id = s.id and i.kind = 'message-id') mid,
      (select min(value) from session_ids i where i.session_id = s.id and i.kind = 'email' and i.role = 'sender') snd,
      lower(coalesce(s.title, '')) ti, date_trunc('second', s.started_at) at
    from sessions s where s.id like 'email:%'`);
  await t.query(`insert into session_alias select id, keep from (
      select e.id, first_value(e.id) over (partition by e.mid order by ${SURVIVOR}) keep from em e where e.mid is not null) g
    where id <> keep on conflict (alias) do nothing`);
  await t.query(`insert into session_alias select id, keep from (
      select e.id, first_value(e.id) over (partition by e.snd, e.ti, e.at order by ${SURVIVOR}) keep from em e
      join (select snd, ti, at from em where snd is not null and at is not null group by 1, 2, 3
        having count(*) > 1 and count(distinct mid) <= 1) g using (snd, ti, at)) x
    where id <> keep on conflict (alias) do nothing`);
  await passOnEmailCopies(t);
}

/** A copy that was itself a survivor passes its own copies on, so every alias names a live session. */
const passOnEmailCopies = (t: Sql) =>
  t.query(`update session_alias a set canonical = b.canonical from session_alias b
    where a.canonical = b.alias and b.canonical <> '' and a.canonical like 'email:%'`);

/**
 * One conversation, one record: every message of a Gmail thread folds into the session that already holds the
 * thread (else its first message), so a reader sees each reply and draft in order and an id once cited still opens it.
 * Bulk mail stays apart: a newsletter's thread must never take in a person's reply.
 */
async function sameThreads(t: Sql) {
  await t.query(`create temp table et on commit drop as select distinct i.value tkey, s.id, s.started_at
    from session_ids i left join session_alias a on a.alias = i.session_id and a.canonical <> ''
    join sessions s on s.id = coalesce(a.canonical, i.session_id) where i.kind = 'thread' and s.provider = 'email'`);
  await t.query(`insert into session_alias select id, keep from (select e.id, first_value(e.id) over (partition by e.tkey
      order by exists (select 1 from session_alias a where a.canonical = e.id) desc, e.started_at nulls last, e.id) keep from et e) x
    where id <> keep on conflict (alias) do nothing`);
  await passOnEmailCopies(t);
}

/**
 * One meeting often reaches dojo with a different UID per calendar (each account's copy, Apple's, the old
 * system's), as calendar sync services also find. Events with the same title and start are one meeting when
 * each calendar holds at most one of them; when one calendar holds two (two people's "Out of office" on a
 * shared calendar), all stay apart.
 */
async function sameEvents(t: Sql) {
  await t.query(`create temp table ek on commit drop as select i.value tkey, coalesce(nullif(a.canonical, ''), i.session_id) ev, i.role src
    from session_ids i left join session_alias a on a.alias = i.session_id where i.kind = 'event-key'`);
  await t.query(`create temp table em2 on commit drop as select tkey, ev, min(ev) over (partition by tkey) keep from (select distinct tkey, ev from ek) d
    where tkey not in (select tkey from ek group by tkey, src having count(distinct ev) > 1)`);
  await t.query(`update session_alias a set canonical = m.keep from em2 m where a.canonical = m.ev and m.ev <> m.keep`);
  await t.query(
    `insert into session_alias select m.ev, m.keep from em2 m join sessions s on s.id = m.ev where m.ev <> m.keep on conflict (alias) do nothing`,
  );
}

/**
 * Chats that are not the owner's (a harness's test runs, runs one agent started for another): the owner's settings list
 * patterns for the first thing said in such a chat (owner().drop_chats, case-insensitive). Marked DROP, they go and
 * stay gone; with no patterns, nothing is.
 */
const CHATS = `'claude', 'claude-code', 'codex', 'cursor', 'gpt', 'grok', 'gemini', 'chatgpt', 'o3'`;
async function markNotOwner(t: Sql) {
  const drop = owner().drop_chats ?? [];
  if (!drop.length) return;
  // The first message by when it was said, then by its line (":9" before ":10"); only its text is fetched.
  await t.query(
    `insert into session_alias select f.session_id, '' from (
      select distinct on (u.session_id) u.session_id, u.id from turns u join sessions s on s.id = u.session_id
      where s.provider in (${CHATS}) and u.role = 'user' and length(u.text) > 3
        and not exists (select 1 from session_alias a where a.alias = s.id)
      order by u.session_id, u.at nulls last, length(u.id), u.id) f join turns x on x.id = f.id
    where x.text ~* $1 on conflict (alias) do nothing`,
    [drop.map((p) => `(${p})`).join('|')],
  );
}

/** Sessions marked DROP go, with everything that points at them. */
async function dropMarked(t: Sql): Promise<number> {
  // A copy of a dropped session is dropped too, so the fold cannot bring it back.
  await t.query(
    `update session_alias a set canonical = '' from session_alias b where a.canonical = b.alias and b.canonical = ''`,
  );
  await t.query('drop table if exists gone');
  await t.query(
    `create temp table gone on commit drop as select a.alias id from session_alias a join sessions s on s.id = a.alias where a.canonical = ''`,
  );
  for (const table of ['turns', 'thread_goals', ...LINKED])
    await t.query(`delete from ${table} x using gone g where x.session_id = g.id`);
  return (
    await t.query<{ n: number }>(
      'with d as (delete from sessions s using gone g where s.id = g.id returning 1) select count(*)::int n from d',
    )
  ).rows[0].n;
}

/** Links, filing and what summaries read move to the canonical session; where it already has the same one, the copy's goes. */
async function moveLinks(t: Sql) {
  for (const [table, cols] of Object.entries(LINK_COLS)) {
    await t.query(
      `insert into ${table} (session_id, ${cols}) select f.canonical, ${cols} from ${table} x join fold f on f.alias = x.session_id on conflict do nothing`,
    );
  }
  await t.query(`insert into memory_covered select x.subject, f.canonical, max(x.upto) from memory_covered x join fold f on f.alias = x.session_id
    group by 1, 2 on conflict (subject, session_id) do update set upto = greatest(memory_covered.upto, excluded.upto)`); // what a summary already read stays read
}

/** A meeting Granola holds keeps Granola's text, which names its speakers, whether its old copies folded in before or after. */
async function granolaText(t: Sql): Promise<number> {
  return (
    await t.query<{
      n: number;
    }>(`with d as (delete from turns d using sessions s where s.id like 'granola:%' and d.session_id = s.id
      and d.role = 'doc' and d.id not like 'granola:%' and exists (select 1 from turns x where x.session_id = s.id and x.id like 'granola:%')
    returning 1) select count(*)::int n from d`)
  ).rows[0].n;
}

/**
 * A Claude app chat reaches dojo twice: through the turn tool as it happens (claude-app:<id>, which holds its topic and
 * goal) and from claude.ai a few minutes later (claude-web:<uuid>, with every reply including the last). They are one
 * chat when they share a message said within the same hour; claude.ai's copy folds into the turn tool's.
 */
async function sameClaudeChats(t: Sql) {
  await t.query(`insert into session_alias select distinct on (w.session_id) w.session_id, p.session_id
    from sessions s join turns w on w.session_id = s.id
    join turns p on p.text_hash = w.text_hash and p.role = 'user' and p.session_id like 'claude-app:%'
    where s.provider = 'claude' and s.id like 'claude-web:%' and w.role = 'user' and length(w.text) > 15 and abs(extract(epoch from p.at - w.at)) < 3600
      and not exists (select 1 from session_alias a where a.alias = s.id)
    group by w.session_id, p.session_id order by w.session_id, count(*) desc on conflict (alias) do nothing`);
}

/** Once claude.ai's copy of a chat is in, it is the record: the turn tool's lines up to it go (its replies were retyped). */
const claudeWebIsRecord = (t: Sql) =>
  t.query(`delete from turns d using sessions s
  where s.provider = 'claude' and s.id like 'claude-app:%' and d.session_id = s.id and d.id like 'claude-app:%' and exists (select 1 from turns x
    where (x.session_id = s.id or x.session_id in (select alias from session_alias where canonical = s.id))
      and x.id like 'claude-web:%' and x.at >= d.at - interval '2 minutes')`);

/** Name every copy: chats not the owner's, emails, events, Claude chats. Returns sessions dropped. */
async function nameCopies(t: Sql): Promise<number> {
  await markNotOwner(t);
  const dropped = await dropMarked(t);
  await sameEmails(t);
  await sameThreads(t);
  await sameEvents(t);
  await sameClaudeChats(t);
  await claudeWebIsRecord(t);
  await dropMarked(t); // copies named above whose session was dropped
  return dropped;
}

/** Each copy in the fold table merges into its canonical session: its facts, new messages and links move, the rest goes. */
async function mergeFolded(t: Sql) {
  // The canonical session takes the copy's facts where it has none; it exists from here on.
  await t.query(`insert into sessions (id, provider, title, model, cwd, started_at, last_at)
      select f.canonical, min(s.provider), min(s.title), min(s.model), min(s.cwd), min(s.started_at), max(s.last_at)
      from fold f join sessions s on s.id = f.alias group by f.canonical
      on conflict (id) do update set title = coalesce(sessions.title, excluded.title), model = coalesce(sessions.model, excluded.model),
        cwd = coalesce(sessions.cwd, excluded.cwd), started_at = least(sessions.started_at, excluded.started_at), last_at = greatest(sessions.last_at, excluded.last_at)`);
  // Messages: a repeat of one already there goes; the rest move.
  await t.query(`delete from turns d using fold f where d.session_id = f.alias
      and exists (select 1 from turns x where x.session_id = f.canonical and x.text_hash = d.text_hash)`);
  await t.query(`delete from turns d using fold f where d.session_id = f.alias and exists (select 1 from turns x
      where x.session_id = f.alias and x.text_hash = d.text_hash and x.id < d.id
        and ${ORIGIN_SQL('x.id')} <> ${ORIGIN_SQL('d.id')})`); // a repeat from the same source is a real repeat
  await t.query('update turns u set session_id = f.canonical from fold f where u.session_id = f.alias');
  await moveLinks(t);
  for (const table of LINKED) await t.query(`delete from ${table} x using fold f where x.session_id = f.alias`);
  await t.query('delete from sessions s using fold f where s.id = f.alias');
  await granolaText(t); // then a merged document (an event seen from several calendars) keeps one text: the fullest
  // In a thread, Gmail's messages are each their own; only an imported copy (another source's id, the same second, as
  // sameEmails matches it) gives way to the fuller document.
  await t.query(`delete from turns d where d.role = 'doc' and d.session_id in (select distinct canonical from fold)
      and exists (select 1 from turns x where x.session_id = d.session_id and x.role = 'doc'
        and (length(x.text), x.id) > (length(d.text), d.id)
        and (d.session_id not like 'email:%' or d.id not like 'email:%' and date_trunc('second', x.at) = date_trunc('second', d.at)))`);
  await staleDrafts(t);
}

/**
 * A draft followed by a later message the owner sent was sent or given up: the thread keeps what was said. A reply from
 * the other side alone leaves it, since the owner may still be writing. This reconciles, never applies once: a draft only goes
 * stale when a later message arrives, which always folds into its thread, and a re-derived draft lands back under its
 * own message id, which its alias folds again, so this runs after every fold that could hold one. The owner's addresses
 * are the owner's person row, which a rebuild keeps (derive.ts).
 */
const staleDrafts = (t: Sql) =>
  t.query(`delete from turns d where d.session_id like 'email:%' and d.text like '${DRAFT}%'
    and exists (select 1 from turns x where x.session_id = d.session_id and x.at > d.at and x.text not like '${DRAFT}%'
      and exists (select 1 from person_ids pi join people p on p.id = pi.person_id
        where p.me and pi.kind = 'email' and pi.value = trim(both '<> ' from regexp_replace(lower(split_part(x.text, E'\\n', 1)), '^from: (.*<)?', ''))))`); // "From: Name <addr>" or "From: addr"

/** Fold every copy that still holds rows into its canonical session. Returns sessions folded. */
export async function foldCopies(sql: Sql): Promise<number> {
  return sql.tx(async (t) => {
    const dropped = await nameCopies(t);
    await t.query(`create temp table fold on commit drop as
      select a.alias, a.canonical from session_alias a join sessions s on s.id = a.alias where a.alias <> a.canonical and a.canonical <> ''`);
    const n = (await t.query<{ n: number }>('select count(*)::int n from fold')).rows[0].n;
    const late = await moveLateLinks(t);
    if (!n) return dropped + late + (await granolaText(t));
    await t.query('create index on fold (alias)');
    await mergeFolded(t);
    return n + dropped + late;
  });
}
