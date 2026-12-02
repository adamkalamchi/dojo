// Take records out of the archive for good: a segment holding any is written again without them.
// Kept records move byte for byte (same hash, same capture time) to a new segment; the old file goes
// only after the new one is sealed and the index points at it. The old object offsite is removed in a
// separate owner-approved step; until then `pruned` stops any machine from pulling it back.
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { forgetOffsite, prunedSegments } from './offsite.ts';
import { openSegment, readSegment } from './segment.ts';
import type { Archive } from './store.ts';
import type { Stored } from './types.ts';

export type Pruned = { from: string; to: string | null; kept: number; dropped: number };

/** A record of `source` keyed by one of `keys`, or read from one (its body names it as `file`). */
export function byKeys(source: string, keys: Set<string>) {
  return (r: Stored) => {
    if (r.source !== source) return false;
    if (keys.has(r.key)) return true;
    const body =
      typeof r.body === 'string' && r.body.startsWith('{') ? (JSON.parse(r.body) as { file?: unknown }) : null;
    return typeof body?.file === 'string' && keys.has(body.file);
  };
}

/**
 * Rewrite `from` without the records `drop` picks. It is left as it is unless every record its index rows
 * name was read back (a bad line or a damaged file reads short). Null when nothing was dropped.
 */
export async function pruneSegment(a: Archive, from: string, drop: (r: Stored) => boolean): Promise<Pruned | null> {
  for (const s of prunedSegments(a)) if (existsSync(join(a.segDir, s))) unlinkSync(join(a.segDir, s)); // a crash left it
  const path = join(a.segDir, from);
  if (!existsSync(path)) return null;
  const { kept, gone, bad } = await split(path, drop);
  const read = new Set([...gone, ...kept.map((r) => r.hash)]);
  const rows = a.db.prepare('select hash from records where segment = ?').all(from) as { hash: string }[];
  if (bad || rows.some((r) => !read.has(r.hash)))
    throw new Error(`prune: ${from} did not read back whole; left as it is`);
  if (!gone.length) return null;
  const p = { from, to: kept.length ? await write(a, kept) : null, kept: kept.length, dropped: gone.length };
  move(
    a,
    p,
    kept.map((r) => r.hash),
    gone,
  );
  unlinkSync(path);
  return p;
}

async function split(path: string, drop: (r: Stored) => boolean) {
  const kept: Stored[] = [],
    gone: string[] = [];
  let bad = false;
  const onBad = () => {
    bad = true;
  };
  for await (const r of readSegment(path, onBad, Infinity))
    if (drop(r)) gone.push(r.hash);
    else kept.push(r);
  return { kept, gone, bad };
}

async function write(a: Archive, recs: Stored[]): Promise<string> {
  const seg = openSegment(a.segDir);
  for (const r of recs) await seg.write(JSON.stringify(r));
  await seg.seal();
  return seg.name;
}

/** One transaction: kept rows point at the new segment, dropped rows go, the old name is remembered as pruned. */
function move(a: Archive, p: Pruned, kept: string[], gone: string[]) {
  const mv = a.db.prepare('update records set segment = ? where hash = ? and segment = ?');
  const rm = a.db.prepare('delete from records where hash = ? and segment = ?');
  a.db.exec('begin');
  try {
    for (const h of kept) mv.run(p.to, h, p.from);
    for (const h of gone) rm.run(h, p.from);
    forgetOffsite(a, p.from, p.to);
    a.db.exec('commit');
  } catch (e) {
    a.db.exec('rollback');
    throw e;
  }
}
