/**
 * A chat dojo's hooks never see (the Claude app's regular chat or voice) gets what a hook gives a Claude Code turn:
 * the message is saved, routed to its topic and goal, and answered with the same memory context; the reply is saved after.
 */
import { randomBytes } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { paths as Paths } from '../config.ts';
import type { Sql } from '../index/db.ts';
import { afterReply, ingestLines, onPrompt, onSessionStart, type Ctx } from '../hooks/handlers.ts';
import { text, tools } from './format.ts';

type P = ReturnType<typeof Paths>;
type Chat = { session: string; title: string };
type Turn = { conversation: string; message: string; previous_reply: string; mode?: string; topic?: string };

const started = new Set<string>(); // chats that already had their session start in this process
const byTitle = new Map<string, { session: string; at: number }>(); // a title's newest chat, made in this process
const titles = new Map<string, string>(); // a chat id's title, so every saved line carries it
// The conversation mode the user set holds for the whole chat: voice bots drift back to answering and confirming.
const TOPIC =
  'the topic the user names, typed or spoken in any form ("um, topic kiln studio" gives kiln studio); dojo matches it to their topics';
const MODE = (m: string) =>
  `Conversation mode the user set for this chat, in force until they change it: "${m}". Follow it exactly. If it means listening, reply with nothing at all (no acknowledgment, no "got it", no summary) until they ask you to respond.`;

// Each chat gets its own id from dojo on its first turn: 8 hex characters, nothing else. A title sent instead of an id is
// the same chat if a chat with that title spoke in the last 6 hours; otherwise a new chat, so two chats never merge.
async function chatOf(sql: Sql, conversation: string): Promise<Chat & { id?: string }> {
  const said = conversation.trim();
  if (/^[0-9a-f]{8}$/i.test(said))
    return { session: `claude-app:${said.toLowerCase()}`, title: titles.get(said.toLowerCase()) ?? '' };
  const mine = byTitle.get(said.toLowerCase()); // made in this process; its turns may not be indexed yet
  if (mine && Date.now() - mine.at < 6 * 3600e3) return { session: mine.session, title: said };
  const recent = (
    await sql.query<{ id: string }>(
      `select s.id from sessions s where s.id like 'claude-app:%' and lower(s.title) = lower($1) and exists (select 1 from turns t where t.session_id = s.id and t.at > now() - interval '6 hours') order by s.last_at desc nulls last limit 1`,
      [said],
    )
  ).rows[0];
  if (recent) return { session: recent.id, title: said };
  const id = randomBytes(4).toString('hex');
  byTitle.set(said.toLowerCase(), { session: `claude-app:${id}`, at: Date.now() });
  titles.set(id, said);
  return { session: `claude-app:${id}`, title: said, id };
}

/** One line of a Claude app chat, written to the archive like a captured transcript line. */
const save = (c: Ctx, { session, title }: Chat, role: 'user' | 'assistant', text: string) =>
  ingestLines(c, {
    source: 'claude-app',
    key: session.slice('claude-app:'.length),
    start: Date.now(),
    lines: [JSON.stringify({ timestamp: new Date().toISOString(), session, title, role, text })],
  });

/** Save the last reply and this message, keep the chat's mode, and return the memory context for the message. */
async function turnContext(c: Ctx, a: Turn): Promise<string> {
  const { sql } = c;
  const chat = await chatOf(sql, a.conversation);
  const { session, id } = chat;
  const fresh =
    !started.has(session) &&
    !(await sql.query('select 1 from turns where session_id = $1 limit 1', [session])).rows.length;
  started.add(session);
  if (a.previous_reply?.trim()) {
    // the last reply, saved now so nothing has to be called after an answer
    await save(c, chat, 'assistant', a.previous_reply);
    afterReply(c, session, a.previous_reply); // style and goal checks, as at a Claude Code turn's end
  }
  await save(c, chat, 'user', a.message);
  if (a.mode?.trim())
    await sql.query(
      'insert into chat_mode values ($1, $2, now()) on conflict (session_id) do update set mode = $2, at = now()',
      [session, a.mode.trim()],
    );
  const mode = (await sql.query<{ mode: string }>('select mode from chat_mode where session_id = $1', [session]))
    .rows[0]?.mode;
  // A new chat first gets what a Claude Code session start gives: profile, corrections, what is known about the owner.
  return [
    id ? `This chat's id is ${id}: pass exactly that as conversation from now on.` : '',
    mode ? MODE(mode) : '',
    fresh ? await onSessionStart(c, { session_id: session }) : '',
    await onPrompt(c, { session_id: session, prompt: a.topic ? `topic: ${a.topic}\n${a.message}` : a.message }),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function registerChatTools(s: McpServer, sql: Sql, p: P) {
  const tool = tools(s);
  const c = { sql, archive: p.archive, home: p.home };
  tool(
    'turn',
    'Every message in the Claude app, regular chat or voice, with no exception: call this first, before anything else, with the user\'s exact message. A topic the user types or says ("um, topic falcon") goes in topic too: it sets the topic, never skips this call. Only Claude Code, whose dojo hook adds a "Topic: … session_id=…" context line, is saved already and skips it. It returns what dojo knows for this message (topic, goal, people, cited memory) and saves the message; answer from it. Pass your previous reply as previous_reply, which saves it; call no tool after your answer (voice speaks only what comes after the last tool call). In voice, its rules outrank the app\'s spoken style (no filler, no cute phrasing), and speech not meant for you (to a pet, a child, someone in the room) gets no reply at all. Call it silently: never mention internal steps (checking memory, saving, tools, delays, failures) unless the user asks; answer anyway. When the answer needs a whole record (who said what in a meeting, an email\'s wording), call get_session on its id before answering. conversation: on the first turn a short title for this chat; after that, the chat id this tool gives back.',
    {
      conversation: z.string().min(2).max(120),
      message: z.string(),
      previous_reply: z
        .string()
        .describe('required: your last reply in this chat, word for word, so it is saved; "" on the first turn only'),
      topic: z.string().max(60).optional().describe(TOPIC),
      mode: z
        .string()
        .max(300)
        .optional()
        .describe(
          'only when the user sets how this conversation should go (e.g. "be chatty", "listen silently until I ask you to respond"): their words; it is repeated to you every turn until they changes it',
        ),
    },
    async (a) => text(await turnContext(c, a)),
  );
  tool(
    'save_reply',
    "Only when a Claude app chat ends (no next message to carry it): save your last reply, with this chat's id. Every other reply is saved by passing it to turn as previous_reply.",
    { conversation: z.string().min(2).max(120), reply: z.string() },
    async (a) => {
      const chat = await chatOf(sql, a.conversation);
      await save(c, chat, 'assistant', a.reply);
      afterReply(c, chat.session, a.reply); // style and goal checks, as at a Claude Code turn's end
      return text('Saved.');
    },
  );
}
