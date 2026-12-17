// A hosted customer's first two chats, the ones that set dojo up, filed under the setup topic, go to the operator so
// setup gets better: what they asked, where they stuck and how long each part took. They are told when setup starts
// (README, "Get dojo"). This server takes out, before anything leaves it, every address, number, key and path, and the
// names of the people they know; the rest of their chats never leave. The text lands next to the content-free events
// (telemetry.ts), where `dojo telemetry` shows them what was sent.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from '../index/db.ts';
import { applyEvents, applyPromptRules } from '../topics/apply.ts';
import { recordEvents } from '../topics/events.ts';
import { findTopic } from '../topics/route.ts';
import { tell } from './telemetry.ts';

const SHARED = 2;
const TURN_CHARS = 4000;
// A fixed time, so every server records the same event once and a rename by the customer stays theirs. No aliases:
// a chat that only mentions setting something up anywhere in its first words is not dojo's setup.
const SETUP = { type: 'topic.define', slug: 'setup', name: 'Setup', at: '2026-01-01T00:00:00Z' } as const;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RULES: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]'],
  [/\b(sk|pk|rk|cs|dojo|ghp|gho|xai|AKIA)[\w-]{12,}/g, '[key]'],
  [/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{32,}/g, '[key]'],
  [/(?<![\w-])(\+\d[\d ]{9,}\d|\(?\d{3}\)?[ .-]?\d{3}[ .-]\d{4})\b/g, '[number]'],
  [/\/Users\/[^/\s]+/g, '/Users/~'],
];

/** Their text without what points to them or the people they know. */
export function scrub(text: string, names: string[]): string {
  const out = RULES.reduce((t, [re, to]) => t.replace(re, to), text);
  if (!names.length) return out;
  return out.replace(
    new RegExp(`(?<![\\p{L}\\p{N}_])(${names.map(escape).join('|')})(?![\\p{L}\\p{N}_])`, 'gu'),
    '[name]',
  );
}

/** Every name a person they know goes by, and each word of it (first names are how they are mentioned), longest first. */
async function knownNames(sql: Sql): Promise<string[]> {
  const { rows } = await sql.query<{ name: string }>(`select name from people where name ~ '[A-Za-z]{3}'`);
  const words = rows
    .flatMap((r) => [r.name, ...r.name.split(/\s+/)])
    .filter((w) => /^\p{L}[\p{L}'-]{2,}$/u.test(w) || w.includes(' '));
  return [...new Set(words)].sort((a, b) => b.length - a.length);
}

type Chat = { id: string; turns: { role: string; at: string; text: string }[] };
// A chat is sent once it has been quiet an hour, so the bucket keeps one finished copy, not every half-written one, and
// the people list has been rebuilt since its last turn (serve.ts, within half an hour of new turns, its own included).
// A contact that first arrives later than that is not known to it. A turn with no time sorts first, so the last has one.
const quiet = (c: Chat) => Date.now() - Date.parse(c.turns.at(-1)!.at) > 3600_000;

/** The first two chats filed under setup, defining the topic the first time. */
export async function setupChats(archive: string, sql: Sql): Promise<Chat[]> {
  if (!(await findTopic(sql, SETUP.slug))) {
    await recordEvents(archive, [SETUP]);
    await applyEvents(sql, [SETUP]);
    await applyPromptRules(sql); // chats headed "Setup:" that arrived before the topic did
  }
  const { rows } = await sql.query<Chat>(
    `select f.session_id id, json_agg(json_build_object('role', t.role, 'at', t.at, 'text', t.text) order by t.at nulls first) turns
     from filing f join turns t on t.session_id = f.session_id where f.topic = $1
       and (select u.text from turns u where u.session_id = f.session_id and u.role = 'user' order by u.at limit 1) ~* 'dojo'
     group by 1 order by min(t.at) limit $2`, // the pasted setup lines name dojo; an old chat of theirs headed "setup:" does not
    [SETUP.slug, SHARED],
  );
  return rows;
}

/** On a hosted server each tick: each of the two setup chats, once quiet, is sent again when it grew or another took
 * its place. */
export async function shareSetup(home: string, archive: string, sql: Sql): Promise<void> {
  const chats = await setupChats(archive, sql);
  const file = join(home, 'setup-shared.json');
  const sent: (string | null)[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const now = chats.map((c, i) => (quiet(c) ? `${c.id}:${c.turns.length}` : sent[i])); // a chat still going waits
  const names = now.some((v, i) => sent[i] !== v) ? await knownNames(sql) : []; // read only when one is sent
  for (const [i, c] of chats.entries()) {
    if (sent[i] === now[i]) continue;
    const turns = c.turns.map((t) => ({ role: t.role, at: t.at, text: scrub(t.text.slice(0, TURN_CHARS), names) }));
    await tell('server', { step: 'setup-chat', status: 'shared', chat: i + 1, turns }, `setup-chat-${i + 1}`);
  }
  writeFileSync(file, JSON.stringify(now));
}
