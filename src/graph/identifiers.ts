import type { Ident } from '../index/types.ts';

/** Lowercased address, or null when it is not one. */
export function normEmail(v: string): string | null {
  const m = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(v);
  return m ? m[0].toLowerCase() : null;
}

/** +<digits>; ten-digit numbers are taken as North American. Too short = not a phone. */
export function normPhone(v: string): string | null {
  const d = v.replace(/\D/g, '');
  return d.length < 7 ? null : '+' + (d.length === 10 ? '1' + d : d);
}

/** Role accounts and bulk senders never become people. */
export const NOT_A_PERSON =
  /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster|bounces?|newsletters?|news|updates|alerts?|support|info|hello|team|billing|receipts?|calendar-notification|invitations?)([+.@-]|$)|@(group|resource|import)\.calendar\.google\.com$|(alumni|events)@/i; // and Google's shared calendars and rooms, and list addresses

/** A mail provider anyone signs up at (a domain, regex source for code and SQL): its address names no employer. */
export const FREEMAIL = String.raw`^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|pm|gmx|fastmail|hey|comcast|verizon|att)\.[a-z.]+$`;

/** "Name <a@b.c>, d@e.f" -> identifiers for a session. */
export function emailsIn(header: string | undefined | null, session: string, role: string): Ident[] {
  return (header ?? '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).flatMap((part) => {
    const value = normEmail(part),
      name = part
        .replace(/<[^>]*>/, '')
        .replace(/"/g, '')
        .trim();
    return value ? [{ session, kind: 'email', value, role, name: name && !name.includes('@') ? name : null }] : [];
  });
}
