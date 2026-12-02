/** A batch of derived rows held in memory against one budget, then written to the index in one go per table. */
import { sha256 } from '../archive/hash.ts';
import type { Sql } from './db.ts';
import type { Card, Derived, DojoEvent, Ident, SessionInfo, Turn } from './types.ts';
import { writeVectors } from './embeddings.ts';
import { ORIGIN_SQL } from './copies.ts';
import { writeCards, writeIds } from '../graph/store.ts';
import { applyEvents } from '../topics/apply.ts';

export const BATCH = 2000;
// One memory budget for everything a batch holds, in rough bytes of text. Every row kind is charged,
// so no segment (vectors, contact cards, identifiers) can pile up unflushed and exhaust memory.
export const BATCH_COST = 16_000_000;
const COST = { ident: 200, card: 1_000, event: 2_000, vectorPerDim: 24 };

type Batch = {
  cost: number;
  turns: Map<string, Turn>;
  sessions: Map<string, SessionInfo & { last?: string | null }>;
  events: DojoEvent[];
  ids: Ident[];
  cards: Card[];
  vectors: NonNullable<Derived['vectors']>;
  aliases: Map<string, string>;
};

export const fresh = (): Batch => ({
  cost: 0,
  turns: new Map(),
  sessions: new Map(),
  events: [],
  ids: [],
  cards: [],
  vectors: [],
  aliases: new Map(),
});

export function mergeSession(b: Batch, s: SessionInfo) {
  if (!s.id) return;
  const prev = b.sessions.get(s.id);
  const pick = (k: keyof SessionInfo) => s[k] ?? prev?.[k] ?? null;
  const ats = [s.at, prev?.at].filter(Boolean) as string[];
  const lasts = [s.at, prev?.last].filter(Boolean) as string[];
  b.sessions.set(s.id, {
    id: s.id,
    provider: s.provider,
    title: pick('title'),
    model: pick('model'),
    cwd: pick('cwd'),
    at: ats.sort()[0] ?? null,
    last: lasts.sort().at(-1) ?? null,
  });
}

/** Where a turn came from: its id up to the second colon ("claude-code:-work/<session>.jsonl", "chat-export:x9"). */
export const origin = (id: string) => id.split(':').slice(0, 2).join(':');

const hashText = (t: Turn) => sha256(t.role + '\n' + t.text.replace(/\s+/g, ' ').trim());

/**
 * One message once per conversation from each source: a copy of it from another source (an export of the
 * same chat, Claude Code's prompt history repeating a typed prompt) is not stored again, but the owner
 * saying "yes" twice in one transcript is two messages. A turn's source is its id up to the second colon.
 */
function oncePerSource(turns: Iterable<Turn>): Turn[] {
  const seen = new Map<string, string>();
  return [...turns].filter((t) => {
    const k = `${t.session}\u0000${hashText(t)}`,
      o = origin(t.id),
      first = seen.get(k);
    if (first === undefined) seen.set(k, o);
    return first === undefined || first === o;
  });
}

async function insertTurns(sql: Sql, T: Turn[]) {
  await sql.query(
    `insert into turns (id, session_id, provider, model, role, at, text, text_hash)
     select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::text[], $8::text[])
       u(id, session_id, provider, model, role, at, text, text_hash)
     where not exists (select 1 from turns x where x.session_id = u.session_id and x.text_hash = u.text_hash and x.id <> u.id
       and ${ORIGIN_SQL('x.id')} <> ${ORIGIN_SQL('u.id')})
     on conflict (id) do update set text = excluded.text, at = coalesce(excluded.at, turns.at), session_id = excluded.session_id, role = excluded.role,
       model = coalesce(excluded.model, turns.model), text_hash = excluded.text_hash`,
    [
      T.map((t) => t.id),
      T.map((t) => t.session),
      T.map((t) => t.provider),
      T.map((t) => t.model ?? null),
      T.map((t) => t.role),
      T.map((t) => t.at),
      T.map((t) => t.text.replaceAll('\u0000', '')),
      T.map(hashText),
    ],
  );
}

export async function flush(sql: Sql, b: Batch) {
  const T = oncePerSource(b.turns.values());
  if (T.length) await insertTurns(sql, T);
  const S = [...b.sessions.values()];
  if (S.length) await upsertSessions(sql, S);
  await applyEvents(sql, b.events);
  await writeIds(sql, dedupeIds(b.ids));
  await writeCards(sql, b.cards);
  await writeVectors(sql, b.vectors);
  if (b.aliases.size)
    await sql.query(
      `insert into session_alias select * from unnest($1::text[], $2::text[]) on conflict (alias) do update set canonical = excluded.canonical where session_alias.canonical <> ''`, // a DROP mark stays
      [[...b.aliases.keys()], [...b.aliases.values()]],
    );
}

/** One row per (session, kind, value, role) per statement: Postgres rejects duplicate upsert keys. */
function dedupeIds(ids: Ident[]): Ident[] {
  const m = new Map<string, Ident>();
  for (const i of ids) {
    const k = `${i.session}\u0000${i.kind}\u0000${i.value}\u0000${i.role}`;
    if (!m.has(k) || i.name) m.set(k, i);
  }
  return [...m.values()];
}

async function upsertSessions(sql: Sql, S: (SessionInfo & { last?: string | null })[]) {
  await sql.query(
    `insert into sessions (id, provider, title, model, cwd, started_at, last_at)
     select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::timestamptz[])
     on conflict (id) do update set title = coalesce(excluded.title, sessions.title),
       model = coalesce(excluded.model, sessions.model), cwd = coalesce(excluded.cwd, sessions.cwd),
       started_at = least(sessions.started_at, excluded.started_at), last_at = greatest(sessions.last_at, excluded.last_at)`,
    [
      S.map((s) => s.id),
      S.map((s) => s.provider),
      S.map((s) => s.title ?? null),
      S.map((s) => s.model ?? null),
      S.map((s) => s.cwd ?? null),
      S.map((s) => s.at ?? null),
      S.map((s) => s.last ?? null),
    ],
  );
}

/** Hold a record's non-turn rows, charging each against the batch budget. */
export function add(b: Batch, d: Derived) {
  for (const e of d.events ?? []) {
    b.events.push(e);
    b.cost += COST.event;
  }
  for (const i of d.ids ?? []) {
    b.ids.push(i);
    b.cost += COST.ident;
  }
  for (const c of d.cards ?? []) {
    b.cards.push(c);
    b.cost += COST.card;
  }
  for (const v of d.vectors ?? []) {
    b.vectors.push(v);
    b.cost += v.vec.length * COST.vectorPerDim;
  }
  for (const a of d.aliases ?? []) {
    b.aliases.set(a.alias, a.canonical);
    b.cost += COST.ident;
  }
}
