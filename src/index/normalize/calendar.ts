/** Calendar events from Google's API and the old database: one document per event, every copy one meeting. */
import type { Stored } from '../../archive/types.ts';
import { createHash } from 'node:crypto';
import { owner } from '../../config.ts';
import { EMPTY, iso, parse, type Derived, type Ident } from '../types.ts';
import { attendees, doc } from './docs.ts';

/**
 * One meeting, however many calendars and devices hold it. Its iCalendar UID (RFC 5545), which every invitee's
 * copy shares, plus the start of the occurrence (all occurrences of a series share the UID); without a UID, its
 * title and start. Every calendar copy folds into this session (copies.ts), keeping the fullest description.
 */
export function eventKey(title: unknown, start: string | null, day?: string | null, uid?: unknown): string | null {
  const u = typeof uid === 'string' && uid.trim() ? `uid\u0000${uid.trim().toLowerCase()}` : '';
  const t = u || (typeof title === 'string' ? title.toLowerCase().replace(/\s+/g, ' ').trim() : '');
  if (!t || !(start || day)) return null;
  // An all-day event is a calendar date, not an instant: Google gives "2026-11-15", Apple gives local midnight.
  // Some copies don't say they are all-day, so a start at exactly midnight (UTC or the owner's time zone)
  // is read as that date too: every copy of the event then lands on the same key.
  const d = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : start ? midnightDay(start) : null;
  const when = d ? `day:${d}` : start ? new Date(start).toISOString() : null;
  return when ? `event:${createHash('sha256').update(`${t}\u0000${when}`).digest('hex').slice(0, 24)}` : null;
}

// "2031-03-11, 00:00:00" in the owner's calendar time zone: their setting `timezone` (UTC when unset), read once.
const ZONED = { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' } as const;
let zone: Intl.DateTimeFormat | undefined;
export const local = (t: Date) =>
  (zone ??= new Intl.DateTimeFormat('en-CA', { ...ZONED, timeZone: (owner().timezone as string) ?? 'UTC' })).format(t);
/** The date of a start that falls exactly on midnight, UTC or the owner's; null for any other time. */
function midnightDay(start: string): string | null {
  const t = new Date(start);
  if (Number.isNaN(t.getTime())) return null;
  if (t.getUTCHours() === 0 && t.getUTCMinutes() === 0 && t.getUTCSeconds() === 0) return t.toISOString().slice(0, 10);
  return local(t).endsWith('00:00:00') ? local(t).slice(0, 10) : null;
}

/** An all-day event's date: a start stored at UTC or the owner's midnight is that date, else its date in their zone. */
export const allDay = (at: string | null) => (at && midnightDay(at)) || (at ? local(new Date(at)).slice(0, 10) : null);

/** Which occurrence of which meeting a calendar row is, and the calendar it sits on. */
type Occurrence = {
  title: unknown;
  start: string | null;
  day: string | null | undefined;
  uid: unknown;
  calendar: string;
};

/**
 * The record as a copy of its meeting, keyed by UID (else title and start). It also carries its title key and
 * which calendar it is on, so copies on different calendars can find each other (copies.ts).
 */
export const asEvent = (d: Derived, session: string, e: Occurrence): Derived => {
  const key = eventKey(e.title, e.start, e.day, e.uid);
  const byTitle = eventKey(e.title, e.start, e.day);
  if (!key) return d;
  const ids = byTitle ? [{ session, kind: 'event-key' as const, value: byTitle, role: e.calendar }] : [];
  return { ...d, ids: [...(d.ids ?? []), ...ids], aliases: [{ alias: session, canonical: key }] };
};

/** A physical location on an event is a place. Video links and phone dial-ins are not. */
export function place(loc: unknown, session: string): Ident[] {
  const v = typeof loc === 'string' ? loc.replace(/\s+/g, ' ').trim() : '';
  if (v.length < 3 || /https?:|zoom|meet\.google|teams\.microsoft|webex|dial-?in|^\+?[\d ()-]{7,}$/i.test(v)) return [];
  return [{ session, kind: 'place', value: v.toLowerCase().slice(0, 200), role: 'location', name: v.slice(0, 200) }];
}

/** Google Calendar events (API) and old calendar rows: one document per event. */
export function fromGcal(r: Stored): Derived {
  const e = parse(r.body) as Record<string, any> | null;
  if (!e || e.status === 'cancelled') return EMPTY;
  const who = (e.attendees ?? [])
    .map((x: { email?: string; displayName?: string }) => x.displayName ?? x.email)
    .join(', ');
  const text = [e.summary, e.location, who && `With: ${who}`, e.description].filter(Boolean).join('\n');
  const session = `gcal:${r.key}`;
  const at = iso(e.start?.dateTime ?? e.start?.date);
  const occ = e.originalStartTime ?? e.start; // a moved occurrence is still the one it was
  const ids = [...attendees(e.attendees, session), ...place(e.location, session)];
  return asEvent(doc({ session, provider: 'calendar', title: e.summary ?? '(event)', text, at, ids }), session, {
    title: e.summary,
    start: iso(occ?.dateTime ?? occ?.date),
    day: occ?.dateTime ? null : occ?.date, // all-day: its date
    uid: e.iCalUID,
    calendar: `google ${r.key.split(':').slice(0, -1).join(':')}`,
  });
}
