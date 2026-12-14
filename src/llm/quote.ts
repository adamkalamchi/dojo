import type { Sql } from '../index/db.ts';
import { EMBED_CHARS } from '../index/embeddings.ts';
import { CHAT, TEXTS_SQL } from '../index/providers.ts';
import { pendingWrites } from '../memory/engine.ts';
import { costUsd } from './budget.ts';

const CHARS_PER_TOKEN = 4;
// Email, calendar and message lines are found through people and threads, not topic inference.
const MAIL = `'email', 'newsletter', 'calendar', ${TEXTS_SQL}`;
const tok = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);

type Line = { job: string; what: string; units: number; inTok: number; outTok: number; usd: number; note: string };

/** Unfiled sessions: title + first user turns (~1.5k chars) against a cached topic list, Haiku, batch. */
async function topicInference(sql: Sql): Promise<Line> {
  const { rows } = await sql.query<{ n: number; chars: number }>(
    `select count(*)::int n, coalesce(sum(least(c, 1500)), 0)::bigint chars from (
       select s.id, coalesce(length(s.title), 0) + coalesce((select sum(length(t.text)) from (
         select text from turns t where t.session_id = s.id and t.role in ('user', 'doc') order by t.at limit 3) t), 0) c
       from sessions s where not exists (select 1 from filing f where f.session_id = s.id)
         and not exists (select 1 from inferred i where i.session_id = s.id)
         and s.provider = any($1) and exists (select 1 from turns t where t.session_id = s.id)) x`,
    [CHAT],
  );
  const n = rows[0].n;
  const inTok = tok(Number(rows[0].chars)) + n * 60; // per-session instructions; the topic list is cached
  const outTok = n * 12;
  return {
    job: 'topics',
    what: 'file unfiled sessions into topics',
    units: n,
    inTok,
    outTok,
    usd: costUsd('claude-haiku-5-5', inTok, outTok),
    note: 'Haiku 5.5, direct calls; rules already filed the rest for free',
  };
}

/** Embeddings still to buy: distinct turn text without a vector, capped per turn; bulk mail is never embedded. */
async function embeddings(sql: Sql, usdPerM: number, mail: boolean): Promise<Line> {
  const { rows } = await sql.query<{ n: number; chars: number }>(
    `select count(*)::int n, coalesce(sum(least(len, ${EMBED_CHARS})), 0)::bigint chars from (
       select distinct on (text_hash) length(text) len from turns t
       where (provider in (${MAIL})) = $1 and provider <> 'newsletter'
         and not exists (select 1 from embeddings e where e.text_hash = t.text_hash) order by text_hash) x`,
    [mail],
  );
  const inTok = tok(Number(rows[0].chars));
  return {
    job: mail ? 'embed-mail' : 'embed-chat',
    what: mail
      ? 'embed email, calendar and messages not yet embedded'
      : 'embed chats, meetings and notes not yet embedded',
    units: rows[0].n,
    inTok,
    outTok: 0,
    usd: (inTok * usdPerM) / 1e6,
    note: `assumes $${usdPerM}/1M embedding tokens; archived, never paid twice`,
  };
}

/**
 * The summary update as it would run now (every subject with something new), or `fresh`: every subject
 * rewritten from scratch from its newest material, as if no summary existed. Priced by each subject's own
 * model and input.
 */
async function dream(sql: Sql, fresh = false): Promise<Line[]> {
  const by = new Map<string, { n: number; inTok: number; outTok: number; usd: number; models: Set<string> }>();
  for (const w of await pendingWrites(sql, fresh)) {
    const inTok = tok(w.chars),
      outTok = 900;
    const b = by.get(w.kind) ?? { n: 0, inTok: 0, outTok: 0, usd: 0, models: new Set<string>() };
    b.n++;
    b.inTok += inTok;
    b.outTok += outTok;
    b.usd += costUsd(w.model as never, inTok, outTok);
    b.models.add(w.model);
    by.set(w.kind, b);
  }
  return [...by.entries()].map(([kind, b]) => ({
    job: fresh ? 'rewrite' : 'dream',
    what: fresh ? `rewrite ${b.n} ${kind} summaries from scratch` : `bring ${b.n} ${kind} summaries up to date now`,
    units: b.n,
    inTok: b.inTok,
    outTok: b.outTok,
    usd: b.usd,
    note: [...b.models].join(', '),
  }));
}

/** Every paid pass priced from the real data; the from-scratch rewrite is an alternative to the update. */
export async function quote(sql: Sql, embedUsdPerM = 0.02): Promise<Line[]> {
  return [
    await topicInference(sql),
    await embeddings(sql, embedUsdPerM, false),
    await embeddings(sql, embedUsdPerM, true),
    ...(await dream(sql)),
    ...(await dream(sql, true)),
  ];
}

export function fmtQuote(lines: Line[]): string {
  const m = (n: number) => (n / 1e6).toFixed(1) + 'M';
  const row = (l: Line) =>
    `${l.job.padEnd(10)} $${l.usd.toFixed(2).padStart(7)}  ${l.what} — ${l.units} units, ${m(l.inTok)} in / ${m(l.outTok)} out (${l.note})`;
  const total = (ls: Line[]) =>
    `${'total'.padEnd(10)} $${ls
      .reduce((s, l) => s + l.usd, 0)
      .toFixed(2)
      .padStart(7)}`;
  const main = lines.filter((l) => l.job !== 'rewrite'),
    alt = lines.filter((l) => l.job === 'rewrite');
  return [
    ...main.map(row),
    total(main),
    ...(alt.length
      ? ['', 'Instead of the update, rewriting every summary from scratch:', ...alt.map(row), total(alt)]
      : []),
  ].join('\n');
}
