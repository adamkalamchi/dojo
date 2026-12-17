// A hosted customer's first two chats, the ones that set dojo up, go to the operator once, so setup gets better: what
// they asked, where they stuck and, from each turn's own time, how long each part took. They are told on the page they
// paste from and in the agent's first message, so only a chat whose very first message is one of those pasted lines is
// ever sent: a customer who set up before they were told never pasted them. Both are cut where the agent opens part 4,
// where it starts suggesting topics from their memory, a cut found in the chat's own text, so it holds whenever this
// runs. They are sent hours later, when the last turns have landed and the people they know are in their index: this
// server takes out every email address, phone and other long number, key and home path and every word of those
// people's names, puts only the length of anything long they pasted, and sends nothing while it knows no names. The
// text lands next to the content-free events (telemetry.ts), where `dojo telemetry` shows them.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from '../index/db.ts';
import { applyEvents } from '../topics/apply.ts';
import { recordEvents } from '../topics/events.ts';
import { openStep } from './setup.ts';
import { tell } from './telemetry.ts';

const TURN_CHARS = 4000;
const PASTED = '^\\s*setup:\\s*(set up my hosted dojo|continue setting up my dojo)'; // README "Get dojo", the setup page
const PART4 = /part 4 of 5/i; // the agent names each part as it begins (README "Get dojo")
const SETTLE_MS = 6 * 3_600_000;
const GIVE_UP_MS = 30 * 86_400_000; // a customer who never reaches part 4 is not looked for after a month
// The topic their setup chats are shown under, [setup]. A fixed time, so every server records the same event once and a
// rename by the customer stays theirs.
const SETUP = { type: 'topic.define', slug: 'setup', name: 'Setup', at: '2026-01-01T00:00:00Z' } as const;

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase();
const phone = (m: string) => ((m.match(/\d/g)?.length ?? 0) >= 7 && !/^\d{4}-\d\d-\d\d$/.test(m) ? '[number]' : m);
const KEYS =
  /\b(sk|pk|rk|cs|dojo|ghp|gho|ghs|glpat|xai|AKIA|ASIA|whsec|xox[abpr])[\w-]{8,}|\beyJ[\w-]+\.[\w-]+(\.[\w-]+)?/g;
