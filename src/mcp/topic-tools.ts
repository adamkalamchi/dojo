import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { driveId, openDrive } from '../act/drive.ts';
import type { Sql } from '../index/db.ts';
import { GUIDE_NAME, guideWrite } from '../persona/style.ts';
import { sessionTurns } from '../index/query.ts';
import { commit } from '../topics/apply.ts';
import { fileSession, newFact } from '../topics/events.ts';
import { listTopics, resumeTopic } from '../topics/query.ts';
import { findTopic, type TopicRef } from '../topics/route.ts';
import { setGoal } from '../threads/hooks.ts';
import { SET_GOAL_DESCRIPTION, USE_CASE_NAMES } from '../threads/usecases.ts';
import { day, now, text, tools } from './format.ts';

// The named topic handed to fn, or a pointer to list_topics when no topic has that name.
export async function onTopic(sql: Sql, name: string, fn: (t: TopicRef) => Promise<ReturnType<typeof text>>) {
  const t = await findTopic(sql, name);
  return t ? fn(t) : text(`No topic "${name}". Use list_topics.`);
}

export function registerTopicTools(s: McpServer, sql: Sql, archive: string, home: string) {
  registerTopicReadTools(s, sql);
  registerTopicWriteTools(s, sql, archive);
  registerGoalTool(s, sql, archive, home);
}

// Topics listed, and one resumed cold.
function registerTopicReadTools(s: McpServer, sql: Sql) {
  const tool = tools(s);
  tool('list_topics', 'List topics with session and fact counts, most recently active first.', {}, async () =>
    text(
      (await listTopics(sql))
        .map(
          (t) =>
            `${t.slug}${t.parent ? ` (${t.parent})` : ''}: ${t.sessions} sessions, ${t.facts} facts, last ${day(t.last_at)}`,
        )
        .join('\n') || 'No topics.',
    ),
  );
  tool(
    'resume_topic',
    'Resume a topic cold: its memory, newest cited facts, and recent sessions with their last prompt.',
    { topic: z.string().describe('slug, name or alias') },
    async (a) => onTopic(sql, a.topic, async (t) => text(fmtResume(await resumeTopic(sql, t.slug)))),
  );
}

// A fact kept on a topic, and a session filed under one.
function registerTopicWriteTools(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'remember',
    'Save a durable fact or decision to a topic, cited to the current session. Use for conclusions worth keeping.',
    { topic: z.string(), fact: z.string().min(3), session_id: z.string().optional() },
    async (a) =>
      onTopic(sql, a.topic, async (t) => {
        await commit(sql, archive, newFact(t.slug, a.fact, a.session_id));
        return text(`Saved to ${t.slug}.`);
      }),
  );
  tool(
    'file_session',
    'File (or move) a chat session under a topic. Explicit filing always wins over rules.',
    { session_id: z.string(), topic: z.string() },
    async (a) =>
      onTopic(sql, a.topic, async (t) => {
        await commit(sql, archive, fileSession(a.session_id, t.slug));
        return text(`Session filed under ${t.slug}.`);
      }),
  );
}

function registerGoalTool(s: McpServer, sql: Sql, archive: string, home: string) {
  const tool = tools(s);
  tool(
    'set_goal',
    SET_GOAL_DESCRIPTION,
    {
      session_id: z.string().min(8),
      goal: z.string().min(5).max(400),
      change: z.enum(['refine', 'new']),
      use_case: z.enum(USE_CASE_NAMES),
    },
    async (a) => {
      await setGoal({ sql, archive, home }, a.session_id, {
        goal: a.goal,
        by: 'agent',
        change: a.change,
        use: a.use_case,
      });
      return text(`Goal set (${a.use_case}): ${a.goal}`);
    },
  );
}

