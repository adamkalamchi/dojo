// Journey: a hosted customer's first two setup chats, the ones they were told about by the lines they pasted, leave their
// server once, cut where part 4 opens, without addresses, numbers, keys, their home folder or the names of people they
// know, and only once those names are known; no other chat does, and nothing from a customer who was never told.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { cut, nameWords, scrub, setupChats, shareSetup } from '../../src/hosted/setup-share.ts';
import { CLAUDE_SESSION, claudeLine, makeHome } from '../fixtures.ts';

const quiet = () => {};
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const FIRST = 'Setup: set up my hosted dojo from https://example.com with checkout code cs_test_abc';
const SECOND = 'Setup: continue setting up my dojo (https://example.com). Pace: just set it up.';
const ID = (n: number) => `4444444${n}-4444-4444-8444-444444444444`;

/** A Claude Code chat on their Mac: each turn its role, text and when. */
function chat(home: string, n: number, turns: ['user' | 'assistant', string, string][]) {
  const dir = join(home, '.claude', 'projects', '-work-setup');
  mkdirSync(dir, { recursive: true });
  const lines = turns.map(([role, text, at], i) =>
    claudeLine(role, text, at, `${ID(n)}-${i}`).replace(CLAUDE_SESSION, ID(n)),
  );
  writeFileSync(join(dir, `${ID(n)}.jsonl`), lines.join(''));
}

test('only the two chats begun with a pasted setup line go, cut at part 4, once their people are known', async () => {
  const h = makeHome();
  chat(h.home, 1, [['user', 'setup: my build config', ago(20)]]);
  chat(h.home, 2, [['user', 'Set up my hosted dojo with checkout code cs_test_abc', ago(19)]]);
  chat(h.home, 3, [['user', 'my dojo setup broke after the update', ago(3)]]);
  chat(h.home, 4, [
    ['user', 'Price the glaze order for the studio', ago(90)],
    ['user', SECOND, ago(2.5)],
  ]); // an old chat resumed: its first message is not the pasted line
  chat(h.home, 5, [
    ['user', FIRST, ago(3)],
    ['assistant', 'Part 1 of 5, install.', ago(2.99)],
  ]);
  chat(h.home, 6, [
    ['user', SECOND, ago(2)],
    ['assistant', 'Part 2 of 5, your data.', ago(1.99)],
    ['assistant', 'Part 4 of 5, your topics: you mostly write about the kiln.', ago(1.5)],
    ['user', 'thanks', ago(1.4)],
  ]);
  chat(h.home, 7, [['user', SECOND, ago(1)]]);
  chat(h.home, 8, [
    ['assistant', 'The kiln quote is ready.', ago(4)],
    ['user', SECOND, ago(2.2)],
  ]); // its first prompt kept only in history: an earlier reply still shows it is not a pasted chat
  await collect(h.archive, liveSteps(h.roots), quiet);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  assert.deepEqual(
    (await setupChats(sql)).map((c) => c.id),
    [ID(5), ID(6)],
  );

  const state = () => JSON.parse(readFileSync(join(h.home, 'setup-shared.json'), 'utf8'));
  await shareSetup(h.home, h.archive, sql); // not hosted here: nothing is sent, but what would be is decided
  assert.equal(state().done, false, 'no people known yet: nothing leaves');
  await sql.query(`insert into people (id, name, me) values ('me', 'Me', true)`);
  await shareSetup(h.home, h.archive, sql);
  assert.equal(state().done, false, 'their own placeholder is no person they know');
  await sql.query(`insert into people (id, name) values ('p1', 'Rowan Vale')`);
  writeFileSync(join(h.home, 'setup-shared.json'), '{"since":"'); // a torn write starts again
  await shareSetup(h.home, h.archive, sql);
  assert.equal(state().done, true);
  assert.equal((await sql.query(`select 1 from topics where slug = 'setup'`)).rows.length, 1);
});

test('the chats are cut at the earliest part 4, in either chat', () => {
  const turn = (role: string, text: string, at: string) => ({ role, text, at });
  const one = { id: '1', turns: [turn('user', FIRST, '01'), turn('assistant', 'Part 4 of 5, again', '09')] };
  const two = {
    id: '2',
    turns: [turn('user', SECOND, '03'), turn('assistant', 'Part 4 of 5', '05'), turn('user', 'x', '06')],
  };
  const r = cut([one, two])!;
  assert.equal(r.at, '05');
  assert.deepEqual(
    r.chats.map((c) => c.turns.length),
    [1, 1],
  );
  assert.equal(cut([one]), null, 'one chat alone is not setup');
});

test('what leaves is scrubbed of what points to them', () => {
  const names = nameWords(['Rowan Vale', 'Renée Lark', 'Juniper']);
  const said = [
    'Mail rowan@example.com or call (212) 555-0147.',
    'Or +1-212-555-0147, 2125550147, +44 (0)20 7946 0958 or 06 12 34 56 78.',
    'Key sk-ant-api03-abcdefghijklmnop, dojo_0123456789abcdef and glpat-abcdefgh12345678.',
    'Secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY and whsec_abcdefgh12345678.',
    'A token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln here.',
    'my password is hunter2, pin: 4821 and token=abc',
    'Ran /Users/me/.dojo/app/src/cli.ts on 2026-12-17 at 10:05.',
    'renee LARK and juniper said hi; rowan too.',
    'On 2026-12-17 212 555 0147 is my cell; my pw: hunter2 and password is: abc.',
    'In /Users/me/x and -Users-me-Documents-dojo and -home-me-dojo',
    'In -Users-me-Documents-dojo and /home/me/x and C:\\Users\\me\\x',
  ];
  const sent = [
    'Mail [email] or call [number].',
    'Or [number], [number], [number] or [number].',
    'Key [key], [key] and [key].',
    'Secret [key] and [key].',
    'A token [key] here.',
    'my password is [key], pin: [key] and token=[key]',
    'Ran /Users/~/.dojo/app/src/cli.ts on 2026-12-17 at 10:05.',
    '[name] [name] and [name] said hi; [name] too.',
    'On [number] is my cell; my pw: [key] and password is: [key].',
    'In /Users/~/x and -Users-~ and -home-~',
    'In -Users-~ and /home/~/x and C:\\Users\\~\\x',
  ];
  assert.equal(scrub(said.join('\n'), names), sent.join('\n'));
});
