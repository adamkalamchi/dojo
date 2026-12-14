// What every text-message source (iMessage, WhatsApp) shares: how a handle keys a person, and the pass that reads
// handles as names once people are known.
import { normEmail, normPhone } from '../../graph/identifiers.ts';
import type { Sql } from '../db.ts';
import { TEXTS_SQL } from '../providers.ts';
import type { Derived } from '../types.ts';

/** A handle (phone or email) as the people graph keys it. */
export function ident(h: unknown): { kind: 'email' | 'phone'; value: string } | null {
  const v = String(h ?? ''),
    email = v.includes('@') ? normEmail(v) : null,
    phone = email ? null : normPhone(v);
  return email ? { kind: 'email', value: email } : phone ? { kind: 'phone', value: phone } : null;
}

type Handle = NonNullable<ReturnType<typeof ident>>;

/** One message as a line of its conversation, "Who: text". */
type Line = { id: string; session: string; text: string; at: string | null };
export function said(provider: string, t: Line): Derived {
  return { turns: [{ ...t, provider, role: 'doc' }], sessions: [{ id: t.session, provider, at: t.at }] };
}

/** A conversation: its name (or its members' handles until the name pass), and every member as a link to a person. */
export function conversation(provider: string, session: string, name: string | undefined, members: Handle[]): Derived {
  return {
    turns: [],
    sessions: [{ id: session, provider, title: name?.trim() || members.map((x) => x.value).join(', ') || null }],
    ids: members.map((x) => ({ session, ...x, role: 'handle' })),
  };
}

/**
 * Handles read as names: a group message's sender and an unnamed conversation's members, wherever a person with a
 * name holds the handle. Run after derive (touched threads) and after people rebuild (all). The text hash stays that
 * of the text as read, so a re-read replaces the text and this pass names it again.
 */
export async function textNames(sql: Sql, sessions: string[] | null) {
  const names = `n as (select distinct on (pi.value) pi.value, p.name from person_ids pi join people p on p.id = pi.person_id
    where p.name is not null order by pi.value, p.sessions desc)`;
  await sql.query(
    `with ${names} update turns t set text = n.name || substr(t.text, length(n.value) + 1) from n
    where t.provider in (${TEXTS_SQL}) and ($1::text[] is null or t.session_id = any($1)) and split_part(t.text, ': ', 1) = n.value`,
    [sessions],
  );
  await sql.query(`with ${names}, x as (select s.id, string_agg(coalesce(n.name, u.h), ', ' order by u.o) title
      from sessions s cross join unnest(string_to_array(s.title, ', ')) with ordinality u(h, o) left join n on n.value = u.h
      where s.provider in (${TEXTS_SQL}) group by s.id)
    update sessions s set title = x.title from x where x.id = s.id and x.title <> s.title`);
}
