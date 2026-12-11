// One graph over everything. Nodes are anything with an identity (the owner, people, companies,
// places, topics, and any type the owner defines); edges are typed, dated links between nodes
// and from nodes to the records that are their evidence (conversations, emails, notes). Most of the
// graph is a view over tables that already exist; what the owner, a model, or an imported system asserts
// lives in node_facts and edge_facts, replayed from archive events so a rebuild keeps it.
import { CHAT_SQL } from '../index/providers.ts';
import type { Sql } from '../index/db.ts';

export const GRAPH_TABLES_SCHEMA = `
create table if not exists node_facts (id text primary key, type text not null, name text not null, note text, at timestamptz not null);
create table if not exists card_lanes (id text primary key, lane text not null, at timestamptz not null); -- the build board: a card node's lane
create table if not exists edge_facts (src text not null, rel text not null, dst text not null, note text, by text not null,
  at timestamptz not null, removed_at timestamptz, primary key (src, rel, dst));
create index if not exists edge_facts_dst on edge_facts (dst);
alter table edge_facts add column if not exists origin text;
alter table edge_facts add column if not exists valid_until timestamptz;
create table if not exists node_types (type text primary key, words int not null, ask text not null, at timestamptz not null);
create table if not exists statement_facts (id text primary key, node text not null, facet text not null, text text not null, by text not null, at timestamptz not null);
create index if not exists statement_facts_node on statement_facts (node, facet);
create table if not exists legacy_ids (old text not null, kind text not null, value text not null, primary key (old, kind, value));
create index if not exists legacy_ids_value on legacy_ids (kind, value);
create table if not exists memory_versions (subject text not null, at timestamptz not null, text text not null, sources text[] not null,
  primary key (subject, at));
-- Node ids as stored, indexed columns, so a lookup by node uses an index instead of scanning.
alter table person_ids add column if not exists node text generated always as ('person:' || person_id) stored;
create index if not exists person_ids_node on person_ids (node);
alter table filing add column if not exists node text generated always as ('topic:' || topic) stored;
create index if not exists filing_node on filing (node);
create index if not exists session_ids_place on session_ids (('pl:' || md5(value))) where kind = 'place';
create table if not exists mentions (node text not null, session_id text not null, primary key (node, session_id));
create index if not exists mentions_session on mentions (session_id);`;

/** Old ids resolve to today's nodes: old-system people by a shared email or phone, companies by domain, merged people by redirect. */
const RESOLVE = `create or replace view legacy_map as
  select distinct on (old) old, node from (
    select l.old, 'person:' || pi.person_id node from legacy_ids l join person_ids pi on pi.kind = l.kind and pi.value = l.value where l.kind in ('email', 'phone')
    union all select l.old, 'company:' || c.company_id from legacy_ids l join company_domains c on c.domain = l.value where l.kind = 'domain'
    union all select 'person:' || old, 'person:' || new from person_redirects) m
  order by old, node`;

export const GRAPH_VIEWS = `${RESOLVE};
create or replace view nodes as
  select 'me'::text id, 'person'::text type, coalesce((select name from people where me and name is not null limit 1), 'Me')::text name -- the owner is a person; only their extra documents differ
  union all select 'person:' || id, 'person', coalesce(name, id) from people where not me
  union all select 'company:' || id, 'company', name from companies
  union all select 'place:' || id, 'place', name from places
  union all select 'topic:' || slug, 'topic', name from topics where retired_at is null
  union all select f.id, f.type, coalesce(n.name, f.name) from node_facts f left join person_names n on n.node = f.id -- the owner's rename
  union all select * from (select distinct on (session_id) 'thread:' || session_id, 'thread', left(goal, 200) from thread_goals order by session_id, at desc) g;
create or replace view edges as
  select pi.node src, 'in'::text rel, si.session_id dst from person_ids pi join session_ids si on si.kind = pi.kind and si.value = pi.value
  union all select 'company:' || c.company_id, 'in', si.session_id from company_domains c join session_ids si on si.kind = 'email' and split_part(si.value, '@', 2) = c.domain
  union all select 'company:' || c.company_id, 'in', si.session_id from company_domains c join session_ids si on si.kind = 'link' and si.value = c.domain
  union all select 'place:' || p.id, 'in', si.session_id from places p join session_ids si on si.kind = 'place' and 'pl:' || md5(si.value) = p.id
  union all select f.node, 'holds', f.session_id from filing f where exists (select 1 from sessions s where s.id = f.session_id) -- a filing can name a session whose record is archive-only
  union all select node, 'mentions', session_id from mentions
  union all select 'topic:' || slug, 'part_of', 'topic:' || parent from topics where parent is not null and retired_at is null
  union all select distinct pi.node, 'works_at', 'company:' || c.company_id from person_ids pi join company_domains c on c.domain = split_part(pi.value, '@', 2) where pi.kind = 'email'
  union all select 'person:' || a, 'knows', 'person:' || b from co_edges union all select 'person:' || b, 'knows', 'person:' || a from co_edges
  union all select 'me', 'wrote', si.session_id from session_ids si join person_ids pi on pi.kind = si.kind and pi.value = si.value
    join people p on p.id = pi.person_id and p.me where si.role = 'from'
  union all select distinct 'person:' || pa.person_id, case l.kind when 'same' then 'same_as' else 'not_same_as' end, 'person:' || pb.person_id
    from person_labels l join person_ids pa on pa.value = l.a join person_ids pb on pb.value = l.b where pa.person_id <> pb.person_id
  union all select 'me', 'in', id from sessions where provider in (${CHAT_SQL})
  union all select 'me', 'spoke_in', id from sessions where provider = 'voice'
  union all select coalesce(a.node, f.src), f.rel, coalesce(b.node, f.dst) from edge_facts f
    left join legacy_map a on a.old = f.src left join legacy_map b on b.old = f.dst where f.removed_at is null;
create or replace view statements as
  select 'me'::text node, 'profile'::text facet, text, at from prefs where removed_at is null
  union all select 'me', 'voice', text, at from prefs where removed_at is null and text ~* '\\m(voice|draft|email|write|writing|tone|wording|style)'
  union all select 'me', 'speech', text, at from prefs where removed_at is null and text ~* '\\m(speech|spoken|voice mode|out loud|talk)'
  union all select case when topic = 'me' or topic ~ '[:#]' then split_part(topic, '#', 1) else 'topic:' || topic end,
    case when topic ~ '#' then split_part(topic, '#', 2) else 'about' end, text || coalesce(' [replaced ' || r.by_at::date || ']', ''), at
    from facts left join fact_replaced r using (id) -- a topic slug, or a node's document id from an accepted review; a replaced decision says so
  union all select id, 'about', note, at from node_facts where note is not null
  union all select node, facet, text, at from statement_facts
  union all select id, 'about', 'on the board: ' || lane, at from card_lanes
  union all select 'thread:' || session_id, 'goal', case when refines then 'refined: ' else 'goal: ' end || goal || ' (' || by || ')', at from thread_goals
  union all select coalesce(a.node, f.src), 'about', f.rel || ' ' || coalesce(n.name, b.node, f.dst)
      || coalesce(' until ' || to_char(f.valid_until, 'YYYY-MM'), '') || coalesce(' — ' || f.note, ''), f.at
    from edge_facts f left join legacy_map a on a.old = f.src left join legacy_map b on b.old = f.dst
    left join nodes n on n.id = coalesce(b.node, f.dst) where f.by = 'owner' and f.removed_at is null;
create or replace view timeline as
  select e.src node, s.last_at at, e.rel, s.provider, coalesce(s.title, s.id) what, s.id ref from edges e join sessions s on s.id = e.dst
  union all select node, at, 'said', 'owner', text, null from statements;`;

