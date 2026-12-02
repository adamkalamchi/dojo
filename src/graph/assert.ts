// What someone asserts about the graph: the owner (in chat), a model, or an imported system. Each is an
// archive event, so the graph survives a rebuild; a later assertion about the same edge wins.
import { insertNew, type Sql } from '../index/db.ts';
import type { DojoEvent } from '../index/types.ts';
import { slugify } from '../topics/events.ts';
import { normalizeRel } from './vocab.ts';

export type GraphEvent = Extract<
  DojoEvent,
  {
    type:
      | 'type.define'
      | 'node.define'
      | 'edge.add'
      | 'edge.remove'
      | 'legacy.id'
      | 'thread.goal'
      | 'statement.add'
      | 'card.move';
  }
>;

/** Node ids: `<type>:<slug>` for anything defined by name. */
export const nodeId = (type: string, name: string) => `${type}:${slugify(name)}`;

type Of<K extends GraphEvent['type']> = Extract<GraphEvent, { type: K }>;
type Handlers = { [K in GraphEvent['type']]: (sql: Sql, e: Of<K>) => Promise<unknown> };

const HANDLERS: Handlers = {
  'type.define': (sql, e) =>
    sql.query(
      `insert into node_types values ($1, $2, $3, $4) on conflict (type) do update set words = $2, ask = $3, at = $4
        where node_types.at <= $4`,
      [e.name, e.words, e.ask, e.at],
    ),
  'node.define': (sql, e) =>
    sql.query(
      `insert into node_facts values ($1, $2, $3, $4, $5) on conflict (id) do update set type = $2, name = $3, note = coalesce($4, node_facts.note), at = $5
        where node_facts.at <= $5`,
      [e.id, e.nodeType, e.name, e.note, e.at],
    ),
  'edge.add': addEdge,
  // A tombstone: a removal replayed before its add (or before an older re-applied add) still holds.
  'edge.remove': (sql, e) =>
    sql.query(
      `insert into edge_facts (src, rel, dst, note, by, at, removed_at) values ($1, $2, $3, null, 'owner', $4, $4)
        on conflict (src, rel, dst) do update set removed_at = case when edge_facts.at > $4 then edge_facts.removed_at else greatest(coalesce(edge_facts.removed_at, $4), $4) end`,
      [e.src, normalizeRel(e.rel).rel, e.dst, e.at],
    ),
  'card.move': (sql, e) =>
    sql.query(
      `insert into card_lanes values ($1, $2, $3) on conflict (id) do update set lane = $2, at = $3 where card_lanes.at <= $3`,
      [e.id, e.lane, e.at],
    ),
  'statement.add': (sql, e) => insertNew(sql, 'statement_facts', [e.id, e.node, e.facet, e.text, e.by, e.at], '(id)'),
  'thread.goal': (sql, e) =>
    sql.query(
      'insert into thread_goals (session_id, goal, by, at, refines, use_case) values ($1, $2, $3, $4, $5, $6) on conflict do nothing',
      [e.session, e.goal, e.by, e.at, e.refines ?? false, e.use ?? null],
    ),
  'legacy.id': (sql, e) => insertNew(sql, 'legacy_ids', [e.old, e.kind, e.value]),
};
export const GRAPH_EVENTS = new Set(Object.keys(HANDLERS));

/** Provenance: who asserted it (by), from which record (origin), when, and until when it held. */
function addEdge(sql: Sql, e: Of<'edge.add'>) {
  const { rel, was } = normalizeRel(e.rel);
  const note = [was && `(${was})`, e.note].filter(Boolean).join(' ') || null;
  // An add revives a removed link only when it is newer than the removal (replay order never matters).
  return sql.query(
    `insert into edge_facts (src, rel, dst, note, by, at, removed_at, origin, valid_until) values ($1, $2, $3, $4, $5, $6, null, $7, $8)
        on conflict (src, rel, dst) do update set note = coalesce($4, edge_facts.note), by = $5, at = $6, removed_at = null,
        origin = coalesce($7, edge_facts.origin), valid_until = $8
        where edge_facts.at <= $6 and (edge_facts.removed_at is null or edge_facts.removed_at < $6)`,
    [e.src, rel, e.dst, note, e.by, e.at, e.origin ?? null, e.until ?? null],
  );
}

export async function applyGraph(sql: Sql, e: GraphEvent) {
  return (HANDLERS[e.type] as (sql: Sql, e: GraphEvent) => Promise<unknown>)(sql, e);
}
