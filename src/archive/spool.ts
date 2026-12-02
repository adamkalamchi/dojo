// The owner's turn never waits on the archive lock. Hook-path writes land in a local spool file first
// (durable on disk at once) and a background drain moves them into the archive when the writer is
// free. Spool files left by a crash are drained on the next start or tick, so nothing is lost. Each process
// writes only its own file (spool.<pid>.jsonl), so no process ever empties a file another is writing; a file
// moved twice lands once, since the archive keeps a record by its content hash.
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { appendRecords } from './serial.ts';
import { alive } from '../lock.ts';
import type { Rec } from './types.ts';

const OPEN = `spool.${process.pid}.jsonl`;
const draining = new Map<string, Promise<number>>();
/** Files written by a process that is gone (a crash; the old single spool.jsonl): safe to take over. */
const orphaned = (f: string) => {
  const pid = /^spool\.(\d+)\.jsonl$/.exec(f)?.[1];
  return f === 'spool.jsonl' || (pid !== undefined && !alive(Number(pid)));
};

/** Write records to the spool now: flushed to disk before returning, no lock, no wait. */
export function spool(home: string, recs: Rec[]) {
  if (!recs.length) return;
  const fd = openSync(join(home, OPEN), 'a');
  try {
    writeSync(fd, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Parse a spool file line by line; a torn line (a crash mid-write) is set aside, never blocking the rest. */
function readSpool(home: string, f: string): Rec[] {
  const recs: Rec[] = [];
  readFileSync(join(home, f), 'utf8')
    .split('\n')
    .forEach((line, i) => {
      if (!line.trim()) return;
      try {
        recs.push(JSON.parse(line) as Rec);
      } catch {
        recs.push({ source: 'spool-torn', kind: 'line', key: `${f}:${i}`, at: null, body: line }); // kept raw, never dropped
      }
    });
  return recs;
}

/** Move everything spooled into the archive (one drain at a time). Returns how many records were new. */
export function drainSpool(home: string, archive: string): Promise<number> {
  if (!draining.has(home))
    draining.set(
      home,
      drain(home, archive).finally(() => draining.delete(home)),
    );
  return draining.get(home)!;
}

/** Keep going until nothing is spooled, so writes that arrive mid-drain are not left for the next one. */
async function drain(home: string, archive: string): Promise<number> {
  let n = 0;
  let seq = 0;
  for (;;) {
    for (const f of readdirSync(home).filter((x) => x === OPEN || orphaned(x))) {
      try {
        renameSync(join(home, f), join(home, `spool-${Date.now()}-${process.pid}-${seq++}.jsonl`));
      } catch {
        /* another drain took it */
      }
    }
    const files = readdirSync(home)
      .filter((x) => /^spool-\d+(-\d+)*\.jsonl$/.test(x))
      .sort();
    if (!files.length) return n;
    for (const f of files) {
      if (!existsSync(join(home, f))) continue; // another process's drain landed it
      n += await appendRecords(archive, readSpool(home, f));
      // removed only now that the archive sealed them
      try {
        unlinkSync(join(home, f));
      } catch {
        /* landed by both: once in the archive */
      }
    }
  }
}
