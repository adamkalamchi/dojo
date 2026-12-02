// Conversations with assistants (Claude Code, the Claude app, Codex, Cursor, Grok) and dojo's own events.
import type { Stored } from '../../archive/types.ts';
import { EMPTY, iso, parse, textOf, type Derived, type DojoEvent, type Turn } from '../types.ts';

// Harness-injected user content that is not something the person typed.
const INJECTED = /^\s*<(command-|local-command|system-reminder|task-notification|user-prompt-submit-hook)/;
// The owner's words in an agent's user line; the rest of that line is the tool's own preamble.
const QUERY = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/;

/** Claude Code transcript lines and prompt-history lines. */
export function fromClaude(r: Stored): Derived {
  const j = parse(r.body);
  if (!j || typeof j !== 'object') return EMPTY;
  if (r.key.startsWith('history')) return fromHistory(r, j);
  if (j.type === 'summary' && j.leafUuid) return EMPTY;
  if (j.type === 'ai-title' || j.type === 'custom-title') {
    return {
      turns: [],
      sessions: [{ id: j.sessionId, provider: 'claude-code', title: j.title ?? j.customTitle ?? null }],
    };
  }
  if ((j.type !== 'user' && j.type !== 'assistant') || j.isSidechain || j.isMeta) return EMPTY;
  const text = textOf(j.message?.content).trim();
  if (!text || (j.type === 'user' && INJECTED.test(text))) return EMPTY;
  const at = iso(j.timestamp);
  const model = j.message?.model ?? null;
  return {
    turns: [
      { id: `${r.source}:${r.key}`, session: j.sessionId, provider: 'claude-code', role: j.type, text, at, model },
    ],
    sessions: [{ id: j.sessionId, provider: 'claude-code', cwd: j.cwd ?? null, at, model }],
  };
}

/** ~/.claude/history.jsonl keeps every typed prompt, even after transcripts are deleted. */
function fromHistory(r: Stored, j: any): Derived {
  const text = String(j.display ?? '').trim();
  if (!text || !j.sessionId) return EMPTY;
  const at = iso(j.timestamp);
  return {
    turns: [{ id: `${r.source}:${r.key}`, session: j.sessionId, provider: 'claude-code', role: 'user', text, at }],
    sessions: [{ id: j.sessionId, provider: 'claude-code', cwd: j.project ?? null, at }],
  };
}

/** A Claude app chat (regular chat or voice, which dojo's hooks never see): one record per message, saved by turn and save_reply. */
export function fromClaudeApp(r: Stored): Derived {
  const j = parse(r.body) as {
    session?: string;
    title?: string;
    role?: string;
    text?: string;
    timestamp?: string;
  } | null;
  if (!j?.session?.startsWith('claude-app:') || (j.role !== 'user' && j.role !== 'assistant') || !j.text?.trim())
    return EMPTY;
  const at = iso(j.timestamp);
  return {
    turns: [
      { id: `claude-app:${r.key}`, session: j.session, provider: 'claude', role: j.role, text: j.text.trim(), at },
    ],
    sessions: [{ id: j.session, provider: 'claude', title: j.title || null, at }],
  };
}

// Where a message had a tool call, claude.ai's text holds a placeholder for it: not something anyone said.
const PLACEHOLDER = /```\s*This block is not supported on your current device yet\.\s*```/g;

/** A chat kept one record per message (src/sources/claude-web.ts putChat): its title, and each message. claude.ai's, or
 * an imported one naming its assistant. */
