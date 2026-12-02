// A hosted customer's history with the assistants they used before dojo (src/hosted/setup.ts, "history"): each one's
// data export, the zip it emails or the folder it unzips to, read by the files in it (ChatGPT's and Claude's
// conversations.json, Grok's prod-grok-backend.json); and what an assistant wrote out about them when asked, a text
// file. Records are keyed by the export's own ids, so importing the same export again adds nothing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Archive, Writer } from '../archive/store.ts';
import { captureGrokExport } from './chat-stores.ts';
import { putChat, type Chat } from './claude-web.ts';
import { files } from './walk.ts';

type Message = { id: string; author: { role: string }; create_time?: number; content?: { parts?: unknown[] } };
type Conversation = Chat & { id: string; uuid: string; title?: string; create_time?: number; current_node?: string };
type Mapping = Record<string, { parent?: string; message?: Message }>;

const when = (seconds?: number) => (seconds ? new Date(seconds * 1000).toISOString() : undefined);
const text = (m: Message) => (m.content?.parts ?? []).filter((p) => typeof p === 'string').join('\n');

/** A ChatGPT conversation in claude.ai's shape: the branch it ended on, from its first message. */
function fromGpt(c: Conversation, mapping: Mapping): Chat {
  const said: Message[] = [];
  for (let n = c.current_node; n && mapping[n]; n = mapping[n].parent) said.unshift(mapping[n].message!);
  const chat_messages = said
    .filter((m) => m && ['user', 'assistant'].includes(m.author.role))
    .map((m) => ({ uuid: m.id, sender: m.author.role, created_at: when(m.create_time), text: text(m) }));
  return { name: c.title, created_at: when(c.create_time), chat_messages };
}

const EXPORT = /(^|\/)(conversations(-\d+)?|prod-grok-backend)\.json$/;

/** Every chat in one export file, by its shape; how many records were new. */
async function importFile(a: Archive, w: Writer, path: string) {
  if (basename(path) === 'prod-grok-backend.json') return captureGrokExport(a, w, path);
  let added = 0;
  for (const c of JSON.parse(readFileSync(path, 'utf8')) as (Conversation & { mapping?: Mapping })[])
    added += c.mapping ? await putChat(w, c.id, fromGpt(c, c.mapping), 'chatgpt') : await putChat(w, c.uuid, c);
  return added;
}

/** What an assistant wrote about them, as that assistant's one message in a chat of its own. */
function context(w: Writer, path: string, provider: string) {
  const at = statSync(path).mtime.toISOString(); // a newer answer takes the place of the one before
  const said = [{ uuid: 'answer', sender: 'assistant', text: readFileSync(path, 'utf8').trim(), created_at: at }];
  return putChat(w, `context-${provider}`, { name: `What ${provider} knows about me`, chat_messages: said }, provider);
}

/** An export (zip, folder or file), or with `provider` a text file of what that assistant knows about them. */
export async function importHistory(a: Archive, w: Writer, path: string, provider?: string) {
  if (provider) return context(w, path, provider);
  const dir = path.endsWith('.zip') ? mkdtempSync(join(tmpdir(), 'dojo-export-')) : path;
  try {
    if (dir !== path) execFileSync('unzip', ['-qo', path, '-d', dir]);
    const found = statSync(dir).isFile() ? [dir] : files(dir, (r) => EXPORT.test(r)).map(([abs]) => abs);
    if (!found.length) throw new Error(`${path}: no conversations.json or prod-grok-backend.json in it`);
    let added = 0;
    for (const f of found) added += await importFile(a, w, f);
    return added;
  } finally {
    if (dir !== path) rmSync(dir, { recursive: true, force: true });
  }
}
