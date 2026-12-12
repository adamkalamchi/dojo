import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShapeCompat } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { Hit, SessionRow } from '../index/query.ts';

// Tools that change nothing, marked read-only so a client can group them and run them without asking.
const READS =
  /^(about|app_data|archive_status|board|brave_search|costs|find_person|followup_context|get_session|graph_health|list_preferences|list_topics|read_drive|recall_as_of|recent_sessions|resume_topic|search)$/;

/** Registers a server's tools, each by name, what it does (the agent's only guide to it, and MAP.md's), its input and
 * its answer: every capability is a tool (SPEC rule 4). */
export const tools =
  (s: McpServer) =>
  <A extends ZodRawShapeCompat>(name: string, description: string, inputSchema: A, run: ToolCallback<A>) =>
    s.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: READS.test(name) } }, run);

export const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

/** A long answer cut to its first `max` characters, saying how long it was and how to ask for less. */
export const cut = (t: string, max: number, ask: string) =>
  t.length > max ? `${t.slice(0, max)}… cut at ${max} of ${t.length} characters: ${ask}` : t;

// The current time as an ISO string, the timestamp every archive event carries.
export const now = () => new Date().toISOString();

export const day = (v: string | Date | null) => (v ? new Date(v).toISOString().slice(0, 10) : '????-??-??');
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

export const fmtHits = (hits: Hit[]) =>
  hits
    .map(
      (h) =>
        `[${day(h.at)} ${h.provider}] ${h.title ?? '(untitled)'}  session=${h.session_id}\n  ${h.role}: ${clean(h.snippet)}`,
    )
    .join('\n') || 'No matches.';

export const fmtSessions = (rows: SessionRow[]) =>
  rows.map((r) => `${day(r.last_at)} ${r.provider} ${r.turns}t  ${r.title ?? '(untitled)'}  id=${r.id}`).join('\n') ||
  'No sessions.';

const MAX_TURN = 4000;

export function fmtSession(
  s: { session: SessionRow | null; members: string[]; turns: { role: string; at: string | null; text: string }[] },
  at = 0,
): string {
  if (!s.session) return 'No such session.';
  const head =
    `${s.session.title ?? '(untitled)'} — ${s.session.provider}, ${day(s.session.started_at)} to ${day(s.session.last_at)}` +
    (s.members.length ? `\nWith: ${s.members.join(', ')}` : '');
  const body = s.turns.map((t) => {
    const from = t.text.length > at ? at : 0; // "at" pages a long turn; a shorter one shows whole
    const tx =
      (from ? '…' : '') +
      t.text.slice(from, from + MAX_TURN) +
      (t.text.length > from + MAX_TURN ? ` …[truncated; read on with at=${from + MAX_TURN}]` : '');
    return `## ${t.role} ${t.at ? new Date(t.at).toISOString().slice(0, 16) : ''}\n${tx}`;
  });
  return [head, ...body].join('\n\n');
}
