// Journey: a Google account's whole mailbox and its contacts reach the archive. An account whose Gmail cursor began
// later than the whole history passes once over the mail before it, then reads only what is new; each contact is a
// card in the shape the people pass reads, and an edited contact is a new version.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withArchive } from '../../src/archive/serial.ts';
import { fromContactCards } from '../../src/index/normalize/docs.ts';
import { captureGmail } from '../../src/sources/api/gmail.ts';
import { captureContacts } from '../../src/sources/api/google.ts';
import { makeHome } from '../fixtures.ts';

const ACCT = 'ann@example.com';
const sec = (iso: string) => Date.parse(iso) / 1000;
const MAIL: Record<string, string> = { old: '2009-03-01T10:00:00Z', recent: '2026-12-10T10:00:00Z' };

/** Gmail's list honours `after:` and `before:`, newest first; a message is its id and date. */
function gmail(asked: number[], mail: Record<string, string> = MAIL) {
  return (async (_acct: string, url: string) => {
    const u = new URL(url);
    const id = /messages\/([^/?]+)$/.exec(u.pathname)?.[1];
    if (id) return { id, internalDate: String(Date.parse(mail[id])) };
    const q = u.searchParams.get('q') ?? '';
    const [after, before] = [/after:(-?\d+)/, /before:(\d+)/].map((re) => Number(re.exec(q)?.[1] ?? NaN));
    asked.push(after);
    return {
      messages: Object.keys(mail)
        .filter((k) => sec(mail[k]) > after && !(sec(mail[k]) >= before))
        .sort((x, y) => sec(mail[y]) - sec(mail[x]))
        .map((id) => ({ id })),
    };
  }) as <T>(a: string, u: string) => Promise<T>;
}

test('Gmail: a cursor that began 90 days back passes once over the older mail, then reads only what is new', async () => {
  const h = makeHome();
  await withArchive(h.archive, async (_a, w) => w.setCursor(`gmail:${ACCT}`, { since: sec(MAIL.recent) - 86400 }));
  const asked: number[] = [];
  assert.equal(await withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, gmail(asked))), 2, 'old and recent');
  assert.equal(await withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, gmail(asked))), 0);
  assert.ok(asked[0] < sec('1995-01-01'), 'the first pass starts before Gmail began');
  assert.ok(asked[1] >= sec(MAIL.recent) - 86400 * 2, 'the next starts at the newest mail, less a day of overlap');
});

test('Gmail: a history too big for one tick goes on down from where it stopped, and new mail never waits for it', async () => {
  const h = makeHome();
  const mail: Record<string, string> = {};
  for (let i = 0; i < 450; i++) mail[`m${i}`] = new Date(Date.UTC(2010, 0, 1 + i * 3)).toISOString();
  const run = () => withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, gmail([], mail)));
  process.env.DOJO_GMAIL_MS = '0'; // a tick whose time is up after its first reads
  try {
    assert.equal(await run(), 5, 'one tick: the newest 5, read at once');
    mail.fresh = new Date().toISOString();
    assert.equal(await run(), 7, 'the new message, then the next 6: one more at once after a tick Gmail never slowed');
  } finally {
    delete process.env.DOJO_GMAIL_MS;
  }
  assert.equal(await run(), 439, 'the rest, within the time');
  assert.equal(await run(), 0, 'all of it, once');
});

test('Gmail: told to slow down, it stops reading for the tick and reads half as many at once after', async () => {
  const h = makeHome();
  const mail: Record<string, string> = {};
  for (let i = 0; i < 40; i++) mail[`m${i}`] = new Date(Date.UTC(2010, 0, 1 + i)).toISOString();
  const fast = gmail([], mail);
  let busy = true;
  const slow = (async (acct: string, url: string) => {
    if (busy && url.includes('/messages/m30')) throw Object.assign(new Error('google 429'), { status: 429 });
    return fast(acct, url);
  }) as typeof fast;
  const at = () => withArchive(h.archive, async (a) => a.cursor<{ at_once: number }>(`gmail:${ACCT}`)?.at_once);
  const run = () => withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, slow));
  assert.equal(await run(), 9, 'up to the batch Gmail refused part of: m39 to m35, then m34 to m31');
  assert.equal(await at(), 2, 'five at once, halved');
  busy = false;
  assert.equal(await run(), 31, 'the rest next tick');
});

