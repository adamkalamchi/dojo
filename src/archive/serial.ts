import { join } from 'node:path';
import { lock } from '../lock.ts';
import { openArchive, type Archive, type Writer } from './store.ts';
import type { Rec } from './types.ts';

let chain: Promise<unknown> = Promise.resolve();

const WAIT_MS = 15 * 60 * 1000;

/** Another process may hold the writer (a tick, a job): wait for it instead of failing. */
async function acquire(path: string): Promise<() => void> {
  const start = Date.now();
  for (;;) {
    try {
      return lock(path, 'the archive writer');
    } catch (e) {
      if (Date.now() - start > WAIT_MS) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/**
 * Run archive writes one at a time: in-process by a promise chain, across processes by
 * the collector lock. Every writer (collector, MCP tools, ingest) goes through here.
 */
export function withArchive<T>(root: string, fn: (a: Archive, w: Writer) => Promise<T>): Promise<T> {
  const run = async () => {
    const unlock = await acquire(join(root, 'collector.lock'));
    const a = openArchive(root);
    try {
      const w = a.writer();
      const out = await fn(a, w);
      await w.seal();
      return out;
    } finally {
      a.close();
      unlock();
    }
  };
  const next = chain.then(run, run);
  chain = next.catch(() => {}); // the caller gets the error through `next`; the chain only orders the next run
  return next;
}

/** Append records durably (sealed before return). Returns how many were new. */
export function appendRecords(root: string, recs: Rec[]): Promise<number> {
  return withArchive(root, async (_a, w) => {
    let n = 0;
    for (const r of recs) if (await w.put(r)) n++;
    return n;
  });
}
