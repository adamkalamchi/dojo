import { closeSync, createReadStream, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../archive/hash.ts';
import { splitLines } from '../archive/segment.ts';
import type { Archive, Writer } from '../archive/store.ts';
import { files } from './walk.ts';

type Cursor = { size: number; mtime: number; offset: number; line: number; head: string };

const HEAD_BYTES = 4096;
const STALE_MS = 60 * 60 * 1000;

function headHash(path: string, size: number): string {
  const n = Math.min(HEAD_BYTES, size);
  const buf = Buffer.alloc(n);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, n, 0);
  } finally {
    closeSync(fd);
  }
  return sha256(buf);
}

/** Yield complete lines from a byte offset, with the byte offset after each line. */
async function* linesFrom(path: string, start: number): AsyncGenerator<{ text: string; end: number }> {
  let pos = start;
  for await (const { line, partial } of splitLines(createReadStream(path, { start }))) {
    pos += line.length + 1;
    yield { text: line.toString('utf8'), end: partial ? -1 : pos };
  }
}

const TS = /"timestamp"\s*:\s*"([^"]{10,40})"/;

/**
 * Capture every line of an append-mostly JSONL file. Resumes from the last offset when
 * the file only grew; rescans from zero when it was rewritten (dedup keeps old versions).
 */
async function captureJsonl(a: Archive, w: Writer, o: { path: string; source: string; key: string }) {
  const st = statSync(o.path);
  if (st.size === 0) return 0;
  const head = headHash(o.path, st.size);
  const prev = a.cursor<Cursor>(o.path);
  if (prev && prev.size === st.size && prev.mtime === st.mtimeMs && prev.head === head) return 0;
  const resume = prev && st.size >= prev.offset && prev.head === head;
  let offset = resume ? prev.offset : 0;
  let line = resume ? prev.line : 0;
  let added = 0;
  const stale = Date.now() - st.mtimeMs > STALE_MS;
  for await (const l of linesFrom(o.path, offset)) {
    if (l.end === -1 && !stale) break; // partial last line; take it next time
    line++;
    const at = TS.exec(l.text.slice(0, 400))?.[1] ?? null;
    if (l.text.trim() && (await w.put({ source: o.source, kind: 'line', key: `${o.key}:${line}`, at, body: l.text })))
      added++;
    offset = l.end === -1 ? st.size : l.end;
  }
  w.setCursor(o.path, { size: st.size, mtime: st.mtimeMs, offset, line, head } satisfies Cursor);
  return added;
}

const isJsonl = (rel: string) => rel.endsWith('.jsonl');

/** A directory of one source's JSONL files: root/sub, the files kept, and the key prefix (sub by default). */
type Tree = { source: string; root: string; sub?: string; keep?: (rel: string) => boolean; prefix?: string };

/** Every kept JSONL file under root/sub, keyed by its path under the prefix. */
async function captureTree(a: Archive, w: Writer, { source, root, sub = '', keep = isJsonl, prefix = sub }: Tree) {
  let added = 0;
  for (const [abs, rel] of files(join(root, sub), keep))
    added += await captureJsonl(a, w, { path: abs, source, key: join(prefix, rel) });
  return added;
}

/** Claude Code: per-session transcripts (incl. subagents) and the prompt history. */
export async function captureClaude(a: Archive, w: Writer, root: string) {
  return (
    (await captureTree(a, w, { source: 'claude-code', root, sub: 'projects' })) +
    (await captureTree(a, w, {
      source: 'claude-code',
      root,
      keep: (rel) => rel === 'history.jsonl' || rel === 'history.old.jsonl',
    }))
  );
}

/** Codex: live and archived rollouts plus the session index. */
export async function captureCodex(a: Archive, w: Writer, root: string) {
  return (
    (await captureTree(a, w, { source: 'codex', root, sub: 'sessions' })) +
    (await captureTree(a, w, { source: 'codex', root, sub: 'archived_sessions' })) +
    (await captureTree(a, w, { source: 'codex', root, keep: (rel) => rel === 'session_index.jsonl' }))
  );
}

/** Cursor agent transcripts under ~/.cursor/projects/<project>/agent-transcripts. */
export async function captureCursorTranscripts(a: Archive, w: Writer, projectsRoot: string) {
  return captureTree(a, w, {
    source: 'cursor',
    root: projectsRoot,
    keep: (r) => isJsonl(r) && r.includes('agent-transcripts'),
    prefix: 'projects',
  });
}

/** Grok's command-line agent, when installed: each session's chat and the prompt log that dates it. */
export async function captureGrokCli(a: Archive, w: Writer, root: string) {
  return captureTree(a, w, {
    source: 'grok-cli',
    root,
    keep: (rel) => rel.endsWith('chat_history.jsonl') || rel.endsWith('prompt_history.jsonl'),
  });
}

type Conv = { conversation: { id: string; create_time?: string }; responses: unknown[] };

/** A Grok data export (prod-grok-backend.json inside it): one record per conversation. */
export async function captureGrokExport(_a: Archive, w: Writer, path: string) {
  const parts = [JSON.parse(readFileSync(path, 'utf8'))].flat() as {
    conversations?: Conv[];
    data?: (typeof parts)[0];
  }[];
  const convs = parts.flatMap((p) => p.data?.conversations ?? p.conversations ?? []); // newer exports: at the root
  let added = 0;
  for (const c of convs) {
    if (!c.conversation?.id) continue;
    if (
      await w.put({
        source: 'grok-export',
        kind: 'conversation',
        key: c.conversation.id,
        at: c.conversation.create_time ?? null,
        body: JSON.stringify(c),
      })
    )
      added++;
  }
  return added;
}
