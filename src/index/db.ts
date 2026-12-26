import { PGlite } from '@electric-sql/pglite';
import { lock } from '../lock.ts';
import { sha256 } from '../archive/hash.ts';
import { GRAPH_SCHEMA } from '../graph/store.ts';
import { ENTITY_SCHEMA } from '../graph/entities.ts';
import { EMBED_SCHEMA } from './embeddings.ts';
import { COPIES_SCHEMA } from './copies.ts';
import { GRAPH_TABLES_SCHEMA, GRAPH_VIEWS } from '../graph/graph.ts';
import { THREAD_SCHEMA } from '../threads/thread.ts';
import { REPLACED_SCHEMA } from '../topics/replaced.ts';

/** The derived layer. Everything here can be rebuilt from the archive with `dojo derive`. */
export type Sql = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(text: string): Promise<unknown>;
  close(): Promise<void>;
  /** Run fn on one connection inside a transaction: readers see the old rows until it commits. */
  tx<T>(fn: (s: Sql) => Promise<T>): Promise<T>;
};

/** derive_state holds bookkeeping that survives a full rebuild: raw text (kv, setKv) or JSON (state, save). */
export const kv = async (sql: Sql, k: string) =>
  (await sql.query<{ v: string }>('select v from derive_state where k = $1', [k])).rows[0]?.v;
export const setKv = (sql: Sql, k: string, v: string) =>
  sql.query('insert into derive_state values ($1, $2) on conflict (k) do update set v = $2', [k, v]);
export const state = async <T>(sql: Sql, k: string, fallback: T): Promise<T> => {
  const v = await kv(sql, k);
  return v ? (JSON.parse(v) as T) : fallback;
};
export const save = (sql: Sql, k: string, v: unknown) => setKv(sql, k, JSON.stringify(v));
/** The `n` a counting query selects. */
export const count = async (sql: Sql, q: string) => (await sql.query<{ n: number }>(q)).rows[0].n;

/** A row, unless one with its key is there already: an archive event replayed again, or a mark set once. */
export const insertNew = (sql: Sql, table: string, row: unknown[], key = '') =>
  sql.query(
    `insert into ${table} values (${row.map((_, i) => `$${i + 1}`).join(', ')}) on conflict ${key} do nothing`,
    row,
  );

const SCHEMA = `
create table if not exists sessions (
  id text primary key, provider text not null, title text, model text, cwd text,
  started_at timestamptz, last_at timestamptz, topic text);
create table if not exists turns (
  id text primary key, session_id text not null, provider text not null, model text,
  role text not null, at timestamptz, text text not null, text_hash text not null,
  tsv tsvector generated always as (to_tsvector('english', left(text, 200000))) stored);
create index if not exists turns_tsv on turns using gin (tsv);
create index if not exists turns_session on turns (session_id, at);
create index if not exists turns_at on turns (at desc nulls last);
create index if not exists turns_hash on turns (text_hash);
create index if not exists turns_session_hash on turns (session_id, text_hash);
create index if not exists turns_provider on turns (provider, session_id, at); -- index-only status counts, never a heap scan
create table if not exists derive_state (k text primary key, v text not null);
create table if not exists lexicon (word text primary key, ndoc int not null);
create table if not exists derived_segments (name text primary key);
create table if not exists source_specs (source text primary key, spec jsonb not null, model text not null, at timestamptz not null);
create table if not exists memories (subject text primary key, text text not null, at timestamptz not null, sources text[] not null default '{}');
create table if not exists memory_covered (subject text not null, session_id text not null, upto timestamptz not null, primary key (subject, session_id));
create table if not exists inferred (session_id text primary key, model text not null, topic text, confident boolean not null, at timestamptz not null);
create table if not exists prefs (id text primary key, text text not null, at timestamptz not null, removed_at timestamptz);
alter table prefs add column if not exists place text;
create table if not exists topics (
  slug text primary key, name text not null, parent text,
  aliases text[] not null default '{}', paths text[] not null default '{}');
create table if not exists filing (
  session_id text primary key, topic text not null, how text not null, at timestamptz);
create index if not exists filing_topic on filing (topic);
create index if not exists sessions_last_at on sessions (last_at desc nulls last);
create index if not exists sessions_provider_last on sessions (provider, last_at desc nulls last);
create index if not exists sessions_provider_started on sessions (provider, started_at); -- a meeting note finds the event it followed
alter table topics add column if not exists defined_at timestamptz not null default '-infinity', add column if not exists retired_at timestamptz,
  add column if not exists description text, add column if not exists icon text, add column if not exists ord int,
  add column if not exists chats boolean not null default true, add column if not exists retired_into text;
create table if not exists refiled (session_id text primary key, at timestamptz not null);
create table if not exists facts (
  id text primary key, topic text not null, text text not null, session_id text, at timestamptz not null);
create index if not exists facts_topic on facts (topic, at desc);
create table if not exists app_data (app text not null, dataset text not null, key text not null, data jsonb not null,
  cites text[] not null, reason text not null, at timestamptz not null, primary key (app, dataset, key));
create table if not exists session_tags (session_id text not null, tag text not null, at timestamptz not null, primary key (session_id, tag));`;

