import { recordSpend, requireBudget } from '../llm/budget.ts';
import { EMBED_USD_PER_M, openaiEmbedder } from '../llm/openai-embed.ts';
import type { paths } from '../config.ts';
import type { Sql } from './db.ts';
import { EMBED_CHARS, embedRows, ensureVectorIndex, missing } from './embeddings.ts';

type Paths = ReturnType<typeof paths>;
const FETCH = 2048;
const REQUEST_CHARS = 600_000; // ~150k tokens: well under the API's per-request limit
const REQUEST_ITEMS = 2048; // the API rejects more inputs than this in one request

/** Split rows into requests within both API limits: total size and number of inputs. */
export function chunks<T extends { text: string }>(rows: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const r of rows) {
    if (cur.length && (size + r.text.length > REQUEST_CHARS || cur.length >= REQUEST_ITEMS)) {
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

/** Embed rows request by request: each budget-checked first, its spend recorded after. */
async function embedPaid(
  sql: Sql,
  { archive, home }: Pick<Paths, 'archive' | 'home'>,
  e: ReturnType<typeof openaiEmbedder>,
  rows: { text_hash: string; text: string }[],
) {
  let done = 0;
  for (const c of chunks(rows)) {
    requireBudget(
      home,
      'embeddings',
      (c.reduce((s, r) => s + Math.ceil(r.text.length / 4), 0) * EMBED_USD_PER_M) / 1e6,
    );
    done += await embedRows(sql, archive, e, c);
    recordSpend(home, 'embeddings', (e.lastTokens * EMBED_USD_PER_M) / 1e6, { tokens: e.lastTokens, n: c.length });
  }
  return done;
}

/** Embed every distinct turn not yet embedded. */
export async function embedAll(sql: Sql, archive: string, home: string, log = console.log) {
  const e = openaiEmbedder();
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
  const e = openaiEmbedder();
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
