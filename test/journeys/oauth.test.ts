// Journey: a claude.ai connector signs in once (only the owner's Google account gets in), then reaches
// memory over MCP with its own token; that token opens nothing else, and a stranger's sign-in is refused.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { collect, liveSteps } from '../../src/collector/run.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { listen } from '../../src/mcp/http.ts';
import { allowedRedirect } from '../../src/mcp/oauth.ts';
import { makeHome } from '../fixtures.ts';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const idToken = (email: string) =>
  `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url')}.x`;

/** Google's token endpoint answers as `who`; everything else is the real fetch. */
function asGoogle(who: () => string) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) =>
    String(u).startsWith('https://oauth2.googleapis.com/')
      ? new Response(JSON.stringify({ id_token: idToken(who()) }))
      : real(u, init)) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

async function signIn(base: string, client: string, email: string, who: { email: string }) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: client,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st1',
    resource: `${base}/mcp`,
  });
  const toGoogle = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
  assert.equal(toGoogle.status, 302);
  const google = new URL(toGoogle.headers.get('location')!);
  assert.equal(google.host, 'accounts.google.com');
  who.email = email;
  const back = await fetch(`${base}/auth/google/callback?state=${google.searchParams.get('state')}&code=g`, {
    redirect: 'manual',
  });
  return { to: new URL(back.headers.get('location')!), verifier };
}

const token = (base: string, body: Record<string, string>) =>
  fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });

test('only Claude and this machine may receive a code', () => {
  assert.ok(allowedRedirect(CALLBACK));
  assert.ok(allowedRedirect('http://localhost:33418/callback'));
  assert.ok(!allowedRedirect('https://claude.ai.evil.com/cb'));
  assert.ok(!allowedRedirect('http://claude.ai/api/mcp/auth_callback'));
  assert.ok(!allowedRedirect('https://claude.ai/new?q=x'), 'only the callback itself, not any page on the site');
});

test('a connector signs in as the owner, searches memory, and its token opens only /mcp', async () => {
  const h = makeHome();
  await collect(h.archive, liveSteps(h.roots), () => {});
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const p = { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg };
  const server = await listen(sql, p, { port: 0, host: '127.0.0.1', token: () => 'secret-token' });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  Object.assign(process.env, {
    DOJO_PUBLIC_URL: base,
    DOJO_GOOGLE_ACCOUNTS: 'ann@example.com',
    GOOGLE_CLIENT_ID: 'gid',
    GOOGLE_CLIENT_SECRET: 'gsec',
  });
  const who = { email: '' };
  const restore = asGoogle(() => who.email);
  try {
    const bare = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(bare.status, 401);
    assert.match(
      bare.headers.get('www-authenticate')!,
      /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/,
    );
    const meta = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as {
      authorization_servers: string[];
    };
    assert.deepEqual(meta.authorization_servers, [`${base}/`]);

    const evil = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    assert.equal(evil.status, 400);
    const reg = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', client_name: 'Claude' }),
    });
    assert.equal(reg.status, 201);
    const client = ((await reg.json()) as { client_id: string }).client_id;
    const withSecret = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [CALLBACK] }),
    });
    assert.equal(
      ((await withSecret.json()) as { client_secret_expires_at: number }).client_secret_expires_at,
      0,
      'a client secret never expires before its refresh token',
    );

    const stranger = await signIn(base, client, 'bob@example.com', who);
    assert.equal(stranger.to.searchParams.get('error'), 'access_denied');
    assert.equal(stranger.to.searchParams.get('code'), null);

    const owner = await signIn(base, client, 'ann@example.com', who);
    assert.equal(owner.to.origin + owner.to.pathname, CALLBACK);
    assert.equal(owner.to.searchParams.get('state'), 'st1');
    const code = owner.to.searchParams.get('code')!;
    assert.equal(
      (
        await token(base, {
          grant_type: 'authorization_code',
          client_id: client,
          code,
          code_verifier: 'wrong'.repeat(9),
          redirect_uri: CALLBACK,
        })
      ).status,
      400,
    );
    const got = (await (
      await token(base, {
        grant_type: 'authorization_code',
        client_id: client,
        code,
        code_verifier: owner.verifier,
        redirect_uri: CALLBACK,
      })
    ).json()) as { access_token: string; refresh_token: string };
    assert.ok(got.access_token);
    assert.equal(
      (
        await token(base, {
          grant_type: 'authorization_code',
          client_id: client,
          code,
          code_verifier: owner.verifier,
          redirect_uri: CALLBACK,
        })
      ).status,
      400,
      'a code works once',
    );

    const mcp = new Client({ name: 'claude.ai', version: '0' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${got.access_token}` } },
      }),
    );
    const r = (await mcp.callTool({ name: 'search', arguments: { query: 'falcon' } })) as {
      content: { text: string }[];
    };
    assert.match(r.content[0].text, /amber-seven/);
    await mcp.close();
    const hook = await fetch(`${base}/hook/prompt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${got.access_token}` },
      body: '{}',
    });
    assert.equal(hook.status, 401, 'a connector token is for /mcp only');

    const next = (await (
      await token(base, { grant_type: 'refresh_token', client_id: client, refresh_token: got.refresh_token })
    ).json()) as { access_token: string };
    assert.ok(next.access_token);
    assert.equal(
      (await token(base, { grant_type: 'refresh_token', client_id: client, refresh_token: got.refresh_token })).status,
      400,
      'a refresh token works once',
    );
  } finally {
    restore();
    for (const k of ['DOJO_PUBLIC_URL', 'DOJO_GOOGLE_ACCOUNTS', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])
      delete process.env[k];
    server.close();
    await sql.close();
  }
});

test("a hosted customer's connector signs in with their dojo key, never through the operator's Google app", async () => {
  const h = makeHome();
  const sql = await openSql(h.pg);
  const p = { home: h.home, archive: h.archive, segments: '', index: '', pg: h.pg };
  const server = await listen(sql, p, { port: 0, host: '127.0.0.1', token: () => 'their-key' });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  Object.assign(process.env, { DOJO_PUBLIC_URL: base, DOJO_S3_PREFIX: 'customers/c-test/' });
  try {
    const reg = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }),
    });
    const client = ((await reg.json()) as { client_id: string }).client_id;
    const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: CALLBACK, state: 's' });
    q.set('code_challenge', createHash('sha256').update('v'.repeat(43)).digest('base64url'));
    q.set('code_challenge_method', 'S256');
    const state = /name="state" value="([0-9a-f]+)"/.exec(await (await fetch(`${base}/authorize?${q}`)).text())![1];
    const send = (key: string) =>
      fetch(`${base}/authorize/key`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ state, key }),
        redirect: 'manual',
      });
    const wrong = await send('a-guess');
    assert.equal(wrong.status, 200, 'a wrong key gets no code');
    assert.match(
      await wrong.text(),
      new RegExp(`not this dojo's key[^]*value="${state}"`),
      'and the form again, saying why',
    );
    const ok = new URL((await send('their-key\n')).headers.get('location')!).searchParams;
    assert.ok(ok.get('code'), 'the key their Mac holds signs the connector in');
    assert.equal(ok.get('state'), 's');
  } finally {
    for (const k of ['DOJO_PUBLIC_URL', 'DOJO_S3_PREFIX']) delete process.env[k];
    server.close();
    await sql.close();
  }
});
