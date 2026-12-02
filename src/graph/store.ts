import type { Sql } from '../index/db.ts';
import type { Card, Ident } from '../index/types.ts';

export const GRAPH_SCHEMA = `
create table if not exists session_ids (
  session_id text not null, kind text not null, value text not null, role text not null, name text,
  primary key (session_id, kind, value, role));
create index if not exists session_ids_value on session_ids (kind, value);
create index if not exists session_ids_domain on session_ids (split_part(value, '@', 2)) where kind = 'email';
create table if not exists contact_cards (key text primary key, name text, emails text[] not null, phones text[] not null);
alter table contact_cards add column if not exists org text;
create table if not exists people (id text primary key, name text, sessions int not null default 0, last_at timestamptz);
create index if not exists people_name on people (lower(name));
create table if not exists person_ids (person_id text not null, kind text not null, value text not null, primary key (kind, value));
create index if not exists person_ids_person on person_ids (person_id);
alter table people add column if not exists me boolean not null default false;
alter table people add column if not exists aka text[] not null default '{}'; -- the other names a merged person went by ("kit" for "kit lane")
create table if not exists er_review (person_a text not null, person_b text not null, p float8 not null, primary key (person_a, person_b));
create table if not exists person_names (node text primary key, name text not null, aka text[] not null, at timestamptz not null);
create table if not exists person_labels (kind text not null, a text not null, b text not null, at timestamptz not null, primary key (kind, a, b));
create table if not exists person_redirects (old text primary key, new text not null);`;

export async function writeIds(sql: Sql, ids: Ident[]) {
  if (!ids.length) return;
  await sql.query(
    `insert into session_ids select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
     on conflict (session_id, kind, value, role) do update set name = coalesce(excluded.name, session_ids.name)`,
    [
      ids.map((i) => i.session),
      ids.map((i) => i.kind),
      ids.map((i) => i.value),
      ids.map((i) => i.role),
      ids.map((i) => i.name ?? null),
    ],
  );
}

export async function writeCards(sql: Sql, cards: Card[]) {
  for (const c of cards) {
    await sql.query(
      `insert into contact_cards (key, name, emails, phones, org) values ($1, $2, $3, $4, $5)
       on conflict (key) do update set name = coalesce($2, contact_cards.name), org = coalesce($5, contact_cards.org),
         emails = array(select distinct unnest(contact_cards.emails || $3::text[])),
         phones = array(select distinct unnest(contact_cards.phones || $4::text[]))`,
      [c.key, c.name, c.emails, c.phones, c.org ?? null],
    );
  }
}
