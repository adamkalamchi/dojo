// Journey: any client reaches memory over authenticated HTTP MCP; strangers are refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { listen } from '../../src/mcp/http.ts';
import { makeHome } from '../fixtures.ts';

test('HTTP MCP answers with the token and refuses without it', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), () => {});
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const p = { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg };
  const server = await listen(sql, p, { port: 0, host: '127.0.0.1', token: () => 'secret-token' });
  const { port } = server.address() as { port: number };
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const denied = await fetch(url, { method: 'POST', body: '{}' });
  assert.equal(denied.status, 401);
  const hook = await fetch(`http://127.0.0.1:${port}/hook.mjs`);
  assert.equal(hook.status, 200, 'a cloud setup script fetches the hook with no key');
  assert.match(await hook.text(), /Claude Code hook client for dojo/);
  const client = new Client({ name: 'phone', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer secret-token' } } }),
  );
  const r = (await client.callTool({ name: 'search', arguments: { query: 'falcon' } })) as {
    content: { text: string }[];
  };
  assert.match(r.content[0].text, /amber-seven/);
  assert.match(
    client.getInstructions() ?? '',
    /You are Miyagi[\s\S]*CLAUDE\.md[\s\S]*call turn/,
    'any client learns who to be, where the architecture lives, and how a plain chat works',
  );
  // A plain Claude app chat (no hooks): each message gets the hook's context back, and the whole exchange becomes memory.
  const call = async (name: string, args: Record<string, unknown>) =>
    ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text;
  const ctx = await call('turn', {
    conversation: 'Kiln planning',
    message: 'What cone is the quartzite glaze?',
    previous_reply: '',
  });
  const id = /This chat's id is ([0-9a-f]{8}):/.exec(ctx)?.[1] ?? '';
  assert.ok(id, 'dojo gives each new chat its own id');
  const session = `claude-app:${id}`;
  assert.match(
    ctx,
    new RegExp(`You are Miyagi[\\s\\S]*Topic: none yet\\. session_id=${session}`),
    'the same per-turn context a Claude Code hook gives',
  );
  assert.match(ctx, /Topics: [\s\S]*Topic: none yet/, 'a new chat first gets what a session start gives');
  const next = await call('turn', {
    conversation: id,
    message: 'topic: work',
    previous_reply: 'Great question! Cone 6, per the batch card.',
  }); // the reply rides the next turn: no tool after an answer
  assert.doesNotMatch(next, /This chat's id/, 'the same chat, by its id');
  assert.doesNotMatch(next, /Topics: /, 'the session start comes once per chat');
  assert.match(next, /Your last reply broke a style rule/, 'the reply was checked, as at a Claude Code turn end');
  assert.doesNotMatch(next, /Conversation mode/, 'no mode until the user sets one');
  await call('turn', {
    conversation: id,
    message: 'Just listen until I ask.',
    previous_reply: '',
    mode: 'listen silently until I ask you to respond',
  });
  assert.match(
    await call('turn', { conversation: id, message: 'The kiln runs hot on the left.', previous_reply: '' }),
    /Conversation mode the user set[^\n]*listen silently[^\n]*reply with nothing at all/,
    'the mode the user set rides every later turn',
  );
  assert.equal(
    await call('save_reply', { conversation: id, reply: 'Noted, filed under work.' }),
    'Saved.',
    'the last reply of a chat can still be saved',
  );
  let found = '';
  for (let i = 0; i < 150 && !/batch card/.test(found); i++) {
    // the save runs after the reply: a slow runner needs longer
    await new Promise((r) => setTimeout(r, 200));
    found = await call('get_session', { session_id: session });
  }
  assert.match(found, /quartzite[\s\S]*batch card/, 'both sides, in order, as one thread');
  await client.close();
  server.close();
  await sql.close();
});

test('a request the server cannot answer yet (no public address) fails alone; the service keeps serving', async () => {
  const h = makeHome();
  const sql = await openSql(h.pg);
  const p = { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg };
  const env = { ...process.env };
  for (const k of ['DOJO_URL', 'DOJO_PUBLIC_URL', 'DOJO_DOMAIN', 'OP_SERVICE_ACCOUNT_TOKEN']) delete process.env[k];
  process.env.HOME = h.home; // no Claude Code settings to find an address in either
  const server = await listen(sql, p, { port: 0, host: '127.0.0.1', token: () => 'secret-token' });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal((await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })).status, 500);
    assert.equal((await fetch(`${base}/health`)).status, 200, 'still serving');
  } finally {
    Object.assign(process.env, env);
    server.close();
    await sql.close();
  }
});
