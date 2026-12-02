// Journey: every sealed segment reaches offsite storage exactly once and is never overwritten.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dropUploaded, offsiteLag, onlyOffsite, pushSegments } from '../../src/archive/offsite.ts';
import { openArchive } from '../../src/archive/store.ts';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { append, claudeLine, makeHome, memoryOffsite } from '../fixtures.ts';

test('segments upload once; new segments follow; a conflicting remote copy is an error', async () => {
  const h = makeHome();
  const quiet = () => {};
  await collect(h.archive, liveSteps(h.roots), quiet);
  const { o, objects } = memoryOffsite();
  const a = openArchive(h.archive);
  assert.equal(offsiteLag(a), 1);
  assert.equal((await pushSegments(a, o, quiet)).uploaded, 1);
  assert.equal((await pushSegments(a, o, quiet)).uploaded, 0);
  a.close();
  append(h.claudeFile, claudeLine('user', 'later', '2026-01-05T00:00:00Z', 'u5'));
  await collect(h.archive, liveSteps(h.roots), quiet);
  const b = openArchive(h.archive);
  assert.equal(offsiteLag(b), 1);
  const newest = b.segments().at(-1)!;
  objects.set(`segments/${newest}`, 'someone-else');
  const logs: string[] = [];
  const r = await pushSegments(b, o, (m) => logs.push(m));
  assert.equal(r.pending, 1, 'a mismatched segment stays unconfirmed and is retried, not marked done');
  assert.ok(
    logs.some((m) => /OFFSITE MISMATCH/.test(m)),
    'and it is reported',
  );
  assert.equal(objects.get(`segments/${newest}`), 'someone-else', 'never overwritten');
  b.close();
});

test('a capture-only Mac deletes its copy once the cloud copy is checked, and only then', async () => {
  const h = makeHome();
  const quiet = () => {};
  await collect(h.archive, liveSteps(h.roots), quiet);
  const { o, objects } = memoryOffsite();
  const a = openArchive(h.archive);
  const [seg] = a.segments();
  objects.set(`segments/${seg}`, 'someone-else'); // a remote copy that does not match
  await pushSegments(a, o, quiet, true);
  assert.deepEqual(a.segments(), [seg], 'kept while the cloud copy is not the same');
  objects.delete(`segments/${seg}`);
  assert.equal((await pushSegments(a, o, quiet, true)).uploaded, 1);
  assert.deepEqual(a.segments(), [], 'gone once uploaded and checked: the cloud copy is the only one');
  assert.ok(
    a.has((a.db.prepare('select hash from records limit 1').get() as { hash: string }).hash),
    'the record list stays, so nothing is captured twice',
  );
  assert.equal(onlyOffsite(a), a.count(), 'verify and reindex know these records live only in S3');
  assert.equal((await pushSegments(a, o, quiet, true)).uploaded, 0);
  a.close();
});

test('segments uploaded before a Mac dropped its copies go too, but only while the cloud copy checks out', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), () => {});
  const { o, objects } = memoryOffsite();
  const a = openArchive(h.archive);
  await pushSegments(a, o, () => {}); // uploaded the old way: the copy stayed
  const [seg] = a.segments();
  const good = objects.get(`segments/${seg}`)!;
  objects.set(`segments/${seg}`, 'damaged');
  assert.equal(await dropUploaded(a, o), 0, 'kept while the cloud copy does not match');
  objects.set(`segments/${seg}`, good);
  assert.equal(await dropUploaded(a, o), 1);
  assert.deepEqual(a.segments(), []);
  a.close();
});
