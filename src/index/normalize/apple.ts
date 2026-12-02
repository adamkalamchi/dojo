// Apple's own stores on the Mac (Contacts, Calendar, Notes, Phone), read as raw Core Data rows.
// Each row becomes searchable text on the record it belongs to; contacts also seed people.
import { allDay, asEvent } from './calendar.ts';
import type { Stored } from '../../archive/types.ts';
import { normEmail, normPhone } from '../../graph/identifiers.ts';
import { EMPTY, parse, type Derived, type Turn } from '../types.ts';

/** Apple dates: seconds since 2001-01-01, or nanoseconds (iMessage), as a number or a 64-bit decimal string. */
export const appleDate = (v: unknown) => {
  const n = Number(v);
  return n > 0 ? new Date(978_307_200_000 + (n > 1e12 ? n / 1e6 : n * 1000)).toISOString() : null;
};
/** "_$!<Mother>!$_" → "Mother". */
const label = (v: unknown) => (typeof v === 'string' ? v.replace(/^_\$!<(.*)>!\$_$/, '$1') : '');
const join = (...xs: unknown[]) =>
  xs
    .filter((x) => typeof x === 'string' && x.trim())
    .join(' ')
    .trim();

/** A row's text as one document turn on its session; nothing when the row says nothing. */
function doc(r: Stored, t: { provider: string; session: string; text: string; at?: string | null }): Turn[] {
  const text = t.text.trim();
  return text
    ? [{ id: `${t.provider}:${r.key}`, session: t.session, provider: t.provider, role: 'doc', text, at: t.at ?? null }]
    : [];
}

/** "<tag>/TABLE:pk" → [tag, TABLE]. Untagged rows predate per-database tags and can't be joined safely. */
function split(key: string): [string, string] | null {
  const m = /^([^/]+)\/([A-Z_0-9]+):\d+$/i.exec(key);
  return m ? [m[1], m[2]] : null;
}

/** A contact itself: its name or company, nickname and job, as a document, a session and a card that seeds a person. */
function contactRecord(r: Stored, row: any, s: string): Derived {
  const name = join(row.ZFIRSTNAME, row.ZMIDDLENAME, row.ZLASTNAME) || join(row.ZNICKNAME) || null;
  const org = join(row.ZORGANIZATION) || null;
  if (!name && !org) return EMPTY;
  const text = [
    name ?? org,
    row.ZNICKNAME && `"${row.ZNICKNAME}"`,
    [row.ZJOBTITLE, row.ZDEPARTMENT, name ? org : null].filter(Boolean).join(', '),
  ]
    .filter(Boolean)
    .join(' — ');
  return {
    turns: doc(r, { provider: 'contacts', session: s, text: `Contact: ${text}` }),
    sessions: [{ id: s, provider: 'contacts', title: name ?? org }],
    cards: [{ key: s, name: name ?? org, emails: [], phones: [], org }],
  };
}

export function fromContacts(r: Stored): Derived {
  const k = split(r.key);
  const row = parse(r.body);
  if (!k || !row) return EMPTY;
  const [tag, table] = k;
  const owner = (pk: unknown) => `ac:${tag}:${pk}`;
  if (table === 'ZABCDRECORD') return contactRecord(r, row, owner(row.Z_PK));
  const s = owner(row.ZOWNER ?? row.ZCONTACT);
  if (table === 'ZABCDEMAILADDRESS') {
    const e = normEmail(String(row.ZADDRESS ?? ''));
    return e ? { turns: [], sessions: [], cards: [{ key: s, name: null, emails: [e], phones: [] }] } : EMPTY;
  }
  if (table === 'ZABCDPHONENUMBER') {
    const p = normPhone(String(row.ZFULLNUMBER ?? ''));
    return p ? { turns: [], sessions: [], cards: [{ key: s, name: null, emails: [], phones: [p] }] } : EMPTY;
  }
  const text: Record<string, () => string> = {
    ZABCDNOTE: () => join(row.ZTEXT) && `Note: ${row.ZTEXT}`,
    ZABCDRELATEDNAME: () => join(row.ZNAME) && `${label(row.ZLABEL) || 'Related'}: ${row.ZNAME}`,
    ZABCDPOSTALADDRESS: () => {
      const a = [row.ZSTREET, row.ZCITY, row.ZSTATE, row.ZZIPCODE, row.ZCOUNTRYNAME].filter(Boolean).join(', ');
      return a && `${label(row.ZLABEL) || 'Address'}: ${a}`;
    },
    ZABCDURLADDRESS: () => join(row.ZURL) && `${label(row.ZLABEL) || 'URL'}: ${row.ZURL}`,
    ZABCDSOCIALPROFILE: () => join(row.ZUSERNAME) && `${row.ZSERVICENAME ?? 'Profile'}: ${row.ZUSERNAME}`,
    ZABCDCONTACTDATE: () => {
      const d = appleDate(row.ZDATE);
      return d ? `${label(row.ZLABEL) || 'Date'}: ${d.slice(0, 10)}` : '';
    },
  };
  return text[table]
    ? { turns: doc(r, { provider: 'contacts', session: s, text: text[table]() }), sessions: [] }
    : EMPTY;
}

