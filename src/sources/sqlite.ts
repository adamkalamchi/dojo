import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../archive/hash.ts';
import type { Archive, Writer } from '../archive/store.ts';

/**
 * full: every row each pass (small tables; edits become new versions).
 * append: only rows past the highest rowid seen, plus a full pass once a day to catch edits.
 */
/** extra: more columns over the row as `t`, so a row carries what other tables say of it in ids that hold across Macs. */
export type TableSpec = { table: string; mode: 'full' | 'append'; extra?: string };
/** tag: names which database a row came from when one source reads several (Contacts has one per account). */
/** attach: one more store, read in `extra` as `other` (an app that keeps its address book apart). */
export type SqliteSource = { source: string; path: string; tables: TableSpec[] | 'all'; tag?: string; attach?: string };

type Cursor = { maxRowid: number; lastFull: number };

const DAY = 24 * 60 * 60 * 1000;

const uri = (path: string) => `file:${encodeURI(path)}?immutable=1`;

export function openReadOnly(path: string): DatabaseSync {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    db.prepare('select count(*) from sqlite_master').get();
    return db;
  } catch {
    return new DatabaseSync(uri(path), { readOnly: true });
  }
}

/** An integer as a number when exact, else as its exact decimal string (iMessage stores 64-bit ids). */
const int = (v: bigint) =>
  v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();

/** Row to JSON-safe object: blobs as {b64}, integers exact. */
const plain = (row: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      k,
      v instanceof Uint8Array ? { b64: Buffer.from(v).toString('base64') } : typeof v === 'bigint' ? int(v) : v,
    ]),
  );

function tablesOf(db: DatabaseSync, spec: SqliteSource['tables']): TableSpec[] {
  if (spec !== 'all') return spec;
  const rows = db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as {
    name: string;
  }[];
  return rows.map((r) => ({ table: r.name, mode: 'full' }));
}

/** Capture rows of a local SQLite store (Apple apps and the like) as archive records. */
export async function captureSqlite(a: Archive, w: Writer, s: SqliteSource): Promise<number> {
  if (!existsSync(s.path)) return 0;
  const stamp = [s.path, `${s.path}-wal`, s.attach ?? '']
    .filter(existsSync)
    .map((p) => `${statSync(p).size}:${statSync(p).mtimeMs}`)
    .concat(sha256(JSON.stringify(s.tables)).slice(0, 8))
    .join('|'); // what is read changed too: read again
  const prev = a.cursor<{ stamp: string }>(`${s.path}#stamp`);
  if (prev?.stamp === stamp) return 0;
  const db = openReadOnly(s.path);
  let added = 0;
  try {
    if (s.attach) db.exec(`attach '${uri(s.attach)}' as other`);
    for (const t of tablesOf(db, s.tables)) added += await captureTable(a, w, db, s, t);
  } finally {
    db.close();
  }
  w.setCursor(`${s.path}#stamp`, { stamp });
  return added;
}

async function captureTable(a: Archive, w: Writer, db: DatabaseSync, s: SqliteSource, t: TableSpec) {
  const ck = `${s.path}#${t.table}${t.extra ? `#${sha256(t.extra).slice(0, 8)}` : ''}`; // new columns: read it all again
  const cur = a.cursor<Cursor>(ck) ?? { maxRowid: 0, lastFull: 0 };
  const full = t.mode === 'full' || Date.now() - cur.lastFull > DAY;
  let stmt;
  try {
    stmt = db.prepare(
      `select t.rowid as __rowid, t.*${t.extra ? `, ${t.extra}` : ''} from "${t.table}" t ${full ? '' : 'where t.rowid > ?'} order by t.rowid`,
    );
  } catch {
    return 0;
  } // WITHOUT ROWID or unreadable table
  stmt.setReadBigInts(true); // a 64-bit value must not abort the table
  const prevMax = BigInt(cur.maxRowid);
  let added = 0;
  let max = cur.maxRowid;
  for (const r of (full ? stmt.iterate() : stmt.iterate(prevMax)) as Iterable<Record<string, unknown>>) {
    const { __rowid, ...row } = r;
    const rowid = Number(__rowid);
    if (rowid > max) max = rowid;
    if (
      await w.put({
        source: s.source,
        kind: 'row',
        key: `${s.tag ? `${s.tag}/` : ''}${t.table}:${rowid}`,
        body: JSON.stringify(plain(row)),
      })
    )
      added++;
  }
  w.setCursor(ck, { maxRowid: max, lastFull: full ? Date.now() : cur.lastFull } satisfies Cursor);
  return added;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Keep text as text; binary values as base64 so the record stays exact. */
function encode(v: string | Uint8Array | null): { body: unknown; encoding: string } {
  if (v === null || typeof v === 'string') return { body: v, encoding: 'text' };
  try {
    return { body: utf8.decode(v), encoding: 'utf8' };
  } catch {
    return { body: Buffer.from(v).toString('base64'), encoding: 'base64' };
  }
}

const ITEM_KEYS = /chat|composer|prompt|aiService|agent/i;

/**
 * Capture Cursor's chat state: every cursorDiskKV row (composers, bubbles, agent blobs,
 * checkpoints) and the chat-related ItemTable rows. Changed values become new versions.
 */
export async function captureCursorDb(a: Archive, w: Writer, path: string) {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  const prev = a.cursor<{ size: number; mtime: number }>(path);
  if (prev && prev.size === st.size && prev.mtime === st.mtimeMs) return 0;
  const db = openReadOnly(path);
  let added = 0;
  try {
    for (const table of ['cursorDiskKV', 'ItemTable']) added += await captureKv(a, w, db, table);
  } finally {
    db.close();
  }
  w.setCursor(path, { size: st.size, mtime: st.mtimeMs });
  return added;
}

async function captureKv(a: Archive, w: Writer, db: DatabaseSync, table: string) {
  if (!db.prepare("select 1 from sqlite_master where type='table' and name = ?").get(table)) return 0;
  let added = 0;
  const keys = db.prepare(`select key from ${table}`).all() as { key: string }[];
  const get = db.prepare(`select key, value from ${table} where key = ?`);
  for (const { key } of keys) {
    if (table === 'ItemTable' && !ITEM_KEYS.test(key)) continue;
    const rkey = `${table}:${key}`;
    if (key.startsWith('agentKv:blob:') && a.hasKey('cursor', rkey)) continue; // content-addressed: once captured, never changed
    const row = get.get(key) as { value: string | Uint8Array | null } | undefined;
    if (!row) continue;
    const { body, encoding } = encode(row.value);
    if (await w.put({ source: 'cursor', kind: 'kv', key: rkey, at: atOf(body), body, meta: { encoding } })) added++;
  }
  return added;
}

function atOf(body: unknown): string | null {
  if (typeof body !== 'string') return null;
  const m = /"(?:createdAt|lastUpdatedAt)"\s*:\s*(\d{12,14})/.exec(body.slice(0, 2000));
  return m ? new Date(Number(m[1])).toISOString() : null;
}
