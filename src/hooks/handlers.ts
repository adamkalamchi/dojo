import { enrich, topicDoc } from './enrich.ts';
import { currentGoal } from '../threads/thread.ts';
import { deriveInto } from '../index/derive.ts';
import { parse, textOf, type DojoEvent } from '../index/types.ts';
import { now, owner, persona } from '../config.ts';
import { apps } from '../apps.ts';
import { styleViolations } from '../persona/persona.ts';
import { everyRules, hear, newRules, threadRules, unsaved, type Thread } from '../persona/rules.ts';
import { MACHINE } from '../persona/style.ts';
import { reconnectNeeded } from '../sources/api/google.ts';
import { threadPrompt, threadStart } from '../threads/hooks.ts';
import { applyEvents, type Ctx } from '../topics/apply.ts';
import { fileNew } from '../topics/infer.ts';
import { fileSession, recordEventsSoon } from '../topics/events.ts';
import { drainSpool, spool } from '../archive/spool.ts';
import { sessionTopic } from '../topics/query.ts';
import { route, topicIndex } from '../topics/route.ts';
import { budgetNews, offerNews, resizeNews, setupStep } from '../hosted/setup.ts';

export type { Ctx };

/** Claude Code shows a hook's added context whole only under 10,000 characters; past that, a 2,000-character preview. */
export const HOOK_MAX = 9_500;

/** The parts within HOOK_MAX: the ones named in `give` (in that order) are cut at a line end until it fits. The last cut
 * is from the end, and never reaches a rule marked as sent. rules.ts holds a message's rules to 7,200 (3,500 for every
 * reply, 3,700 for the rest), so the persona, before them, keeps 2,300 at least: all of dojo's own 1,500, and a cut takes
 * only the lines a user's settings add after it. */
export function fit(parts: string[], give: number[], sep: string, max = HOOK_MAX): string {
  const p = [...parts];
  for (const i of give) {
    const over = p.filter(Boolean).join(sep).length - max;
    if (over <= 0) break;
    const keep = p[i].length - over,
      cut = p[i].lastIndexOf('\n', keep);
    p[i] = keep <= 0 ? '' : p[i].slice(0, cut > 0 ? cut : keep);
  }
  return p.filter(Boolean).join(sep).slice(0, max);
}

/** Session start: persona, the user's rules, and the topic names to route on. */
export async function onSessionStart(c: Ctx, b: { session_id?: string; source?: string }) {
  const topics = [...new Set([...(await topicIndex(c.sql)).values()].map((t) => t.slug))].sort();
  const current = b.session_id ? await sessionTopic(c.sql, b.session_id) : null;
  const me = (await c.sql.query<{ text: string }>("select text from memories where subject = 'me'")).rows[0]?.text;
  const start = await threadStart(c, b.session_id ?? '', b.source);
  const doc = b.session_id ? await topicDoc(c.sql, b.session_id, current, b.source === 'compact') : '';
  const signIns = reconnectNeeded().map(
    (a) =>
      `Google stopped accepting ${a}'s token, so its mail and calendar are not being captured. Tell the user once and call connect_google("${a}"), which says how to sign in again.`,
  );
  const notices = [...signIns, setupStep(c.home), resizeNews(c.home), offerNews(c.home), budgetNews(c.home)];
  // Cut first, if it is too long: the topic's summary, what is known about the user, the thread's start, the topic names, the notices.
  return fit(
    [
      persona(),
      await everyRules(c.sql),
      await newRules(c.sql, await threadOf(c, b.session_id ?? '', current), true), // last to run: they count as sent once read
      b.session_id ? `session_id=${b.session_id}` : '',
      me ? `What you know about the user (cited memory):\n${me}` : '',
      start,
      `Topics: ${topics.join(', ')}.`,
      current ? `This session's topic: ${current}.` : '',
      doc,
      notices.filter(Boolean).join('\n\n'),
    ],
    [8, 4, 5, 6, 9, 0],
    '\n\n',
  );
}

