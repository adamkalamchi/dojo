/** Documents: the one shape every email, calendar event and meeting becomes (email.ts, calendar.ts, meetings.ts). */
import type { Stored } from '../../archive/types.ts';
import { emailsIn, normEmail, normPhone } from '../../graph/identifiers.ts';
import { MEETINGS } from '../providers.ts';
import { EMPTY, parse, type Derived, type Ident } from '../types.ts';

const MAX = 50_000; // a message past this is quoted history

/**
 * Style code left in a message's text (newsletter HTML whose CSS sat outside a <style> tag): rules such as
 * ".markup div { margin: 0 }" and "@media (...) { ... }" say nothing. Only removed where there are several,
 * so a brace in ordinary prose or code survives.
 */
// One pass, work only at braces: this runs over millions of emails. A block is style code only when what
// precedes it reads as a CSS selector (".class", "#id", an HTML tag, "@media"): "Dear {name: Alex}" and
// "const a = { retries: 3 }" are text and stay.
const DECL = /^\s*[-\w]+\s*:[^;{}]*(;\s*[-\w]+\s*:[^;{}]*)*;?\s*$/;
const SELECTOR = /^[.#*a-z][\w\s.#:>+~*,[\]="'()-]*$/i;
const TAGS = new Set(
  'a,abbr,b,body,blockquote,br,center,div,em,font,footer,h1,h2,h3,h4,h5,h6,head,header,hr,html,i,img,li,ol,p,pre,section,small,span,strong,sub,sup,table,tbody,td,th,thead,tr,u,ul'.split(
    ',',
  ),
);
const looksCss = (sel: string) =>
  SELECTOR.test(sel) &&
  (/[.#]/.test(sel) || sel.split(/\s*,\s*/).every((p) => TAGS.has(p.split(/[\s:>+~[]/)[0].toLowerCase())));
const SCAN = 200_000; // style code sits near the top of a message; the rest is left as it is
export function stripCss(text: string): string {
  const head = text.slice(0, SCAN);
  const cut: [number, number][] = [];
  let close = -1;
  for (let open = head.indexOf('{'); open >= 0; open = head.indexOf('{', open + 1)) {
    if (close < open) close = head.indexOf('}', open);
    if (close < 0) break;
    const inner = head.lastIndexOf('{', close - 1) === open; // no nested brace (an @media block is handled below)
    if (!inner || close - open > 4000 || !DECL.test(head.slice(open + 1, close))) continue;
    let from = open; // back to the start of the selector
    while (from > 0 && open - from < 300 && !'\n{};'.includes(head[from - 1])) from--;
    if (!looksCss(head.slice(from, open).trim())) continue;
    cut.push([from, close + 1]);
  }
  if (cut.length < 3) return text;
  let out = '',
    at = 0;
  for (const [a, b] of cut)
    if (a >= at) {
      out += head.slice(at, a) + ' ';
      at = b;
    }
  return (out + head.slice(at)).replace(/@media[^{}\n]{0,200}\{\s*\}/g, ' ') + text.slice(SCAN);
}

/** A document's fields; its turn id is the session's unless a copy needs its own. */
type Doc = {
  session: string;
  provider: string;
  title: string;
  text: string;
  at: string | null;
  id?: string;
  ids?: Ident[];
};

export function doc({ session, provider, title, text, at, id = session, ids = [] }: Doc): Derived {
  const body = stripCss(text)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MEETINGS.includes(provider) ? 200_000 : MAX); // a meeting's length is substance: a three-hour call
  if (!body) return ids.length ? { turns: [], sessions: [], ids } : EMPTY;
  return {
    turns: [{ id, session, provider, role: 'doc', text: body, at }],
    sessions: [{ id: session, provider, title, at }],
    ids,
  };
}

/** Attendee lists arrive as arrays of {email, displayName|name}, JSON strings, or plain text. */
export function attendees(v: unknown, session: string): Ident[] {
  if (!v) return [];
  let list = v;
  if (typeof v === 'string') {
    try {
      list = JSON.parse(v);
    } catch {
      return emailsIn(v, session, 'attendee');
    }
  }
  if (!Array.isArray(list)) return [];
  const text = (a: (typeof list)[number]) =>
    typeof a === 'string' ? a : a?.email ? `${a.displayName ?? a.name ?? ''} <${a.email}>` : '';
  return list.flatMap((a) => emailsIn(text(a), session, 'attendee'));
}

/** Contact cards in a plain form (an export, a list kept as JSON lines): {id, name, emails, phones, org}. Each seeds a person. */
export function fromContactCards(r: Stored): Derived {
  const c = parse(r.body) as { id?: string; name?: string; emails?: string[]; phones?: string[]; org?: string } | null;
  if (!c) return EMPTY;
  const all = (v: string[] = [], norm: (s: string) => string | null) =>
    v.map((x) => norm(String(x))).filter((x): x is string => !!x);
  const card = {
    name: c.name ?? null,
    emails: all(c.emails, normEmail),
    phones: all(c.phones, normPhone),
    org: c.org ?? null,
  };
  return { turns: [], sessions: [], cards: [{ key: `card:${c.id ?? r.key}`, ...card }] };
}
