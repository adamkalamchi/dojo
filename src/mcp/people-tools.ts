import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Sql } from '../index/db.ts';
import { findPeople, personHistory } from '../graph/query.ts';
import { unsettled } from '../memory/unsettled.ts';
import { commit } from '../topics/apply.ts';
import { day, now, text, tools } from './format.ts';

/** A person's anchor identifier: labels name identifiers, which stay stable across rebuilds. */
async function anchor(sql: Sql, personId: string): Promise<string | null> {
  return (
    (
      await sql.query<{ value: string }>(
        'select value from person_ids where person_id = $1 order by kind, value limit 1',
        [personId],
      )
    ).rows[0]?.value ?? null
  );
}

type Pair = { a: string; b: string };

async function label(sql: Sql, archive: string, kind: 'person.same' | 'person.different', { a, b }: Pair) {
  const [x, y] = [await anchor(sql, a), await anchor(sql, b)];
  if (!x || !y) return text('Unknown person id.');
  await commit(sql, archive, { type: kind, a: x, b: y, at: now() });
  await sql.query(
    'delete from er_review where (person_a = $1 and person_b = $2) or (person_a = $2 and person_b = $1)',
    [a, b],
  );
  return text(
    kind === 'person.same'
      ? 'Recorded: same person. Applies at the next people rebuild.'
      : 'Recorded: different people. They will never be merged.',
  );
}

/** Finding a person, and the owner settling borderline identity pairs; the scorer never decides them alone. */
export function registerPeopleTools(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'find_person',
    'Find a person by name, email or phone, and see their identifiers and history across email, calendar, meetings, messages and chats, newest first.',
    { query: z.string().min(2), limit: z.number().int().min(1).max(50).optional() },
    async (a) => text(await personText(sql, a.query, a.limit ?? 20)),
  );
  tool(
    'review_people',
    'What the user settles: the numbered names from meetings dojo could not (sent after each meeting, the last week), and borderline pairs that might be the same person. Save each answer about a name with note on the person or company it is (add_node with that note when new): heard as "<the name as listed>". A skipped one is the same note about "skip". Say back each name you saved.',
    { limit: z.number().int().min(1).max(50).optional() },
    async (a) => text([...(await unsettled(sql)), await reviewText(sql, a.limit ?? 10)].join('\n')),
  );
  tool(
    'same_person',
    'Record that two people (by id) are the same person.',
    { a: z.string(), b: z.string() },
    async (x) => label(sql, archive, 'person.same', x),
  );
  tool(
    'different_people',
    'Record that two people (by id) are different, so they are never merged.',
    { a: z.string(), b: z.string() },
    async (x) => label(sql, archive, 'person.different', x),
  );
}

/** The borderline pairs, strongest first, each with both people's identifiers. */
async function reviewText(sql: Sql, limit: number): Promise<string> {
  const rows = (
    await sql.query<{
      a: string;
      an: string | null;
      b: string;
      bn: string | null;
      p: number;
      ai: string;
      bi: string;
    }>(
      `select r.person_a a, pa.name an, r.person_b b, pb.name bn, r.p,
         (select string_agg(value, ', ') from person_ids where person_id = r.person_a) ai,
         (select string_agg(value, ', ') from person_ids where person_id = r.person_b) bi
       from er_review r join people pa on pa.id = r.person_a join people pb on pb.id = r.person_b
       order by r.p desc limit $1`,
      [limit],
    )
  ).rows;
  return (
    rows
      .map((r) => `${Math.round(r.p * 100)}%  ${r.an} [${r.ai}]  vs  ${r.bn} [${r.bi}]  (${r.a} / ${r.b})`)
      .join('\n') || 'Nothing to review.'
  );
}

/** The best match with its identifiers and recent history, then the other matches. */
async function personText(sql: Sql, query: string, limit: number): Promise<string> {
  const matches = await findPeople(sql, query);
  if (!matches.length) return `No person matches "${query}".`;
  const [top, ...rest] = matches;
  const h = await personHistory(sql, top.id, limit);
  return [
    `# ${top.name ?? '(unnamed)'} (${top.id}) — ${top.sessions} sessions, last ${day(top.last_at)}`,
    `Identifiers: ${h.ids.map((i) => i.value).join(', ')}`,
    `By source: ${h.counts.map((c) => `${c.provider} ${c.n}`).join(', ')}`,
    '\n## Recent',
    ...h.sessions.map(
      (x) => `- ${day(x.last_at)} ${x.provider} (${x.role}) ${x.title ?? '(untitled)'} id=${x.session_id}`,
    ),
    ...(rest.length
      ? ['\n## Other matches', ...rest.map((m) => `- ${m.name} (${m.sessions} sessions) id=${m.id}`)]
      : []),
  ].join('\n');
}
