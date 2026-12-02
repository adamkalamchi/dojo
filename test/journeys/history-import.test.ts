// Journey: a customer's history with other assistants comes in from each one's data export, read by the files in it,
// and from what an assistant wrote about them; importing the same export again adds nothing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { withArchive } from '../../src/archive/serial.ts';
import { openArchive } from '../../src/archive/store.ts';
import { normalize } from '../../src/index/normalize/index.ts';
import { importHistory } from '../../src/sources/exports.ts';
import { tempDir } from '../fixtures.ts';

const node = (id: string, parent: string | undefined, role: string, text: string) => ({
  id,
  parent,
  message: role ? { id, author: { role }, create_time: 1767268800, content: { parts: [text] } } : null,
});
const CHATGPT = [
  {
    id: 'g1',
    title: 'Greenhouse vents',
    create_time: 1767268800,
    current_node: 'a2',
    mapping: {
      root: node('root', undefined, '', ''),
      u1: node('u1', 'root', 'user', 'When should the greenhouse vents open?'),
      a1: node('a1', 'u1', 'assistant', 'An abandoned answer on another branch.'),
      a2: node('a2', 'u1', 'assistant', 'Above 24 C.'),
    },
  },
];
const CLAUDE = [
  {
    uuid: 'k1',
    name: 'Tide tables',
    created_at: '2026-01-02T09:00:00Z',
    chat_messages: [
      { uuid: 'm1', sender: 'human', created_at: '2026-01-02T09:00:00Z', text: 'High tide at the pier?' },
      {
        uuid: 'm2',
        sender: 'assistant',
        created_at: '2026-01-02T09:00:05Z',
        content: [{ type: 'text', text: 'At 6:40.' }],
      },
    ],
  },
];
const GROK = {
  conversations: [
    {
      conversation: { id: 'x1', title: 'Kite knots', create_time: '2026-01-03T10:00:00Z' },
      responses: [{ response: { _id: 'r1', message: 'Which knot for a kite line?', sender: 'human' } }],
    },
  ],
};

/** Every turn the archive's records read as: provider, role and text. */
async function turns(root: string) {
  const a = openArchive(root);
  const out: string[] = [];
  for await (const r of a.read()) for (const t of normalize(r).turns) out.push(`${t.provider} ${t.role}: ${t.text}`);
  a.close();
  return out.sort();
}

test('exports and context files land as each assistant’s turns, and a second import adds nothing', async () => {
  const dir = tempDir(),
    root = join(dir, 'archive');
  const put = (path: string, data: unknown) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), typeof data === 'string' ? data : JSON.stringify(data));
  };
  put('chatgpt/conversations.json', CHATGPT);
  put('claude/conversations.json', CLAUDE);
  put('grok/ttl/30d/export_data/u/prod-grok-backend.json', GROK);
  put('gemini.txt', 'You garden, sail and fly kites.\n');
  execFileSync('zip', ['-qr', join(dir, 'chatgpt.zip'), '.'], { cwd: join(dir, 'chatgpt') });
  const run = () =>
    withArchive(root, async (a, w) =>
      [
        await importHistory(a, w, join(dir, 'chatgpt.zip')),
        await importHistory(a, w, join(dir, 'claude')),
        await importHistory(a, w, join(dir, 'grok')),
        await importHistory(a, w, join(dir, 'gemini.txt'), 'gemini'),
      ].reduce((x, y) => x + y),
    );
  assert.ok((await run()) > 0);
  assert.deepEqual(await turns(root), [
    'chatgpt assistant: Above 24 C.',
    'chatgpt user: When should the greenhouse vents open?',
    'claude assistant: At 6:40.',
    'claude user: High tide at the pier?',
    'gemini assistant: You garden, sail and fly kites.',
    'grok user: Which knot for a kite line?',
  ]);
  assert.equal(await run(), 0, 're-importing the same exports adds nothing');
  mkdirSync(join(dir, 'empty'));
  await assert.rejects(
    withArchive(root, (a, w) => importHistory(a, w, join(dir, 'empty'))),
    /no conversations\.json/,
    'a folder that is no export says so',
  );
});