// Records name more than they are addressed to: a meeting discusses a company no one from it attended, a saved decision
// names the person it is about. A name links a record to a node when it can mean only that node: an owner-defined node, a
// company whose name is its own (links.ts), or a person by a full name nobody else in the graph shares, the first name
// possibly shortened to its first three letters (Oli for Oliver). A company name that could mean other things (a common word, a place) links only
// where someone on the record has already been on a record with that company: context, not spelling, settles it.
// One-word person names never link by name. Bulk mail names too much to learn from.
const LEGAL = `'\\s*\\(.*\\)|(,?\\s+(inc|corp|corporation|technologies|group|holdings|ltd|llc|co)\\.?)+$'`;
const NAMED = `select n.id, phraseto_tsquery('english', regexp_replace(n.name, ${LEGAL}, '', 'gi')) q, true vouched
    from nodes n join node_facts f on f.id = n.id and f.type <> 'card' where length(n.name) >= 4
  union all select 'company:' || c.id, phraseto_tsquery('english', regexp_replace(c.name, ${LEGAL}, '', 'gi')), bool_or(coalesce(l.distinct_name, false))
    from companies c left join company_domains d on d.company_id = c.id left join link_checks l on l.key = d.domain where length(c.name) >= 4 group by c.id, c.name
  union all select min(id), to_tsquery('english', k), true from (select 'person:' || p.id id, cardinality(w) words,
      f || ' <-> ' || array_to_string(w[2:], ' <-> ') k from people p, unnest(p.name || p.aka) x, regexp_split_to_array(lower(x), ' ') w,
      unnest(array[w[1], left(w[1], 3) || ':*']) f where not p.me and p.sessions >= 2 and lower(x) ~ '^[a-z]{2,}( [a-z]{2,}){1,3}$' and (length(w[1]) > 3 or f = w[1])) n
    group by k, words having count(distinct id) = 1 and numnode(to_tsquery('english', k)) = 2 * words - 1`; // a stop word ("Will") would leave a bare surname

/** Link records to the nodes they name (above): rebuilt whole, the newest `cap` records per node. */
export async function refreshMentions(sql: Sql, cap = 500) {
  await sql.exec(`truncate mentions;
    with found as (select n.id, n.vouched, m.session_id from (${NAMED}) n cross join lateral (select t.session_id from turns t
        join sessions s on s.id = t.session_id where s.provider <> 'newsletter' and t.tsv @@ n.q group by 1 order by max(s.last_at) desc nulls last limit ${cap}) m),
      who as (select id node, session_id from found where vouched and id like 'person:%'
        union select src, dst from edges where rel = 'in' and src like 'person:%' and src not in (select 'person:' || id from people where me))
    insert into mentions select id, session_id from found f where vouched or exists (select 1 from who a join who b on b.node = a.node
      join edges c on c.dst = b.session_id and c.src = f.id and c.rel = 'in' where a.session_id = f.session_id) on conflict do nothing`);
  return (await sql.query<{ n: number }>('select count(*)::int n from mentions')).rows[0].n;
}
