// A fixed set of real questions, each with what a good answer must surface, run through the exact
// search that enriches the owner's messages: where the right record ranks and how long it took. Run it
// against an index before and after a change. The cases hold personal data, so they live outside the
// repo (~/.dojo/search-cases.json): [{ "q": "...", "expect": ["title or text that must appear", ...] }].
import { related } from '../hooks/enrich.ts';
import type { Sql } from './db.ts';

export type Case = { q: string; expect: string[] };
export type Result = { q: string; rank: number | null; ms: number; top: string };

export async function searchCheck(
  sql: Sql,
  cases: Case[],
): Promise<{ results: Result[]; found: number; medianMs: number; maxMs: number }> {
  const results: Result[] = [];
  for (const c of cases) {
    const start = Date.now();
    const hits = await related(sql, c.q, null);
    const ms = Date.now() - start;
    const want = c.expect.map((e) => e.toLowerCase());
    const i = hits.findIndex((h) => want.some((w) => `${h.title ?? ''} ${h.snippet}`.toLowerCase().includes(w)));
    results.push({
      q: c.q,
      rank: i < 0 ? null : i + 1,
      ms,
      top: `${hits[0]?.provider ?? '-'} ${hits[0]?.title ?? ''}`.slice(0, 70),
    });
  }
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  return {
    results,
    found: results.filter((r) => r.rank !== null).length,
    medianMs: ms[Math.floor(ms.length / 2)] ?? 0,
    maxMs: ms.at(-1) ?? 0,
  };
}
