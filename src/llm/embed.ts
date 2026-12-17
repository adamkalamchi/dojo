// Search by meaning. By default the open model runs on the owner's own server (er/embed.py): no key, nothing paid, and
// no text leaves it. An OpenAI key, if they add one, is used instead.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Embedder } from '../index/embeddings.ts';
import { secret } from '../secrets.ts';

const DIMS = 512; // reduced dimensions: ~1/3 the storage at a small quality cost; both models allow it
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'er', 'embed.py');
const IDLE_MS = 10 * 60_000; // the model's memory is given back when nothing has asked for a while
// On one processor a text of this size takes about a second; past it, time grows with the square of its length.
const LOCAL_CHARS = 2000;

/** batch: the most texts one request carries, so a search never waits long behind a backfill. */
export type Paid = Embedder & { usdPerM: number; lastTokens: number; batch: number };

/** The embedder for this install; its model id keeps vectors of different models apart. */
export function embedder(): Paid {
  const key = secret('OPENAI_API_KEY', 'OpenAI API key');
  return key ? openai(key) : local;
}

/** OpenAI embeddings over raw HTTP (one call per batch), retrying on rate limits and server errors. */
function openai(key: string): Paid {
  const e = {
    model: `text-embedding-3-small@${DIMS}`,
    usdPerM: 0.02,
    lastTokens: 0,
    batch: 2048, // the API's own limit
    async embed(texts: string[]): Promise<number[][]> {
      for (let attempt = 0; ; attempt++) {
        const r = await fetch('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'text-embedding-3-small',
            dimensions: DIMS,
            input: texts.map((t) => t || ' '),
          }),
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

/** The server's Python (er/requirements.txt): Splink for people, the open embedding model for search by meaning. */
export function python(): string {
  const p = [process.env.DOJO_PY, join(homedir(), '.dojo', 'py', 'bin', 'python'), '/opt/dojo/py/bin/python'].find(
    (x) => x && existsSync(x),
  );
  if (!p) throw new Error('no server Python (set DOJO_PY or create ~/.dojo/py from er/requirements.txt)');
  return p;
}

let model: ((texts: string[]) => Promise<number[][]>) | null = null;

/** The model's process, started on first use: one line of texts in, one line of vectors out, one batch at a time. A
 * process that dies or fails to start ends its output, so the batch waiting on it fails alone and the next starts anew. */
function started() {
  if (model) return model;
  const py = python();
  const p = spawn(py, [SCRIPT, join(dirname(dirname(py)), 'models')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  let last: Promise<number[][]> = Promise.resolve([]),
    idle: NodeJS.Timeout | undefined;
  const retire = () => model === run && (model = null);
  p.on('exit', retire);
  p.on('error', retire); // it could not start: its output is already closed, so the waiting batch fails
  p.stdin.on('error', retire); // writing to a process that died: the same
  // The process keeps Node running only while a batch is out, so a one-shot command still exits when done.
  const hold = (on: boolean) =>
    ([p, p.stdin, p.stdout] as unknown as { ref(): void; unref(): void }[]).forEach((h) => (on ? h.ref() : h.unref()));
  const ask = async (texts: string[]): Promise<number[][]> => {
    if (model !== run) return started()(texts); // retired while this one waited: a fresh process takes it
    clearTimeout(idle);
    hold(true);
    p.stdin.write(`${JSON.stringify(texts)}\n`);
    const { value, done } = await lines.next();
    hold(false);
    idle = setTimeout(() => retire() && p.stdin.end(), IDLE_MS).unref();
    if (done) throw new Error('embeddings: the local model stopped');
    return JSON.parse(value) as number[][];
  };
  // Each batch waits for the one before, whether it failed or not; its own failure goes to its caller.
  const run = (texts: string[]) =>
    (last = last.then(
      () => ask(texts),
      () => ask(texts),
    ));
  return (model = run);
}

const local: Paid = {
  model: `nomic-embed-text-v1.5@${DIMS}`,
  usdPerM: 0,
  lastTokens: 0,
  batch: 32,
  embed: (texts, query) =>
    started()(texts.map((t) => `${query ? 'search_query' : 'search_document'}: ${t.slice(0, LOCAL_CHARS) || ' '}`)),
};
