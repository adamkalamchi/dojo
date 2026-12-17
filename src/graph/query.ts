import { NickNamer } from 'nicknames-curated';
import type { Sql } from '../index/db.ts';
import { TEXTS_SQL } from '../index/providers.ts';
import { normEmail, normPhone } from './identifiers.ts';

const nicknames = new NickNamer();
/** A name with its first name as asked and as each nickname or full name the open nickname table pairs with it, so
    "Ollie Example" finds Oliver Example and the other way round. */
function nameVariants(q: string) {
  const [first = '', ...rest] = q.trim().toLowerCase().split(/\s+/);
  const firsts = new Set([first, ...nicknames.nicknamesOf(first), ...nicknames.canonicalsOf(first)]);
  return [...firsts].map((f) => [f, ...rest].join(' '));
}

export type Person = { id: string; name: string | null; sessions: number; last_at: string | null };

/** Match by exact email/phone, else by name (most active first). */
export async function findPeople(sql: Sql, q: string, limit = 5): Promise<Person[]> {
  if (/^p_[0-9a-f]{16}$/.test(q.trim()))
    return (await sql.query<Person>('select id, name, sessions, last_at from people where id = $1', [q.trim()])).rows;
  const email = q.includes('@') ? normEmail(q) : null;
  const phone = !email && /\d{7,}/.test(q.replace(/\D/g, '')) ? normPhone(q) : null;
  if (email || phone) {
    return (
      await sql.query<Person>(
        `select p.id, p.name, p.sessions, p.last_at from person_ids i join people p on p.id = i.person_id
       where i.kind = $1 and i.value = $2`,
        [email ? 'email' : 'phone', email ?? phone],
      )
    ).rows;
  }
  const names = nameVariants(q);
  return (
    await sql.query<Person>(
      `select id, name, sessions, last_at from people where name ilike any($1) or aka && $2
     order by sessions desc, last_at desc nulls last limit $3`,
      [names.map((v) => `%${v}%`), names, limit],
    )
  ).rows;
}

export type History = {
  session_id: string;
  provider: string;
  title: string | null;
  last_at: string | null;
  role: string;
};

/** A person's identifiers and the sessions they appear in, newest first. */
export async function personHistory(sql: Sql, id: string, limit = 20) {
  const ids = (
    await sql.query<{ kind: string; value: string }>(
      'select kind, value from person_ids where person_id = $1 order by kind, value',
      [id],
    )
  ).rows;
  const sessions = (
    await sql.query<History>(
      `select distinct on (s.last_at, s.id) s.id session_id, s.provider, s.title, s.last_at, si.role
     from person_ids pi join session_ids si on si.kind = pi.kind and si.value = pi.value
     join sessions s on s.id = si.session_id where pi.person_id = $1
     order by s.last_at desc nulls last, s.id limit $2`,
      [id, limit],
    )
  ).rows;
  const counts = (
    await sql.query<{ provider: string; n: number }>(
      `select s.provider, count(distinct s.id)::int n from person_ids pi
     join session_ids si on si.kind = pi.kind and si.value = pi.value join sessions s on s.id = si.session_id
     where pi.person_id = $1 group by 1 order by 2 desc`,
      [id],
    )
  ).rows;
  return { ids, sessions, counts };
}

/** What a search is limited to: one conversation by id, else every thread of the best-matching person, else message threads by name. */
export async function scopeOf(sql: Sql, within: string): Promise<{ label: string; sessions: string[] } | null> {
  if ((await sql.query('select 1 from sessions where id = $1', [within])).rows.length)
    return { label: within, sessions: [within] };
  const [p] = await findPeople(sql, within, 1);
  const ids = (
    await sql.query<{ id: string }>(
      p
        ? 'select distinct si.session_id id from person_ids pi join session_ids si on si.kind = pi.kind and si.value = pi.value where pi.person_id = $1'
        : `select id from sessions where provider in (${TEXTS_SQL}) and title ilike '%' || $1 || '%'`,
      [p?.id ?? within.trim()],
    )
  ).rows.map((r) => r.id);
  return ids.length ? { label: p ? `${p.name ?? p.id} (${p.id})` : `threads named "${within}"`, sessions: ids } : null;
}
