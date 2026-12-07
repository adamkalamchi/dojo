/** Web search by Brave's keyword index, one copy for the chat tool and the name lookups. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dojoHome } from '../config.ts';
import { inputOf, recordSpend, requireBudget } from '../llm/budget.ts';
import { secret } from '../secrets.ts';

export type Hit = { title: string; url: string; description: string };
const USD = 0.005; // Brave's Search plan: $5 per 1,000 requests (api-dashboard.search.brave.com/documentation/pricing)
const FRESH = 7 * 864e5; // the same query within a week is answered from the last paid one: the web moves, not that fast

/** The top results, or null when the server holds no key. Each search is paid on the "web" budget, once a week per query.
 * Throws when Brave refuses or the budget has no room. */
export async function braveSearch(query: string, count = 10): Promise<Hit[] | null> {
  const key = secret('BRAVE_API_KEY', 'Brave Search API key');
  if (!key) return null;
  const home = dojoHome(),
    input = inputOf([query, count]),
    kept = join(home, 'web', `${input}.json`);
  if (existsSync(kept) && Date.now() - statSync(kept).mtimeMs < FRESH) return JSON.parse(readFileSync(kept, 'utf8'));
  requireBudget(home, 'web', USD);
  const r = await fetch(
    `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(count) })}`,
    { headers: { 'X-Subscription-Token': key }, signal: AbortSignal.timeout(15_000) },
  );
  if (!r.ok) throw new Error(`Brave refused the search: HTTP ${r.status} ${(await r.text()).slice(0, 140)}`);
  recordSpend(home, 'web', USD, { kind: 'brave', input });
  const hits = ((await r.json()) as { web?: { results?: Partial<Hit>[] } }).web?.results ?? [];
  const plain = (s = '') => s.replace(/<\/?strong>/g, '');
  const out = hits.map((h) => ({ title: plain(h.title), url: h.url ?? '', description: plain(h.description) }));
  mkdirSync(join(home, 'web'), { recursive: true });
  writeFileSync(kept, JSON.stringify(out));
  return out;
}
