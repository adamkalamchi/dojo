import { dojoHome } from '../config.ts';
import { inputOf, keep, kept, pay } from '../llm/budget.ts';
import { EMBED_ID, EMBED_USD_PER_M, openaiEmbedder } from '../llm/openai-embed.ts';
import type { Sql } from './db.ts';
import { hasPgvector } from './embeddings.ts';
import { RECENCY, search, type Hit, type SearchOpts } from './query.ts';
import { current } from '../topics/replaced.ts';

const K = 60; // reciprocal-rank-fusion constant

/**
 * Nearest turns by meaning: candidates from the compact binary index, re-ranked by exact cosine; same filters and recency
 * boost as keyword search. Within given sessions every one of their turns is a candidate, so the ranking is theirs alone.
 */
async function byMeaning(sql: Sql, qv: number[], o: SearchOpts, limit: number): Promise<Hit[]> {
  const cand = o.sessions
    ? 'select e.text_hash, e.v from embeddings e where e.model = $2 and e.text_hash in (select text_hash from turns where session_id = any($7))'
    : 'select text_hash, v from embeddings where model = $2 order by binary_quantize(v)::bit(512) <~> binary_quantize($1::vector) limit $8';
  const { rows } = await sql.query<Hit>(
    `with cand as (${cand}),
     near as (select text_hash, v <=> $1::vector d from cand order by d limit $3)
     select distinct on (t.text_hash) t.session_id, t.provider, t.role, t.at, s.title, left(t.text, 400) snippet,
       (1 - n.d) * ${RECENCY} score
     from near n join turns t on t.text_hash = n.text_hash left join sessions s on s.id = t.session_id
     where ($4::text is null or t.provider = $4) and ($5::timestamptz is null or t.at >= $5) and ($6::timestamptz is null or t.at < $6)
       and ($7::text[] is null or t.session_id = any($7))
     order by t.text_hash, t.at desc nulls last`,
    [
      `[${qv.join(',')}]`,
      EMBED_ID,
      limit * 4,
      o.provider ?? null,
      o.since ?? null,
      o.until ?? null,
      o.sessions ?? null,
      o.candidates ?? limit * 20, // re-ranked by exact cosine: each one is a vector read from disk
    ],
  );
  return rows.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** A query's meaning, paid for once per wording. */
async function queryVector(text: string, home = dojoHome(), input = inputOf([EMBED_ID, text])) {
  const last = kept<number[]>(home, 'query-vectors', input);
  if (last) return last;
  pay(home, 'embeddings', (100 * EMBED_USD_PER_M) / 1e6, { kind: 'query', input }); // a query is under 100 tokens
  return keep(home, 'query-vectors', input, (await openaiEmbedder().embed([text]))[0]);
}

/**
 * Keyword and meaning results fused by reciprocal rank: a hit both find ranks highest; either
 * alone still appears; a replaced decision gives way to the newest on its subject. Without vectors (local, tests) this is keyword search.
 */
export async function hybridSearch(sql: Sql, o: SearchOpts): Promise<Hit[]> {
  const limit = Math.min(o.limit ?? 10, 50);
  // Both at once; an empty query (no distinctive words) searches by meaning only.
  const kw = o.query.trim() ? search(sql, { ...o, limit: 30 }) : Promise.resolve([] as Hit[]);
  const mn = (async () => {
    if (!(await hasPgvector(sql))) return null;
    return byMeaning(sql, await queryVector(o.meaning ?? o.query), o, 30);
  })().catch(() => null); // no key, no budget room or the API is down: keyword results still answer
  const [keyword, meaning] = await Promise.all([kw, mn]);
  if (!meaning) return current(sql, keyword.slice(0, limit));
  const fused = new Map<string, { hit: Hit; s: number }>();
  const add = (hits: Hit[]) =>
    hits.forEach((h, i) => {
      const k = `${h.session_id}|${h.snippet.slice(0, 80)}`;
      const cur = fused.get(k);
      fused.set(k, { hit: cur?.hit ?? h, s: (cur?.s ?? 0) + 1 / (K + i) });
    });
  for (const hits of [keyword, meaning]) add(hits);
  return current(
    sql,
    [...fused.values()]
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map((x) => x.hit),
  );
}
