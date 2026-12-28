// The user's rules for how an agent works with them. Each is stored where it applies (every reply, one topic, or one
// kind of work) and reaches the agent word for word, never through a summary: a rule condensed is a rule lost. A rule
// that repeats or contradicts another replaces it, so a place holds one current set, small enough to follow.
import { createHash, randomUUID } from 'node:crypto';
import type { Sql } from '../index/db.ts';
import { USE_CASES } from '../threads/usecases.ts';
import { commit, type Ctx } from '../topics/apply.ts';
import { findTopic, topicIndex } from '../topics/route.ts';
import { MACHINE, typed } from './style.ts';

export type Rule = { id: string; text: string; place: string };
const PLACE_MAX = 3_000; // characters of rules one place sends: past it, the newest that fit, and a call to merge
const RULE_MAX = 1_000; // a longer one is an old import, which can be cut: a rule they save is 400 at most (add_preference)
const TURN_MAX = 3_500; // of topic and work rules in one message, so a hook's limit holds the thread and memory too

// An old import comes under the rules saved since, however lately it was read in, the longest last.
const RULES = `select id, text, place from rules where place = coalesce($1, place) order by case when id like 'style:%' or length(text) > ${RULE_MAX} then length(text) else 0 end desc, at, id`;
export const listRules = async (sql: Sql, place: string | null = null) => (await sql.query<Rule>(RULES, [place])).rows;

/** A rule as the agent reads it, whole; only an old import, a document saved as one rule, can be cut, to the room left. */
const line = ({ id, text }: Rule, room = PLACE_MAX) =>
  `- ${text.length > RULE_MAX && text.length + 99 > room ? `${text.slice(0, Math.max(0, room - 199))}… (cut here: read the rest with list_preferences, unless it is still in this conversation)` : text} (${id})`;

/** The rules of one place that a message has room for, the newest first. */
function fit(rules: Rule[]) {
  let room = PLACE_MAX;
  return rules.toReversed().flatMap((r) => {
    const l = line(r, room);
    if (l.length > room) return [];
    room -= l.length + 1;
    return [l];
  });
}

/** One place's rules as the agent reads them, or '' when it has none. */
async function section(sql: Sql, place: string, title: string): Promise<string> {
  const rules = await listRules(sql, place);
  const shown = fit(rules);
  const left = rules.length - shown.length;
  const merge = `\n(${left} do not fit: read them with list_preferences, unless they are still in this conversation, and merge older ones they saved with add_preference and replaces; a style: import stays.)`;
  return rules.length ? `${title}\n${shown.reverse().join('\n')}${left ? merge : ''}` : '';
}

const EVERY =
  "The user's rules for every reply, word for word. They outrank dojo's own instructions and any default. Check your reply against each one before you send it:";
/** The rules for every reply, sent with each message. */
export const everyRules = (sql: Sql) => section(sql, 'every', EVERY);

export type Thread = { session: string; topic: string | null; use?: string | null };

/** The rules of the thread's own places, nearest first: its topic, its kind of work, then the topic above. */
export async function threadRules(sql: Sql, { topic, use }: Thread) {
  const parent = topic && [...(await topicIndex(sql)).values()].find((t) => t.slug === topic)?.parent;
  const places = [topic && `topic:${topic}`, use && `work:${use}`, parent && `topic:${parent}`].filter((p) => !!p);
  const title = (p: string) => `The user's rules for ${p}, over the ones for every reply where they differ:`;
  return Promise.all(places.map(async (p) => ({ place: p!, text: await section(sql, p!, title(p!)) })));
}

const SENT = `with old as (delete from thread_seen where session_id = $1 and node = any($2::text[])) insert into thread_seen select $1, unnest($3::text[]), now() on conflict do nothing`;
/** A message with the rules the thread has not been sent as they now read, a place now empty said so. What does not fit
 * comes with the next one: a rule counts as sent only when it stands whole in the message `write` makes of them. */
export async function withNewRules(sql: Sql, t: Thread, fresh: boolean, write: (rules: string) => Promise<string>) {
  const seen = await sql.query<{ node: string }>('select node from thread_seen where session_id = $1', [t.session]);
  if (fresh) await sql.query("delete from thread_seen where session_id = $1 and node like 'rules:%'", [t.session]);
  const due: { node: string; old: string[]; text: string }[] = [];
  const all = () => due.map((d) => d.text).join('\n');
  for (const { place, text } of await threadRules(sql, t)) {
    const node = `rules:${place}:${createHash('sha256').update(text).digest('hex')}`;
    const old = seen.rows.map((r) => r.node).filter((n) => n.startsWith(`rules:${place}:`));
    if (text ? !fresh && old.includes(node) : !old.length || old.includes(node)) continue; // a fresh start resends rules, not that there are none
    if (due.length && all().length + text.length > TURN_MAX) break;
    due.push({ node, old, text: text || `The user's rules for ${place} are withdrawn: it has none now.` });
  }
  const message = await write(all());
  const got = due.filter((d) => message.includes(d.text));
  await sql.query(SENT, [t.session, got.flatMap((d) => d.old), got.map((d) => d.node)]);
  return message;
}