export function fromAppleCalendar(r: Stored): Derived {
  const row = parse(r.body);
  const table = r.key.split(':')[0];
  if (!row) return EMPTY;
  if (table === 'CalendarItem') {
    const s = `acal:${row.ROWID}`;
    const at = appleDate(row.start_date);
    const text = [row.summary, row.description, row.url].filter((x) => typeof x === 'string' && x.trim()).join('\n');
    if (!text) return EMPTY;
    const day = Number(row.all_day) === 1 ? allDay(at) : null;
    const d = {
      turns: doc(r, { provider: 'calendar', session: s, text, at }),
      sessions: [{ id: s, provider: 'calendar', title: row.summary ?? null, at }],
    };
    return asEvent(d, s, {
      title: row.summary,
      start: at,
      day,
      uid: row.unique_identifier,
      calendar: `apple ${row.calendar_id ?? ''}`.trim(),
    });
  }
  if (table === 'Participant') {
    const e = normEmail(String(row.email ?? '').replace(/^mailto:/i, ''));
    return e && row.owner_id
      ? {
          turns: [],
          sessions: [],
          ids: [{ session: `acal:${row.owner_id}`, kind: 'email', value: e, role: 'attendee' }],
        }
      : EMPTY;
  }
  return EMPTY;
}

export function fromAppleNotes(r: Stored): Derived {
  const row = parse(r.body);
  if (!row || r.key.split(':')[0] !== 'ZICCLOUDSYNCINGOBJECT' || !row.ZTITLE1 || row.ZMARKEDFORDELETION) return EMPTY;
  const s = `anote:${row.ZIDENTIFIER ?? row.Z_PK}`;
  const at = appleDate(row.ZMODIFICATIONDATE1) ?? appleDate(row.ZCREATIONDATE3) ?? appleDate(row.ZCREATIONDATE1);
  return {
    turns: doc(r, {
      provider: 'apple-notes',
      session: s,
      text: join(row.ZTITLE1, row.ZSNIPPET && `\n${row.ZSNIPPET}`),
      at,
    }),
    sessions: [{ id: s, provider: 'apple-notes', title: row.ZTITLE1, at }],
  };
}

export function fromCalls(r: Stored): Derived {
  const row = parse(r.body);
  if (!row || r.key.split(':')[0] !== 'ZCALLRECORD') return EMPTY;
  const s = `acall:${row.ZUNIQUE_ID ?? row.Z_PK}`;
  const at = appleDate(row.ZDATE);
  const who = join(row.ZNAME) || String(row.ZADDRESS ?? 'unknown');
  const mins = Math.round(Number(row.ZDURATION ?? 0) / 60);
  const p = normPhone(String(row.ZADDRESS ?? ''));
  return {
    turns: doc(r, {
      provider: 'calls',
      session: s,
      text: `Call with ${who}: ${row.ZORIGINATED ? 'outgoing' : 'incoming'}, ${row.ZANSWERED === 0 && !row.ZORIGINATED ? 'missed' : `${mins} min`}`,
      at,
    }),
    sessions: [{ id: s, provider: 'calls', title: `Call: ${who}`, at }],
    ids: p
      ? [{ session: s, kind: 'phone', value: p, role: row.ZORIGINATED ? 'to' : 'from', name: join(row.ZNAME) || null }]
      : [],
  };
}
