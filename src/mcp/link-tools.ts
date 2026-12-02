import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RELS, type Rel } from '../graph/vocab.ts';
import type { Sql } from '../index/db.ts';
import { MEETINGS } from '../index/providers.ts';
import { askWhich, resolveSubject } from '../memory/resolve.ts';
import { commit } from '../topics/apply.ts';
import { now, text, tools } from './format.ts';

type Link = { from: string; relation: Rel; to: string; note?: string; until?: string; remove?: boolean };

const SYMMETRIC = new Set([
  'sibling',
  'spouse',
  'partner',
  'partner_of',
  'relative',
  'friend',
  'colleague',
  'knows',
  'same_as',
  'not_same_as',
]);

/** Every id a node may be stored under: itself, 'me' for the owner, its old-system ids (by email or phone), and ids merged into it. */
const storedIds = (
  n: string,
) => `(with x as (select case when ${n} = 'me' then 'person:' || (select id from people where me limit 1) else ${n} end node)
  select node from x union select 'me' from x where node = 'person:' || (select id from people where me limit 1)
  union select l.old from x join person_ids pi on pi.node = x.node join legacy_ids l on l.kind = pi.kind and l.value = pi.value and l.kind in ('email', 'phone')
  union select 'person:' || r.old from x join person_redirects r on 'person:' || r.new = x.node)`;

/** The stored edges a removal means: the link as written, plus any written under old ids for the same two nodes (either way round when symmetric). */
async function storedAs(sql: Sql, rel: string, src: string, dst: string): Promise<[string, string][]> {
  return (
    await sql.query<{ src: string; dst: string }>(
      `select src, dst from edge_facts where rel = $1 and removed_at is null and ((src in ${storedIds('$2')} and dst in ${storedIds('$3')})
       or ($4 and src in ${storedIds('$3')} and dst in ${storedIds('$2')}))`,
      [rel, src, dst, SYMMETRIC.has(rel)],
    )
  ).rows.map((r) => [r.src, r.dst]);
}

/** The owner states a relationship; code resolves both ends (or asks which person) and records it. */
export function registerLinkTool(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'link',
    'Only when the owner states a relationship ("Ann is my sister", "this idea came from Acme", "not the same person"): link two nodes. Use remove: true when the owner says a link is wrong.',
    {
      from: z.string(),
      relation: z.enum(RELS),
      to: z.string(),
      note: z.string().max(1000).optional(),
      until: z.string().optional().describe('ISO date the relation ended ("worked at")'),
      remove: z.boolean().optional(),
    },
    async (a) => text(await link(sql, archive, a)),
  );
}

/** A call becomes a node only once something links to it, so the graph doesn't hold one per meeting. */
async function meetingNode(sql: Sql, archive: string, id: string): Promise<string | undefined> {
  const node = `meeting:${id}`;
  const q = `select coalesce(title, id) name, exists (select 1 from nodes where id = $3) known
    from sessions where id = $1 and provider = any($2)`;
  const s = (await sql.query<{ name: string; known: boolean }>(q, [id, MEETINGS, node])).rows[0];
  if (s && !s.known)
    await commit(sql, archive, {
      type: 'node.define',
      id: node,
      nodeType: 'meeting',
      name: s.name,
      note: null,
      at: now(),
    });
  return s && node;
}

const resolveEnd = async (sql: Sql, archive: string, q: string) =>
  (await resolveSubject(sql, q))?.key ?? (await meetingNode(sql, archive, q.trim()));

/** Record the link (or its removal) between the two resolved nodes, or ask which one was meant. */
async function link(sql: Sql, archive: string, a: Link): Promise<string> {
  const [src, dst] = [await resolveEnd(sql, archive, a.from), await resolveEnd(sql, archive, a.to)];
  const ref = !src ? a.from : a.to;
  if (!src || !dst)
    return askWhich(
      sql,
      ref,
      `Couldn't find ${ref}. Use node to check the name, or add_node first.`,
      ', then link by id',
    );
  if (!a.remove) {
    await commit(sql, archive, {
      type: 'edge.add',
      src,
      rel: a.relation,
      dst,
      note: a.note ?? null,
      by: 'owner',
      at: now(),
      until: a.until ?? null,
    });
    return `Linked: ${src} ${a.relation} ${dst}.`;
  }
  const gone = await storedAs(sql, a.relation, src, dst);
  for (const [x, y] of gone.length ? gone : [[src, dst]])
    await commit(sql, archive, { type: 'edge.remove', src: x, rel: a.relation, dst: y, at: now() });
  return gone.length
    ? `Removed ${gone.length} stored link(s): ${src} ${a.relation} ${dst}.`
    : `No stored link ${src} ${a.relation} ${dst}; recorded that it does not hold (a link derived from shared threads or labels is unchanged).`;
}
