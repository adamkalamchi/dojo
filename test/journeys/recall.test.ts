// Journey: a fact said in any provider is found from any client over MCP, and a full
// rebuild of the derived layer from the archive gives the same answers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { buildServer } from '../../src/mcp/server.ts';
import { CLAUDE_SESSION, makeHome } from '../fixtures.ts';

const quiet = () => {};

async function connect() {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), quiet);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, quiet);
  const server = buildServer(sql, { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'journey', version: '0' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return r.content[0].text;
  };
  return { h, sql, call };
}

test('facts from Claude Code, Codex and Cursor are all searchable', async () => {
  const { sql, call } = await connect();
  assert.match(await call('search', { query: 'falcon launch code' }), /amber-seven/);
  assert.match(await call('search', { query: 'heron budget' }), /forty thousand/);
  assert.match(await call('search', { query: 'osprey ships' }), /March/);
  assert.match(await call('search', { query: 'heron', provider: 'codex' }), /codex/);
  assert.equal(await call('search', { query: 'heron', provider: 'cursor' }), 'No matches.');
  await sql.close();
});

test('a session reads back in order with its title', async () => {
  const { sql, call } = await connect();
  const s = await call('get_session', { session_id: CLAUDE_SESSION });
  assert.match(s, /^Falcon launch planning/);
  assert.ok(s.indexOf('Remember that the falcon') < s.indexOf('Noted: falcon'));
  assert.match(await call('recent_sessions', {}), /Osprey rollout/);
  assert.match(
    await call('archive_status'),
    /codex: 4 records[\s\S]*Private names for the repo check: [^\n]*; last published: never/,
    'counts only, never a name',
  );
  await sql.close();
});

test('a full rebuild from the archive reproduces the index', async () => {
  const { h, sql } = await connect();
  const count = async () => (await sql.query<{ n: number }>('select count(*)::int n from turns')).rows[0].n;
  const before = await count();
  await deriveInto(sql, h.archive, true, quiet);
  assert.equal(await count(), before);
  assert.ok(before >= 7);
  await sql.close();
});
