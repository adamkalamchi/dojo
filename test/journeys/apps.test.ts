// Journey: a person's app, loaded from their own folder, is mounted where core mounts its own parts: its tool on the
// MCP server, its routes behind the server token (or public), its rows from the records it reads, and its source never
// read by a model as an unknown one.
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { apps, loadApps } from '../../src/apps.ts';
import { appendRecords } from '../../src/archive/serial.ts';
import { appRows } from '../../src/index/app-data.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { learnable } from '../../src/index/normalize/index.ts';
import { listen } from '../../src/mcp/http.ts';
import { makeHome, tempDir } from '../fixtures.ts';

const APP = `import { z } from 'zod';
import { text, tools } from './core/src/mcp/format.ts';
export default [{
  name: 'garden',
  reads: { 'garden-log': 1 },
  read: (r, d) => ({ ...d, events: [{ type: 'app.data', app: 'garden', dataset: 'beds', key: r.key, data: JSON.parse(r.body), cites: [], reason: 'log', at: r.captured_at }] }),
  tools: (s) => tools(s)('garden', 'The beds.', { bed: z.string() }, async (a) => text('bed ' + a.bed)),
  routes: {
    'GET /garden/photo/*': { public: true, run: async (req, res) => void res.writeHead(200).end('photo') },
    'POST /garden/water': { run: async (req, res, c) => void res.writeHead(200).end(c.home) },
  },
}];
`;

test("an app from its own folder adds its tool, routes and rows, and core reads its source as the app's", async () => {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.ts'), APP);
  symlinkSync(resolve('.'), join(dir, 'core')); // what the installer links beside an app
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  process.env.DOJO_APPS = dir;
  await loadApps();
  assert.deepEqual(
    apps.map((a) => a.name),
    ['garden'],
  );
  assert.equal(learnable('garden-log'), false, 'never read by a model as an unknown source');

  const h = makeHome();
  await appendRecords(h.archive, [
    { source: 'garden-log', kind: 'bed', key: 'north', at: '2026-11-01', body: '{"crop":"kale"}' },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  assert.deepEqual(
    (await appRows(sql, 'garden')).map((r) => r.data),
    [{ crop: 'kale' }],
  );

  const p = { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg };
  const server = await listen(sql, p, { port: 0, host: '127.0.0.1', token: () => 'secret-token' });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.equal(await (await fetch(`${base}/garden/photo/1`)).text(), 'photo', 'a public route needs no token');
  assert.equal((await fetch(`${base}/garden/water`, { method: 'POST' })).status, 401);
  const auth = { authorization: 'Bearer secret-token' };
  assert.equal(await (await fetch(`${base}/garden/water`, { method: 'POST', headers: auth })).text(), h.home);
  // A file uploaded into a chat is kept straight into the archive, once however often it is sent.
  const upload = {
    name: 'firing-log.pdf',
    mime: 'application/pdf',
    topic: 'studio',
    bytes: Buffer.from('%PDF-1').toString('base64'),
  };
  const keep = async () =>
    (await (await fetch(`${base}/keep`, { method: 'POST', headers: auth, body: JSON.stringify(upload) })).json())
      .result;
  assert.match(await keep(), /^Kept: firing-log.pdf/);
  assert.match(await keep(), /^Already kept: firing-log.pdf/);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: auth } }));
  const r = (await client.callTool({ name: 'garden', arguments: { bed: 'north' } })) as { content: { text: string }[] };
  assert.equal(r.content[0].text, 'bed north');
  await client.close();
  server.close();
  await sql.close();
});
