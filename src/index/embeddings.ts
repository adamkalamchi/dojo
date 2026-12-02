import { appendRecords } from '../archive/serial.ts';
import type { Stored } from '../archive/types.ts';
import type { Sql } from './db.ts';
import type { Derived } from './types.ts';

export const EMBED_SCHEMA = `
create table if not exists embeddings (
  model text not null, text_hash text not null, vec real[] not null, primary key (model, text_hash));`;

export type Embedder = { model: string; embed(texts: string[]): Promise<number[][]> };

/** Vectors as base64 float32: compact and exact. */
const pack = (v: number[]) => Buffer.from(new Float32Array(v).buffer).toString('base64');
// Copy out of Node's shared Buffer pool before viewing the bytes as float32.
const unpack = (b64: string) => Array.from(new Float32Array(new Uint8Array(Buffer.from(b64, 'base64')).buffer));

/** Embed these rows: archive the vectors first, so a rebuild restores them instead of paying again (rule: never pay
 * twice), then index them. */
export async function embedRows(
  sql: Sql,
  archive: string,
  e: Embedder,
  rows: { text_hash: string; text: string }[],
): Promise<number> {
  if (!rows.length) return 0;
  const vecs = await e.embed(rows.map((r) => r.text));
  await appendRecords(
    archive,
    rows.map((r, i) => ({
      source: 'embedding',
      kind: 'vector',
      key: `${e.model}:${r.text_hash}`,
      body: pack(vecs[i]),
    })),
  );
  await writeVectors(
    sql,
    rows.map((r, i) => ({ model: e.model, text_hash: r.text_hash, vec: vecs[i] })),
  );
  return rows.length;
}

const WINDOW = 8192;
/** A turn is embedded by its head: enough to place its meaning, and a bounded price. */
export const EMBED_CHARS = 8000;

/**
 * Distinct turn texts not yet embedded with `model`, in text_hash order after `after` (restartable).
 * Walks the hash index in fixed windows, so each step costs the same whatever the planner believes.
 * `last` is where to continue; null when the walk is done. Bulk mail (provider 'newsletter') is never
 * embedded: keyword search finds it, and message evidence lists it after real mail anyway.
 */
export async function missing(sql: Sql, model: string, limit: number, after = '') {
  const out: { text_hash: string; text: string }[] = [];
  let last: string | null = after;
  while (last !== null && out.length < limit) {
    const res: { rows: { text_hash: string | null; text: string | null; last: string | null }[] } = await sql.query(
      `with w as (select text_hash from turns where text_hash > $3 and provider <> 'newsletter' order by text_hash limit ${WINDOW}),
         m as (select distinct text_hash from w where not exists (select 1 from embeddings x where x.model = $1 and x.text_hash = w.text_hash))
       select m.text_hash, (select left(t.text, $2) from turns t where t.text_hash = m.text_hash limit 1) text, (select max(text_hash) from w) last
       from m union all select null, null, (select max(text_hash) from w) order by 1 nulls last`,
      [model, EMBED_CHARS, last],
    );
    last = res.rows.at(-1)?.last ?? null;
    for (const r of res.rows) if (r.text_hash && r.text != null) out.push({ text_hash: r.text_hash, text: r.text });
  }
  return { rows: out, last };
}

/** Archive records of kind 'vector' restore the cache during derive. */
export function fromEmbedding(r: Stored): Derived {
  const i = r.key.lastIndexOf(':');
  if (typeof r.body !== 'string' || i < 0) return { turns: [], sessions: [] };
  return {
    turns: [],
    sessions: [],
    vectors: [{ model: r.key.slice(0, i), text_hash: r.key.slice(i + 1), vec: unpack(r.body) }],
  };
}

let pgvector: boolean | undefined;

/** pgvector (the server) keeps one copy in an indexed vector column; elsewhere vectors stay as real[]. */
export async function hasPgvector(sql: Sql): Promise<boolean> {
  pgvector ??=
    (
      await sql.query<{ n: number }>(
        "select count(*)::int n from information_schema.columns where table_name = 'embeddings' and column_name = 'v'",
      )
    ).rows[0].n > 0;
  return pgvector;
}

export async function writeVectors(sql: Sql, v: { model: string; text_hash: string; vec: number[] }[]) {
  if (!v.length) return;
  const pg = await hasPgvector(sql);
  for (let i = 0; i < v.length; i += 500) {
    const b = v.slice(i, i + 500);
    const params = [b.map((x) => x.model), b.map((x) => x.text_hash), b.map((x) => `[${x.vec.join(',')}]`)];
    await sql.query(
      pg
        ? `insert into embeddings (model, text_hash, vec, v) select m, h, '{}', vv::vector from unnest($1::text[], $2::text[], $3::text[]) a(m, h, vv) on conflict do nothing`
        : `insert into embeddings (model, text_hash, vec) select m, h, ('{' || trim(both '[]' from vv) || '}')::real[] from unnest($1::text[], $2::text[], $3::text[]) a(m, h, vv) on conflict do nothing`,
      params,
    );
  }
}

/**
 * The nearest-neighbour index over binary-quantized vectors: 64 bytes per text instead of 1-2 KB, so it
 * fits in a small server's memory and builds in minutes; search re-ranks its candidates at full
 * precision. The build memory is a role default, because a pooled `set` would land on another connection.
 */
export const VECTOR_INDEX = 'embeddings_vb';
export async function ensureVectorIndex(sql: Sql) {
  if (!(await hasPgvector(sql))) return;
  await sql.query("alter role current_user set maintenance_work_mem = '512MB'");
  await sql.query('drop index concurrently if exists embeddings_vh');
  await sql.query(
    `create index concurrently if not exists ${VECTOR_INDEX} on embeddings using hnsw ((binary_quantize(v)::bit(512)) bit_hamming_ops) with (m = 8, ef_construction = 32)`,
  );
}