test('Gmail: a refused read never lets the backfill pass it, wherever it is in its batch', async () => {
  const h = makeHome();
  const mail: Record<string, string> = {};
  for (let i = 0; i < 40; i++) mail[`m${i}`] = new Date(Date.UTC(2010, 0, 1 + i * 10)).toISOString(); // ten days apart
  const fast = gmail([], mail);
  let tries = 0;
  const once = (async (acct: string, url: string) => {
    // Gmail says slow down once, to the newest message of the second batch
    if (url.includes('/messages/m34') && !tries++) throw Object.assign(new Error('google 429'), { status: 429 });
    return fast(acct, url);
  }) as typeof fast;
  const run = () => withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, once));
  let n = 0;
  for (let t = 0; t < 4; t++) n += await run();
  assert.equal(n, 40, 'every message, the refused one too');
  assert.ok(await withArchive(h.archive, async (a) => a.hasKey('gmail', `${ACCT}:m34`)));
});

test('Gmail: a message that fails on its own is set aside and the pass goes on; tried daily until read', async () => {
  const mail: Record<string, string> = {};
  for (let i = 0; i < 12; i++) mail[`m${i}`] = new Date(Date.UTC(2010, 0, 1 + i)).toISOString();
  const fast = gmail([], mail),
    fail = new Set(['m7', 'n1']),
    deleted = new Set(['m3']);
  let down = false;
  const get = (async (acct: string, url: string) => {
    const id = /messages\/(\w+)\?/.exec(url)?.[1] ?? '';
    if (id === 'm9' && fail.has('m9')) throw new Error('google 403 userRateLimitExceeded');
    if (deleted.has(id))
      throw Object.assign(new Error(`google 404 ${url} ${'{ not found } '.repeat(30)}`), { status: 404 }); // deleted since listed; Google's text is long
    if (id && (down || fail.has(id))) throw Object.assign(new Error('google 500'), { status: 500 });
    return fast(acct, url);
  }) as typeof fast;
  const h = makeHome(),
    run = () => withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, get));
  type Letters = Record<string, { tries: number; last: string }>;
  const cursor = () => withArchive(h.archive, async (a) => a.cursor<{ letters: Letters }>(`gmail:${ACCT}`)!);
  const list = async () => (await cursor()).letters;
  const aDayLater = async () => {
    const c = await cursor();
    for (const l of Object.values(c.letters)) l.last = new Date(Date.now() - 864e5).toISOString();
    await withArchive(h.archive, async (_a, w) => w.setCursor(`gmail:${ACCT}`, c));
  };
  fail.add('m9');
  assert.equal(
    await run(),
    3,
    'the first five at once: m7 fails on its own, Gmail says slow down at m9 and the tick ends',
  );
  fail.delete('m9');
  assert.equal(await run(), 7, 'm9 was never set aside: read now, with the rest but m3');
  assert.deepEqual(Object.keys(await list()), ['m7', 'm3'], 'a 404 is set aside too: deleted, or Gmail failing');
  const since = async (id: string) => Date.now() - Date.parse((await list())[id].last);
  assert.equal(await run(), 0, 'held');
  assert.ok((await since('m7')) > 18 * 3600e3, 'first set aside: tried again within the hour, a one-off may be gone');
  await aDayLater();
  assert.equal(await run(), 0, 'tried again, failed again');
  assert.ok((await since('m7')) < 60e3, 'failed again: now held for a day');
  await aDayLater();
  await run();
  await aDayLater();
  fail.delete('m7');
  assert.equal((await list()).m7.tries, 3);
  assert.ok(!(await list()).m3, 'm3 said 404 three times, the last a day on: deleted, done');
  assert.equal(await run(), 1, 'tried each day until it is read: none is lost');
  mail.n1 = mail.n2 = mail.n3 = new Date().toISOString();
  assert.equal(await run(), 2, 'n1 fails alone beside two that read: set aside, the tick goes on');
  mail.p1 = mail.p2 = new Date().toISOString();
  down = true;
  const failed = await withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, get).catch((e: Error) => e.message)); // as collect runs a step
  assert.match(String(failed), /500/, 'Gmail down: two failed reads with none clean between fail the step');
  assert.ok((await list()).p1 && (await list()).p2, 'that batch set aside first');
  down = false;
  assert.equal(await run(), 0, 'so the next tick gets past them');
  fail.add('p1').add('p2');
  await aDayLater();
  mail.q1 = new Date().toISOString();
  assert.equal(await run(), 1, 'two set aside that fail again are no outage: the tick goes on to new mail');
  fail.delete('p1');
  fail.delete('p2');
  await aDayLater();
  fail.delete('n1');
  assert.equal(await run(), 3, 'a day later p1, p2 and n1 are read, and leave the list');
  assert.deepEqual(await list(), {});
  mail.g1 = mail.g2 = new Date().toISOString();
  deleted.add('g1').add('g2');
  const all404 = await withArchive(h.archive, (a, w) => captureGmail(a, w, ACCT, get).catch((e: Error) => e.message));
  assert.match(String(all404), /404/, '404 for everything: Gmail failing, the step fails');
  assert.ok((await list()).g1 && (await list()).g2, 'set aside, not lost');
  await aDayLater();
  assert.equal(await run(), 0, 'still 404 an hour on: kept, a day longer');
  assert.ok((await list()).g1 && (await list()).g2);
  await aDayLater();
  await run();
  assert.deepEqual(await list(), {}, '404 a day later still: deleted, done');
  (delete mail.g1, delete mail.g2); // and no longer listed
  mail.h1 = new Date().toISOString();
  fail.add('h1');
  await run();
  await aDayLater();
  fail.delete('h1');
  deleted.add('h1');
  await run();
  await aDayLater();
  await run();
  assert.equal((await list()).h1?.tries, 2, 'failures of another kind before count for nothing: two 404s, still kept');
  await aDayLater();
  await run();
  assert.deepEqual(await list(), {}, 'the third 404 in a row: deleted');
});

