// Journey: a fact remembered on one machine is retrieved on another (laptop <-> cloud/phone),
// through the offsite archive alone.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pullSegments, pushSegments } from '../../src/archive/offsite.ts';
import { openArchive } from '../../src/archive/store.ts';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { search } from '../../src/index/query.ts';
import { newFact, recordEvents } from '../../src/topics/events.ts';
import { resumeTopic } from '../../src/topics/query.ts';
import { makeHome, memoryOffsite } from '../fixtures.ts';

const quiet = () => {};

async function sync(archive: string, o: ReturnType<typeof memoryOffsite>['o']) {
  const a = openArchive(archive);
  await pushSegments(a, o, quiet);
  await pullSegments(a, o, quiet);
  a.close();
}

test('laptop chats and phone facts meet through the archive', async () => {
  const { o } = memoryOffsite();
  const laptop = makeHome();
  await collect(laptop.archive, liveSteps(laptop.roots), quiet);
  await recordEvents(laptop.archive, [{ type: 'topic.define', slug: 'garden', name: 'Garden' }]);
  await sync(laptop.archive, o);

  const cloud = join(laptop.home, 'cloud');
  await sync(join(cloud, 'archive'), o);
  const cloudSql = await openSql(join(cloud, 'pg'));
  await deriveInto(cloudSql, join(cloud, 'archive'), false, quiet);
  const hits = await search(cloudSql, { query: 'falcon launch code' });
  assert.match(hits[0].snippet, /amber/);
  await recordEvents(join(cloud, 'archive'), [newFact('garden', 'Compost the beds in October.', 'phone-session')]);
  await sync(join(cloud, 'archive'), o);
  await cloudSql.close();

  await sync(laptop.archive, o);
  const sql = await openSql(laptop.pg);
  await deriveInto(sql, laptop.archive, false, quiet);
  assert.equal((await resumeTopic(sql, 'garden')).facts[0]?.text, 'Compost the beds in October.');
  await sql.close();
});

test('a look in one day pulls that day alone, and the whole look pulls what came late', async () => {
  const { o } = memoryOffsite();
  const laptop = makeHome();
  await recordEvents(laptop.archive, [{ type: 'topic.define', slug: 'garden', name: 'Garden' }]);
  await sync(laptop.archive, o);
  const today = (await o.list('segments/'))[0].split('/').slice(1, 4).join('/');
  const cloud = openArchive(join(laptop.home, 'cloud', 'archive'));
  assert.equal(await pullSegments(cloud, o, quiet, '2001/01/01'), 0);
  assert.equal(await pullSegments(cloud, o, quiet, today), 1);
  cloud.close();
  const late = openArchive(join(laptop.home, 'late', 'archive'));
  assert.equal(await pullSegments(late, o, quiet), 1);
  late.close();
});
