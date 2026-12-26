// The owner grows the graph by talking: a new way to organize is a node type, a thing is a node, and a
// relationship is a link. Code writes every row (as archive events); the model only fills arguments.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { nodeId } from '../graph/assert.ts';
import { graphHealth } from '../graph/health.ts';
import { connectLink } from '../connect/google.ts';
import { onMac } from '../hosted/setup.ts';
import { randomUUID } from 'node:crypto';
import type { Sql } from '../index/db.ts';
import { askWhich, resolveSubject } from '../memory/resolve.ts';
import { commit } from '../topics/apply.ts';
import { now, text, tools } from './format.ts';
import { registerBoardTools } from './board-tools.ts';
import { registerLinkTool } from './link-tools.ts';
import { publicUrl } from '../config.ts';

const slug = z.string().regex(/^[a-z][a-z0-9_]*$/, 'lowercase words joined by underscores');

type NewNode = { type: string; name: string; note?: string; id?: string; aka?: string[] };

/** A rename keeps the id, so every link and note still points at the node. A person's name (contact or added) is the
    owner's word over any contact card, with their other names; another node is defined again under its id. */
async function rename(sql: Sql, archive: string, { id, name, note, aka = [] }: NewNode & { id: string }) {
  const n = (await sql.query<{ type: string }>('select type from nodes where id = $1', [id])).rows[0];
  if (!n) return `No node ${id}; find_person or the node's id names it.`;
  const at = now();
  if (n.type === 'person') {
    const kept =
      (await sql.query<{ aka: string[] }>('select aka from person_names where node = $1', [id])).rows[0]?.aka ?? [];
    await commit(sql, archive, { type: 'person.name', node: id, name, aka: [...new Set([...kept, ...aka])], at });
  } else await commit(sql, archive, { type: 'node.define', id, nodeType: n.type, name, note: null, at });
  if (note)
    await commit(sql, archive, {
      type: 'statement.add',
      id: randomUUID(),
      node: id,
      facet: 'about',
      text: note,
      by: 'owner',
      at,
    });
  return `Renamed ${id} to ${name}${aka.length ? ` (also ${aka.join(', ')})` : ''}.`;
}

export function registerGraphTools(s: McpServer, sql: Sql, archive: string) {
  registerNodeTools(s, sql, archive);
  registerLinkTool(s, sql, archive);
  registerConnectTool(s);
  registerNoteTool(s, sql, archive);
  registerBoardTools(s, sql, archive);
  registerHealthTool(s, sql);
}

/** New ways to organize (node types) and new things to track (nodes), or a node renamed. */
function registerNodeTools(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'define_type',
    'Only when the owner asks for a new way to organize things (e.g. "track ideas for a client"): define a node type. Its nodes get a memory that improves with use, like people and topics do.',
    {
      type: slug,
      what_to_track: z.string().min(10).describe("what each node's memory must cover"),
      words: z.number().int().min(50).max(600).optional(),
    },
    async (a) => {
      await commit(sql, archive, {
        type: 'type.define',
        name: a.type,
        ask: a.what_to_track,
        words: a.words ?? 200,
        at: now(),
      });
      return text(`Defined type "${a.type}". Add nodes with add_node.`);
    },
  );
  tool(
    'add_node',
    "Only when the owner names a new thing to track: add a node of a type (built-in: person, company, place, topic; or one from define_type). Optional note is the owner's own words about it. To rename a node or person, pass its id (it keeps its links and notes); aka lists their other names (nicknames, spellings).",
    {
      type: slug,
      name: z.string().min(2).max(200),
      note: z.string().max(2000).optional(),
      id: z.string().optional().describe('an existing node or person to rename'),
      aka: z.array(z.string().min(1).max(100)).max(30).optional(),
    },
    async (a) => text(await addNode(sql, archive, a)),
  );
}

/** A rename when an id is given; otherwise a new topic or node. */
async function addNode(sql: Sql, archive: string, a: NewNode): Promise<string> {
  if (a.id) return rename(sql, archive, { ...a, id: a.id, name: a.name.trim() });
  if (a.type === 'topic') {
    // a real topic: routing, filing and resume_topic see it
    const slug = nodeId('topic', a.name).slice('topic:'.length);
    await commit(sql, archive, { type: 'topic.define', slug, name: a.name.trim(), at: now() });
    if (a.note)
      await commit(sql, archive, {
        type: 'fact.add',
        id: randomUUID(),
        topic: slug,
        text: a.note,
        session: null,
        at: now(),
      });
    return `Added topic ${slug}. Start a message with "${a.name.trim()}:" to file a conversation there.`;
  }
  const id = nodeId(a.type, a.name);
  await commit(sql, archive, {
    type: 'node.define',
    id,
    nodeType: a.type,
    name: a.name.trim(),
    note: a.note ?? null,
    at: now(),
  });
  return `Added ${id}.`;
}

// Accounts the server captures from: a reconnect is a link the owner opens; a hosted customer signs in from their Mac.
function registerConnectTool(s: McpServer) {
  const tool = tools(s);
  tool(
    'connect_google',
    'When a Google account needs connecting or reconnecting (mail and calendar stopped): returns a one-time consent link (15 minutes) for the owner to open and sign in as that account.',
    { account: z.string().email() },
    async (a) =>
      text(
        process.env.DOJO_S3_PREFIX
          ? `Run on their Mac: ${onMac(`dojo connect --google ${a.account}`)}; they sign in as ${a.account} in the browser it opens.`
          : `Open this link and sign in as ${a.account} (it works once, for 15 minutes):\n${connectLink(publicUrl(), a.account)}`,
      ),
  );
}

/** The owner says something that must hold about any node (or one of their own facets): it binds that node's next rewrite. */
function registerNoteTool(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'note',
    'Only when the owner states something that should hold about a person, company, place, topic or any node ("Ann prefers mornings", "this project is on hold"), or a fact about themselves ("me"): record it on that node. It binds the node\'s memory from the next rewrite on. How they want you to work is a rule: add_preference.',
    {
      about: z.string().describe('a name, id or "me"'),
      text: z.string().min(3).max(2000),
    },
    async (a) => {
      const subj = await resolveSubject(sql, a.about);
      if (!subj)
        return text(await askWhich(sql, a.about, `Nothing in the graph matches "${a.about}". Use add_node first.`));
      if (subj.facet !== 'about') return text('That is a rule for how you work: save it with add_preference.');
      await commit(sql, archive, {
        type: 'statement.add',
        id: randomUUID(),
        node: subj.key,
        facet: subj.facet,
        text: a.text.trim(),
        by: 'owner',
        at: now(),
      });
      return text(`Noted on ${subj.name} (${subj.kind}).`);
    },
  );
}

function registerHealthTool(s: McpServer, sql: Sql) {
  const tool = tools(s);
  tool(
    'graph_health',
    "The graph's health: nodes nothing links to, old links that matched no one, links to unknown nodes, stated contradictions, and corrections still on trial.",
    {},
    async () =>
      text(
        Object.entries(await graphHealth(sql))
          .map(([k, v]) => `${k}: ${v.n}${v.sample.length ? `\n  ${v.sample.join('\n  ')}` : ''}`)
          .join('\n'),
      ),
  );
}
