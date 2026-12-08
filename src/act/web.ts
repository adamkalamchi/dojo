/** Web search by Brave's keyword index, one copy for the chat tool and the name lookups. */
import { dojoHome } from '../config.ts';
import { inputOf, keep, kept, pay } from '../llm/budget.ts';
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
    last = kept<Hit[]>(home, 'web', input, FRESH);
  if (last) return last;
  pay(home, 'web', USD, { kind: 'brave', input });
  const r = await fetch(
    `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(count) })}`,
    { headers: { 'X-Subscription-Token': key }, signal: AbortSignal.timeout(15_000) },
  );
  if (!r.ok) throw new Error(`Brave refused the search: HTTP ${r.status} ${(await r.text()).slice(0, 140)}`);
  const hits = ((await r.json()) as { web?: { results?: Partial<Hit>[] } }).web?.results ?? [];
  const plain = (s = '') => s.replace(/<\/?strong>/g, '');
  const out = hits.map((h) => ({ title: plain(h.title), url: h.url ?? '', description: plain(h.description) }));
  return keep(home, 'web', input, out);
}
