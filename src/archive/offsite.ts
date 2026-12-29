import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { indexSegment, type Archive } from './store.ts';

/** Where sealed segments go. `put` must never overwrite: it reports 'exists' instead. */
export type Offsite = {
  put(key: string, body: Buffer, sha256: string): Promise<'created' | 'exists'>;
  checksum(key: string): Promise<string | null>;
  list(prefix: string): Promise<string[]>;
  download(key: string, dest: string): Promise<void>; // streamed to disk, never held in memory
};

const SCHEMA = `create table if not exists offsite (
  segment text primary key, sha256 text not null, uploaded_at text not null);
create table if not exists pruned (segment text primary key, into_segment text, at text not null)`;

const segs = (a: Archive, table: 'offsite' | 'pruned') => {
  a.db.exec(SCHEMA);
  return (a.db.prepare(`select segment from ${table}`).all() as { segment: string }[]).map((r) => r.segment);
};
/** Segments a prune (prune.ts) took out: never pushed again or pulled back while an old object lingers. */
export const prunedSegments = (a: Archive) => segs(a, 'pruned');
export function forgetOffsite(a: Archive, seg: string, into: string | null) {
  a.db.exec(SCHEMA);
  a.db.prepare('delete from offsite where segment = ?').run(seg);
  a.db.prepare('insert or replace into pruned values (?, ?, ?)').run(seg, into, new Date().toISOString());
}
const confirm = (a: Archive, seg: string, sha: string) =>
  a.db.prepare('insert or replace into offsite values (?, ?, ?)').run(seg, sha, new Date().toISOString());

export type PushResult = { uploaded: number; pending: number };

/**
 * Upload every sealed segment not yet confirmed offsite. An object already there counts only
 * if its checksum matches; a mismatch is an error, never an overwrite.
 */
export async function pushSegments(a: Archive, o: Offsite, log = console.log, dropLocal = false): Promise<PushResult> {
  const done = new Set([...segs(a, 'offsite'), ...prunedSegments(a)]);
  const todo = a.segments().filter((s) => !done.has(s));
  const r: PushResult = { uploaded: 0, pending: todo.length };
  for (const seg of todo) {
    const body = readFileSync(join(a.segDir, seg));
    const sha = createHash('sha256').update(body).digest('base64');
    // (upload reads one segment at a time; segments are capped at 256 MB raw, far less gzipped)
    const key = `segments/${seg}`;
    const outcome = await o.put(key, body, sha);
    if (outcome === 'exists') {
      const remote = await o.checksum(key);
      // Never overwrite; never let one bad segment freeze every newer one behind it.
      if (remote !== sha) {
        log(`OFFSITE MISMATCH ${key}: remote ${remote}, local ${sha}; left unconfirmed, continuing`);
        continue;
      }
    } else r.uploaded++;
    confirm(a, seg, sha);
    if (dropLocal) unlinkSync(join(a.segDir, seg)); // a capture-only Mac: the checked cloud copy is the only one
    r.pending--;
    log(`offsite: ${outcome} ${key} (${(body.length / 1e6).toFixed(1)} MB)`);
  }
  return r;
}

/** A capture-only Mac's copies uploaded before it dropped them on upload: each goes once the cloud copy still checks out. */
export async function dropUploaded(a: Archive, o: Offsite): Promise<number> {
  a.db.exec(SCHEMA);
  const rows = a.db.prepare('select segment, sha256 from offsite').all() as { segment: string; sha256: string }[];
  const sha = new Map(rows.map((r) => [r.segment, r.sha256]));
  let n = 0;
  for (const seg of a.segments().filter((s) => sha.has(s))) {
    if ((await o.checksum(`segments/${seg}`)) === sha.get(seg)) {
      unlinkSync(join(a.segDir, seg));
      n++;
    }
  }
  return n;
}

/** Records whose segment lives only offsite (a capture-only Mac deleted its copy after a checked upload). */
export function onlyOffsite(a: Archive): number {
  const away = segs(a, 'offsite').filter((s) => !existsSync(join(a.segDir, s)));
  return away.reduce(
    (n, s) => n + (a.db.prepare('select count(*) n from records where segment = ?').get(s) as { n: number }).n,
    0,
  );
}

/** Segments sealed locally but not yet confirmed offsite. */
export function offsiteLag(a: Archive): number {
  const done = new Set(segs(a, 'offsite'));
  return a.segments().filter((s) => !done.has(s)).length;
}

/**
 * Download segments other nodes wrote (e.g. the cloud server's phone captures) and index
 * them. Segments are immutable, so sync is a plain union with no conflicts. `day` (yyyy/mm/dd) looks in that day's
 * folder alone: S3 bills each 1,000 keys listed, so a look every minute must not list the whole archive.
 */
export async function pullSegments(a: Archive, o: Offsite, log = console.log, day = ''): Promise<number> {
  const local = new Set([...a.segments(), ...prunedSegments(a)]);
  let n = 0;
  for (const key of await o.list(`segments/${day}`)) {
    const seg = key.slice('segments/'.length);
    if (!seg.endsWith('.jsonl.gz') || local.has(seg)) continue;
    const dest = join(a.segDir, seg);
    mkdirSync(dirname(dest), { recursive: true });
    await o.download(key, dest + '.download');
    const sha = await fileSha(dest + '.download');
    const remote = await o.checksum(key);
    if (remote && remote !== sha) {
      unlinkSync(dest + '.download');
      log(`PULL MISMATCH ${key}: skipped, retried next tick`);
      continue;
    }
    renameSync(dest + '.download', dest);
    await indexSegment(a, seg);
    confirm(a, seg, sha);
    log(`pulled ${seg}`);
    n++;
  }
  return n;
}

async function fileSha(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('base64');
}
