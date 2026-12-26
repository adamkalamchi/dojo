import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { openArchive } from '../archive/store.ts';
import { persona, type paths as Paths } from '../config.ts';
import type { Sql } from '../index/db.ts';
import { hybridSearch } from '../index/hybrid.ts';
import { scopeOf } from '../graph/query.ts';
import { indexStats, recentSessions, sessionTurns } from '../index/query.ts';
import { fmtHits, fmtSession, fmtSessions, text, tools } from './format.ts';
import { cleanOf, showClean } from '../memory/clean.ts';
import { registerMemoryTools } from './memory-tools.ts';
import { registerGuideTool, registerPrefTools, registerTopicTools } from './topic-tools.ts';
import { registerGraphTools } from './graph-tools.ts';
import { registerActTools } from './act-tools.ts';
import { spendByJob, workSplit } from '../llm/budget.ts';
import { namesStatus } from '../privacy.ts';
import { CHAT } from '../index/providers.ts';
import { registerChatTools } from './chat-tools.ts';
import { registerAppTools } from './app-tools.ts';
import { apps } from '../apps.ts';
import { registerPeopleTools } from './people-tools.ts';

type P = ReturnType<typeof Paths>;

/**
 * What every client loads once when it connects (Claude Code, the Claude apps, any MCP client), with or without dojo's
 * hooks: who to be, and how dojo is built, so an architecture question goes to the right place.
 */
const INSTRUCTIONS = [
  'How dojo works: Macs capture chats and Apple data into an append-only archive in S3; the cloud server pulls it, adds API ' +
    'sources (mail, calendar, meetings), keeps a searchable index and serves these tools. Decisions are archive events. ' +
    'For anything about the user, search and about first. For how dojo itself is built, shipped or run, read CLAUDE.md and ' +
    'MAP.md in the dojo repo; the build board (board, card) holds the work in progress. To explain or teach dojo (memory, ' +
    'topics, threads, goals, decisions, preferences, environments, privacy, billing), answer from about("dojo:"). A Claude Code ' +
    'session with no dojo "Topic: … session_id=…" line, or a new Claude account, follows about("dojo:new-account") for SERVER.',
  'In the Claude app, regular chat or voice, before every reply with no exception (a topic the user types or says, "topic falcon", sets ' +
    'the topic, never skips this; only Claude Code, whose dojo hook adds a "Topic: … session_id=…" line, is saved already): call turn ' +
    "with the user's message and your previous reply, answer from what it returns, call no tool after your answer. That is how the " +
    'chat gets its topic, goal and memory, and becomes memory itself. All of this is silent: never mention internal steps (checking memory, saving, tools, delays) unless the user asks.',
].join('\n\n');

/** Every capability is an MCP tool. The product map is generated from these registrations. `host` is the address the
 * client reached, taken from its request: a lookup here would run on every request. */
export function buildServer(sql: Sql, p: P, host = ''): McpServer {
  const how = INSTRUCTIONS.replace('SERVER', `https://${host}`);
  const s = new McpServer({ name: 'dojo', version: '0.1.0' }, { instructions: `${persona()}\n\n${how}` });
  registerSearchTool(s, sql);
  registerChatTools(s, sql, p);
  registerRecordTools(s, sql, p);
  registerTopicTools(s, sql, p.archive, p.home);
  registerPeopleTools(s, sql, p.archive);
  registerPrefTools(s, sql, p.archive);
  registerGuideTool(s, sql, p.archive);
  registerMemoryTools(s, { sql, archive: p.archive, home: p.home });
  registerGraphTools(s, sql, p.archive);
  registerActTools(s, sql, p.home, p.archive);
  registerAppTools(s, sql, p.archive);
  for (const a of apps) a.tools?.(s, { sql, home: p.home });
  return s;
}

/** One search across every source, optionally within one person's or one conversation's threads. */
function registerSearchTool(s: McpServer, sql: Sql) {
  const tool = tools(s);
  tool(
    'search',
    "The owner's whole memory, by meaning and keywords at once: every AI chat, email, calendar event, meeting transcript, text message, note, contact and document. Call it first for any question about the owner's life, work, people, plans or past, and search across everything by default; never ask which source to check. Use provider only when the owner names a source. Returns snippets with session ids for get_session. In the Claude app (chat or voice), call turn first instead: it returns this and more, and saves the chat.",
    {
      query: z.string().describe('words or "quoted phrase"; -word excludes'),
      provider: z
        .string()
        .optional()
        .describe(
          'claude-code, codex, cursor, claude, gpt, gemini, imported, email, calendar, granola, imessage, whatsapp …',
        ),
      since: z.string().optional().describe('ISO date'),
      until: z.string().optional().describe('ISO date'),
      limit: z.number().int().min(1).max(50).optional(),
      within: z
        .string()
        .optional()
        .describe(
          "only one person's texts, email and meetings (name, email or phone), or one conversation (session id or group name)",
        ),
    },
    async ({ within, ...a }) => {
      const scope = within ? await scopeOf(sql, within) : null;
      if (within && !scope) return text(`Nothing matches "${within}".`);
      const hits = fmtHits(await hybridSearch(sql, { ...a, sessions: scope?.sessions }));
      return text(scope ? `Within ${scope.label}, ${scope.sessions.length} threads:\n${hits}` : hits);
    },
  );
}

