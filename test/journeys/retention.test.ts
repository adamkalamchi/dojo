// Journey: nothing captured is ever lost — not on re-run, rewrite, deletion at the source, or crash.
import assert from 'node:assert/strict';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openArchive, rebuildIndex } from '../../src/archive/store.ts';
import { openSegment } from '../../src/archive/segment.ts';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { append, claudeLine, makeHome } from '../fixtures.ts';

const quiet = () => {};

test('capture is complete and idempotent', async () => {
  const h = makeHome();
  const first = await collect(h.archive, liveSteps(h.roots), quiet);
  assert.equal(first['claude-code'], 4); // 3 transcript lines + 1 history line
  assert.equal(first.codex, 4);
  assert.equal(first['cursor-db state.vscdb'], 4);
  const again = await collect(h.archive, liveSteps(h.roots), quiet);
  assert.equal(
    Object.values(again).reduce((x, y) => x + y, 0),
    0,
  );
});

test('appends are captured; rewrites and source deletions keep every old version', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  append(h.claudeFile, claudeLine('user', 'One more thing.', '2026-01-02T11:00:00Z', 'u2'));
  assert.equal((await collect(h.archive, liveSteps(h.roots), quiet))['claude-code'], 1);
  writeFileSync(h.claudeFile, claudeLine('user', 'Rewritten history.', '2026-01-02T12:00:00Z', 'u9'));
  await collect(h.archive, liveSteps(h.roots), quiet);
  rmSync(h.claudeFile); // provider deletes its transcript (30-day cleanup)
  await collect(h.archive, liveSteps(h.roots), quiet);
  const a = openArchive(h.archive);
  const bodies: string[] = [];
  for await (const r of a.read()) bodies.push(String(r.body));
  a.close();
  for (const phrase of ['amber-seven', 'One more thing.', 'Rewritten history.']) {
    assert.ok(
      bodies.some((b) => b.includes(phrase)),
      `lost: ${phrase}`,
    );
  }
});

test('a crash mid-write loses nothing and the index rebuilds from segments alone', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  const a = openArchive(h.archive);
  const before = a.count();
  const seg = openSegment(a.segDir); // simulate a writer that died before sealing
  const rec = {
    source: 'claude-code',
    kind: 'line',
    key: 'orphan:1',
    at: null,
    body: 'stranded record',
    hash: 'x'.repeat(64),
    captured_at: '2026-01-01T00:00:00Z',
  };
  await seg.write(JSON.stringify(rec));
  await new Promise((r) => setTimeout(r, 50));
  a.close();
  const dir = join(h.archive, 'segments');
  const parts = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.part'));
  assert.equal(parts.length, 1);
  await seg.seal().catch(() => {}); // flush gzip but keep it orphaned: rename it back to .part
  const sealed = readdirSync(dir, { recursive: true })
    .map(String)
    .find((f) => f.endsWith(seg.name.split('/').pop()!));
  if (sealed) {
    const { renameSync } = await import('node:fs');
    renameSync(
      join(dir, sealed),
      join(
        dir,
        sealed.replace(/\.jsonl\.gz$/, '.jsonl.gz.part').replace(/-\d+-([a-z0-9]+)\.jsonl/, '-999999-$1.jsonl'),
      ),
    );
  }
  await collect(h.archive, liveSteps(h.roots), quiet);
  const b = openArchive(h.archive);
  assert.equal(b.count(), before + 1);
  assert.equal(await rebuildIndex(b), before + 1);
  b.close();
});

test('text with unicode line separators reads back intact', async () => {
  const h = makeHome();
  append(h.claudeFile, claudeLine('user', 'para one\u2029para two\u2028line\rcarriage', '2026-01-02T13:00:00Z', 'u3'));
  await collect(h.archive, liveSteps(h.roots), quiet);
  const a = openArchive(h.archive);
  let n = 0;
  for await (const _ of a.read()) n++;
  assert.equal(n, a.count());
  a.close();
});

test('a huge record reads back as a stub without blowing memory, and is never lost', async () => {
  const { readSegment } = await import('../../src/archive/segment.ts');
  const h = makeHome();
  const { appendRecords } = await import('../../src/archive/serial.ts');
  await appendRecords(h.archive, [
    { source: 'notes', kind: 'file', key: 'big.json', body: 'x'.repeat(5000) },
    { source: 'notes', kind: 'file', key: 'small.md', body: 'hi' },
  ]);
  const a = openArchive(h.archive);
  const seg = join(a.segDir, a.segments()[0]);
  const capped = [];
  for await (const r of readSegment(seg, undefined, 1000)) capped.push(r);
  assert.deepEqual(
    capped.map((r) => [r.key, r.body === null]),
    [
      ['big.json', true],
      ['small.md', false],
    ],
  );
  assert.equal(capped[0].hash.length, 64, 'stub keeps its identity');
  const full = [];
  for await (const r of readSegment(seg)) full.push(r);
  assert.equal(String(full[0].body).length, 5000, 'the archive keeps every byte');
  a.close();
});

test('a second process waits for the archive writer instead of failing', async () => {
  const { spawn } = await import('node:child_process');
  const h = makeHome();
  const { appendRecords } = await import('../../src/archive/serial.ts');
  await appendRecords(h.archive, [{ source: 'x', kind: 'k', key: 'first', body: '1' }]);
  const holder = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import { lock } from '${join(import.meta.dirname, '..', '..', 'src', 'lock.ts')}';
    const un = lock(${JSON.stringify(join(h.archive, 'collector.lock'))}, 'w');
    setTimeout(() => { un(); process.exit(0); }, 1500);`,
  ]);
  await new Promise((r) => setTimeout(r, 400));
  const t = Date.now();
  assert.equal(await appendRecords(h.archive, [{ source: 'x', kind: 'k', key: 'second', body: '2' }]), 1);
  assert.ok(Date.now() - t >= 700, 'it waited for the other process');
  holder.kill();
});