export function fromChat(r: Stored): Derived {
  const j = parse(r.body) as { chat?: string; provider?: string; title?: string; role?: string; text?: string } | null;
  if (!j?.chat) return EMPTY;
  const session = `${r.source}:${j.chat}`,
    provider = j.provider ?? 'claude',
    at = iso(r.at);
  if (r.kind === 'chat') return { turns: [], sessions: [{ id: session, provider, title: j.title || null, at }] };
  const text = (j.text ?? '')
    .replace(PLACEHOLDER, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if ((j.role !== 'user' && j.role !== 'assistant') || !text) return EMPTY;
  return {
    turns: [{ id: `${r.source}:${r.key}`, session, provider, role: j.role, text, at }],
    sessions: [{ id: session, provider, title: null, at }],
  };
}

const CODEX_UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl:\d+$/;
const CODEX_INJECTED =
  /^\s*(<(environment_context|user_instructions|permissions|INSTRUCTIONS|turn_aborted|codex_internal_context)|# AGENTS\.md)/;

/** Codex rollout lines (sessions/, archived_sessions/) and the thread-name index. */
export function fromCodex(r: Stored): Derived {
  const j = parse(r.body);
  if (!j || typeof j !== 'object') return EMPTY;
  if (r.key.startsWith('session_index')) {
    return { turns: [], sessions: [{ id: j.id, provider: 'codex', title: j.thread_name ?? null }] };
  }
  const session = CODEX_UUID.exec(r.key)?.[1];
  if (!session) return EMPTY;
  const p = j.payload ?? {};
  const at = iso(j.timestamp);
  if (j.type === 'session_meta')
    return { turns: [], sessions: [{ id: session, provider: 'codex', cwd: p.cwd ?? null, at }] };
  if (j.type === 'turn_context')
    return { turns: [], sessions: [{ id: session, provider: 'codex', model: p.model ?? null }] };
  if (j.type !== 'response_item' || p.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant')) return EMPTY;
  const text = textOf(p.content).trim();
  if (!text || (p.role === 'user' && CODEX_INJECTED.test(text))) return EMPTY;
  return { turns: [{ id: `${r.source}:${r.key}`, session, provider: 'codex', role: p.role, text, at }], sessions: [] };
}

/** Cursor: composer metadata, chat bubbles, and agent-transcript lines. */
export function fromCursor(r: Stored): Derived {
  if (r.kind === 'line') return fromCursorTranscript(r);
  const m = /^cursorDiskKV:(composerData|bubbleId):([^:]+)(?::(.+))?$/.exec(r.key);
  if (!m) return EMPTY;
  const j = parse(r.body);
  if (!j || typeof j !== 'object') return EMPTY;
  const session = m[2];
  if (m[1] === 'composerData') {
    const model = j.modelConfig?.modelName ?? null;
    return {
      turns: [],
      sessions: [{ id: session, provider: 'cursor', title: j.name ?? null, at: iso(j.createdAt), model }],
    };
  }
  const role = j.type === 1 ? 'user' : j.type === 2 ? 'assistant' : null;
  const text = String(j.text ?? '').trim();
  if (!role || !text) return EMPTY;
  const at = iso(j.createdAt ?? j.timingInfo?.clientStartTime);
  const model = j.modelInfo?.modelName ?? null;
  return { turns: [{ id: `cursor:bubble:${m[3]}`, session, provider: 'cursor', role, text, at, model }], sessions: [] };
}

const CURSOR_SESSION = /agent-transcripts\/(?:[^/]+\/)*?([0-9a-f-]{36})(?:\/[^/]*)?\.jsonl:\d+$/;
const STAMP = /<timestamp>([^<]+)<\/timestamp>/;

function fromCursorTranscript(r: Stored): Derived {
  const j = parse(r.body);
  const session = CURSOR_SESSION.exec(r.key)?.[1];
  if (!j || !session || (j.role !== 'user' && j.role !== 'assistant')) return EMPTY;
  let text = textOf(j.message?.content).trim();
  let at: string | null = null;
  if (j.role === 'user') {
    at = iso(STAMP.exec(text)?.[1]?.replace(/\s*\(UTC([+-]\d+)\)/, ' GMT$1'));
    text = QUERY.exec(text)?.[1] ?? text;
  }
  if (!text) return EMPTY;
  const project = /^projects\/([^/]+)\//.exec(r.key)?.[1];
  const cwd = project?.startsWith('Users-') ? '/' + project.replaceAll('-', '/') : null;
  return {
    turns: [{ id: `${r.source}:${r.key}`, session, provider: 'cursor', role: j.role, text, at }],
    sessions: [{ id: session, provider: 'cursor', cwd }],
  };
}

type Resp = {
  response?: {
    _id?: string;
    message?: string;
    sender?: string;
    model?: string;
    create_time?: { $date?: { $numberLong?: string } } | string;
  };
};

/** Grok export conversations: human and assistant turns with their models and times. */
export function fromGrokExport(r: Stored): Derived {
  const c = parse(r.body) as {
    conversation?: { id: string; title?: string; create_time?: string };
    responses?: Resp[];
  } | null;
  if (!c?.conversation) return EMPTY;
  const session = `grok:${c.conversation.id}`;
  const turns: Turn[] = [];
  for (const { response: x } of c.responses ?? []) {
    const text = (x?.message ?? '').trim();
    if (!x || !text) continue;
    const t = x.create_time;
    const at = iso(typeof t === 'string' ? t : Number(t?.$date?.$numberLong ?? 0) || null);
    turns.push({
      id: `grok:${x._id ?? `${c.conversation.id}:${turns.length}`}`,
      session,
      provider: 'grok',
      role: x.sender === 'human' ? 'user' : 'assistant',
      text,
      at,
      model: x.model ?? null,
    });
  }
  return {
    turns,
    sessions: [
      { id: session, provider: 'grok', title: c.conversation.title ?? null, at: iso(c.conversation.create_time) },
    ],
  };
}

/** Grok's command-line agent: each session's chat_history.jsonl, one record per line; replies are assistant lines. */
export function fromGrokCli(r: Stored): Derived {
  const m = /([^/]+)\/chat_history\.jsonl:(\d+)$/.exec(r.key);
  const j = m ? (parse(r.body) as { type?: string; content?: unknown; model_id?: string } | null) : null;
  if (!m || !j) return EMPTY;
  const raw = Array.isArray(j.content)
    ? j.content.map((c: { text?: string }) => c.text ?? '').join('\n')
    : String(j.content ?? '');
  const text = (j.type === 'user' ? (QUERY.exec(raw)?.[1] ?? '') : j.type === 'assistant' ? raw : '').trim();
  const session = `grok-cli:${m[1]}`;
  if (!text) return EMPTY;
  return {
    turns: [
      {
        id: `grok-cli:${m[1]}:${m[2].padStart(6, '0')}`,
        session,
        provider: 'grok',
        role: j.type as 'user' | 'assistant',
        text,
        at: null,
        model: j.model_id ?? null,
      },
    ],
    sessions: [{ id: session, provider: 'grok', title: null, at: null }],
  };
}

/**
 * Dojo's own events (topics, filing, facts, memory) pass straight through. A decision saved with remember (fact.add) is
 * also a searchable record, so search and each message's memory find it beside the conversations it settles.
 */
export function fromDojo(r: Stored): Derived {
  const e = parse(r.body) as DojoEvent | null;
  if (!e || typeof e !== 'object' || !('type' in e)) return EMPTY;
  if (e.type !== 'fact.add' || !e.text?.trim()) return { turns: [], sessions: [], events: [e] };
  const session = `decision:${e.id}`;
  return {
    turns: [{ id: session, session, provider: 'decision', role: 'doc', text: e.text.trim(), at: e.at }],
    sessions: [{ id: session, provider: 'decision', title: `Decision saved (${e.topic})`, at: e.at }],
    events: [e],
  };
}
