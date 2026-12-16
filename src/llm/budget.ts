import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../config.ts';

/**
 * Paid model calls fail closed. A job runs only if DOJO_HOME/budgets.json holds an approved
 * cap for it (written when the owner says yes to a quote), and only while recorded spend
 * plus the next call's estimate stays under that cap. Spend is appended to spend.jsonl.
 *
 * period 'month': the cap applies to each calendar month (UTC); otherwise it is a lifetime cap. `since`
 * (ISO time): only spend from then on counts, so a new ongoing cap is not used up by one-time runs
 * earlier in the same month.
 */
export type Budget = {
  max_usd: number;
  approved_at: string;
  period?: 'month';
  note?: string;
  since?: string;
  per_day?: number;
};

export const budgets = (home: string) =>
  readConfig<Record<string, Budget>>('budgets.json', home) as Record<string, Budget>;

type Spend = {
  at: string;
  job: string;
  usd: number;
  kind?: string;
  in?: number;
  cr?: number;
  input?: string;
  subject?: string;
};

// Every paid call checks its budget against the whole log: parse only what was appended since the last check.
let read = { path: '', bytes: 0, rows: [] as Spend[] };
/** Every entry of the spend log, oldest first. */
export function spendLog(home: string): Spend[] {
  const path = join(home, 'spend.jsonl');
  const text = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  if (read.path !== path || text.length < read.bytes) read = { path, bytes: 0, rows: [] };
  const end = Math.max(read.bytes, text.lastIndexOf(10) + 1); // a line still being written waits for the next read
  for (const l of text.subarray(read.bytes, end).toString('utf8').split('\n')) if (l) read.rows.push(JSON.parse(l));
  read.bytes = end;
  return read.rows;
}

export function spent(home: string, job: string | ((j: string) => boolean), since = ''): number {
  const match = typeof job === 'function' ? job : (j: string) => job === '*' || j === job;
  return spendLog(home)
    .filter((e) => match(e.job) && e.at >= since)
    .reduce((s, e) => s + e.usd, 0);
}

export class BudgetError extends Error {}

/** The fingerprint of what a paid call reads: the same input is never paid for twice, whatever asks again (rework). */
export const inputOf = (prompt: unknown) =>
  createHash('sha256').update(JSON.stringify(prompt)).digest('hex').slice(0, 16);
/** What a paid call returned, kept under DOJO_HOME/<kind>/<input>.json, so asking again is answered free (within `fresh` ms). */
export function kept<T>(home: string, kind: string, input: string, fresh = Infinity): T | undefined {
  const f = join(home, kind, `${input}.json`);
  if (existsSync(f) && Date.now() - statSync(f).mtimeMs < fresh) return JSON.parse(readFileSync(f, 'utf8')) as T;
}
export function keep<T>(home: string, kind: string, input: string, value: T): T {
  mkdirSync(join(home, kind), { recursive: true });
  writeFileSync(join(home, kind, `${input}.json`), JSON.stringify(value));
  return value;
}
/** Every input a job has paid for. */
export const paidInputs = (home: string, job: string) =>
  new Set(spendLog(home).flatMap((e) => (e.job === job && e.input ? [e.input] : [])));

/**
 * Paid work by what it bought. New: an item's first (summary, cleaning, card) or an update for a material change or the owner's
 * correction. Rework: an input paid for before; it should stay 0, as every guard refuses one.
 */
export function workSplit(home: string, since: string) {
  const seen = new Set<string>(),
    t = { new: 0, rework: 0 };
  for (const e of spendLog(home).filter((x) => x.input)) {
    if (e.at >= since) t[seen.has(e.job + e.input) ? 'rework' : 'new'] += e.usd;
    seen.add(e.job + e.input);
  }
  return { new: +t.new.toFixed(2), rework: +t.rework.toFixed(2) };
}

/** A failed reply is paid for: a job with this many in a day stops, so a call that keeps failing cannot loop. */
const FAILS = 3;
/** Jobs stopped by failed replies they paid for in the last day; each frees itself once its failures are a day old. */
export function stopped(home: string): string[] {
  const day = new Date(Date.now() - 864e5).toISOString();
  const n = new Map<string, number>();
  for (const e of spendLog(home))
    if (e.at >= day && /unfit|cut off|timeout/.test(e.kind ?? '')) n.set(e.job, (n.get(e.job) ?? 0) + 1);
  return [...n].filter(([, c]) => c >= FAILS).map(([j]) => j);
}

const spentToday = (home: string, job: string) => spent(home, job, new Date().toISOString().slice(0, 10));
const usedSince = (home: string, job: string, b: Budget) => {
  const start = b.period === 'month' ? [new Date().toISOString().slice(0, 7), b.approved_at].sort()[1] : ''; // spend before approval never counts
  return spent(home, job, b.since && b.since > start ? b.since : start);
};

