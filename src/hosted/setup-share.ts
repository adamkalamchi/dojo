// A hosted customer's first two chats, the ones that set dojo up, go to the operator once, so setup gets better: what
// they asked, where they stuck and, from each turn's own time, how long each part took. They are told on the page they
// paste from and in the agent's first message, so only a chat whose very first message is one of those pasted lines is
// ever sent: a customer who set up before they were told never pasted them. Both are cut where the agent opens part 4,
// before it reads their memory back to them, a cut found in the chat's own text, so it holds whenever this runs. They
// are sent hours later, when the last turns have landed and the people they know are in their index: this server takes
// out every address, number, key and home path and every word of those people's names, and sends nothing while it
// knows no names. The text lands next to the content-free events (telemetry.ts), where `dojo telemetry` shows them.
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
const phone = (m: string) => ((m.match(/\d/g)?.length ?? 0) >= 7 && !/^\d{4}-\d\d-\d\d/.test(m) ? '[number]' : m);
const KEYS =
  /\b(sk|pk|rk|cs|dojo|ghp|gho|ghs|glpat|xai|AKIA|ASIA|whsec|xox[abpr])[\w-]{8,}|\beyJ[\w-]+\.[\w-]+(\.[\w-]+)?/g;
const RULES: [RegExp, string | ((m: string) => string)][] = [
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]'],
  [/\b(key|token|secret|password|passwd|pwd|pass|passcode|pin)(\s*(?:is|[:=])\s*)[^\s,;]+/gi, '$1$2[key]'],
  [KEYS, '[key]'],
  [/(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{24,}/g, '[key]'],
  [/\+?\(?\d[\d\s().-]{5,}\d/g, phone],
  [/\/Users\/[^/\n]+/g, '/Users/~'],
];

/** Every word of these names, folded (case, accents, apostrophes), so "Renee" and "RENÉE" both match "Renée". */
export const nameWords = (names: string[]) =>
  new Set(names.flatMap((n) => fold(n).split(/[\s'-]+/)).filter((w) => /^\p{L}{2,}$/u.test(w)));

/** Their text without what points to them or the people they know: a word at a time, so a long list stays fast. */
export function scrub(text: string, names: Set<string>): string {
  const out = RULES.reduce((t, [re, to]) => t.replace(re, to as string), text.slice(0, TURN_CHARS + 200));
  return out.replace(/\p{L}[\p{L}\p{M}]*/gu, (w) => (names.has(fold(w)) ? '[name]' : w)).slice(0, TURN_CHARS);
}

type Chat = { id: string; turns: { role: string; at: string; text: string }[] };

/** The chats whose first message (as their transcript has it) is a pasted setup line, the earliest two, whole. */
export async function setupChats(sql: Sql): Promise<Chat[]> {
  const { rows } = await sql.query<Chat>(
    `select session_id id, json_agg(json_build_object('role', role, 'at', at, 'text', text) order by at) turns
     from turns where id !~ ':history' and session_id in (select f.session_id from turns f where f.role = 'user'
       and f.at > now() - interval '60 days' and f.text ~* $1 and f.id !~ ':history' and not exists (select 1 from
       turns u where u.session_id = f.session_id and u.role = 'user' and u.id !~ ':history' and (u.at < f.at or u.at is null))
       order by f.at limit 2) group by 1 order by min(at)`,
    [PASTED],
  );
  return rows;
}

/** Each chat up to where part 4 opens, and when it opened; null until it has. */
function cut(chats: Chat[]): { chats: Chat[]; at: string } | null {
  const opened = chats.flatMap((c) => c.turns.filter((t) => t.role === 'assistant' && PART4.test(t.text)))[0];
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
  const s = { since: new Date().toISOString(), done: false, ...(/^\{.*\}$/s.test(kept) ? JSON.parse(kept) : {}) };
  const save = () => (writeFileSync(`${file}.next`, JSON.stringify(s)), renameSync(`${file}.next`, file));
  if (s.done || !['topics', undefined].includes(openStep(home)?.name)) return; // sent, or still in parts 1 to 3
  if (Date.now() - Date.parse(s.since) > GIVE_UP_MS) return ((s.done = true), save());
  const ready = cut(await setupChats(sql));
  if (!ready || Date.now() - Date.parse(ready.at) < SETTLE_MS) return save();
  const all = `select n from people, unnest(array[name] || aka) n`;
  const names = nameWords((await sql.query<{ n: string }>(all)).rows.map((r) => r.n));
  if (!names.size) return save(); // no names to take out yet: nothing leaves
  for (const [i, c] of ready.chats.entries()) {
    const turns = c.turns.map((t) => ({ role: t.role, at: t.at, text: scrub(t.text, names) }));
    await tell('server', { step: 'setup-chat', status: 'shared', chat: i + 1, turns }, `setup-chat-${i + 1}`);
  }
  s.done = true;
  save();
}