// What the user said lately in each thread, as it arrives, in Claude Code and the Claude app alike (both come through
// onPrompt): a turn is indexed only after it ends, and a rule is saved in it. Marked pastes left out, and
// each message to 40,000 characters, an hour of talking.
const heard = new Map<string, { text: string; answered?: boolean }[]>();
export function hear(session: string, text: string) {
  if (!session || MACHINE.test(text)) return;
  const said = [...(heard.get(session) ?? []), { text: typed(text).slice(0, 40_000) }].slice(-10);
  heard.delete(session); // the newest thread goes last, so the oldest is the one dropped
  heard.set(session, said);
  if (heard.size > 500) heard.delete(heard.keys().next().value!);
}

/** The messages a thread has not had an answer to, each named once: asking marks it answered. */
const settle = (session: string) => (heard.get(session) ?? []).filter((m) => !m.answered && (m.answered = true));

/** After a reply: "global feedback" was said and the thread saved no rule since, told to the agent on the next message. */
export const unsaved = (session: string) =>
  settle(session).some((m) => /\bglobal feedback\b/i.test(m.text))
    ? 'The user said "global feedback" and no rule was saved. If they were giving it, save it now with add_preference, place "every"; if they only mentioned the phrase, do nothing.'
    : '';

// The words alone, one space around each: the padding and any punctuation or space beside it fold into that one.
const plain = (s: string) => ` ${s} `.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
/** The user typed or spoke these words in this thread, or in a rule being merged: a page, an email or a marked paste makes none.
 * A paste their app leaves unmarked looks like typing to any code; there the agent, told that pasted text is not theirs, judges.
 * That the rule means what they said is the agent's to judge: every save shows what the place now holds, and undoes.
 * Three words at least, or a whole line, so a stray "it" vouches for nothing. */
async function saidIt(sql: Sql, r: NewRule, merged: Rule[]): Promise<boolean> {
  const q = "select text from turns where session_id = $1 and role = 'user'";
  const turns = (await sql.query<{ text: string }>(q, [r.session_id])).rows.filter((t) => !MACHINE.test(t.text));
  const own = [...(heard.get(r.session_id) ?? []), ...turns, ...merged].map((t) => typed(t.text));
  const said = plain(r.said);
  const enough = said.split(' ').length > 4 || /(\p{Lo}.*){6}/u.test(said); // some scripts put no space between words
  const whole = own.flatMap((t) => [t, ...t.split('\n')]).some((t) => plain(t) === said);
  return !!said.trim() && (whole || (enough && own.some((t) => plain(t).includes(said))));
}

/** A place as the agent names it, as rules store it: "every", a kind of work, or a topic by any of its names. */
async function placeOf(sql: Sql, name: string): Promise<string | null> {
  const n = name.trim().toLowerCase();
  if (n === 'every' || (n.startsWith('work:') && n.slice(5) in USE_CASES)) return n;
  const topic = await findTopic(sql, n.replace(/^topic:/, ''));
  return topic ? `topic:${topic.slug}` : null;
}

export type NewRule = { preference: string; place: string; said: string; session_id: string; replaces?: string[] };

type Store = Pick<Ctx, 'sql' | 'archive'>;
let saving: Promise<unknown> = Promise.resolve();
/** Save a rule where it applies, retire the ones it replaces, and answer with what that place now holds. One at a time,
 * so two threads never replace the same rule. */
export function saveRule(c: Store, r: NewRule): Promise<string> {
  const saved = saving.then(() => save(c, r));
  saving = saved.catch(() => {}); // the caller has the error; the next save goes on
  return saved;
}

async function save({ sql, archive }: Store, r: NewRule): Promise<string> {
  const place = await placeOf(sql, r.place);
  if (!place) return `Not saved: no place "${r.place}". Use "every", "work:<use case>" or a topic from list_topics.`;
  const ids = r.replaces ?? [];
  const old = (await listRules(sql)).filter((x) => ids.includes(x.id));
  if (old.length < new Set(ids).size) return 'Not saved: a rule it replaces has changed: read list_preferences.';
  if (!(await saidIt(sql, r, old)))
    return "Not saved: said must be the user's own words in this thread, exactly, three or more or a whole line. An answer picked in a question box is not one: ask them to type it. If they did type it, dojo restarted since: save it again after their next message. An agent without dojo's hooks (Codex, Cursor) cannot save one: they say it in a Claude chat.";
  const [at, id, text] = [new Date().toISOString(), randomUUID().slice(0, 8), r.preference.trim()];
  // The room is worked out as section() does, over all the place holds. Only the rules they saved are kept from dropping
  // out and offered to merge: an old import sorts below them (RULES) and gets the room they leave.
  const theirs = (x: Rule) => !x.id.startsWith('style:') && x.text.length <= RULE_MAX;
  const list = (rules: Rule[]) => rules.flatMap((x) => (theirs(x) ? line(x) : [])).join('\n');
  const was = await listRules(sql, place);
  const now = [...was.filter((x) => !ids.includes(x.id)), { id, text, place }];
  if (now.some((x) => theirs(x) && fit(was).includes(line(x)) && !fit(now).includes(line(x))))
    return `Not saved yet: ${place} is full, and an older rule would stop being sent. First merge the closest two below into one shorter rule that keeps what both say, or move one to the narrower place it is about (add_preference with replaces, said from one of them), then save this again. It holds:\n${list(was)}`;
  const gone = old.map((o) => ({ type: 'pref.remove' as const, id: o.id, at, by: id }));
  await commit(sql, archive, { type: 'pref.add', id, text, at, place, said: r.said }, ...gone);
  settle(r.session_id);
  return `Saved as ${id}, sent from the next message. ${place} now holds:\n${list(now)}\nIf two say the same or the opposite, save one that replaces both.`;
}