/** Dollars the job may still spend now: what is left of its budget, and of today's pace if it has one. */
export function room(home: string, job: string): number {
  const b = budgets(home)[job];
  if (!b) return 0;
  const left = b.max_usd - usedSince(home, job, b);
  return Math.max(0, b.per_day ? Math.min(left, b.per_day - spentToday(home, job)) : left);
}

/**
 * Throws unless the job has an approved budget with room for `estUsd` more, and unless the owner's
 * overall cap for its kind has room: `_monthly` for recurring jobs (this calendar month, UTC),
 * `_total` for one-time jobs (all time). Hitting either means asking the owner again.
 */
export function requireBudget(home: string, job: string, estUsd: number) {
  if (estUsd === 0) return; // free work (a model on the owner's own server) needs no budget
  const all = budgets(home);
  const b = all[job];
  if (!b) throw new BudgetError(`no approved budget for "${job}": run \`dojo quote\` and ask the owner`);
  if (stopped(home).includes(job)) throw new BudgetError(`"${job}" stopped: ${FAILS} paid replies failed in a day`);
  const used = usedSince(home, job, b);
  if (used + estUsd > b.max_usd)
    throw new BudgetError(`"${job}" would exceed its $${b.max_usd} budget ($${used.toFixed(4)} spent)`);
  // per_day paces a monthly budget: the rest waits for tomorrow rather than spending the month in a week.
  if (b.per_day && spentToday(home, job) + estUsd > b.per_day)
    throw new BudgetError(`"${job}" reached today's $${b.per_day} (budget pacing)`);
  const recurring = (j: string) => all[j]?.period === 'month';
  const [kind, cap, kindUsed] =
    b.period === 'month'
      ? (['recurring', all._monthly, spent(home, recurring, new Date().toISOString().slice(0, 7))] as const)
      : (['one-time', all._total, spent(home, (j) => !recurring(j))] as const);
  if (cap && kindUsed + estUsd > cap.max_usd)
    throw new BudgetError(
      `${kind} paid jobs together would exceed the owner's $${cap.max_usd} cap: ask the owner before spending more`,
    );
}

type Usage = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

/** One model call's spend, priced from its model, with what it was for and its tokens (cache reads and writes
 * included, so each job's cache hit rate can be measured). */
export function recordCall(
  home: string,
  job: string,
  call: { model: string; usage: Usage; input?: string },
  detail = {},
) {
  const { model, usage: u, input } = call;
  const t = { in: u.input, out: u.output, cr: u.cacheRead ?? 0, cw: u.cacheWrite ?? 0 };
  recordSpend(home, job, costUsd(model, u.input, u.output), { model, input, ...detail, ...t });
}

/** A paid call outside the model tiers (a search, a page read, a relayed API): refused without budget room, else recorded
 * with why before it is made, so nothing dojo pays for is off the books. */
export function pay(home: string, job: string, usd: number, detail: Record<string, unknown> = {}) {
  requireBudget(home, job, usd);
  recordSpend(home, job, usd, detail);
}

export function recordSpend(home: string, job: string, usd: number, detail: Record<string, unknown> = {}) {
  appendFileSync(
    join(home, 'spend.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), job, usd, ...detail }) + '\n',
  );
}

/** Model spend per job over the last `days`: calls, dollars and the share of input read from the prompt cache. */
export function spendByJob(home: string, days = 7): string[] {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const t = new Map<string, { n: number; usd: number; inp: number; cr: number }>();
  for (const e of spendLog(home)) {
    if (e.at < since) continue;
    const k = e.kind ? `${e.job}:${e.kind}` : e.job,
      r = t.get(k) ?? { n: 0, usd: 0, inp: 0, cr: 0 };
    t.set(k, { n: r.n + 1, usd: r.usd + e.usd, inp: r.inp + (e.in ?? 0), cr: r.cr + (e.cr ?? 0) });
  }
  return [...t]
    .sort((a, b) => b[1].usd - a[1].usd)
    .slice(0, 12)
    .map(
      ([k, r]) =>
        `  ${k}: ${r.n} calls, ${r.usd.toFixed(2)} USD, ${r.inp ? Math.round((100 * r.cr) / r.inp) : 0}% of input from cache`,
    );
}

/** $ per million tokens, standard tier (provider pricing pages, 2026-11-19). Batch API halves these. */
export const PRICES = {
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-opus-5-5': { in: 4, out: 20 },
  'grok-4.20-0309-non-reasoning': { in: 1.25, out: 2.5 },
  'grok-4.7': { in: 2, out: 6 },
  'gpt-5.4-mini': { in: 0.75, out: 4.5 },
  'gpt-5.4': { in: 2.5, out: 15 },
  'gemini-3.8-flash': { in: 1.5, out: 7.5 }, // its listed price from Jan 1, 2027 (Google's page lists half until then)
} as const;

export function costUsd(model: string, inTok: number, outTok: number, batch = false) {
  const p = PRICES[model as keyof typeof PRICES] ?? { in: 10, out: 50 }; // unknown: priced high, so budgets stay safe
  return ((inTok * p.in + outTok * p.out) / 1e6) * (batch ? 0.5 : 1);
}
