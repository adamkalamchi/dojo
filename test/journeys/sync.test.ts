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