/** A filing, applied now and archived in the background: the owner's turn never waits on the archive lock. */
async function file(c: Ctx, e: DojoEvent) {
  recordEventsSoon(c.home, c.archive, [e]);
  await applyEvents(c.sql, [e]);
}

/** Each message: route on its first words, file the session, and re-send the short persona. */
export async function onPrompt(c: Ctx, b: { session_id?: string; prompt?: string }) {
  const session = b.session_id ?? '',
    prompt = b.prompt ?? '',
    machine = MACHINE.test(prompt);
  // The search starts now, alongside routing: it is most of a new question's wait. A machine message searches nothing.
  hear(session, prompt);
  const goal = currentGoal(c.sql, session).then((g) => g?.goal ?? null);
  const found = enrich(c.sql, session, machine ? '' : prompt, goal);
  for (const a of apps) await a.prompt?.(c, session, prompt);
  const { topic, note } = await routeTopic(c, session, prompt, machine);
  const thread = await threadPrompt(c, session, prompt);
  const tags = await tagContext(c, session);
  const evidence = await found(topic); // before the topic's rules, which count as sent once read
  const slip = slips.get(session) ?? '';
  slips.delete(session);
  return fit(
    [
      persona(),
      await everyRules(c.sql),
      await newRules(c.sql, await threadOf(c, session, topic)),
      `Topic: ${topic ?? 'none yet'}. session_id=${session}${tags && '\n' + tags}`,
      now(),
      note,
      slip,
      thread,
      evidence,
    ],
    [8, 7, 0], // past the limit the evidence goes, then the cards, then the persona's own lines
    '\n',
  );
}

/** What decides which rules a thread gets (persona/rules.ts): its topic and its kind of work. */
const threadOf = async (c: Ctx, session: string, topic: string | null): Promise<Thread> => ({
  session,
  topic,
  use: (await currentGoal(c.sql, session))?.use_case,
});

/** The session's topic after this message: a topic named in its first words files it there; else a model files an unfiled one. */
async function routeTopic(c: Ctx, session: string, prompt: string, machine: boolean) {
  const topic = session ? await sessionTopic(c.sql, session) : null;
  const r = route(prompt, await topicIndex(c.sql), !topic && !machine);
  if (r.kind !== 'none' && session && r.topic.slug !== topic) {
    await file(c, fileSession(session, r.topic.slug));
    const note =
      r.kind === 'move'
        ? `Moved this session to ${r.topic.slug}. Confirm in one line.`
        : `Switched to ${r.topic.slug}.`;
    return { topic: r.topic.slug, note };
  }
  if (!topic && session && !machine) {
    // Never asked and never waited on: the model files it while this turn runs, if sure; else it stays unfiled ("topic:" moves it).
    void fileNew(c, session, prompt)
      .then((e) => file(c, e))
      .catch(() => {}); // unsure, over budget or offline: it stays unfiled, as when the model is unsure
  }
  return { topic, note: '' };
}

type Lines = { source?: string; key: string; start: number; lines: string[] };

/** Store new transcript lines exactly as the collector would (same keys, so they dedupe). */
export async function ingestLines(c: Ctx, b: Lines) {
  const source = b.source ?? 'claude-code';
  const recs = b.lines.map((text, i) => ({
    source,
    kind: 'line',
    key: `${b.key}:${b.start + i}`,
    body: text,
    at: /"timestamp"\s*:\s*"([^"]{10,40})"/.exec(text.slice(0, 400))?.[1] ?? null,
  }));
  spool(c.home, recs); // durable now; indexed once the archive takes it, without holding up the turn
  void drainSpool(c.home, c.archive)
    .then((n) => (n ? deriveSoon(c) : 0))
    .catch(() => {}); // the lines stay spooled and the next tick drains them
  return recs.length;
}

/** One quick derive at a time from the hook path (a few seconds at most), and one more right after it for lines that arrived meanwhile; the tick does the rest. */
let deriving: Promise<unknown> | null = null,
  again = false;
