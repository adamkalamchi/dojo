/** Web search by Brave's keyword index, one copy for the chat tool and the name lookups. */
import { secret } from '../secrets.ts';

export type Hit = { title: string; url: string; description: string };

/** The top results, or null when the server holds no key. Throws when Brave refuses. */
export async function braveSearch(query: string, count = 10): Promise<Hit[] | null> {
  const key = secret('BRAVE_API_KEY', 'Brave Search API key');
  if (!key) return null;
  const r = await fetch(
    `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(count) })}`,
    { headers: { 'X-Subscription-Token': key }, signal: AbortSignal.timeout(15_000) },
  );
  if (!r.ok) throw new Error(`Brave refused the search: HTTP ${r.status} ${(await r.text()).slice(0, 140)}`);
  const hits = ((await r.json()) as { web?: { results?: Partial<Hit>[] } }).web?.results ?? [];
  const plain = (s = '') => s.replace(/<\/?strong>/g, '');
  return hits.map((h) => ({ title: plain(h.title), url: h.url ?? '', description: plain(h.description) }));
}
