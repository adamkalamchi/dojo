import type { Stored } from '../../archive/types.ts';
import type { Sql } from '../db.ts';
import { normEmail, normPhone } from '../../graph/identifiers.ts';
import { EMPTY, parse, type Derived } from '../types.ts';
import { appleDate } from './apple.ts';

/** Newer messages keep text only in attributedBody (a typedstream): read the first NSString. */
export function attributedText(b64: string): string {
  const b = Buffer.from(b64, 'base64');
  const at = b.indexOf('NSString');
  if (at < 0) return '';
  let i = b.indexOf(0x2b, at); // '+' precedes the length
  if (i < 0) return '';
  i++;
  let len = b[i++];
  if (len === 0x81) {
    len = b.readUInt16LE(i);
    i += 2;
  } else if (len === 0x82) {
    len = b.readUIntLE(i, 3);
    i += 3;
  }
  return b.subarray(i, i + len).toString('utf8');
}

/** A handle (phone or email) as the people graph keys it. */
function ident(h: unknown): { kind: 'email' | 'phone'; value: string } | null {
  const v = String(h ?? ''),
    email = v.includes('@') ? normEmail(v) : null,
    phone = email ? null : normPhone(v);
  return email ? { kind: 'email', value: email } : phone ? { kind: 'phone', value: phone } : null;
}

/** One session per conversation (its chat identifier, the same on every Mac); rows captured before chats were attached keep their old per-handle thread. */
const thread = (chat: unknown, handleId?: unknown) => (chat ? `imessage:${chat}` : `imessage:h${handleId ?? 0}`);

/**
 * chat.db message and chat rows. A message names its sender when it is not the conversation's one other person
 * (a group); the name pass (imessageNames) puts the person's name in place of the handle.
 */
export function fromImessage(r: Stored): Derived {
  if (r.key.startsWith('chat:')) return fromChat(r);
  if (!r.key.startsWith('message:')) return EMPTY;
  const m = parse(r.body) as Record<string, any> | null;
  if (!m) return EMPTY;
  const text = (m.text || (m.attributedBody?.b64 ? attributedText(m.attributedBody.b64) : '')).trim();
  if (!text) return EMPTY;
  const session = thread(m.chat_key, m.handle_id);
  const from = ident(m.sender),
    chat = ident(m.chat_key);
  const who = m.is_from_me ? 'Me' : from && from.value !== chat?.value && m.chat_key ? from.value : 'Them';
  const at = appleDate(m.date);
  return {
    turns: [
      { id: `imessage:${m.guid ?? r.key}`, session, provider: 'imessage', role: 'doc', text: `${who}: ${text}`, at },
    ],
    sessions: [{ id: session, provider: 'imessage', at }],
  };
}

/** A conversation: its name (or its members until the name pass), and every member as a link to a person. */
function fromChat(r: Stored): Derived {
  const c = parse(r.body) as { chat_identifier?: string; display_name?: string; members?: string } | null;
  if (!c?.chat_identifier || c.members === undefined) return EMPTY;
  const session = thread(c.chat_identifier);
  const members = ((parse(c.members) as string[]) ?? []).map(ident).filter((x) => x !== null);
  return {
    turns: [],
    sessions: [
      {
        id: session,
        provider: 'imessage',
        title: c.display_name?.trim() || members.map((x) => x.value).join(', ') || null,
      },
    ],
    ids: members.map((x) => ({ session, ...x, role: 'handle' })),
  };
}

/**
 * Handles read as names: a group message's sender and an unnamed conversation's members, wherever a person with a
 * name holds the handle; old per-handle threads left empty go. Run after derive (touched threads) and after people rebuild (all). The text hash stays that
 * of the text as read, so a re-read replaces the text and this pass names it again.
 */
export async function imessageNames(sql: Sql, sessions: string[] | null) {
  const names = `n as (select distinct on (pi.value) pi.value, p.name from person_ids pi join people p on p.id = pi.person_id
    where p.name is not null order by pi.value, p.sessions desc)`;
  await sql.query(
    `with ${names} update turns t set text = n.name || substr(t.text, length(n.value) + 1) from n
    where t.provider = 'imessage' and ($1::text[] is null or t.session_id = any($1)) and split_part(t.text, ': ', 1) = n.value`,
    [sessions],
  );
  await sql.query(`with ${names}, x as (select s.id, string_agg(coalesce(n.name, u.h), ', ' order by u.o) title
      from sessions s cross join unnest(string_to_array(s.title, ', ')) with ordinality u(h, o) left join n on n.value = u.h
      where s.provider = 'imessage' group by s.id)
    update sessions s set title = x.title from x where x.id = s.id and x.title <> s.title`);
  // An old per-handle thread whose texts all moved to their conversation goes, with its links: a link to it would point at the wrong thread.
  await sql.query(
    `delete from sessions s where s.id like 'imessage:h%' and not exists (select 1 from turns t where t.session_id = s.id)`,
  );
  await sql.query(`delete from session_ids i where i.session_id like 'imessage:h%'`);
}
