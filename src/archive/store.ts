import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { alive } from '../lock.ts';
import { canonical, sha256 } from './hash.ts';
import { listOrphans, listSegments, openSegment, readSegment, type SegmentWriter } from './segment.ts';
import type { Rec, Stored } from './types.ts';

const ROLL_BYTES = 256 * 1024 * 1024;

const SCHEMA = `
create table if not exists records (
  hash text primary key, source text not null, kind text not null, key text not null,
  at text, segment text not null, captured_at text not null);
create index if not exists records_source_key on records(source, key);
create table if not exists cursors (path text primary key, data text not null);`;

/** Per-source counts kept by triggers as records come and go, so a status answer never scans the record list. */
const SOURCES = `
create table if not exists sources (source text primary key, n integer not null, last_at text, captured text);
create trigger if not exists sources_add after insert on records begin
  insert into sources values (new.source, 1, new.at, new.captured_at) on conflict(source) do update
    set n = n + 1, captured = new.captured_at, last_at = coalesce(max(last_at, excluded.last_at), last_at, excluded.last_at);
end;
create trigger if not exists sources_drop after delete on records begin
  update sources set n = n - 1, last_at = iif(old.at = last_at, (select max(at) from records where source = old.source), last_at)
  where source = old.source;
end;
insert or ignore into sources select source, count(*), max(at), max(captured_at) from records group by source;`;

type SourceCount = { source: string; n: number; last_at: string | null; captured: string };

type Pending = { hash: string; source: string; kind: string; key: string; at: string | null; captured_at: string };

export type Writer = {
  put(rec: Rec): Promise<boolean>;
  setCursor(path: string, data: unknown): void;
  seal(): Promise<number>;
};

export type Archive = ReturnType<typeof openArchive>;

/** Content hash of a record: identity is source + kind + key + body. */
export function recordHash(rec: Rec): string {
  return sha256(canonical({ source: rec.source, kind: rec.kind, key: rec.key, body: rec.body }));
}

export function openArchive(root: string) {
  const segDir = join(root, 'segments');
  mkdirSync(segDir, { recursive: true });
  const db = new DatabaseSync(join(root, 'index.sqlite'));
  db.exec('pragma journal_mode = wal; pragma synchronous = full; pragma busy_timeout = 15000;' + SCHEMA);
  keepSourceCounts(db);
  const hasHash = db.prepare('select 1 from records where hash = ?');
  const hasKey = db.prepare('select 1 from records where source = ? and key = ? limit 1');
  const getCursor = db.prepare('select data from cursors where path = ?');
  const bySources = db.prepare('select distinct segment from records where source in (select value from json_each(?))');
  return {
    root,
    segDir,
    db,
    has: (hash: string) => hasHash.get(hash) !== undefined,
    hasKey: (source: string, key: string) => hasKey.get(source, key) !== undefined,
    cursor<T>(path: string): T | undefined {
      const row = getCursor.get(path) as { data: string } | undefined;
      return row ? (JSON.parse(row.data) as T) : undefined;
    },
    segments: () => listSegments(segDir),
    /** Segments holding any record from these sources. */
    segmentsOf: (sources: string[]) =>
      (bySources.all(JSON.stringify(sources)) as { segment: string }[]).map((r) => r.segment),
    async *read(): AsyncGenerator<Stored> {
      for (const s of listSegments(segDir)) yield* readSegment(join(segDir, s));
    },
    writer(): Writer {
      return makeWriter(this);
    },
    stats: () => db.prepare('select * from sources where n > 0 order by n desc, source').all() as SourceCount[],
    count: () => (db.prepare('select coalesce(sum(n), 0) n from sources').get() as { n: number }).n,
    close: () => db.close(),
  };
}

function makeWriter(a: Archive): Writer {
  let seg: SegmentWriter | null = null;
  let pending: Pending[] = [];
  const cursors = new Map<string, string>();
  const seen = new Set<string>();
  let added = 0;
  const flush = async () => {
    if (seg) await seg.seal();
    commit(a, seg?.name ?? null, pending, cursors);
    added += pending.length;
    seg = null;
    pending = [];
    cursors.clear();
  };
  return {
    async put(rec) {
      const hash = recordHash(rec);
      if (seen.has(hash) || a.has(hash)) return false;
      seen.add(hash);
      const captured_at = new Date().toISOString();
      seg ??= openSegment(a.segDir);
      const stored = { ...rec, at: rec.at ?? null, hash, captured_at };
      await seg.write(JSON.stringify(stored));
      pending.push(row(stored));
      if (seg.bytes > ROLL_BYTES) await flush();
      return true;
    },
    setCursor(path, data) {
      cursors.set(path, JSON.stringify(data));
    },
    async seal() {
      await flush();
      return added;
    },
  };
}

const row = (r: Stored): Pending => ({
  hash: r.hash,
  source: r.source,
  kind: r.kind,
  key: r.key,
  at: r.at ?? null,
  captured_at: r.captured_at,
});

/** Index rows and scan cursors commit only after their segment is durable. */
function commit(a: Archive, segment: string | null, rows: Pending[], cursors: Map<string, string>) {
  const ins = a.db.prepare('insert or ignore into records values (?, ?, ?, ?, ?, ?, ?)');
  const cur = a.db.prepare('insert or replace into cursors values (?, ?)');
  a.db.exec('begin');
  try {
    for (const r of rows) ins.run(r.hash, r.source, r.kind, r.key, r.at, segment, r.captured_at);
    for (const [p, d] of cursors) cur.run(p, d);
    a.db.exec('commit');
  } catch (e) {
    a.db.exec('rollback');
    throw e;
  }
}

/** Counts once from the records an archive already holds, then by trigger. Checked first outside a write lock, since every
 * open runs this and a lock wait would hold a reader such as the server; a second process to add them finds them all
 * there (`if not exists`, `or ignore`). If it fails, the open fails and its connection, with the transaction, goes. */
function keepSourceCounts(db: DatabaseSync) {
  if (!db.prepare("select 1 from sqlite_master where name = 'sources'").get())
    db.exec(`begin immediate; ${SOURCES} commit;`);
}

/** Re-capture records stranded in segments a crash never sealed. */
export async function salvageOrphans(a: Archive): Promise<number> {
  const w = a.writer();
  for (const path of listOrphans(a.segDir).filter((p) => !writerAlive(p))) {
    for await (const r of readSegment(path, undefined, Infinity)) {
      // salvage must copy whole records, never stubs
      const { hash: _h, captured_at: _c, ...rec } = r;
      await w.put(rec);
    }
    await w.seal();
    renameSync(path, path.replace(/\.part$/, '.salvaged'));
  }
  return w.seal();
}

/** Segment names carry the writer's pid; a live writer's segment is not an orphan. */
function writerAlive(path: string): boolean {
  const pid = Number(/-(\d+)-[a-z0-9]+\.jsonl\.gz\.part$/.exec(path)?.[1]);
  return !!pid && pid !== process.pid && alive(pid);
}

/** Index one sealed segment's records (used by rebuild and by sync after a pull). */
export async function indexSegment(a: Archive, s: string): Promise<number> {
  const rows: Pending[] = []; // identity only: a segment's bodies are never all held at once
  for await (const r of readSegment(join(a.segDir, s))) rows.push(row(r));
  commit(a, s, rows, new Map());
  return rows.length;
}

/** Rebuild the record index from sealed segments alone. */
export async function rebuildIndex(a: Archive): Promise<number> {
  a.db.exec('delete from records; delete from sources');
  let n = 0;
  for (const s of a.segments()) n += await indexSegment(a, s);
  return n;
}
