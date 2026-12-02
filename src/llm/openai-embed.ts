import type { Embedder } from '../index/embeddings.ts';
import { secret } from '../secrets.ts';

const EMBED_MODEL = 'text-embedding-3-small';
const EMBED_DIMS = 512; // reduced dimensions: ~1/3 the storage of 1536 at a small quality cost
/** The model as its vectors are stored: name and dimensions, so vectors of another size never mix. */
export const EMBED_ID = `${EMBED_MODEL}@${EMBED_DIMS}`;
export const EMBED_USD_PER_M = 0.02;

/** OpenAI embeddings over raw HTTP (one call per batch), retrying on rate limits and server errors. */
export function openaiEmbedder(): Embedder & { lastTokens: number } {
  const key = secret('OPENAI_API_KEY', 'OpenAI API key');
  if (!key) throw new Error('embeddings: no OpenAI API key');
  const e = {
    model: EMBED_ID,
    lastTokens: 0,
    async embed(texts: string[]): Promise<number[][]> {
      for (let attempt = 0; ; attempt++) {
        const r = await fetch('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: EMBED_MODEL, dimensions: EMBED_DIMS, input: texts.map((t) => t || ' ') }),
          signal: AbortSignal.timeout(120_000),
        });
        if (r.ok) {
          const j = (await r.json()) as {
            data: { embedding: number[]; index: number }[];
            usage: { total_tokens: number };
          };
          e.lastTokens = j.usage.total_tokens;
          return j.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
        }
        if (!((r.status === 429 || r.status >= 500) && attempt < 8))
          throw new Error(`embeddings: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
        await new Promise((res) => setTimeout(res, Math.min(60_000, 2000 * 2 ** attempt)));
      }
    },
  };
  return e;
}
