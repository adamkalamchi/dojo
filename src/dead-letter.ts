import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// One bad item (a corrupt message, a text a model refuses) never stops a pass: it is set aside with its error, the
// pass goes on, and it is tried again within the hour, then each day until it goes through. A step keeps its list
// where it keeps its place: Gmail in its archive cursor, so one that passes an item never loses it; embedding in a
// file (fileList), whose loss costs nothing, since a text not embedded is found again.
type Letter = { error: string; tries: number; first: string; last: string }; // tries: in a row with this error
export type Letters = Record<string, Letter>;
const HOLD_MS = 20 * 3600_000; // under a day, so a nightly step tries it again the next night

/** A run of a step: its list, and the failures since anything last went through. */
export type Run = { letters: Letters; failing: number };

/** After a batch: what went through (counted) leaves the list, what failed is set aside. Two failures or more with
 * nothing going through between them are the service, not the items: it throws and the step fails, but they are set
 * aside first, so no item can stop a step for good and an outage holds back at most one batch. */
export function settle(run: Run, ok: string[], failed: [string, unknown][]) {
  const l = run.letters,
    now = new Date().toISOString();
  for (const k of ok) delete l[k];
  run.failing = ok.length ? 0 : run.failing + failed.length;
  for (const [k, e] of failed) {
    const error = String((e as Error)?.message ?? e).slice(0, 300);
    // new: back within the hour (held from 19 hours ago), as a one-off error or an outage may be gone by then; one
    // already set aside waits its day, so two that keep failing together fail their step once a day, never every hour
    const last = !l[k] ? new Date(Date.now() - HOLD_MS + 3600_000).toISOString() : now;
    l[k] = { error, tries: l[k]?.error === error ? l[k].tries + 1 : 1, first: l[k]?.first ?? now, last };
  }
  if (run.failing > 1) throw failed[0][1];
  return ok.length;
}

/** The items set aside in the last day (to skip), and those due to be tried again. */
export function aside(letters: Letters): { held: Set<string>; due: string[] } {
  const all = Object.entries(letters);
  const held = new Set(all.filter(([, l]) => Date.now() - Date.parse(l?.last) < HOLD_MS).map(([k]) => k));
  return { held, due: all.map(([k]) => k).filter((k) => !held.has(k)) };
}

/** A list kept in DOJO_HOME/dead-letters/<step>.json, never torn: a save writes the process's own file and renames it
 * over in one synchronous call, so passes in one process never interleave, and a write that fails (a full disk) never
 * reaches the rename, leaving the last list whole. A list lost would only bring its texts back sooner. */
export function fileList(home: string, step: string): Run & { save: () => void } {
  const f = join(home, 'dead-letters', `${step}.json`),
    next = `${f}.${process.pid}`;
  let letters: Letters = {};
  try {
    letters = Object.assign({}, JSON.parse(readFileSync(f, 'utf8'))); // a list, whatever the file holds
  } catch {
    // none yet, or one spoiled by hand: starting empty only brings its texts back sooner
  }
  mkdirSync(dirname(f), { recursive: true });
  return { letters, failing: 0, save: () => (writeFileSync(next, JSON.stringify(letters)), renameSync(next, f)) };
}
