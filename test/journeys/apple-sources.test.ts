// Journey: what the Mac holds beyond chats (contacts, calendar, notes, calls
// and timeline rows) is found by an ordinary search, and contacts seed people.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendRecords } from '../../src/archive/serial.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { search } from '../../src/index/query.ts';
import { makeHome } from '../fixtures.ts';

const j = JSON.stringify;
const D2001 = (iso: string) => (Date.parse(iso) - 978_307_200_000) / 1000;

test('contacts, calendar, notes, calls and old tables are searchable; contacts build one card per person', async () => {
  const h = makeHome();
  await appendRecords(h.archive, [
    {
      source: 'contacts',
      kind: 'row',
      key: 'main/ZABCDRECORD:7',
      body: j({ Z_PK: 7, ZFIRSTNAME: 'Rowan', ZLASTNAME: 'Vale', ZORGANIZATION: 'Heron Labs', ZJOBTITLE: 'CTO' }),
    },
    {
      source: 'contacts',
      kind: 'row',
      key: 'main/ZABCDEMAILADDRESS:1',
      body: j({ ZOWNER: 7, ZADDRESS: 'Rowan@Heron.example' }),
    },
    {
      source: 'contacts',
      kind: 'row',
      key: 'main/ZABCDPHONENUMBER:1',
      body: j({ ZOWNER: 7, ZFULLNUMBER: '(201) 555-0142' }),
    },
    {
      source: 'contacts',
      kind: 'row',
      key: 'main/ZABCDRELATEDNAME:1',
      body: j({ ZOWNER: 7, ZNAME: 'Juniper Vale', ZLABEL: '_$!<Partner>!$_' }),
    },
    {
      source: 'contacts',
      kind: 'row',
      key: 'acct2/ZABCDRECORD:7',
      body: j({ Z_PK: 7, ZFIRSTNAME: 'Other', ZLASTNAME: 'Person' }),
    },
    { source: 'contacts', kind: 'row', key: 'ZABCDRECORD:7', body: j({ Z_PK: 7, ZFIRSTNAME: 'Untagged' }) },
    {
      source: 'calendar',
      kind: 'row',
      key: 'CalendarItem:3',
      body: j({
        ROWID: 3,
        summary: 'Osprey board prep',
        description: 'bring the quarterly numbers',
        start_date: D2001('2026-03-04T15:00:00Z'),
      }),
    },
    {
      source: 'calendar',
      kind: 'row',
      key: 'Participant:9',
      body: j({ owner_id: 3, email: 'mailto:rowan@heron.example' }),
    },
    {
      source: 'notes',
      kind: 'row',
      key: 'ZICCLOUDSYNCINGOBJECT:5',
      body: j({ Z_PK: 5, ZTITLE1: 'Kayak trip packing', ZSNIPPET: 'dry bags, headlamp' }),
    },
    {
      source: 'calls',
      kind: 'row',
      key: 'ZCALLRECORD:2',
      body: j({
        Z_PK: 2,
        ZADDRESS: '+12015550142',
        ZDURATION: 600,
        ZORIGINATED: 1,
        ZDATE: D2001('2026-03-05T10:00:00Z'),
      }),
    },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const find = async (q: string, provider?: string) =>
    (await search(sql, { query: q, provider })).map((x) => x.provider);
  assert.deepEqual(await find('Heron CTO'), ['contacts']);
  assert.deepEqual(await find('Juniper partner'), ['contacts']);
  assert.deepEqual(await find('Untagged'), []); // untagged rows can't be joined to the right address book
  assert.deepEqual(
    await find('quarterly numbers'),
    ['calendar'],
    'one calendar, whichever device or account holds the event',
  );
  assert.deepEqual(await find('headlamp'), ['apple-notes']);
  assert.equal((await find('outgoing', 'calls')).length, 1);
  const cards = (await sql.query('select key, name, emails, phones, org from contact_cards order by key')).rows;
  assert.deepEqual(
    cards.find((c) => c.key === 'ac:main:7'),
    {
      key: 'ac:main:7',
      name: 'Rowan Vale',
      emails: ['rowan@heron.example'],
      phones: ['+12015550142'],
      org: 'Heron Labs',
    },
  );
  assert.equal(cards.find((c) => c.key === 'ac:acct2:7')!.name, 'Other Person');
  // A source whose normalizer changed is re-applied on the next derive, with no full rebuild.
  await sql.query("delete from turns where provider = 'contacts'");
  await sql.query("update derive_state set v = '{}' where k = 'versions'");
  await deriveInto(sql, h.archive, false, () => {});
  assert.deepEqual(await find('Heron CTO'), ['contacts']);
  await sql.close();
});
