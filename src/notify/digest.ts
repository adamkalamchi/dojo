import { send as request } from '../../hooks/dojo-hook.mjs';
import { serverUrl } from '../config.ts';
import type { Sql } from '../index/db.ts';
import { learnable } from '../index/normalize/index.ts';
import { unsettled } from '../memory/unsettled.ts';
import { secret } from '../secrets.ts';

/** Sources that must keep growing: a silent one loses what it should have captured, unseen. */
const WATCHED = ['claude-code', 'codex', 'cursor', 'gmail', 'gcal', 'granola', 'google-meet', 'imessage'];

export type Needs = {
  people: number;
  silent: { source: string; days: number }[];
  unread?: { source: string; records: number }[];
  names?: string[];
};

/** What needs the owner today: people to settle, sources that went quiet, sources captured but unreadable. */
export async function whatNeedsYou(
  sql: Sql,
  archive: { db: { prepare(q: string): { all(): unknown[] } } },
  quietDays = 3,
): Promise<Needs> {
  const people = (await sql.query<{ n: number }>('select count(*)::int n from er_review')).rows[0].n;
  const last = archive.db.prepare('select source, max(captured_at) at from records group by source').all() as {
    source: string;
    at: string;
  }[];
  const now = Date.now();
  const silent = WATCHED.map((s) => ({ source: s, at: last.find((l) => l.source === s)?.at }))
    .filter((x) => x.at && now - Date.parse(x.at) > quietDays * 86400000)
    .map((x) => ({ source: x.source, days: Math.floor((now - Date.parse(x.at!)) / 86400000) }));
  // Captured but not readable: a learnable source whose records gave no words, even after learning was tried.
  const counts = (
    archive.db.prepare('select source, count(*) n from records group by source').all() as {
      source: string;
      n: number;
    }[]
  ).filter((c) => learnable(c.source) && c.n >= 5);
  const read = new Set(
    (
      await sql.query<{ provider: string }>('select distinct provider from turns where provider = any($1)', [
        counts.map((c) => c.source),
      ])
    ).rows.map((r) => r.provider),
  );
  const unread = counts.filter((c) => !read.has(c.source)).map((c) => ({ source: c.source, records: c.n }));
  return { people, silent, unread, names: await unsettled(sql) };
}

export function digestText(n: Needs): string | null {
  const lines: string[] = [];
  for (const s of n.silent) lines.push(`⚠️ ${s.source} has captured nothing for ${s.days} days.`);
  for (const u of n.unread ?? []) lines.push(`⚠️ ${u.source}: ${u.records} records captured but none readable yet.`);
  if (n.people) lines.push(`${n.people} possible duplicate people to settle: ask "review people".`);
  if (n.names?.length) lines.push('Names from your meetings to settle, by voice in the Claude app:', ...n.names);
  return lines.length ? `Dojo needs you:\n${lines.join('\n')}` : null;
}

/** The Telegram bot and chat the owner reads, or null when not configured. */
export function telegram() {
  const token = secret('TELEGRAM_BOT_TOKEN', 'Telegram bot token'),
    chat = secret('TELEGRAM_CHAT_ID', 'Telegram chat ID');
  return token && chat ? { api: `https://api.telegram.org/bot${token}`, chat } : null;
}

/** Telegram, plain text, in as many messages as its 4,096-character limit needs. */
export async function sendTelegram(text: string): Promise<boolean> {
  const t = telegram();
  if (!t) return false;
  for (const part of text.match(/[^]{1,4000}(?:\n|$)/g) ?? []) {
    const r = await fetch(`${t.api}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: t.chat, text: part, disable_web_page_preview: true }),
    });
    if (!r.ok) return false;
  }
  return true;
}

// The collector watches the server from outside: after three failed health checks in a row (one per
// tick, about 15 minutes) it tells the owner on Telegram, once, and again when the server is back. Hosted customers'
// servers are watched the same way by the join service (infra/hosted/join/watch.mjs), which holds their list.
let failures = 0, // failed checks in a row
  alerted = false;

/** The server's state ('server ok', 'server down (n)', ...), and an alert when it goes down or comes back. */
export async function watchServer(home: string, send = sendTelegram, check = defaultCheck): Promise<string> {
  const n = (failures = (await check(serverUrl(home))) ? 0 : failures + 1);
  if (!n && alerted) {
    alerted = false;
    await send(`Dojo is back up: memory is available again.`);
    return 'server back';
  }
  if (n < 3 || alerted) return n ? `server down (${n})` : 'server ok';
  alerted = true;
  await send(
    `Dojo has been unreachable for about ${n * 5} minutes: memory is offline. AWS auto-recovery should bring it back; if not, tell your agent.`,
  );
  return 'server down: alerted';
}

const defaultCheck = (url: string) =>
  request(`${url}/health`, { method: 'GET', ms: 10_000 }).then(
    (r) => r.ok,
    () => false, // unreachable, or not its pinned server: down
  );
