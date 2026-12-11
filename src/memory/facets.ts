// Every node in the graph can carry documents (facets) that improve with use. A facet says how long
// its document may be, what it must cover, and which edge types lead to its evidence. Everything else
// is generic: subjects are nodes, evidence is the records their edges reach, and what the owner said
// comes from the statements view. Owner-defined node types get an "about" facet from their definition.
import type { Sql } from '../index/db.ts';
import { closeness } from '../graph/closeness.ts';
import type { Effort } from '../llm/models.ts';

export type Model = string;
export type Facet = {
  words: number;
  model: Model;
  effort: Effort;
  ask: string;
  rels: string[];
  limit: number;
  seed?: string;
};
export type Subject = { id: string; kind: string; key: string; name: string; facet: string; tier?: 0 | 1 };

const H: Model = 'claude-haiku-5-5';
// Graded blind on real topics: Opus at medium effort was the most accurate and as good as Opus at high for less, so it
// writes topics and the owner's own documents.
const O: Model = 'claude-opus-5-5';

/** Built-in node types and their facets. A new built-in is one entry; owner types need none. */
// `owner` is not a node type: the owner is the person node "me", and these are the documents only they carry.
export const FACETS: Record<string, Record<string, Facet>> = {
  owner: {
    about: {
      words: 600,
      model: O,
      effort: 'medium',
      rels: ['in'],
      limit: 1,
      ask: 'who they are now: role, current priorities and focus, the projects and people that matter most, and life facts an assistant should know',
    },
    profile: {
      words: 700,
      model: O,
      effort: 'medium',
      rels: ['in'],
      limit: 1,
      seed: 'style:profile',
      ask: 'the rules an AI agent must follow when working with them, as short imperative lines grouped under "How to talk to them", "Before acting" and "How to build for them": merge duplicates, newest wins on conflict, keep specifics (names, paths, thresholds), drop nothing the standing statements require',
    },
    voice: {
      words: 900,
      model: O,
      effort: 'medium',
      rels: ['wrote'],
      limit: 1,
      seed: 'style:voice',
      ask: 'how they write when they send something themself: structure, tone, sentence cadence, what makes it distinct, and the drift to avoid; written as guidance for drafting in their voice',
    },
    speech: {
      words: 300,
      model: H,
      effort: 'high',
      rels: ['spoke_in'],
      limit: 1,
      seed: 'style:agent-speech',
      ask: 'how an agent should talk with them out loud: length, pacing, what never to read aloud, and every spoken-mode correction they gave',
    },
  },
  topic: {
    about: {
      words: 600,
      model: O,
      effort: 'medium',
      rels: ['holds'],
      limit: 500,
      ask: 'what this part of their life is about, its current state, decisions made, open questions, and the people involved',
    },
  },
  person: {
    about: {
      words: 200,
      model: H,
      effort: 'high',
      rels: ['in', 'mentions'],
      limit: 2000,
      ask: 'who this person is to them, the relationship, recent interactions, and anything pending between them',
    },
  },
  company: {
    about: {
      words: 150,
      model: H,
      effort: 'high',
      rels: ['in', 'mentions'],
      limit: 500,
      ask: 'what this company is to them, who they deal with there, and recent activity',
    },
  },
  place: {
    about: {
      words: 100,
      model: H,
      effort: 'low',
      rels: ['in'],
      limit: 300,
      ask: 'what this place is to them and when they have been there',
    },
  },
};

/** Facets for every node type: built-ins, plus one "about" facet per type the owner defined. */
async function allFacets(sql: Sql): Promise<Record<string, Record<string, Facet>>> {
  const custom = (
    await sql.query<{ type: string; words: number; ask: string }>('select type, words, ask from node_types')
  ).rows;
  const out = { ...FACETS };
  for (const t of custom)
    out[t.type] ??= {
      about: {
        words: Math.min(t.words, 600),
        model: H,
        effort: 'high',
        rels: ['mentions', 'in', 'holds'],
        limit: 300,
        ask: t.ask,
      },
    };
  return out;
}

