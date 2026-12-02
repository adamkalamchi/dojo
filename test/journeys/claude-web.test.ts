// Journey: a Claude app chat is read from claude.ai and joins the chat dojo's turn tool saw, bringing every reply
// (the last one too) in claude.ai's own words; a chat dojo never saw becomes memory on its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withArchive } from '../../src/archive/serial.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { captureClaudeWeb, type Get } from '../../src/sources/claude-web.ts';
import { makeHome } from '../fixtures.ts';

const at = (min: number) => new Date(Date.UTC(2026, 10, 20, 18, min)).toISOString();
const Q = 'What cone is the quartzite glaze fired at?';
const msg = (uuid: string, sender: string, text: string, min: number, tool = false) => ({
  uuid,
  sender,
  created_at: at(min),
  content: [...(tool ? [{ type: 'tool_use' }, { type: 'tool_result' }] : []), { type: 'text', text }],
});
const chats: Record<string, { name: string; updated_at: string; chat_messages: object[] }> = {
  c1: {
    name: 'Kiln planning',
    updated_at: at(3),
    chat_messages: [
      msg('m1', 'human', Q, 1),
      msg('m2', 'assistant', 'Cone 6, per the batch card.', 1, true),
      msg('m3', 'human', 'And how long is the soak at peak temperature?', 2),
      msg(
        'm4',
        'assistant',
        '```\nThis block is not supported on your current device yet.\n```\n\n\nTen minutes at peak.',
        3,
        true,
      ),
    ],
  },
  c2: {
    name: 'Old chat',
    updated_at: at(0),
    chat_messages: [msg('n1', 'human', 'A chat dojo never saw, about pottery wheels.', 0)],
  },
};
const get: Get = async (path) => {
  if (path === '/organizations') return [{ uuid: 'o1' }];
  const id = /chat_conversations\/([^?]+)/.exec(path)?.[1];
  return id ? chats[id] : Object.entries(chats).map(([uuid, c]) => ({ uuid, updated_at: c.updated_at }));
};
const line = (n: number, min: number, role: string, text: string) => ({
  source: 'claude-app',
  kind: 'line',
  key: `abcd1234:${n}`,
  at: at(min),
  body: JSON.stringify({ timestamp: at(min), session: 'claude-app:abcd1234', title: 'Kiln planning', role, text }),
});

test('a Claude app chat from claude.ai joins the chat dojo saw, with its last reply', async () => {
  const h = makeHome();
  await withArchive(h.archive, async (a, w) => {
    // what the turn tool saved: both questions, the first reply retyped, never the last
    for (const r of [
      line(1, 1, 'user', Q),
      line(2, 2, 'assistant', 'Cone 6 per the batch card'),
      line(3, 2, 'user', 'And how long is the soak at peak temperature?'),
    ])
      await w.put(r);
  });
  assert.equal(await withArchive(h.archive, (a, w) => captureClaudeWeb(a, w, get)), 7, 'two titles, five messages');
  assert.equal(
    await withArchive(h.archive, (a, w) => captureClaudeWeb(a, w, get)),
    0,
    'unchanged chats are not read again',
  );
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const turns = (
    await sql.query<{ role: string; text: string }>(
      `select role, text from turns where session_id = 'claude-app:abcd1234' order by at, id`,
    )
  ).rows;
  assert.deepEqual(
    turns.map((t) => t.text),
    [Q, 'Cone 6, per the batch card.', 'And how long is the soak at peak temperature?', 'Ten minutes at peak.'],
    "claude.ai's words, the last reply included, once each",
  );
  assert.equal(
    (await sql.query(`select 1 from sessions where id = 'claude-web:c1'`)).rows.length,
    0,
    'one chat, under the id its topic and goal hang on',
  );
  assert.equal(
    (await sql.query<{ title: string }>(`select title from sessions where id = 'claude-web:c2'`)).rows[0]?.title,
    'Old chat',
    'a chat dojo never saw is memory too',
  );
  await sql.close();
});
