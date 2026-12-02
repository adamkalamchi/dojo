// Journey: the real hook script, as Claude Code runs it, routes topics, re-sends the persona,
// captures each turn into the archive, and names a filler reply at the next prompt (never a second copy of it).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openArchive } from '../../src/archive/store.ts';
import { openSql } from '../../src/index/db.ts';
import { listen } from '../../src/mcp/http.ts';
import { recordEvents } from '../../src/topics/events.ts';
import { claudeLine, makeHome } from '../fixtures.ts';

const HOOK = join(import.meta.dirname, '..', '..', 'hooks', 'dojo-hook.mjs');

async function server() {
  const h = makeHome();
  await recordEvents(h.archive, [
    { type: 'topic.define', slug: 'garden', name: 'Garden' },
    { type: 'topic.define', slug: 'work', name: 'Work' },
  ]);
  const sql = await openSql(h.pg);
  const { deriveInto } = await import('../../src/index/derive.ts');
  await deriveInto(sql, h.archive, false, () => {});
  const p = { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg };
  const http = await listen(sql, p, { port: 0, host: '127.0.0.1', token: () => 'tok' });
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const run = (event: string, input: object) =>
    new Promise<string>((resolve) => {
      const env = { ...process.env, DOJO_URL: url, DOJO_TOKEN: 'tok', DOJO_HOME: join(h.home, 'client') };
      const child = spawn(process.execPath, [HOOK, event], { env });
      let out = '';
      child.stdout.on('data', (d) => {
        out += d;
      });
      child.on('close', () => resolve(out));
      child.stdin.end(JSON.stringify(input));
    });
  return { h, sql, http, run };
}

test('hooks route, inject persona, capture turns, and name a style slip at the next prompt', async () => {
  const { h, sql, http, run } = await server();
  const start = JSON.parse(await run('session-start', { session_id: 's1' }));
  assert.match(start.hookSpecificOutput.additionalContext, /You are Miyagi[\s\S]*Topics: garden, work/);
  const p = JSON.parse(await run('prompt', { session_id: 's1', prompt: 'garden: beds?' }));
  assert.match(p.hookSpecificOutput.additionalContext, /Switched to garden/);

  const t = join(h.home, 'cloud', '.claude', 'projects', '-repo', 's1.jsonl');
  mkdirSync(join(t, '..'), { recursive: true });
  writeFileSync(
    t,
    claudeLine('user', 'garden: beds?', '2026-02-01T00:00:00Z', 'u1') +
      claudeLine('assistant', 'Great question! Raised beds.', '2026-02-01T00:00:02Z', 'a1'),
  );
  assert.equal(await run('stop', { session_id: 's1', transcript_path: t }), ''); // never blocks: no second copy
  const next = JSON.parse(await run('prompt', { session_id: 's1', prompt: 'how deep?' }));
  assert.match(next.hookSpecificOutput.additionalContext, /last reply broke a style rule: filler opener/);
  const after = JSON.parse(await run('prompt', { session_id: 's1', prompt: 'and wide?' }));
  assert.doesNotMatch(after.hookSpecificOutput.additionalContext, /style rule/); // said once
  appendFileSync(t, claudeLine('assistant', 'Great question! Wider.', '2026-02-01T00:00:03Z', 'a3'));
  await run('stop', { session_id: 's1', transcript_path: t });
  appendFileSync(t, claudeLine('assistant', 'Wider: 1.2m.', '2026-02-01T00:00:04Z', 'a4'));
  await run('stop', { session_id: 's1', transcript_path: t }); // the clean final reply clears the slip
  const cleared = JSON.parse(await run('prompt', { session_id: 's1', prompt: 'ok' }));
  assert.doesNotMatch(cleared.hookSpecificOutput.additionalContext, /style rule/);
  appendFileSync(t, claudeLine('assistant', 'Raised beds, 30cm deep.', '2026-02-01T00:00:05Z', 'a2'));
  assert.equal(await run('stop', { session_id: 's1', transcript_path: t }), '');
  assert.equal(await run('stop', { session_id: 's1', transcript_path: t }), ''); // nothing new: no resend

  const a = openArchive(h.archive);
  const keys = (
    a.db.prepare("select key from records where source = 'claude-code' order by key").all() as { key: string }[]
  ).map((r) => r.key);
  a.close();
  assert.deepEqual(keys, [
    'projects/-repo/s1.jsonl:1',
    'projects/-repo/s1.jsonl:2',
    'projects/-repo/s1.jsonl:3',
    'projects/-repo/s1.jsonl:4',
    'projects/-repo/s1.jsonl:5',
  ]);
  http.close();
  await sql.close();
});

test('an unreachable server never blocks the user', async () => {
  const env = { ...process.env, DOJO_URL: 'http://127.0.0.1:9', DOJO_TOKEN: 'x' };
  const r = spawnSync(process.execPath, [HOOK, 'prompt'], { input: '{"prompt":"hi"}', env, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('a cloud session holds no key: the hook sends none, and the network secret added on the way out is enough', async () => {
  const { sql, http } = await server();
  const { createServer, request } = await import('node:http');
  const seen: (string | undefined)[] = [];
  const target = new URL(`http://127.0.0.1:${(http.address() as { port: number }).port}`);
  const proxy = createServer((req, res) => {
    // Anthropic's proxy: adds the secret for this host only
    seen.push(req.headers.authorization);
    const out = request(
      {
        host: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, authorization: 'Bearer tok' },
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    req.pipe(out);
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const env = {
    ...process.env,
    DOJO_URL: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`,
    DOJO_TOKEN: '',
    DOJO_HOME: join(makeHome().home, 'client'),
  };
  const out = await new Promise<string>((resolve) => {
    // async: the proxy runs in this process
    const child = spawn(process.execPath, [HOOK, 'session-start'], { env });
    let o = '';
    child.stdout.on('data', (d) => {
      o += d;
    });
    child.on('close', () => resolve(o));
    child.stdin.end('{"session_id":"c1"}');
  });
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /You are Miyagi/);
  assert.deepEqual(seen, [undefined], 'nothing secret leaves the machine');
  proxy.closeAllConnections();
  proxy.close();
  http.closeAllConnections();
  http.close();
  await sql.close();
});

test("a hosted Mac's hook sends nothing before its first pin, and says why", async () => {
  const home = makeHome().home;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ s3: { bucket: 'b', prefix: 'customers/c-test/' } }));
  const env = { ...process.env, DOJO_URL: 'https://127.0.0.1:9', DOJO_TOKEN: 'tok', DOJO_HOME: home };
  const r = spawnSync(process.execPath, [HOOK, 'session-start'], { env, input: '{}', encoding: 'utf8' });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /not pinned yet/);
});

test('the hook module imports cleanly under node -e with arguments (the trial Mac and scripts do)', () => {
  const code = `import(${JSON.stringify(HOOK)}).then((m) => console.log(typeof m.send))`;
  assert.equal(spawnSync(process.execPath, ['-e', code, '0'], { encoding: 'utf8' }).stdout.trim(), 'function');
});
