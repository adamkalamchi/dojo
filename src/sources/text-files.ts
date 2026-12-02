import { readFileSync, statSync } from 'node:fs';
import type { Archive, Writer } from '../archive/store.ts';
import { files } from './walk.ts';

const DATE = /(\d{4}-\d{2}-\d{2})(?:-(\d{2})(\d{2}))?/;

function atFromName(rel: string): string | null {
  const m = DATE.exec(rel);
  if (!m) return null;
  const iso = `${m[1]}T${m[2] ?? '00'}:${m[3] ?? '00'}:00Z`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/** Capture whole text files (old markdown chat/call exports). Edits become new versions. */
export async function captureTextFiles(
  a: Archive,
  w: Writer,
  source: string,
  root: string,
  prefix = '',
  exts = /\.(md|txt|json)$/i,
  skip = (_rel: string) => false,
) {
  let added = 0;
  for (const [abs, rel] of files(root, (r) => exts.test(r) && !skip(r))) {
    const st = statSync(abs);
    const prev = a.cursor<{ size: number; mtime: number }>(abs);
    if (prev && prev.size === st.size && prev.mtime === st.mtimeMs) continue;
    const body = readFileSync(abs, 'utf8');
    if (await w.put({ source, kind: 'file', key: prefix + rel, at: atFromName(rel), body })) added++;
    w.setCursor(abs, { size: st.size, mtime: st.mtimeMs });
  }
  return added;
}