function fmtResume(r: Awaited<ReturnType<typeof resumeTopic>>): string {
  if (!r.topic) return 'No such topic.';
  const out = [`# ${r.topic.name} (${r.topic.slug})`];
  out.push(r.topic.memory ? `\n## Memory (${day(r.topic.memory_at)})\n${r.topic.memory}` : '\n## Memory\n(none yet)');
  out.push('\n## Facts', ...(r.facts.length ? r.facts.map((f) => `- ${day(f.at)} ${f.text}`) : ['(none yet)']));
  out.push(
    '\n## Recent sessions',
    ...(r.sessions.length
      ? r.sessions.map(
          (s) =>
            `- ${day(s.last_at)} ${s.provider} ${s.title ?? '(untitled)'} id=${s.id}${s.last_prompt ? `\n  last: ${s.last_prompt.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`,
        )
      : ['(none)']),
  );
  return out.join('\n');
}

/** The owner's standing corrections, oldest first, sent at the start of every session; with `since`, only those added after it (what a compiled profile has not absorbed). */
export async function activePrefs(sql: Sql, since: string | null = null) {
  return (
    await sql.query<{ id: string; text: string }>(
      'select id, text from prefs where removed_at is null and ($1::timestamptz is null or at > $1) order by at',
      [since],
    )
  ).rows;
}

export function registerPrefTools(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'add_preference',
    'Save a standing correction or preference from the user ("don\'t do X", "always Y"). It applies to every future session on every device. One short imperative sentence.',
    { preference: z.string().min(5).max(400) },
    async (a) => {
      await commit(sql, archive, {
        type: 'pref.add',
        id: randomUUID().slice(0, 8),
        text: a.preference.trim(),
        at: now(),
      });
      return text('Saved. It applies from the next message on.');
    },
  );
  tool('list_preferences', "List the user's standing preferences with their ids.", {}, async () =>
    text((await activePrefs(sql)).map((p) => `${p.id}: ${p.text}`).join('\n') || 'None yet.'),
  );
  tool(
    'remove_preference',
    'Retire a standing preference by id (it stays in the archive as history).',
    { id: z.string() },
    async (a) => {
      await commit(sql, archive, { type: 'pref.remove', id: a.id, at: now() });
      return text(`Removed ${a.id}.`);
    },
  );
}

/** Whether a sample opens, so no guide cites a text that is not there (that the user wrote it is the agent's to judge,
 * from reading it): any record get_session reads (an email, a text thread, a document, a meeting, a chat, all kept as
 * sessions), or a file their Google accounts open (its details only are asked; null, never a throw, when none can). */
const exists = async (sql: Sql, ref: string) =>
  !!(await sessionTurns(sql, ref, 0, 1)).session || (!!driveId(ref) && !!(await openDrive(driveId(ref)!)));

/** How the user writes, corrected in the thread where they say it is off. */
export function registerGuideTool(s: McpServer, sql: Sql, archive: string) {
  tools(s)(
    'save_guide',
    'Replace the guide for one kind of the user\'s writing, when they say a draft in it is off ("that is not how I write") or give you samples of it. Write it from texts they wrote themself, read in full and measured (sentence and paragraph length, how one idea leads to the next), never from an older guide or a summary; carry over what they said about it. It is used from the next draft on, in every session.',
    {
      name: z.string().regex(GUIDE_NAME).describe('"voice", "check", "structure/<kind>" or "formatting/<where>"'),
      guide: z.string().min(40).max(16_000).describe('Markdown: how they write it, with short quotes from the samples'),
      samples: z
        .array(z.string().min(5).max(200))
        .min(1)
        .max(8)
        .describe('the texts it was written from: Drive links or record ids'),
    },
    async (a) => {
      for (const ref of a.samples)
        if (!(await exists(sql, ref))) throw new Error(`${ref} does not open, or Google is down`);
      await commit(sql, archive, guideWrite(a.name, a.guide, a.samples, now()));
      return text(`Saved ${a.name}. It is used from the next draft on.`);
    },
  );
}
