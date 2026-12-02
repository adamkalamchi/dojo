// Harness for summary tests: a topic, threads and records placed at chosen times, a scripted model that
// records every call, and the day and night passes the server runs. Synthetic data only.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSql, type Sql } from '../src/index/db.ts';
import { deriveInto } from '../src/index/derive.ts';
import type { MemoryInput, MemoryModel, MemoryOutput } from '../src/memory/model.ts';
import { recordEvents } from '../src/topics/events.ts';
import type { DojoEvent } from '../src/index/types.ts';
import { makeHome } from './fixtures.ts';

const quiet = () => {};

export type Turn = { role?: 'user' | 'assistant' | 'doc' | 'tool'; text: string };

/** The labels a rewrite was shown, in order. */
export const labels = (i: MemoryInput) => [...i.evidence.matchAll(/^\[([0-9a-f]{6})\]/gm)].map((x) => x[1]);

export async function summaryWorld(topics = ['falcon'], budget = 5) {
  const h = makeHome();
  await recordEvents(
    h.archive,
    topics.map((t) => ({ type: 'topic.define' as const, slug: t, name: t[0].toUpperCase() + t.slice(1) })),
  );
  const sql: Sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  const setBudget = (usd: number) =>
    writeFileSync(join(h.home, 'budgets.json'), JSON.stringify({ dream: { max_usd: usd, approved_at: 'test' } }));
  setBudget(budget);

  const calls: MemoryInput[] = [];
  /** Replace to script a failure or a particular answer; the default appends what it was shown. */
  let reply: (i: MemoryInput) => Promise<MemoryOutput> = async (i) => ({
    memory: [
      i.previous,
      `Read ${labels(i)
        .map((l) => `[${l}]`)
        .join('')}.`,
    ]
      .filter(Boolean)
      .join(' '),
    model: 'claude-haiku-5-5',
    usage: { input: 1, output: 1 },
  });
  const model: MemoryModel = {
    write: (i) => {
      calls.push(i);
      return reply(i);
    },
  };

  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  /** A conversation or record filed to a topic, its last activity `minutesAgo`. Adding to an existing one extends it. */
  async function thread(id: string, topic: string, minutesAgo: number, turns: Turn[], provider = 'claude-code') {
    const at = ago(minutesAgo);
    await sql.query(
      `insert into sessions (id, provider, title, started_at, last_at) values ($1, $2, $1, $3, $3)
      on conflict (id) do update set last_at = greatest(sessions.last_at, $3)`,
      [id, provider, at],
    );
    const n = (await sql.query<{ n: number }>('select count(*)::int n from turns where session_id = $1', [id])).rows[0]
      .n;
    for (const [k, t] of turns.entries()) {
      await sql.query(
        `insert into turns (id, session_id, provider, role, at, text, text_hash) values ($1, $2, $3, $4, $5, $6, $1)`,
        [`${id}-${n + k}`, id, provider, t.role ?? 'user', at, t.text],
      );
    }
    await sql.query(
      `insert into filing (session_id, topic, how, at) values ($1, $2, 'explicit', now()) on conflict (session_id) do update set topic = $2`,
      [id, topic],
    );
  }
  const record = (id: string, topic: string, minutesAgo: number, text: string) =>
    thread(id, topic, minutesAgo, [{ role: 'doc', text }], 'gmail');
  const events = async (e: DojoEvent[]) => {
    await recordEvents(h.archive, e);
    await deriveInto(sql, h.archive, false, quiet);
  };

  const { refreshMemories, getMemory } = await import('../src/memory/engine.ts');
  /** What one pass sent to the model for a topic (null when it was not rewritten). */
  const pass = async (chats: boolean, limit = Infinity) => {
    const from = calls.length;
    const n = await refreshMemories({ sql, archive: h.archive, home: h.home }, model, { log: quiet, limit, chats });
    return {
      n,
      calls: calls.slice(from),
      topic: (slug: string) =>
        calls.slice(from).find((c) => c.kind === 'topic' && c.name.toLowerCase() === slug) ?? null,
    };
  };
  return {
    h,
    sql,
    calls,
    thread,
    record,
    events,
    setBudget,
    getMemory,
    script: (f: typeof reply) => {
      reply = f;
    },
    day: (limit = Infinity) => pass(true, limit),
    night: () => pass(false),
    memory: async (slug: string) => getMemory(sql, `topic:${slug}`),
    rebuild: () => deriveInto(sql, h.archive, true, quiet),
    close: () => sql.close(),
  };
}
