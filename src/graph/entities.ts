import type { Sql } from '../index/db.ts';
import { FREEMAIL } from './identifiers.ts';

export const ENTITY_SCHEMA = `
create table if not exists companies (id text primary key, name text not null, domain text not null, people int not null, sessions int not null, last_at timestamptz);
create table if not exists company_domains (domain text primary key, company_id text not null);
create table if not exists places (id text primary key, name text not null, sessions int not null, last_at timestamptz);
create table if not exists co_edges (a text not null, b text not null, n int not null, last_at timestamptz, primary key (a, b));
create index if not exists co_edges_b on co_edges (b);
create table if not exists link_checks (key text primary key, domain text, company boolean not null, name text, about text, distinct_name boolean not null, at timestamptz not null);`;

const MAX_PARTICIPANTS = 15; // larger threads (lists, all-hands) say little about who knows whom

/** Rebuild companies, places and edges from people and identifiers. Code only, no model calls. */
export async function rebuildEntities(sql: Sql) {
  // Companies: a work email domain shared by 2+ people, named by the organization 2+ cards with that one work domain
  // agree on (one card may name a product; one with a school's address too would name both). One pass per
  // table, joined by domain: a per-domain subquery scans every identifier once per domain. The owner's same_as link
  // from one company to another (an old name, a sister domain) folds the first one's domain into the second.
  const dom = (v: string) =>
    `coalesce((select t from al where f = split_part(${v}, '@', 2)), split_part(${v}, '@', 2))`;
  const al = `al as (select distinct on (f) substr(src, 12) f, substr(dst, 12) t from edge_facts where rel = 'same_as' and by = 'owner'
    and removed_at is null and src like 'company:co:%' and dst like 'company:co:%' order by f, at desc)`;
  await sql.exec(`truncate companies; truncate company_domains;
    with ${al}, d as (select ${dom('pi.value')} domain, count(distinct pi.person_id)::int people from person_ids pi
          join people p on p.id = pi.person_id where pi.kind = 'email' and not p.me
          group by 1 having count(distinct pi.person_id) >= 2),
      w as (select c.org, array_agg(distinct split_part(e, '@', 2)) ds from contact_cards c, unnest(c.emails) e
          where c.org is not null and split_part(e, '@', 2) !~ '${FREEMAIL}' group by c.key, c.org),
      o as (select distinct on (dom) dom, org from (select ds[1] dom, org, count(*) n from w where cardinality(ds) = 1 group by 1, 2
          having count(*) >= 2) x order by dom, n desc),
      a as (select ${dom('si.value')} dom, count(distinct si.session_id)::int n, max(s.last_at) last
          from session_ids si join sessions s on s.id = si.session_id where si.kind = 'email' group by 1)
    insert into companies
    select 'co:' || d.domain, coalesce(o.org, initcap(split_part(d.domain, '.', 1))), d.domain, d.people, coalesce(a.n, 0), a.last
    from d left join o on o.dom = d.domain left join a on a.dom = d.domain
    where d.domain !~ '${FREEMAIL}';
    with ${al} insert into company_domains select domain, id from companies
      union select f, 'co:' || t from al where 'co:' || t in (select id from companies) and f not in (select domain from companies)`);
  await linkCompanies(sql);
  // Places: physical event locations, by normalized text.
  await sql.exec(`truncate places;
    insert into places
    select 'pl:' || md5(si.value), max(coalesce(si.name, si.value)), count(distinct si.session_id)::int, max(s.last_at)
    from session_ids si join sessions s on s.id = si.session_id where si.kind = 'place' group by si.value`);
  // Co-occurrence: people who appeared in the same thread, meeting or invite (small groups only).
  await sql.exec(`truncate co_edges;
    with sp as (select distinct si.session_id, pi.person_id from session_ids si join person_ids pi on pi.kind = si.kind and pi.value = si.value),
    small as (select session_id from sp group by 1 having count(*) between 2 and ${MAX_PARTICIPANTS})
    insert into co_edges
    select x.person_id, y.person_id, count(*)::int, max(s.last_at)
    from small join sp x using (session_id) join sp y using (session_id) join sessions s on s.id = small.session_id
    where x.person_id < y.person_id group by 1, 2`);
}

/** Companies found in links (links.ts): sites, redirects and handles fold by domain, and by a distinct name; a domain their email knows keeps its company. */
async function linkCompanies(sql: Sql) {
  await sql.exec(`with lc as (select key, domain, name, at, case when distinct_name then lower(name) else domain end grp from link_checks where company and domain is not null and key !~ '${FREEMAIL}' and domain !~ '${FREEMAIL}' and exists (select 1 from session_ids si join sessions s on s.id = si.session_id where si.kind = 'link' and si.value = key and s.provider <> 'newsletter')),
      c as (select grp, coalesce(min(domain) filter (where domain in (select domain from company_domains)), min(domain)) domain, max(name) name, max(at) at from lc group by grp),
      ins as (insert into companies select 'co:' || c.domain, c.name, c.domain, 0, 0, c.at from c where c.domain not in (select domain from company_domains) on conflict do nothing),
      nm as (update companies co set name = l.name from lc l where l.domain = co.domain and (l.key = l.domain or l.key like '%/%') and l.name is not null and co.name = initcap(split_part(co.domain, '.', 1))) -- its own site's or handle's name over a guess from the domain; a product site that redirects to it names only the product
    insert into company_domains select x.k, coalesce((select company_id from company_domains d where d.domain = c.domain), 'co:' || c.domain)
      from c join (select grp, key k from lc union select grp, domain from lc) x using (grp) on conflict do nothing;
    update companies c set sessions = c.sessions + x.n, last_at = greatest(c.last_at, x.last) from (select d.company_id, count(distinct si.session_id)::int n, max(s.last_at) last
      from company_domains d join session_ids si on si.kind = 'link' and si.value = d.domain join sessions s on s.id = si.session_id group by 1) x where x.company_id = c.id`);
}