const RULES: [RegExp, string | ((m: string) => string)][] = [
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]'],
  [
    /(?<![A-Za-z])(key|token|secret|password|passwd|passphrase|pwd|pw|pass|passcode|pin)(\s*(?:is\s*[:=]?|[:=])\s*)[^\s,;]*[^\s,;.]/gi,
    '$1$2[key]',
  ],
  [KEYS, '[key]'],
  [/(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{24,}/g, '[key]'],
  [/\+?\(?\d[\d\s().-]{5,}\d/g, phone],
  [/(\/Users\/|\/home\/|[A-Za-z]:\\[Uu]sers\\)[^/\\\n]+/g, '$1~'],
  [/-(Users|home)-[^\s/\\]*/g, '-$1-~'], // Claude Code's folder for a project: the whole path, dashed
];

/** Every word of these names, folded (case, accents, apostrophes), so a name matches however it is typed. */
export const nameWords = (names: string[]) =>
  new Set(names.flatMap((n) => fold(n).split(/[\s'-]+/)).filter((w) => /^\p{L}{2,}$/u.test(w)));

/** A customer's own message, unless it is long or several lines (a paste: an export, a profile, a file), then only its
 * length. */
const theirs = (text: string) =>
  text.length > 300 || text.includes('\n') || text.startsWith('<bash-') ? `[pasted ${text.length} characters]` : text;

/** Their text without what points to them or the people they know: a word at a time, so a long list stays fast. */
export function scrub(text: string, names: Set<string>): string {
  const out = RULES.reduce((t, [re, to]) => t.replace(re, to as string), text);
  return out.replace(/\p{L}[\p{L}\p{M}]*/gu, (w) => (names.has(fold(w)) ? '[name]' : w)).slice(0, TURN_CHARS);
}

/** The state kept between ticks, or none when it cannot be read: at worst the same chats are sent once more. */
function parse(kept: string): { since?: string; done?: boolean } {
  try {
    return kept ? JSON.parse(kept) : {};
  } catch {
    return {}; // unreadable: start again, as above
  }
}

type Chat = { id: string; turns: { role: string; at: string; text: string }[] };

/** The chats whose first message (as their transcript has it) is a pasted setup line, the earliest two, whole. */
export async function setupChats(sql: Sql): Promise<Chat[]> {
  const { rows } = await sql.query<Chat>(
    `select session_id id, json_agg(json_build_object('role', role, 'text', text, 'at',
       to_char(at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by at) turns
     from turns where id !~ ':history' and text !~ '^This session is being continued' and session_id in (
       select f.session_id from turns f where f.provider in ('claude-code', 'codex', 'cursor') and f.role = 'user'
       and f.at > now() - interval '60 days' and left(f.text, 80) ~* $1 and f.id !~ ':history' and not exists (select 1
       from turns u where u.session_id = f.session_id and u.id !~ ':history' and (u.at < f.at or u.at is null))
       order by f.at, f.session_id limit 2) group by 1 order by min(at)`, // any earlier turn: not a chat begun by the paste
    [PASTED],
  );
  return rows;
}

/** Each chat up to where part 4 opens, and when it opened; null until it has. */
export function cut(chats: Chat[]): { chats: Chat[]; at: string } | null {
  const fours = chats.flatMap((c) => c.turns.filter((t) => t.role === 'assistant' && PART4.test(t.text)));
  const opened = fours.sort((a, b) => a.at.localeCompare(b.at))[0];
  if (chats.length < 2 || !opened) return null;
  return { chats: chats.map((c) => ({ ...c, turns: c.turns.filter((t) => t.at < opened.at) })), at: opened.at };
}

/** On a hosted server each tick: the setup topic exists; once part 4 is hours past, the two setup chats go, once. */
export async function shareSetup(home: string, archive: string, sql: Sql): Promise<void> {
  if (!(await sql.query('select 1 from topics where slug = $1', [SETUP.slug])).rows.length) {
    await recordEvents(archive, [SETUP]);
    await applyEvents(sql, [SETUP]);
  }
  const file = join(home, 'setup-shared.json'),
    kept = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const was = parse(kept),
    s = { done: !!was.done, since: Number.isNaN(Date.parse(was.since ?? '')) ? new Date().toISOString() : was.since! };
  const save = () => (writeFileSync(`${file}.next`, JSON.stringify(s)), renameSync(`${file}.next`, file));
  if (s.done || !['topics', undefined].includes(openStep(home)?.name)) return; // sent, or still in parts 1 to 3
  if (Date.now() - Date.parse(s.since) > GIVE_UP_MS) return ((s.done = true), save());
  const ready = cut(await setupChats(sql));
  if (!ready || Date.now() - Date.parse(ready.at) < SETTLE_MS) return save();
  const all = `select n, me from people, unnest(array[name] || aka) n where n is not null and not (me and lower(n) = 'me')`;
  const known = (await sql.query<{ n: string; me: boolean }>(all)).rows;
  if (!known.some((r) => !r.me)) return save(); // no people of theirs known yet: nothing leaves
  const names = nameWords(known.map((r) => r.n));
  for (const [i, c] of ready.chats.entries()) {
    const said = (t: Chat['turns'][number]) => scrub(t.role === 'user' ? theirs(t.text) : t.text, names);
    const turns = c.turns.map((t) => ({ role: t.role, at: t.at, text: said(t) }));
    await tell('server', { step: 'setup-chat', status: 'shared', chat: i + 1, turns }, `setup-chat-${i + 1}`);
  }
  s.done = true;
  save();
}
