import { createReadStream, createWriteStream, mkdirSync, readdirSync, statSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createGunzip, createGzip } from 'node:zlib';
import type { Stored } from './types.ts';

const SEALED = '.jsonl.gz';
const OPEN = '.jsonl.gz.part';

/** A segment being written. Invisible to readers until seal() renames it. */
export type SegmentWriter = { name: string; bytes: number; write(line: string): Promise<void>; seal(): Promise<void> };

export function openSegment(dir: string): SegmentWriter {
  const now = new Date();
  const day = now.toISOString().slice(0, 10).replaceAll('-', '/');
  const stamp = now.toISOString().replace(/[:.]/g, '');
  const name = `${day}/${stamp}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  mkdirSync(join(dir, day), { recursive: true });
  const part = join(dir, name + OPEN);
  const gz = createGzip();
  const out = createWriteStream(part);
  gz.pipe(out);
  const seg: SegmentWriter = {
    name: name + SEALED,
    bytes: 0,
    async write(line) {
      seg.bytes += line.length + 1;
      if (!gz.write(line + '\n')) await new Promise((r) => gz.once('drain', r));
    },
    async seal() {
      await new Promise<void>((resolve, reject) => {
        out.once('finish', resolve).once('error', reject);
        gz.end();
      });
      const fh = await open(part, 'r');
      await fh.sync();
      await fh.close();
      await rename(part, join(dir, seg.name));
    },
  };
  return seg;
}

/** Paths under dir (relative) ending in suffix; none when dir does not exist yet. */
function walk(dir: string, suffix: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith(suffix));
  } catch {
    return [];
  }
}

/** Sealed segment names, oldest first (names sort chronologically). */
export function listSegments(dir: string): string[] {
  return walk(dir, SEALED).sort();
}

/** Unsealed segments left by a crash. Their records were never indexed. */
export function listOrphans(dir: string): string[] {
  return walk(dir, OPEN)
    .map((p) => join(dir, p))
    .filter((p) => statSync(p).size > 0);
}

/**
 * Read records from one gzip segment, splitting on newline bytes only (U+2028/2029 inside
 * text are not line breaks). A bad line is reported and skipped; a truncated tail ends the read.
 */
export async function* readSegment(path: string, onBad = reportBad, maxLine = MAX_LINE): AsyncGenerator<Stored> {
  let n = 0;
  for await (const { line, partial } of splitLines(gunzipped(path))) {
    if (!partial) n++;
    const rec = parseLine(line, maxLine);
    if (rec) yield rec;
    else if (line.length && !partial) onBad(path, n);
  }
}

/** A gzip file's bytes; a truncated one ends with what was read. */
async function* gunzipped(path: string): AsyncGenerator<Buffer> {
  try {
    for await (const chunk of createReadStream(path).pipe(createGunzip())) yield chunk as Buffer;
  } catch {
    /* truncated gzip: keep what was read */
  }
}

/** Newline-delimited lines of a byte stream; bytes after the last newline come last, marked partial. */
export async function* splitLines(chunks: AsyncIterable<Buffer>): AsyncGenerator<{ line: Buffer; partial?: true }> {
  let parts: Buffer[] = []; // pieces of the current line: joined once, so long lines stay linear
  for await (const chunk of chunks) {
    let buf = chunk;
    for (let nl = buf.indexOf(10); nl !== -1; nl = buf.indexOf(10)) {
      const line = parts.length ? Buffer.concat([...parts, buf.subarray(0, nl)]) : buf.subarray(0, nl);
      parts = [];
      yield { line };
      buf = buf.subarray(nl + 1);
    }
    if (buf.length) parts.push(buf);
  }
  if (parts.length) yield { line: Buffer.concat(parts), partial: true };
}

/** Lines past this size come through as stubs (identity only): the archive keeps every byte. */
const MAX_LINE = 64 * 1024 * 1024;
const FIELD = (name: string, head: string) => new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)"`).exec(head)?.[1] ?? '';

function parseLine(b: Buffer, maxLine: number): Stored | null {
  if (!b.length) return null;
  if (b.length > maxLine) {
    const head = b.subarray(0, 4096).toString('utf8');
    const tail = b.subarray(b.length - 300).toString('utf8');
    return {
      source: FIELD('source', head),
      kind: FIELD('kind', head),
      key: FIELD('key', head),
      at: null,
      body: null,
      meta: { oversized: b.length },
      hash: FIELD('hash', tail),
      captured_at: FIELD('captured_at', tail),
    };
  }
  try {
    return JSON.parse(b.toString('utf8')) as Stored;
  } catch {
    return null;
  }
}

const reportBad = (path: string, line: number) => console.error(`archive: unreadable line ${line} in ${path}`);
