// Journey: a dead Google token is reconnected from the owner's browser. The link works once, for the
// account asked for only, and the new refresh token is stored without passing through chat. A hosted customer's Mac
// signs in on its own: Google comes back to a loopback address, and the code is traded there with its PKCE verifier.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectHere, connectLink, finishConnect } from '../../src/connect/google.ts';

process.env.GOOGLE_CLIENT_ID = 'test-client';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
const BASE = 'https://dojo.example';
const idToken = (email: string) =>
  `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url')}.y`;
const google = (email: string) =>
  (async () =>
    new Response(JSON.stringify({ refresh_token: 'rt-new', id_token: idToken(email) }))) as unknown as typeof fetch;
const stateOf = (url: string) => new URL(url).searchParams.get('state')!;

test('the link asks for offline consent for that account and returns to our callback', () => {
  const u = new URL(connectLink(BASE, 'ann@example.com'));
  assert.equal(u.searchParams.get('redirect_uri'), 'https://dojo.example/auth/google/callback');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('login_hint'), 'ann@example.com');
  assert.match(u.searchParams.get('scope')!, /gmail\.readonly.*calendar/);
});

test('only the account asked for is saved, and each link works once', async () => {
  const saved: [string, string][] = [];
  const store = async (t: string, v: string) => {
    saved.push([t, v]);
  };
  const wrong = stateOf(connectLink(BASE, 'ann@example.com'));
  await assert.rejects(
    finishConnect(BASE, new URLSearchParams({ state: wrong, code: 'c' }), store, google('bob@example.com')),
    /signed in as bob@example\.com, not ann@example\.com/,
  );
  const s = stateOf(connectLink(BASE, 'Ann@Example.com'));
  assert.equal(
    await finishConnect(BASE, new URLSearchParams({ state: s, code: 'c' }), store, google('ann@example.com')),
    'ann@example.com',
  );
  assert.deepEqual(saved, [['Google OAuth refresh token (ann@example.com)', 'rt-new']]);
  await assert.rejects(
    finishConnect(BASE, new URLSearchParams({ state: s, code: 'c' }), store, google('ann@example.com')),
    /expired or was already used/,
  );
  await assert.rejects(
    finishConnect(BASE, new URLSearchParams({ state: 'forged', code: 'c' }), store, google('ann@example.com')),
    /expired/,
  );
});

test("a hosted customer's Mac signs in through a loopback address with PKCE, for the account asked for only", async () => {
  const sent: URLSearchParams[] = [];
  const asGoogle = (email: string) =>
    (async (_u: string, init: RequestInit) => {
      sent.push(new URLSearchParams(String(init.body)));
      return google(email)('', {});
    }) as unknown as typeof fetch;
  // The browser: Google sends it back to the loopback address with a code and our state.
  const browser = (q: Record<string, string>) => async (url: string) => {
    const u = new URL(url);
    const back = new URL(u.searchParams.get('redirect_uri')!);
    assert.equal(back.hostname, '127.0.0.1');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal((await fetch(`${back.origin}/favicon.ico`)).status, 404, 'a stray request is not the answer');
    await fetch(`${back.origin}/?${new URLSearchParams({ state: u.searchParams.get('state')!, ...q })}`);
  };
  const open = (q: Record<string, string>) => (url: string) => void browser(q)(url);
  assert.equal(await connectHere('Ann@Example.com', open({ code: 'c' }), asGoogle('ann@example.com')), 'rt-new');
  assert.match(sent[0].get('redirect_uri')!, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(sent[0].get('code_verifier')!.length >= 43);
  await assert.rejects(
    connectHere('ann@example.com', open({ code: 'c' }), asGoogle('bob@example.com')),
    /signed in as bob@example\.com/,
  );
  await assert.rejects(connectHere('ann@example.com', open({ error: 'access_denied' })), /access_denied/);
});
