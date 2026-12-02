import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Sql } from '../index/db.ts';
import { commit } from '../topics/apply.ts';
import { findTopic } from '../topics/route.ts';
import { now, text, tools } from './format.ts';

const LANES = ['backlog', 'next', 'doing', 'done', 'dropped'] as const;
type Card = { id?: string; title?: string; topic?: string; lane?: (typeof LANES)[number]; note?: string };

/** The build board: a card is a node (type card), part_of its topic, in one lane. Any machine or session picks up where work stands. */
export function registerBoardTools(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'card',
    'The build board: add a card for a piece of work (title and topic; it starts in backlog), or move one by id: "doing" when you start it, "done" only once it is deployed and verified, "dropped" when the owner drops it. A note says what it is or why it moved.',
    {
      id: z.string().optional(),
      title: z.string().min(3).max(200).optional(),
      topic: z.string().optional(),
      lane: z.enum(LANES).optional(),
      note: z.string().max(2000).optional(),
    },
    async (a) => text(a.id ? await moveCard(sql, archive, { ...a, id: a.id }) : await addCard(sql, archive, a)),
  );
  tool(
    'board',
    'The build board for a topic (or all): open cards by lane with ids, latest note first. Read it at the start of a build thread to pick up where work stands.',
    { topic: z.string().optional(), closed: z.boolean().optional().describe('also done and dropped') },
    async (a) => text(await boardText(sql, a.topic, a.closed)),
  );
}

/** A new card, part_of its topic, in its lane (backlog unless given). */
async function addCard(sql: Sql, archive: string, a: Card): Promise<string> {
  const at = now();
  const t = a.topic ? await findTopic(sql, a.topic) : null;
  if (!a.title || !t) return 'A new card needs a title and an existing topic.';
  const id = `card:${randomUUID().slice(0, 8)}`;
  await commit(
    sql,
    archive,
    { type: 'node.define', id, nodeType: 'card', name: a.title.trim(), note: a.note ?? null, at },
    {
      type: 'edge.add',
      src: id,
      rel: 'part_of',
      dst: `topic:${t.slug}`,
      note: null,
      by: 'agent',
      at,
      until: null,
    },
    { type: 'card.move', id, lane: a.lane ?? 'backlog', at },
  );
  return `Added ${id} to ${a.lane ?? 'backlog'}.`;
}

/** An existing card: a note on it, a move to another lane, or both. */
async function moveCard(sql: Sql, archive: string, a: Card & { id: string }): Promise<string> {
  const at = now();
  if (!(await sql.query('select 1 from card_lanes where id = $1', [a.id])).rows.length)
    return `No card ${a.id}; see board.`;
  if (!a.lane && !a.note) return 'Give a lane to move the card, or a note.';
  if (a.note)
    await commit(sql, archive, {
      type: 'statement.add',
      id: randomUUID(),
      node: a.id,
      facet: 'about',
      text: a.note.trim(),
      by: 'agent',
      at,
    });
  if (a.lane) await commit(sql, archive, { type: 'card.move', id: a.id, lane: a.lane, at });
  return `${a.id}${a.lane ? ` is in ${a.lane}` : ': noted'}.`;
}

/** Open cards (or all, when closed) by lane, for one topic or every topic. */
async function boardText(sql: Sql, topic?: string, closed?: boolean): Promise<string> {
  const t = topic ? await findTopic(sql, topic) : null;
  if (topic && !t) return `No topic "${topic}".`;
  // A card's topic is its newest part_of a topic, followed to where a merged topic went.
  const rows = (
    await sql.query<{ id: string; name: string; lane: string; topic: string | null; note: string | null }>(
      `select * from (select n.id, n.name, c.lane, c.at, 'topic:' || case when tp.retired_at is null then tp.slug else tp.retired_into end topic,
         coalesce((select text from statement_facts where node = n.id order by at desc limit 1), n.note) note
       from node_facts n join card_lanes c on c.id = n.id
       left join lateral (select substr(e.dst, 7) slug from edge_facts e where e.src = n.id and e.rel = 'part_of' and e.removed_at is null
         and e.dst like 'topic:%' order by e.at desc limit 1) p on true left join topics tp on tp.slug = p.slug) x
       where ($1::text is null or topic = $1) and ($2 or lane not in ('done', 'dropped')) order by at desc`,
      [t && `topic:${t.slug}`, !!closed],
    )
  ).rows;
  if (!rows.length) return `The board${t ? ` for ${t.name}` : ''} is empty.`;
  return LANES.map((l) => [l, rows.filter((r) => r.lane === l)] as const)
    .filter(([, rs]) => rs.length)
    .map(
      ([l, rs]) =>
        `## ${l}\n${rs.map((r) => `- ${r.name} (${r.id}${t ? '' : `, ${r.topic ?? 'no topic'}`})${r.note ? `: ${r.note}` : ''}`).join('\n')}`,
    )
    .join('\n\n');
}
