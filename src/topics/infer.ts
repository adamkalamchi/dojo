import { z } from 'zod';
import type { Sql } from '../index/db.ts';
import type { DojoEvent } from '../index/types.ts';
import { costUsd, requireBudget, recordCall } from '../llm/budget.ts';
import { ask, refused, type Model, type Usage } from '../llm/models.ts';
import { commit, type Ctx } from './apply.ts';
import { route, topicIndex } from './route.ts';
import { CHAT, MEETINGS } from '../index/providers.ts';

export type Pick = { topic: string | null; confident: boolean; model?: Model; usage: Usage };
export type Classifier = { pick(topics: string, session: string): Promise<Pick> };

const Out = z.object({
  topic: z.string().describe('one slug from the list, or "none"'),
  confident: z.boolean().describe('true only if the session is clearly about that topic'),
});

/** The small tier, structured output; the topic list is the cached system prompt. */
export function haikuClassifier(): Classifier {
  return {
    async pick(topics, session) {
      const a = await ask('small', Out, {
        job: 'topics',
        maxTokens: 200,
        prompt: session,
        system: `File the conversation under one topic of the user's life. Pick the most specific topic whose description fits; "none" if none clearly does (tests, warm-ups and one-off trivia are none).\nTopics (slug: name, parent — description):\n${topics}`,
      });
      if (!a) throw new Error('topics: reply did not fit'); // recorded as no topic, not retried
      return {
        topic: a.object.topic !== 'none' ? a.object.topic : null,
        confident: a.object.confident,
        model: a.model,
        usage: a.usage,
      };
    },
  };
}

/**
 * Threads to file by what they say: unfiled ones, and ones filed only by a guess (the folder they were opened in,
 * or the default topic the hook gives a thread that names none). A topic the owner named, in their first words or
 * in chat, or one already decided by content, is never reconsidered.
 */
async function toFile(sql: Sql, limit: number) {
  const index = await topicIndex(sql);
  const { rows } = await sql.query<{ id: string; text: string; first: string | null }>(
    `select s.id, left(coalesce(s.title, '') || E'\\n' || coalesce((select string_agg(left(t.text, 500), E'\\n') from (
        select text from turns t where t.session_id = s.id and t.role in ('user', 'doc') order by t.at nulls last limit 3) t), ''), 1500) text,
       (select left(t.text, 200) from turns t where t.session_id = s.id and t.role = 'user' order by t.at nulls last limit 1) first
     from sessions s left join filing f on f.session_id = s.id
     where (f.session_id is null or f.how = 'rule')
       and not exists (select 1 from inferred i where i.session_id = s.id)
       and (s.provider = any($1) or s.provider in (select source from source_specs)) -- chats, meetings, learned sources
       and (s.last_at is null or s.last_at <= now() - interval '30 minutes') -- a thread still going is filed when it pauses
       and exists (select 1 from turns t where t.session_id = s.id)
     order by s.last_at desc nulls last limit $2`,
    [[...CHAT, ...MEETINGS], limit],
  );
  return rows.filter((r) => route(r.first ?? '', index).kind === 'none'); // its first words named a topic: that stands
}

/** The topics a thread can be filed under, as the model sees them: the owner's own description of each; topics that hold
 * no chats (and whatever sits under them) are never offered. */
async function choices(sql: Sql) {
  const topics = (
    await sql.query<{ slug: string; name: string; parent: string | null; description: string | null }>(
      `select t.slug, t.name, t.parent, t.description from topics t left join topics p on p.slug = t.parent
     where t.retired_at is null and t.chats and coalesce(p.chats, true) order by t.slug`,
    )
  ).rows;
  return {
    known: new Set(topics.map((t) => t.slug)),
    list: topics
      .map(
        (t) =>
          `${t.slug}: ${t.name}${t.parent ? ` (under ${t.parent})` : ''}${t.description ? ` — ${t.description}` : ''}`,
      )
      .join('\n'),
  };
}

/**
 * A new thread whose first words name no topic: filed during its first turn by what it says, if the model is sure; else
 * it stays unfiled. Never a default, never a question. The caller archives the decision, so the thread is not judged again.
 */
export async function fileNew(
  c: { sql: Sql; home: string },
  session: string,
  text: string,
  cls = haikuClassifier(),
): Promise<DojoEvent> {
  if ((await c.sql.query('select 1 from inferred where session_id = $1', [session])).rows.length)
    throw new Error('judged already'); // once a thread: a thread left unfiled is not judged again on each turn
  requireBudget(c.home, 'topics', costUsd('claude-haiku-5-5', 700, 30));
  return decide(cls, await choices(c.sql), c.home, { id: session, text: text.slice(0, 1500) });
}