/** Reading records: one in full, the newest chats, or what the archive holds. */
function registerRecordTools(s: McpServer, sql: Sql, p: P) {
  const tool = tools(s);
  tool(
    'get_session',
    'Read one record by id (a chat, meeting, email thread, document), its turns in order. A long record starts with its card (what it was and why it matters); read past the card only when the question needs the exact words, and in Claude Code do that in a subagent so the full text stays out of the conversation.',
    {
      session_id: z.string(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      at: z.coerce
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'character to start each turn from: a long turn is shown 4,000 characters at a time, and the next "at" is given',
        ),
    },
    async (a) => text(await readRecord(sql, a)),
  );
  tool(
    'recent_sessions',
    'List chat sessions, newest first, optionally filtered by provider or title text.',
    {
      provider: z.string().optional(),
      title: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async (a) => text(fmtSessions(await recentSessions(sql, a))),
  );
  tool(
    'archive_status',
    'Counts of raw records captured per source and of searchable turns per provider.',
    {},
    async () => text(await statusText(sql, p)),
  );
}

type RecordPage = { session_id: string; offset?: number; limit?: number; at?: number };

/** A record's turns, its card and cleaned facts first when it has them (only on the first page). */
async function readRecord(sql: Sql, { session_id: id, offset, limit, at = 0 }: RecordPage): Promise<string> {
  const m = new Map(
    offset || at
      ? []
      : (
          await sql.query<{ subject: string; text: string }>(
            'select subject, text from memories where subject = any($1)',
            [[`record:${id}`, cleanOf(id)]],
          )
        ).rows.map((r) => [r.subject, r.text]),
  );
  const card = m.get(`record:${id}`),
    clean = m.get(cleanOf(id));
  return [
    card && `Card (written from the cleaned facts):\n${card}\n`,
    clean && `Cleaned facts (each with the record's words):\n${showClean(JSON.parse(clean))}\n`,
    fmtSession(await sessionTurns(sql, id, offset, limit), at),
  ]
    .filter(Boolean)
    .join('\n');
}

/** How each chat thread got its topic: the owner's word, a model's confident pick, a folder rule or the old default, or none yet. */
const filingStats = async (sql: Sql) =>
  (
    await sql.query<{ how: string; n: number }>(
      `select case when f.session_id is null then 'unfiled' when f.how = 'rule' and i.session_id is not null then 'model' when f.how = 'rule' then 'folder or old default' else f.how end how, count(*)::int n
   from sessions s left join filing f on f.session_id = s.id left join inferred i on i.session_id = s.id and i.confident
   where s.provider = any($1) group by 1 order by 2 desc`,
      [CHAT],
    )
  ).rows;

async function statusText(sql: Sql, p: P): Promise<string> {
  const a = openArchive(p.archive);
  const raw = a.stats();
  a.close();
  // independent queries, run at once on the pool: the answer waits for the slowest, not their sum
  const [idx, filing, names] = await Promise.all([indexStats(sql), filingStats(sql), namesStatus(sql)]);
  return [
    'Raw archive (never deleted):',
    ...raw.map((r) => `  ${r.source}: ${r.n} records, latest ${r.last_at?.slice(0, 10) ?? '?'}`),
    'Searchable turns:',
    ...idx.map((r) => `  ${r.provider}: ${r.turns} turns in ${r.sessions} sessions, ${r.first} to ${r.last}`),
    'Chat threads by how their topic was chosen (owner, model, folder or old default; unfiled):',
    ...filing.map((r) => `  ${r.how}: ${r.n}`),
    names,
    'Model spend, last 7 days (by job):',
    `  paid work: ${JSON.stringify(workSplit(p.home, new Date(Date.now() - 7 * 864e5).toISOString()))} USD (rework: an input paid for before)`,
    ...spendByJob(p.home),
  ].join('\n');
}
