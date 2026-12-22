import type { Stored } from '../../archive/types.ts';
import { EMPTY, iso, parse, type Derived, type SourceSpec } from '../types.ts';
import { fromAppleCalendar, fromAppleNotes, fromCalls, fromContacts } from './apple.ts';
import {
  fromClaude,
  fromClaudeApp,
  fromChat,
  fromCodex,
  fromCursor,
  fromDojo,
  fromGrokCli,
  fromGrokExport,
} from './chats.ts';
import { fromEmbedding } from '../embeddings.ts';
import { fromGcal } from './calendar.ts';
import { fromGmail } from './email.ts';
import { fromGranola, fromMeet, fromPlaud } from './meetings.ts';
import { fromImessage } from './imessage.ts';
import { fromWhatsapp } from './whatsapp.ts';
import { fromKept } from '../../act/keep.ts';
import { fromContactCards } from './docs.ts';
import { apps, appVersion, reading, withAppRows } from '../../apps.ts';

const BY_SOURCE: Record<string, (r: Stored) => Derived> = {
  'claude-code': fromClaude,
  contacts: fromContacts,
  'contact-cards': fromContactCards,
  calendar: fromAppleCalendar,
  notes: fromAppleNotes,
  calls: fromCalls,
  codex: fromCodex,
  cursor: fromCursor,
  dojo: fromDojo,
  embedding: fromEmbedding,
  gmail: fromGmail,
  gcal: fromGcal,
  granola: fromGranola,
  'google-meet': fromMeet,
  plaud: fromPlaud,
  files: fromKept,
  imessage: fromImessage,
  whatsapp: fromWhatsapp,
  'grok-export': fromGrokExport,
  'grok-cli': fromGrokCli,
  'claude-app': fromClaudeApp,
  'claude-web': fromChat,
  'chat-export': fromChat,
};

/** Bump a source's version when its normalizer changes: derive then re-applies every segment holding it. */
// 'dojo' holds the owner's decisions as events: bump it whenever a release adds an event type, so events
// archived before the new code arrived are applied once it does.
const VERSIONS: Record<string, number> = {
  dojo: 4,
  contacts: 1,
  calendar: 3,
  gcal: 2,
  notes: 1,
  calls: 1,
  granola: 3,
  plaud: 3,
  'google-meet': 2,
  'grok-cli': 1,
  imessage: 1,
  'claude-web': 1,
  gmail: 1, // from 0: thread keys and draft marks
};

/** Every reader's version, an app's added to core's for the sources it reads (src/apps.ts). */
export const versions = () =>
  Object.fromEntries(
    [...Object.keys(VERSIONS), ...apps.flatMap((a) => Object.keys(a.reads ?? {}))].map((s) => [
      s,
      (VERSIONS[s] ?? 0) + appVersion(s),
    ]),
  );

/** Raw by decision (docs/sources.md): the desktop app's copy of chats captured directly. An app keeps its own raw by reading it. */
const RAW_ONLY = new Set(['claude-desktop', 'spool-torn']); // spool-torn: fragments of a crashed write, kept for repair

/** A source no hand-written reader covers (and the owner has not kept raw): read by its learned description. */
const unread = (s: string) => RAW_ONLY.has(s) || reading(s).length > 0; // left raw, or read by apps alone
export const learnable = (source: string) => !BY_SOURCE[source] && !unread(source);

/** Turn one raw record into conversation turns and session facts. */
export function normalize(r: Stored): Derived {
  const fn = BY_SOURCE[r.source] ?? (unread(r.source) ? () => EMPTY : (x: Stored) => read(x, specs.get(x.source)));
  try {
    return withAppRows(r, fn(r));
  } catch {
    return EMPTY; // a record its reader cannot make sense of stays in the archive, unindexed; derive goes on
  }
}

// A source dojo has no hand-written reader for is still readable the day it is captured. A description of where its
// records keep the text, speaker, time and thread (learned once per source by the small model tier, checked
// against samples, archived as a source.spec event) is applied to every record; until one exists, a generic
// reader takes the record's text as best it can. Only sources the owner decided stay raw are left unread.
const specs = new Map<string, SourceSpec>();
export const setSpecs = (all: Map<string, SourceSpec>) => {
  specs.clear();
  for (const [k, v] of all) specs.set(k, v);
};

const TEXT = ['text', 'content', 'message', 'body', 'transcript', 'summary', 'prompt', 'notes', 'caption'];
const ROLE = ['role', 'sender', 'author', 'speaker', 'from', 'type'];
const AT = ['timestamp', 'created_at', 'createdAt', 'date', 'time', 'start', 'at', 'sent_at'];
const THREAD = [
  'session_id',
  'sessionId',
  'conversation_id',
  'conversationId',
  'thread_id',
  'threadId',
  'chat_id',
  'meeting_id',
];

/** A value by dot path ("message.content.0.text"); "." is the whole record. */
function at(o: unknown, path: string): unknown {
  return path === '.'
    ? o
    : path.split('.').reduce<unknown>((v, k) => (v == null ? v : (v as Record<string, unknown>)[k]), o);
}
function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(str).filter(Boolean).join('\n');
  if (v && typeof v === 'object')
    return str((v as Record<string, unknown>).text ?? (v as Record<string, unknown>).content ?? '');
  return v == null ? '' : String(v);
}
const first = (o: Record<string, unknown>, keys: string[]) => keys.map((k) => o[k]).find((v) => v != null && v !== '');
const roleOf = (v: unknown): 'user' | 'assistant' | 'doc' =>
  /^(user|human|me|owner)$/i.test(String(v))
    ? 'user'
    : /^(assistant|ai|bot|model|agent)$/i.test(String(v))
      ? 'assistant'
      : 'doc';

/** The record's thread: the id the spec or the record names (a plain value only), else its file (a key's part before ":line"). */
const threadOf = (r: Stored, id: unknown) =>
  `${r.source}:${typeof id === 'string' || typeof id === 'number' ? id : r.key.replace(/:\d+$/, '')}`;

/** One record read by a description (or, without one, the generic way). */
export function read(r: Stored, s: SourceSpec | undefined): Derived {
  const j = parse(r.body);
  const o = j && typeof j === 'object' ? (j as Record<string, unknown>) : null;
  if (s?.skip && o && s.skip.equals.includes(String(at(o, s.skip.path)))) return EMPTY;
  const text = (
    !o
      ? String(r.body ?? '')
      : s
        ? s.text
            .map((p) => str(at(o, p)))
            .filter(Boolean)
            .join('\n')
        : str(first(o, TEXT))
  ).trim();
  if (!text) return EMPTY;
  const role = roleOf(s?.role && o ? at(o, s.role) : o ? first(o, ROLE) : null);
  const when = iso(s?.at && o ? at(o, s.at) : o ? first(o, AT) : null) ?? r.at ?? null;
  const session = threadOf(r, s?.session && o ? at(o, s.session) : o ? first(o, THREAD) : null);
  const title = s?.title && o ? str(at(o, s.title)).slice(0, 200) || null : null;
  return {
    turns: [{ id: `${r.source}:${r.key}`, session, provider: r.source, role, text, at: when }],
    sessions: [{ id: session, provider: r.source, title, at: when }],
  };
}