/** A facet's document id: the node id for "about", else node#facet ("me#profile"). */
export const docId = (node: string, facet: string) => (facet === 'about' ? node : `${node}#${facet}`);
export const rels = (f: Facet) => `'{${f.rels.filter((r) => /^[a-z_]+$/.test(r)).join(',')}}'::text[]`;

/** SQL for a subject's evidence sessions ($1 = node id): the records its facet's edges reach. */
export const evidenceSql = (f: Facet) => `select e.dst id from edges e where e.src = $1 and e.rel = any(${rels(f)})`;

/** The facet definition behind a subject. */
export async function facetOf(sql: Sql, s: Subject): Promise<Facet> {
  const f = (FACETS[s.kind] ?? (await allFacets(sql))[s.kind])[s.facet];
  // The people and companies that matter most get a better writer (value tiers, below).
  return s.tier === 0
    ? { ...f, model: O, effort: 'medium' }
    : s.tier === 1
      ? { ...f, model: 'claude-sonnet-5-5', effort: 'medium' }
      : f;
}

/**
 * Value-based models: the people and companies that matter most get the best writer. Graded blind
 * on real people and companies: Opus medium wrote best, then Sonnet medium, then Haiku high (at a twentieth of
 * Sonnet's price). Tier 0 is the first `n[0]` by value, tier 1 the next `n[1]`; the rest keep Haiku.
 */
const VALUE_TIERS: Record<string, [number, number]> = { person: [50, 200], company: [20, 55] };

/** People by closeness to the owner (family, then shared threads), then activity; companies by activity. */
async function byValue(sql: Sql, type: string, nodes: { id: string; name: string }[]) {
  if (type !== 'person') return nodes;
  const c = await closeness(
    sql,
    nodes.map((n) => n.name ?? ''),
  );
  return nodes
    .map((n, i) => ({ n, i, c: c[n.name ?? ''] ?? 0 }))
    .sort((a, b) => b.c - a.c || a.i - b.i)
    .map((x) => x.n);
}

const ACTIVE = `sum(exp(-greatest(0, extract(epoch from now() - s.last_at)) / (90 * 86400)))`; // a future event (a recurring invite years out) counts as today, not more

/**
 * Nodes of a type worth a document: most recently active first, plus any the owner made statements about.
 * Ranked only from what a rebuild reproduces (records and statements), so a rebuild summarizes the same nodes.
 */
async function rank(sql: Sql, type: string, f: Facet) {
  return (
    await sql.query<{ id: string; name: string }>(
      `with act as (select e.src id, ${ACTIVE} w from edges e join sessions s on s.id = e.dst
                  where e.rel = any(${rels(f)}) and s.last_at > now() - interval '365 days' group by e.src)
     select n.id, n.name from nodes n left join act on act.id = n.id
     where n.type = $1 and n.id <> 'me' and (act.w is not null or exists (select 1 from statements st where st.node = n.id))
     order by coalesce(act.w, 0) desc, n.id limit $2`,
      [type, f.limit],
    )
  ).rows;
}

/**
 * Every subject of every facet worth a document right now that is in use: the owner's documents, topics, the top value tier,
 * what the owner made statements about, and what a thread named or looked up in the last 30 days. The rest is written when asked for (about). `all`: every one.
 */
export async function listSubjects(sql: Sql, all = false): Promise<Subject[]> {
  const out: Subject[] = [],
    q = `select node from thread_seen where at > now() - interval '30 days' union select node from statements`,
    used = new Set((await sql.query<{ node: string }>(q)).rows.map((r) => r.node));
  for (const [type, facets] of Object.entries(await allFacets(sql))) {
    for (const [facet, f] of Object.entries(facets)) {
      const nodes = type === 'owner' ? [{ id: 'me', name: 'Me' }] : await byValue(sql, type, await rank(sql, type, f));
      const [a, b] = VALUE_TIERS[type] ?? [0, 0];
      nodes.forEach((n, i) => {
        if (all || type === 'owner' || type === 'topic' || i < a || used.has(n.id))
          out.push({
            id: docId(n.id, facet),
            kind: type,
            key: n.id,
            name: n.name,
            facet,
            ...(i < a ? { tier: 0 as const } : i < a + b ? { tier: 1 as const } : {}),
          });
      });
    }
  }
  return out;
}
