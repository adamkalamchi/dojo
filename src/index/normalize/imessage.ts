import type { Stored } from '../../archive/types.ts';
import type { Sql } from '../db.ts';
import { EMPTY, parse, type Derived } from '../types.ts';
import { appleDate } from './apple.ts';
import { ident } from './texts.ts';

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

/** One session per conversation (its chat identifier, the same on every Mac); rows captured before chats were attached keep their old per-handle thread. */
const thread = (chat: unknown, handleId?: unknown) => (chat ? `imessage:${chat}` : `imessage:h${handleId ?? 0}`);

/**
 * chat.db message and chat rows. A message names its sender when it is not the conversation's one other person
 * (a group); the name pass (textNames, texts.ts) puts the person's name in place of the handle.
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

/** Old per-handle threads whose texts all moved to their conversation go, with their links: a link to one would point at the wrong thread. */
export async function dropHandleThreads(sql: Sql) {
  await sql.query(
    `delete from sessions s where s.id like 'imessage:h%' and not exists (select 1 from turns t where t.session_id = s.id)`,
  );
  await sql.query(`delete from session_ids i where i.session_id like 'imessage:h%'`);
}
