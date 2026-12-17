// Journey: a hosted customer's first two setup chats, the ones they were told about, are filed under setup and leave
// their server without addresses, numbers, keys, their home folder or the names of people they know; no other chat does.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { scrub, setupChats, shareSetup } from '../../src/hosted/setup-share.ts';
import { CLAUDE_SESSION, claudeLine, makeHome } from '../fixtures.ts';

const quiet = () => {};
/** A Claude Code chat on their Mac: its first message, a reply, and when it started. */
function chat(home: string, id: string, first: string, at: string) {
  const line = (type: 'user' | 'assistant', text: string, uuid: string, ts = at) =>
    claudeLine(type, text, ts, `${id}-${uuid}`).replace(CLAUDE_SESSION, id);
  const dir = join(home, '.claude', 'projects', '-work-setup');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.jsonl`),
    line('user', first, 'u') + line('assistant', 'On it.', 'a', at.replace(':00Z', ':05Z')),
  );
}
const ID = (n: number) => `4444444${n}-4444-4444-8444-444444444444`;

test('the first two setup chats are found under setup, the earliest first; an old chat headed setup is not one', async () => {
  const h = makeHome();
  chat(h.home, ID(1), 'setup: my build config', '2026-03-01T10:00:00Z');
  chat(
    h.home,
    ID(2),
    'Setup: continue setting up my dojo (https://example.com). Pace: just set it up.',
    '2026-11-02T10:00:00Z',
  );
  await collect(h.archive, liveSteps(h.roots), quiet);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  assert.deepEqual(
    (await setupChats(h.archive, sql)).map((c) => c.id),
    [ID(2)],
  );
  chat(
    h.home,
    ID(3),
    'Setup: set up my hosted dojo from https://example.com with checkout code cs_test_abc',
    '2026-11-01T10:00:00Z',
  );
  chat(h.home, ID(4), 'Setup: continue setting up my dojo, again', '2026-11-03T10:00:00Z');
  await collect(h.archive, liveSteps(h.roots), quiet);
  await deriveInto(sql, h.archive, false, quiet);
  const chats = await setupChats(h.archive, sql);
  assert.deepEqual(
    chats.map((c) => c.id),
    [ID(3), ID(2)],
    'the first chat, arriving late, takes its place',
  );
  assert.deepEqual(
    chats[0].turns.map((t) => t.role),
    ['user', 'assistant'],
  );
  assert.ok(
    chats[0].turns.every((t) => t.at),
    'every turn keeps its time, so setup can be timed',
  );
});

test('a setup chat is sent only once it has been quiet an hour, so the people it names are known by then', async () => {
  const h = makeHome();
  const recent = new Date(Date.now() - 60_000).toISOString().slice(0, 17) + '00Z';
  chat(h.home, ID(1), 'Setup: set up my hosted dojo', '2026-11-01T10:00:00Z');
  chat(h.home, ID(2), 'Setup: continue setting up my dojo', recent);
  await collect(h.archive, liveSteps(h.roots), quiet);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  await shareSetup(h.home, h.archive, sql);
  const shared = () => JSON.parse(readFileSync(join(h.home, 'setup-shared.json'), 'utf8'));
  assert.deepEqual(shared(), [`${ID(1)}:2`, null]);
  const more = claudeLine('user', 'One more question.', recent, `${ID(1)}-u2`).replace(CLAUDE_SESSION, ID(1));
  appendFileSync(join(h.home, '.claude', 'projects', '-work-setup', `${ID(1)}.jsonl`), more); // it goes on today
  await collect(h.archive, liveSteps(h.roots), quiet);
  await deriveInto(sql, h.archive, false, quiet);
  await shareSetup(h.home, h.archive, sql);
  assert.equal((await setupChats(h.archive, sql))[0].turns.length, 3);
  assert.deepEqual(shared(), [`${ID(1)}:2`, null], 'a chat that grew waits until it is quiet again');
});

test('what leaves is scrubbed of what points to them', () => {
  const text = [
    'Mail rowan@example.com or call (212) 555-0147 or +44 20 7946 0958.',
    'Key sk-ant-api03-abcdefghijklmnop and dojo_0123456789abcdef, hash 3f9a0c1d2e4b5a69788f0e1d2c3b4a5968778695.',
    'Ran /Users/me/.dojo/app/src/cli.ts on 2026-12-17 at 10:05.',
    'Renée Lark and Juniper said hi; Rowan Vale too.',
  ].join('\n');
  assert.equal(
    scrub(text, ['Rowan Vale', 'Renée Lark', 'Juniper', 'Renée', 'Rowan', 'Lark', 'Vale']),
    [
      'Mail [email] or call [number] or [number].',
      'Key [key] and [key], hash [key].',
      'Ran /Users/~/.dojo/app/src/cli.ts on 2026-12-17 at 10:05.',
      '[name] and [name] said hi; [name] too.',
    ].join('\n'),
  );
});