/** Tables first, then the graph views over them. */
const ALL = () =>
  SCHEMA +
  REPLACED_SCHEMA +
  COPIES_SCHEMA +
  GRAPH_SCHEMA +
  ENTITY_SCHEMA +
  EMBED_SCHEMA +
  GRAPH_TABLES_SCHEMA +
  THREAD_SCHEMA +
  GRAPH_VIEWS;

/** DATABASE_URL (cloud): a real Postgres server. Otherwise embedded Postgres in a data dir. */
export async function openSql(dataDir: string, url = process.env.DATABASE_URL): Promise<Sql> {
  return url ? openPg(url) : openEmbedded(dataDir);
}

async function openPg(url: string): Promise<Sql> {
  const { default: pg } = await import('pg'); // deferred: only the server (DATABASE_URL) talks to a Postgres server
  // A long nightly query is fine; a stuck one must not hold a connection forever.
  // Meaning search: look at 400 index candidates (the default 40 starves filtered searches) and keep
  // scanning when filters remove results.
  const pool = new pg.Pool({
    connectionString: url,
    max: 16,
    statement_timeout: 15 * 60 * 1000,
    options: '-c hnsw.ef_search=400 -c hnsw.iterative_scan=relaxed_order',
  });
  pool.on('error', (e) => console.error(`postgres idle client error (recovering): ${e.message}`)); // never crash the server
  const sql: Sql = {
    query: (text, params) => pool.query(text, params as unknown[]) as never,
    exec: (text) => pool.query(text),
    close: () => pool.end(),
    async tx(fn) {
      const c = await pool.connect();
      const inner = within({ query: (t, p) => c.query(t, p as unknown[]) as never, exec: (t) => c.query(t) });
      try {
        await c.query('begin');
        const out = await fn(inner);
        await c.query('commit');
        return out;
      } catch (e) {
        await c.query('rollback').catch(() => {}); // the original error is the one to throw; a failed rollback ends the transaction anyway
        throw e;
      } finally {
        c.release();
      }
    },
  };
  await applySchema(sql);
  return sql;
}

/** The schema, applied only when its text changed and by one process at a time: replacing a view waits on every reader
 * of it, so applying it at each start held the server back for minutes, and two starts at once deadlocked. */
async function applySchema(sql: Sql) {
  const v = sha256(ALL());
  if ((await kv(sql, 'schema').catch(() => undefined)) === v) return; // no derive_state yet: a new database
  await sql.tx((t) => t.exec(`select pg_advisory_xact_lock(4370); ${ALL()}`).then(() => setKv(t, 'schema', v)));
}

/** A transaction's own connection as an Sql: nested transactions join it, and only the owner closes it. */
function within(c: Pick<Sql, 'query' | 'exec'>): Sql {
  const inner: Sql = { ...c, close: async () => {}, tx: (f) => f(inner) };
  return inner;
}

/** Embedded Postgres allows one process per data dir; the lock makes a second opener fail fast. */
async function openEmbedded(dataDir: string): Promise<Sql> {
  const unlock = lock(dataDir + '.lock', 'the index database (stop `dojo serve` first)');
  const db = new PGlite(dataDir);
  const sql: Sql = {
    query: (text, params) => db.query(text, params) as never,
    exec: (text) => db.exec(text),
    close: async () => {
      await db.close();
      unlock();
    },
    tx: (fn) => db.transaction((t) => fn(within({ query: (q, p) => t.query(q, p) as never, exec: (q) => t.exec(q) }))),
  };
  await applySchema(sql);
  return sql;
}