test('contacts from Google: each one a card across pages, once, and an edit is a new version', async () => {
  const h = makeHome();
  const people = [
    [
      {
        resourceName: 'people/c1',
        names: [{ displayName: 'Lee Park' }],
        emailAddresses: [{ value: 'lee@example.com' }],
      },
    ],
    [{ resourceName: 'people/c2', names: [{ displayName: 'Ann Lee' }], phoneNumbers: [{ value: '+1 555 0100' }] }],
  ];
  const get = (async (_acct: string, url: string) => {
    const p = Number(new URL(url).searchParams.get('pageToken') ?? 0);
    return { connections: people[p], ...(p + 1 < people.length && { nextPageToken: String(p + 1) }) };
  }) as <T>(a: string, u: string) => Promise<T>;
  const run = () => withArchive(h.archive, (a, w) => captureContacts(a, w, ACCT, get));
  assert.equal(await run(), 2);
  assert.equal(await run(), 0, 'unchanged contacts are not stored again');
  people[0][0] = { ...people[0][0], emailAddresses: [{ value: 'lee@example.com' }, { value: 'lee@work.example' }] };
  assert.equal(await run(), 1, 'the edit');
  const card = {
    key: `${ACCT}:people/c1`,
    body: JSON.stringify({ id: `${ACCT}:people/c1`, name: 'Lee Park', emails: ['lee@example.com'] }),
  };
  const [c] = fromContactCards(card as Parameters<typeof fromContactCards>[0]).cards!;
  assert.deepEqual([c.name, c.emails], ['Lee Park', ['lee@example.com']], 'the card is one the people pass reads');
});
