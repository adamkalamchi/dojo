import type { Stored } from '../../archive/types.ts';
import { EMPTY, parse, type Derived } from '../types.ts';
import { appleDate } from './apple.ts';
import { ident } from './texts.ts';

/** By message type: media keeps a line naming what was sent; system notices (joins, calls, security codes) are not messages. */
const MEDIA = ['', 'image', 'video', 'audio', 'contact', 'location', '', '', 'document'];
const NOTICE = [6, 10];

/** A phone JID as the people graph keys a phone; a private id no contact maps to a phone links no one. */
const person = (jid: unknown) =>
  String(jid).endsWith('@s.whatsapp.net') ? ident('+' + String(jid).split('@')[0]) : null;

/** One session per chat JID; status updates (…@broadcast) are other people's stories, not conversations. */
const thread = (jid: unknown) => (jid && !String(jid).endsWith('@broadcast') ? `whatsapp:${jid}` : null);

/**
 * ChatStorage message and chat rows, read the way iMessage is: a group message names its sender (a phone the name
 * pass turns into the person's name, else the name WhatsApp shows), and a chat links every member to a person.
 */
export function fromWhatsapp(r: Stored): Derived {
  if (r.key.startsWith('ZWACHATSESSION:')) return fromChat(r);
  const m = r.key.startsWith('ZWAMESSAGE:') ? (parse(r.body) as Record<string, any> | null) : null;
  const session = thread(m?.chat_key);
  if (!m || !session || NOTICE.includes(m.ZMESSAGETYPE)) return EMPTY;
  const media = MEDIA[m.ZMESSAGETYPE];
  const text = [media && `[${media}]`, m.ZTEXT || m.caption].filter(Boolean).join(' ').trim();
  if (!text) return EMPTY;
  const group = String(m.chat_key).endsWith('@g.us');
  const who = m.ZISFROMME ? 'Me' : group ? (person(m.sender)?.value ?? m.sender_name ?? 'Them') : 'Them';
  const at = appleDate(m.ZMESSAGEDATE);
  return {
    turns: [{ id: `whatsapp:${m.ZSTANZAID}`, session, provider: 'whatsapp', role: 'doc', text: `${who}: ${text}`, at }],
    sessions: [{ id: session, provider: 'whatsapp', at }],
  };
}

/** A chat: its name as WhatsApp shows it, and each member (a group's, or the one other person) as a link to a person. */
function fromChat(r: Stored): Derived {
  const c = parse(r.body) as { ZCONTACTJID?: string; ZPARTNERNAME?: string; partner?: string; members?: string } | null;
  const session = thread(c?.ZCONTACTJID);
  if (!c || !session || c.members === undefined) return EMPTY;
  const jids = c.ZCONTACTJID!.endsWith('@g.us') ? ((parse(c.members) as string[]) ?? []) : [c.partner];
  const members = jids.map(person).filter((x) => x !== null);
  const title = c.ZPARTNERNAME?.trim() || members.map((x) => x.value).join(', ') || null;
  return {
    turns: [],
    sessions: [{ id: session, provider: 'whatsapp', title }],
    ids: members.map((x) => ({ session, ...x, role: 'handle' })),
  };
}
