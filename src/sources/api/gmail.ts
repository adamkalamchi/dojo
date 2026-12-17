import type { Archive, Writer } from '../../archive/store.ts';
import { aside, settle, type Letters, type Run } from '../../dead-letter.ts';
import { gget } from './google.ts';

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const OVERLAP_S = 24 * 3600;
// A tick reads each account's mail for up to a minute (a backfill goes on next tick), as many at once as Gmail allows
// it: one more after a tick that read mail and was never told to slow down, half after one that was, kept in the
// account's cursor. Ten at once is about Gmail's limit for one user (250 units a second, 5 a read).
const MAX_AT_ONCE = 10;
// Gmail's ways of saying slow down: 429, or a 403 rate limit. A server error fails the step as before (next tick again).
const slowDown = (e: unknown) => (e as { status?: number }).status === 429 || /rateLimitExceeded/i.test(String(e));

/**
 * Gmail: every message (text parts and headers; attachments as metadata) since the cursor,
 * one day of overlap so nothing at a boundary is missed. Known ids are not fetched again.
 */
export async function captureGmail(a: Archive, w: Writer, account: string, get = gget) {
  const from = Date.parse(process.env.DOJO_GMAIL_SINCE ?? '1990-01-01') / 1000; // all of it, mail imported from before Gmail too
  const ck = `gmail:${account}`;
  type Cursor = { since: number; from?: number; started?: number; upto?: number; at_once?: number; letters?: Letters };
  const c = a.cursor<Cursor>(ck),
    resume = c && (c.from ?? Infinity) <= from ? c : undefined; // a cursor that started later passes over the history before it
  const since = resume?.since ?? from,
    started = resume?.started ?? Math.floor(Date.now() / 1000);
  const ms = Number(process.env.DOJO_GMAIL_MS ?? 60_000);
  const run = { letters: c?.letters ?? {}, failing: 0, ...aside(c?.letters ?? {}) };
  for (const id of run.due) run.held.add(id); // tried again first, below, never by the walk
  const pace: Pace = { until: Date.now() + ms, at_once: Math.min(MAX_AT_ONCE, c?.at_once ?? 5), slowed: false, run };
  // A tick that fails keeps the place it started from, and what it set aside (the archive keeps a failed step's
  // cursor); a first tick keeps only its letters (no `from`: the next starts afresh). Mail it read is stored, so the
  // next tick lists that stretch again but reads none of it twice: the price of a failure is a re-listing, not mail.
  const kept = (e: unknown): never => {
    w.setCursor(ck, { ...c, letters: run.letters });
    throw e;
  };
  const walk = (q: string) => walkMail(a, w, { account, q, pace }, get).catch(kept);
  // Set aside a day ago: one at a time, each its own verdict. An outage is told by the walk's reads, which follow: a
  // retry that fails waits its next day (20 hours), so an outage costs each due message one read and one day, never a
  // pile-up. One Gmail refused (slow down) was not tried and stays due; slow down ends the tick's reading, retries
  // and walk alike, as Gmail asks.
  let retried = 0;
  for (let i = 0; i < run.due.length && !pace.slowed && Date.now() < pace.until; i++, run.failing = 0)
    retried += (await readMail(w, account, [run.due[i]], { pace, get }).catch(kept)).added;
  // A pass too big for one tick goes on down from the oldest mail it reached; the mail since it began comes first.
  const fresh = resume?.upto ? await walk(`after:${started - OVERLAP_S}`) : { added: 0 };
  const before = resume?.upto ? ` before:${resume.upto + OVERLAP_S}` : '';
  const back = await walk(`after:${since - OVERLAP_S}${before}`);
  const added = retried + fresh.added + back.added;
  const at_once = pace.slowed ? Math.max(1, pace.at_once >> 1) : Math.min(MAX_AT_ONCE, pace.at_once + (added ? 1 : 0));
  const at = back.done ? { since: started, from } : { since, from, started, upto: back.oldest ?? resume?.upto };
  w.setCursor(ck, { ...at, at_once, letters: run.letters });
  return added;
}

type Pace = { until: number; at_once: number; slowed: boolean; run: Run & { held: Set<string> } };
type Mail = { internalDate?: string };
const secs = (m: Mail) => Math.floor(Number(m.internalDate ?? 0) / 1000);

/** One call, or null when Gmail said slow down: that ends the tick's reading, not the tick. */
const paced = <T>(pace: Pace, call: Promise<T>) =>
  call.catch((e) => {
    if (!slowDown(e)) throw e;
    pace.slowed = true;
    return null;
  });

/** Some messages read at once and stored, and the oldest date read. A message that fails on its own (corrupt, gone) is
 * set aside (dead-letter.ts) and the place moves past it; two in a row are Gmail, and fail the step. */
async function readMail(w: Writer, account: string, ids: string[], p: { pace: Pace; get: typeof gget }) {
  const get = (id: string) => paced(p.pace, p.get<Mail>(account, `${GMAIL}/messages/${id}?format=full`));
  const got = await Promise.allSettled(ids.map(get));
  // Deleted since listed: done, but only once it has said 404 three times in a row (its letter's tries count one error
  // over), the last a day after the second, so a Gmail answering 404 for everything (an hour, most of a day) loses
  // nothing; until then it is set aside like any failure.
  const twice = (k: string, e: Error, l = p.pace.run.letters[k]) => l?.tries > 1 && l.error === e.message.slice(0, 300);
  const gone = got.map((g, j) => g.status === 'rejected' && g.reason?.status === 404 && twice(ids[j], g.reason));
  const failed = got.flatMap((g, j) =>
    g.status === 'rejected' && !gone[j] ? [[ids[j], g.reason] as [string, unknown]] : [],
  );
  const ok = got.flatMap((g, j) => (g.status === 'fulfilled' && g.value ? [{ id: ids[j], m: g.value }] : []));
  let added = 0;
  for (const { id, m } of ok) {
    const at = m.internalDate ? new Date(Number(m.internalDate)).toISOString() : null;
    if (await w.put({ source: 'gmail', kind: 'message', key: `${account}:${id}`, at, body: JSON.stringify(m) }))
      added++;
  }
  // A read Gmail refused (slow down) is neither: it ends the tick's reading, so no later batch counts on from here.
  const read = [...ok.map(({ id }) => id), ...ids.filter((_, j) => gone[j])];
  for (const [id] of failed) p.pace.run.held.add(id); // once a tick
  settle(p.pace.run, read, failed);
  return { added, oldest: ok.length && !p.pace.slowed ? Math.min(...ok.map(({ m }) => secs(m))) : undefined };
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
    const known = (id: string) => a.hasKey('gmail', `${r.account}:${id}`) || r.pace.run.held.has(id);
    const fresh = (list?.messages ?? []).map(({ id }) => id).filter((id) => !known(id));
    for (let i = 0; i < fresh.length; i += r.pace.at_once) {
      if (r.pace.slowed || (added && Date.now() > r.pace.until)) return { added, oldest, done: false };
      const got = await readMail(w, r.account, fresh.slice(i, i + r.pace.at_once), { pace: r.pace, get });
      added += got.added;
      if (r.pace.slowed) return { added, oldest, done: false }; // a refused read: the place stays before its batch
      // Past a message set aside: its id stays in the cursor and is tried each day until read, so none is lost (a read
      // a day for each that keeps failing, the price of that; one Gmail says is gone leaves the list).
      oldest = got.oldest ?? oldest;
    }
    page = list?.nextPageToken;
  } while (page);
  return { added, oldest, done: !r.pace.slowed };
}
