// Journey: WhatsApp desktop's store is captured like iMessage. A chat keyed by a private id (…@lid) still reaches the
// person, through the phone the app's own contacts give it; group senders are named, media keeps a placeholder line,
// system notices and status updates are not messages.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { appendRecords } from '../../src/archive/serial.ts';
import type { Archive, Writer } from '../../src/archive/store.ts';
import { collect, whatsapp } from '../../src/collector/run.ts';
import { rebuildPeople } from '../../src/graph/people.ts';
import { findPeople, personHistory, scopeOf } from '../../src/graph/query.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { captureSqlite } from '../../src/sources/sqlite.ts';
import { contactCard, contactFillers, makeHome } from '../fixtures.ts';

const quiet = () => {};
const ROWAN = ['12015550142', 's.whatsapp.net'].join('@'); // Rowan's phone as WhatsApp addresses it
const LID = '90011@lid';
const GROUP = ['555', 'g.us'].join('@'); // addresses are joined: the privacy check's email pattern would misread them

/** A store shaped like WhatsApp's: one chat with Rowan under a private id, one group with Rowan and an unknown member. */
function store(lib: string) {
  const dir = dirname(whatsapp(lib).path);
  mkdirSync(dir, { recursive: true });
  const c = new DatabaseSync(join(dir, 'ContactsV2.sqlite'));
  c.exec(
    `create table ZWAADDRESSBOOKCONTACT (ZLID text, ZWHATSAPPID text); insert into ZWAADDRESSBOOKCONTACT values ('${LID}', '${ROWAN}')`,
  );
  c.close();
  const db = new DatabaseSync(join(dir, 'ChatStorage.sqlite'));
  db.exec(`create table ZWACHATSESSION (Z_PK integer primary key, ZCONTACTJID text, ZPARTNERNAME text);
    create table ZWAGROUPMEMBER (Z_PK integer primary key, ZCHATSESSION integer, ZMEMBERJID text, ZCONTACTNAME text);
    create table ZWAMEDIAITEM (Z_PK integer primary key, ZTITLE text);
    create table ZWAMESSAGE (Z_PK integer primary key, ZCHATSESSION integer, ZGROUPMEMBER integer, ZFROMJID text,
      ZPUSHNAME text, ZISFROMME integer, ZMESSAGETYPE integer, ZTEXT text, ZMEDIAITEM integer, ZSTANZAID text, ZMESSAGEDATE real);
    insert into ZWACHATSESSION values (1, '${LID}', 'Rowan Vale'), (2, '${GROUP}', 'Orchard crew'), (3, 'status@broadcast', null);
    insert into ZWAGROUPMEMBER values (1, 2, '${LID}', null), (2, 2, '777@lid', 'Kit Lane');
    insert into ZWAMEDIAITEM values (1, 'the north gate');
    insert into ZWAMESSAGE values
      (1, 1, null, '${LID}', null, 0, 0, 'Picking up the seedlings at noon', null, 's1', 790000000),
      (2, 1, null, null, null, 1, 0, 'See you there', null, 's2', 790000060),
      (3, 2, 1, '${GROUP}', null, 0, 1, null, 1, 's3', 790000120),
      (4, 2, 2, '${GROUP}', null, 0, 0, 'count me in', null, 's4', 790000180),
      (5, 2, null, '${GROUP}', null, 0, 6, 'joined', null, 's5', 790000200),
      (6, 3, null, '${LID}', null, 0, 0, 'my holiday', null, 's6', 790000240);`);
  db.close();
}

test('whatsapp: chats reach the person through a private id, groups name their senders', async () => {
  const h = makeHome();
  const lib = join(h.home, 'Library');
  store(lib);
  const step = { name: 'whatsapp', run: (a: Archive, w: Writer) => captureSqlite(a, w, whatsapp(lib)) };
  assert.equal((await collect(h.archive, [step], quiet)).whatsapp, 9);
  await appendRecords(h.archive, [
    ...contactFillers(),
    contactCard('Rowan Vale', ['rowan@example.com'], ['(201) 555-0142']),
    contactCard('R. Vale (work)', ['ROWAN@example.com']), // a pair for the matcher to learn from,
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  await rebuildPeople(sql, new Set(['me@example.com']));
  const turns = async (id: string) =>
    (await sql.query<{ text: string }>('select text from turns where session_id = $1 order by at', [id])).rows.map(
      (r) => r.text,
    );
  assert.deepEqual(await turns(`whatsapp:${LID}`), ['Them: Picking up the seedlings at noon', 'Me: See you there']);
  assert.deepEqual(await turns(`whatsapp:${GROUP}`), ['rowan vale: [image] the north gate', 'Kit Lane: count me in']);
  assert.equal((await turns('whatsapp:status@broadcast')).length, 0, 'status updates are not a conversation');
  const [rowan] = await findPeople(sql, 'rowan vale');
  assert.ok((await personHistory(sql, rowan.id)).counts.some((c) => c.provider === 'whatsapp'));
  assert.deepEqual(
    (await scopeOf(sql, 'rowan vale'))!.sessions.filter((s) => s.startsWith('whatsapp:')).sort(),
    [`whatsapp:${GROUP}`, `whatsapp:${LID}`],
    'the private-id chat and the group both attach to the person with that phone',
  );
  await sql.close();
});
