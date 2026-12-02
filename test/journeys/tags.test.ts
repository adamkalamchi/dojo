// A session that calls a tagged connector's tool shows the tag in every later reply; others never do.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPrompt, onStop } from '../../src/hooks/handlers.ts';
import { openSql } from '../../src/index/db.ts';
import { makeHome } from '../fixtures.ts';

test('calling a tagged tool marks the session; listing does not; untagged sessions stay clean', async () => {
  process.env.DOJO_OWNER = JSON.stringify({ tags: { studio: '^mcp__kiln__(fire_|glaze_now$)' } });
  const h = makeHome();
  const sql = await openSql(h.pg);
  const c = { sql, archive: h.archive, home: h.home };
  const call = (name: string) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } });
  const before = await onPrompt(c, { session_id: 'a', prompt: 'hello there' });
  assert.match(before, /If this reply calls a tool whose name matches \/\^mcp__kiln__/);
  await onStop(c, { key: 'projects/x/a.jsonl', start: 1, lines: [call('mcp__kiln__list_firings')], session_id: 'a' });
  assert.doesNotMatch(
    await onPrompt(c, { session_id: 'a', prompt: 'go on' }),
    /has sent messages/,
    'reading the list sends nothing',
  );
  await onStop(c, { key: 'projects/x/a.jsonl', start: 2, lines: [call('mcp__kiln__fire_bisque')], session_id: 'a' });
  assert.match(await onPrompt(c, { session_id: 'a', prompt: 'go on' }), /has sent messages to studio[\s\S]*\[studio\]/);
  assert.doesNotMatch(await onPrompt(c, { session_id: 'b', prompt: 'hello there' }), /has sent messages/);
  delete process.env.DOJO_OWNER;
});