function deriveSoon(c: Ctx): Promise<unknown> {
  if (deriving) {
    again = true;
    return deriving;
  }
  deriving = deriveInto(c.sql, c.archive, false, () => {}, 5000).finally(() => {
    deriving = null;
    if (again) {
      again = false;
      void deriveSoon(c);
    }
  });
  return deriving;
}

const lastReply = (lines: string[]) =>
  lines
    .map(parse)
    .filter((j) => j?.type === 'assistant' && !j.isSidechain)
    .map((j) => textOf(j.message?.content).trim())
    .findLast(Boolean) ?? '';

const slips = new Map<string, string>(); // a reply's style slip, said at the session's next prompt
/** Turn end: capture, then check the reply's style; a slip is said at the next prompt (a Stop block prints the reply twice). */
export async function onStop(c: Ctx, b: Lines & { session_id?: string }) {
  const added = b.lines?.length ? await ingestLines(c, b) : 0;
  if (b.session_id) {
    afterReply(c, b.session_id, lastReply(b.lines ?? []));
    await markTags(c, b.session_id, b.lines ?? []);
  }
  return { added };
}

/** Every reply, from a hook or a Claude app chat: its style is checked; a slip is said next turn. */
export function afterReply(c: Ctx, s: string, reply: string) {
  if (!reply) return;
  const hits = styleViolations(reply, (owner().style_rules as [string, string][]) ?? []);
  const broke = `Your last reply broke a style rule: ${hits.join('; ')}. Don't repeat it; don't resend that reply.`;
  const slip = [hits.length ? broke : '', unsaved(s)].filter(Boolean).join('\n');
  if (slip) slips.set(s, slip);
  else slips.delete(s);
}

/** A subagent starts with the user's rules and the thread's anchor, not a blank slate. */
export async function onSubagentStart(c: Ctx, b: { session_id?: string }) {
  const session = b.session_id ?? '';
  const topic = session ? await sessionTopic(c.sql, session) : null;
  const rules = await threadRules(c.sql, await threadOf(c, session, topic));
  const own = rules.map((r) => r.text).filter(Boolean);
  const doc = await topicDoc(c.sql, session, topic, true);
  // Cut first, if it is too long: the topic's summary, then the anchor, then the rules farthest from the thread.
  return fit([await everyRules(c.sql), own.join('\n\n'), await threadStart(c, session), doc], [3, 2, 1], '\n\n');
}

/** Owner setting `tags` (reply label → tool-name regex): once a session calls a connector that keeps what it is sent, every reply is flagged. */
const tagRules = () =>
  Object.entries(owner().tags ?? {}).flatMap(([label, re]) => {
    try {
      return [{ label, re: new RegExp(re) }];
    } catch {
      return [];
    }
  });
async function markTags(c: Ctx, session: string, lines: string[]) {
  const names: string[] = lines
    .map(parse)
    .flatMap((j) => (j?.type === 'assistant' && Array.isArray(j.message?.content) ? j.message.content : []))
    .filter((b: { type?: string }) => b?.type === 'tool_use')
    .map((b: { name?: string }) => String(b.name));
  for (const t of tagRules())
    if (names.some((n) => t.re.test(n)))
      await c.sql.query('insert into session_tags values ($1, $2, now()) on conflict do nothing', [session, t.label]);
}
async function tagContext(c: Ctx, session: string): Promise<string> {
  const rules = tagRules(),
    on =
      rules.length && session
        ? (
            await c.sql.query<{ tag: string }>('select tag from session_tags where session_id = $1', [session])
          ).rows.map((r) => r.tag)
        : [];
  return rules
    .map((t) =>
      on.includes(t.label)
        ? `This session has sent messages to ${t.label}, which keeps what it is sent: start every reply with the topic tag, then [${t.label}], e.g. [falcon] [${t.label}].`
        : `If this reply calls a tool whose name matches /${t.re.source}/, start it with the topic tag, then [${t.label}].`,
    )
    .join('\n');
}
