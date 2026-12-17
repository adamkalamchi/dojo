// Journey: a Google account's whole mailbox and its contacts reach the archive. An account whose Gmail cursor began
// later than the whole history passes once over the mail before it, then reads only what is new; each contact is a
// card in the shape the people pass reads, and an edited contact is a new version.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withArchive } from '../../src/archive/serial.ts';
import { fromContactCards } from '../../src/index/normalize/docs.ts';
import { captureContacts, captureGmail } from '../../src/sources/api/google.ts';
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
  assert.equal(await run(), 400, 'one tick: the newest 400');
  mail.fresh = new Date().toISOString();
  assert.equal(await run(), 51, 'the new message, then the 50 oldest');
  assert.equal(await run(), 0, 'all of it, once');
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
