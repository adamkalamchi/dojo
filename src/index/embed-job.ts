import { aside, fileList, settle, type Run } from '../dead-letter.ts';
import { recordSpend, requireBudget } from '../llm/budget.ts';
import { embedder, type Paid } from '../llm/embed.ts';
import type { paths } from '../config.ts';
import type { Sql } from './db.ts';
import { EMBED_CHARS, embedRows, ensureVectorIndex, missing } from './embeddings.ts';

type Paths = ReturnType<typeof paths>;
const FETCH = 2048;
const REQUEST_CHARS = 600_000; // ~150k tokens: well under the API's per-request limit

/** Split rows into requests within the API's size limit and the embedder's batch. */
export function chunks<T extends { text: string }>(rows: T[], items: number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const r of rows) {
    if (cur.length && (size + r.text.length > REQUEST_CHARS || cur.length >= items)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(r);
    size += r.text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

type Row = { text_hash: string; text: string };

/** A request, or when it fails, each half of it in turn, down to one text: a text that fails alone is set aside
 * (dead-letter.ts), found in about twice log2(batch) requests; two in a row are the embedder or the store, and stop the
 * pass after about log2(batch) more. Each request is budget-checked before and recorded as spent once answered: a
 * request that failed was not billed, so a text is paid once by the request that stored it. A request whose store
 * failed after the embedder answered is paid, and its texts again in each half it splits into (two failures in a row
 * end that) and on a later retry. A half stored before an outage is kept. */
async function embedChunk(sql: Sql, p: Pick<Paths, 'archive' | 'home'> & { run: Run }, e: Paid, c: Row[]) {
  const paid = { ...e, embed: (t: string[]) => e.embed(t).then((v) => (spend(p.home, e, t.length), v)) };
  const cost = (rows: Row[]) => (rows.reduce((s, r) => s + Math.ceil(r.text.length / 4), 0) * e.usdPerM) / 1e6;
  const failure = (rows: Row[]) =>
    // a budget refused throws here, before the request: the pass stops, no text is set aside
    (requireBudget(p.home, 'embeddings', cost(rows)), embedRows(sql, p.archive, paid, rows))
      .then(() => null)
      .catch((x: unknown) => x ?? 'failed');
  const some = async (rows: Row[]): Promise<number> => {
    const err = await failure(rows);
    // retried already (429, 5xx), refused (key), unreachable or absent: the embedder or the store is down, not this
    // text, and halving would only pay again; a local model that stopped may be one text, so it is halved down to it
    if (/HTTP (40[13]|429|5\d\d)|no server Python|fetch failed|timeout|connect/i.test(String(err))) throw err;
    if (!err || rows.length === 1)
      return settle(p.run, err ? [] : rows.map((r) => r.text_hash), err ? [[rows[0].text_hash, err]] : []);
    return (await some(rows.slice(0, rows.length >> 1))) + (await some(rows.slice(rows.length >> 1)));
  };
  return some(c);
}

const spend = (home: string, e: Paid, n: number) =>
  e.usdPerM && recordSpend(home, 'embeddings', (e.lastTokens * e.usdPerM) / 1e6, { tokens: e.lastTokens, n });

/** Embed rows request by request, each budget-checked first (embedChunk). The list of texts set aside is saved after
 * each chunk, even a failed one; two passes at once may drop each other's, which only brings those texts back sooner. */
export async function embedPaid(sql: Sql, p: Pick<Paths, 'archive' | 'home'>, e: Paid, rows: Row[]) {
  const run = fileList(p.home, 'embed'),
    { held } = aside(run.letters),
    todo = rows.filter((r) => !held.has(r.text_hash));
  let done = 0;
  for (const c of chunks(todo, e.batch)) done += await embedChunk(sql, { ...p, run }, e, c).finally(run.save);
  return done;
}

/** Embed every distinct turn not yet embedded. */
export async function embedAll(sql: Sql, archive: string, home: string, log = console.log) {
  const e = embedder();
  let after: string | null = '';
  let done = 0;
  while (after !== null) {
    const { rows, last } = await missing(sql, e.model, FETCH, after);
    done += await embedPaid(sql, { archive, home }, e, rows);
    after = last;
    log(`embedded ${done}`);
  }
  await ensureVectorIndex(sql);
  return done;
}

/** By day: embed only what arrived in the last day (the at index, not a walk of every turn), so it is found by meaning in minutes. */
export async function embedRecent(sql: Sql, archive: string, home: string, limit = 2000): Promise<number> {
  const e = embedder();
  const rows = (
    await sql.query<{ text_hash: string; text: string }>(
      `select distinct on (t.text_hash) t.text_hash, left(t.text, ${EMBED_CHARS}) text from turns t
     where t.at > now() - interval '1 day' and t.provider <> 'newsletter'
       and not exists (select 1 from embeddings x where x.model = $1 and x.text_hash = t.text_hash)
     order by t.text_hash limit $2`,
      [e.model, limit],
    )
  ).rows;
  return embedPaid(sql, { archive, home }, e, rows);
}
