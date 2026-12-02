// Journey: local app databases (iMessage-style) are captured row by row: new rows, edited
// rows as new versions, and an unreadable store never blocks the other sources.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openArchive, type Archive, type Writer } from '../../src/archive/store.ts';
import { collect } from '../../src/collector/run.ts';
import { captureSqlite, type SqliteSource } from '../../src/sources/sqlite.ts';
import { makeHome } from '../fixtures.ts';

const quiet = () => {};

test('rows are captured incrementally and edits are kept as versions', async () => {
  const h = makeHome();
  const path = join(h.home, 'Messages', 'chat.db');
  mkdirSync(join(h.home, 'Messages'));
  const db = new DatabaseSync(path);
  db.exec('create table message (text text, attributedBody blob); create table handle (id text)');
  db.prepare('insert into message values (?, ?)').run('first', new Uint8Array([1, 2, 3]));
  db.prepare('insert into handle values (?)').run('+15550000000');
  const src: SqliteSource = {
    source: 'imessage',
    path,
    tables: [
      { table: 'message', mode: 'append' },
      { table: 'handle', mode: 'full' },
    ],
  };
  const bad = {
    name: 'locked',
    run: async () => {
      throw new Error('authorization denied');
    },
  };
  const step = { name: 'imessage', run: (a: Archive, w: Writer) => captureSqlite(a, w, src) };
  assert.equal((await collect(h.archive, [bad, step], quiet)).imessage, 2);
  db.prepare('insert into message values (?, ?)').run('second', null);
  db.prepare("update handle set id = 'x@example.com'").run();
  db.close();
  assert.equal((await collect(h.archive, [step], quiet)).imessage, 2); // one new message + one edited handle
  assert.equal((await collect(h.archive, [step], quiet)).imessage, 0); // unchanged store is skipped
  const a = openArchive(h.archive);
  const handles = (
    a.db.prepare("select count(*) n from records where source = 'imessage' and key = 'handle:1'").get() as { n: number }
  ).n;
  a.close();
  assert.equal(handles, 2);
});

test('64-bit values (iMessage nanosecond dates) are captured exactly, not skipped', async () => {
  const h = makeHome();
  const path = join(h.home, 'chat.db');
  const db = new DatabaseSync(path);
  db.exec('create table message (text text, date integer)');
  db.prepare('insert into message values (?, ?)').run('late', 796575843426601856n);
  db.close();
  const step = {
    name: 'imessage',
    run: (a: Archive, w: Writer) =>
      captureSqlite(a, w, { source: 'imessage', path, tables: [{ table: 'message', mode: 'append' }] }),
  };
  assert.equal((await collect(h.archive, [step], quiet)).imessage, 1);
  const a = openArchive(h.archive);
  const n = (
    a.db.prepare("select count(*) n from records where source = 'imessage' and key = 'message:1'").get() as {
      n: number;
    }
  ).n;
  a.close();
  assert.equal(n, 1);
});

test('a row carries extra columns from other tables, and new columns read every row again', async () => {
  const h = makeHome();
  const path = join(h.home, 'chat.db');
  const db = new DatabaseSync(path);
  db.exec(
    "create table message (text text, handle_id integer); create table handle (id text); insert into handle values ('+15550000000'); insert into message values ('hi', 1)",
  );
  db.close();
  const run = (extra?: string) => ({
    name: 'imessage',
    run: (a: Archive, w: Writer) =>
      captureSqlite(a, w, { source: 'imessage', path, tables: [{ table: 'message', mode: 'append', extra }] }),
  });
  assert.equal((await collect(h.archive, [run()], quiet)).imessage, 1);
  const sender = '(select h.id from handle h where h.rowid = t.handle_id) sender';
  assert.equal(
    (await collect(h.archive, [run(sender)], quiet)).imessage,
    1,
    'the same unchanged store again, the row now with its sender',
  );
});