/**
 * File chat threads and meetings (only those: they feed each topic's memory document; the rest is found by search) with a model, budget-checked per call. Only confident picks of a
 * real topic are filed, replacing a guess (as archived events, never paid for twice); the rest stay unfiled.
 */
export async function inferTopics({ sql, archive, home }: Ctx, cls: Classifier, limit = 5000, log = console.log) {
  const topics = await choices(sql);
  let filed = 0;
  let pending: DojoEvent[] = [];
  // Every decision is archived, confident or not (a failed reply too), so no session is ever paid for twice.
  // Written every FLUSH decisions: the archive lock is shared with capture, so waiting on it per chunk stalls the job.
  const flush = async () => {
    if (pending.length) {
      await commit(sql, archive, ...pending);
      pending = [];
    }
  };
  const todo = await toFile(sql, limit);
  try {
    for (let i = 0; i < todo.length; i += PARALLEL) {
      const chunk = todo.slice(i, i + PARALLEL);
      requireBudget(home, 'topics', costUsd('claude-haiku-5-5', 700, 30) * chunk.length);
      const events = await Promise.all(chunk.map((s) => decide(cls, topics, home, s)));
      filed += events.filter((e) => e.type === 'topic.infer' && e.topic && e.confident).length;
      pending.push(...events);
      if (pending.length >= FLUSH) await flush();
    }
  } finally {
    await flush();
  } // what was decided before a refusal is kept
  log(`topics: filed ${filed}`);
  return filed;
}

const PARALLEL = 16;
const FLUSH = 256;

type Topics = Awaited<ReturnType<typeof choices>>;

/**
 * One conversation's decision. A malformed reply is recorded as "no topic", never fatal. The API refusing
 * (usage limit, outage, dropped connection) is not a decision: it stops the run and the thread is asked again next time.
 */
async function decide(
  cls: Classifier,
  { list, known }: Topics,
  home: string,
  s: { id: string; text: string },
): Promise<DojoEvent> {
  const at = new Date().toISOString();
  try {
    const p = await cls.pick(list, s.text);
    const model = p.model ?? 'claude-haiku-5-5';
    recordCall(home, 'topics', { ...p, model }, { session: s.id });
    const topic = p.topic && known.has(p.topic) ? p.topic : null;
    return { type: 'topic.infer', session: s.id, model, topic, confident: p.confident, at };
  } catch (e) {
    if (refused(e) || (e as { status?: number }).status) throw e; // every provider refused: ask again next run
    return { type: 'topic.infer', session: s.id, model: 'claude-haiku-5-5', topic: null, confident: false, at };
  }
}

/**
 * How often the model's filing agrees with the owner's own: threads they filed themselves ("topic:" or a move), judged by the
 * model from their first words as a new thread would be. Prints agreement, and how often the model was sure. Budget 'topics'.
 */
export async function filingAccuracy(sql: Sql, home: string, n = 100, cls = haikuClassifier()) {
  const { list, known } = await choices(sql);
  const rows = (
    await sql.query<{ id: string; topic: string; text: string }>(
      `select f.session_id id, f.topic, left(coalesce(s.title, '') || E'\n' || coalesce((select string_agg(left(t.text, 500), E'\n') from (
        select text from turns t where t.session_id = f.session_id and t.role = 'user' order by t.at nulls last limit 3) t), ''), 1500) text
     from filing f join sessions s on s.id = f.session_id where f.how = 'explicit' and s.provider = any($1) order by s.last_at desc nulls last limit $2`,
      [CHAT, n],
    )
  ).rows;
  let sure = 0,
    right = 0,
    wrongSure = 0;
  for (const r of rows) {
    requireBudget(home, 'topics', costUsd('claude-haiku-5-5', 700, 30));
    const p = await cls.pick(list, r.text.replace(/^\s*(topic\s*:\s*)?[\w-]+\s*:\s*/i, '')); // without the words that named it
    recordCall(home, 'topics', { ...p, model: p.model ?? 'claude-haiku-5-5' }, { kind: 'filing-eval' });
    const pick = p.topic && known.has(p.topic) ? p.topic : null;
    if (p.confident && pick) {
      sure++;
      if (pick === r.topic) right++;
      else wrongSure++;
    }
  }
  return { judged: rows.length, sure, right, wrongSure };
}
