// Does each key the server holds work, right now? One tiny real request per key, so a key change is proven at once
// rather than by the next scheduled job.
import { secret } from '../secrets.ts';

type Check = { title: string; env: string; run: (key: string) => Promise<Response> };
const anthropic = { 'x-api-key': '', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
const CHECKS: Check[] = [
  {
    title: 'Anthropic API key',
    env: 'ANTHROPIC_API_KEY',
    run: (k) =>
      fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { ...anthropic, 'x-api-key': k },
        body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }),
      }),
  },
  {
    title: 'OpenAI API key',
    env: 'OPENAI_API_KEY',
    run: (k) => fetch('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${k}` } }),
  },
  {
    title: 'xAI API key',
    env: 'XAI_API_KEY',
    run: (k) => fetch('https://api.x.ai/v1/models', { headers: { authorization: `Bearer ${k}` } }),
  },
  {
    title: 'Google AI API key',
    env: 'GOOGLE_AI_API_KEY',
    run: (k) =>
      fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(k)}&pageSize=1`),
  },
  {
    title: 'Brave Search API key',
    env: 'BRAVE_API_KEY',
    run: (k) =>
      fetch('https://api.search.brave.com/res/v1/web/search?q=dojo&count=1', {
        headers: { 'X-Subscription-Token': k },
      }),
  },
];

export async function checkKeys(checks = CHECKS): Promise<string> {
  const lines = await Promise.all(
    checks.map(async (c) => {
      const key = secret(c.env, c.title);
      if (!key) return `${c.title}: not set`;
      const r = await c.run(key).catch((e: Error) => e);
      if (r instanceof Error) return `${c.title}: no answer (${r.message})`;
      return r.ok
        ? `${c.title}: ok`
        : `${c.title}: refused, HTTP ${r.status} ${(await r.text()).replace(/\s+/g, ' ').slice(0, 140)}`;
    }),
  );
  return lines.join('\n');
}
