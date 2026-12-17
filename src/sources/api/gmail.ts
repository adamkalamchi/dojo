import type { Archive, Writer } from '../../archive/store.ts';
import { gget } from './google.ts';

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const OVERLAP_S = 24 * 3600;
// A tick reads each account's mail for up to a minute (a backfill goes on next tick), as many at once as Gmail allows
// it: one more after a tick that read mail and was never told to slow down, half after one that was, kept in the
// account's cursor. Ten at once is about Gmail's limit for one user (250 units a second, 5 a read).
const MAX_AT_ONCE = 10;
// Gmail's ways of saying slow down: 429, or a 403 rate limit. A server error fails the step as before (next tick again).
const slowDown = (e: unknown) => (e as { status?: number }).status === 429 || /rateLimitExceeded/.test(String(e));

/**
 * Gmail: every message (text parts and headers; attachments as metadata) since the cursor,
 * one day of overlap so nothing at a boundary is missed. Known ids are not fetched again.
 */
export async function captureGmail(a: Archive, w: Writer, account: string, get = gget) {
  const from = Date.parse(process.env.DOJO_GMAIL_SINCE ?? '1990-01-01') / 1000; // all of it, mail imported from before Gmail too
  const ck = `gmail:${account}`;
  type Cursor = { since: number; from?: number; started?: number; upto?: number; at_once?: number };
  const c = a.cursor<Cursor>(ck),
    resume = c && (c.from ?? Infinity) <= from ? c : undefined; // a cursor that started later passes over the history before it
  const since = resume?.since ?? from,
    started = resume?.started ?? Math.floor(Date.now() / 1000);
  const ms = Number(process.env.DOJO_GMAIL_MS ?? 60_000);
  const pace: Pace = { until: Date.now() + ms, at_once: Math.min(MAX_AT_ONCE, c?.at_once ?? 5), slowed: false };
  const walk = (q: string) => walkMail(a, w, { account, q, pace }, get);
  // A pass too big for one tick goes on down from the oldest mail it reached; the mail since it began comes first.
  const fresh = resume?.upto ? await walk(`after:${started - OVERLAP_S}`) : { added: 0 };
  const before = resume?.upto ? ` before:${resume.upto + OVERLAP_S}` : '';
  const back = await walk(`after:${since - OVERLAP_S}${before}`);
  const added = fresh.added + back.added;
  const at_once = pace.slowed ? Math.max(1, pace.at_once >> 1) : Math.min(MAX_AT_ONCE, pace.at_once + (added ? 1 : 0));
  const at = back.done ? { since: started, from } : { since, from, started, upto: back.oldest ?? resume?.upto };
  w.setCursor(ck, { ...at, at_once });
  return added;
}

type Pace = { until: number; at_once: number; slowed: boolean };
type Mail = { internalDate?: string };
const secs = (m: Mail) => Math.floor(Number(m.internalDate ?? 0) / 1000);

/** One call, or null when Gmail said slow down: that ends the tick's reading, not the tick. */
const paced = <T>(pace: Pace, call: Promise<T>) =>
  call.catch((e) => {
    if (!slowDown(e)) throw e;
    pace.slowed = true;
    return null;
  });

/** Some messages read at once and stored. A batch with a refused read gives no oldest date, so the backfill's place
 * never moves past the refused one: the next tick lists it again. */
async function readMail(w: Writer, account: string, ids: string[], p: { pace: Pace; get: typeof gget }) {
  const got = await Promise.all(
    ids.map((id) => paced(p.pace, p.get<Mail>(account, `${GMAIL}/messages/${id}?format=full`))),
  );
  let added = 0;
  for (const [j, m] of got.entries()) {
    if (!m) continue;
    const at = m.internalDate ? new Date(Number(m.internalDate)).toISOString() : null;
    if (await w.put({ source: 'gmail', kind: 'message', key: `${account}:${ids[j]}`, at, body: JSON.stringify(m) }))
      added++;
  }
  return { added, oldest: got.every(Boolean) ? Math.min(...got.map((m) => secs(m!))) : undefined };
}

/** Down one range of the mailbox, newest first, storing what is new until the tick's time is up: done when it reached
 * the range's end, else the oldest date (seconds) below which nothing is missing. At least one read each walk, so a
 * backfill always moves. */
async function walkMail(a: Archive, w: Writer, r: { account: string; q: string; pace: Pace }, get: typeof gget) {
  let page: string | undefined,
    added = 0,
    oldest: number | undefined;
  do {
    if (r.pace.slowed) return { added, oldest, done: false };
    const q = new URLSearchParams({
      q: r.q,
      maxResults: '500',
      includeSpamTrash: 'true',
      ...(page ? { pageToken: page } : {}),
    });
    const list = await paced(
      r.pace,
      get<{ messages?: { id: string }[]; nextPageToken?: string }>(r.account, `${GMAIL}/messages?${q}`),
    );
    const fresh = (list?.messages ?? []).map(({ id }) => id).filter((id) => !a.hasKey('gmail', `${r.account}:${id}`));
    for (let i = 0; i < fresh.length; i += r.pace.at_once) {
      if (r.pace.slowed || (added && Date.now() > r.pace.until)) return { added, oldest, done: false };
      const got = await readMail(w, r.account, fresh.slice(i, i + r.pace.at_once), { pace: r.pace, get });
      added += got.added;
      if (r.pace.slowed) return { added, oldest, done: false }; // a refused read: the place stays before its batch
      oldest = got.oldest;
    }
    page = list?.nextPageToken;
  } while (page);
  return { added, oldest, done: !r.pace.slowed };
}
