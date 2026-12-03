// Journey: a session calls an outside API through the server; the server attaches the owner's key for that host only,
// and the key never comes back, not in the answer and not by a redirect.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyOf, relayCall, type Item } from '../../src/act/relay.ts';

const item = (name: string, fields: Record<string, string>): Item => ({
  fields: [
    { id: 'credential', value: `sk-${name}` },
    ...Object.entries(fields).map(([label, value]) => ({ label, value })),
  ],
});
const contoso = item('contoso', { hostname: 'API.contoso.example.com, up.contoso.example.com' });
const globex = item('globex', { hostname: 'api.globex.example.com', header: 'X-Api-Key' });
const op = async (args: string[]) =>
  args[1] === 'list' ? [{ id: 'contoso' }, { id: 'globex' }] : { contoso, globex }[args[2]];

async function withFetch(reply: (u: URL, init: RequestInit) => Response, run: () => Promise<void>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: URL, init: RequestInit) => reply(u, init)) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
}

test('a key is read from its item: Bearer on authorization by default, no prefix on its own header, plain hosts', () => {
  assert.deepEqual(keyOf(contoso), {
    hosts: ['api.contoso.example.com', 'up.contoso.example.com'],
    header: 'authorization',
    prefix: 'Bearer',
    value: 'sk-contoso',
  });
  assert.equal(keyOf(globex)?.header, 'x-api-key');
  assert.equal(keyOf(globex)?.prefix, '');
  assert.equal(keyOf(item('none', {})), undefined, 'no hostname: not relayed');
});

test('each key goes to its own host only; the answer never shows it; infrastructure and odd URLs are refused', async () => {
  const sent: Headers[] = [];
  await withFetch(
    (_u, init) => {
      sent.push(init.headers as Headers);
      assert.equal(init.redirect, 'manual');
      return Response.json({ echo: 'sk-globex' });
    },
    async () => {
      const [r] = await relayCall({ url: 'https://api.globex.example.com/v1/things' }, op);
      assert.equal(sent[0].get('x-api-key'), 'sk-globex');
      assert.equal(sent[0].get('authorization'), null);
      assert.match((r as { text: string }).text, /^HTTP 200 application\/json\n\{"echo":"\[key\]"\}$/);
      const [other] = await relayCall({ url: 'https://api.initech.example.com/' }, op);
      assert.match(
        (other as { text: string }).text,
        /No relayed key for api\.initech\.example\.com\. Relayed hosts: api\.contoso/,
      );
      for (const url of [
        'http://api.contoso.example.com/',
        'https://api.contoso.example.com:8443/',
        'https://u:p@api.contoso.example.com/',
        'https://s3.amazonaws.com/x',
      ])
        assert.doesNotMatch(((await relayCall({ url }, op))[0] as { text: string }).text, /^HTTP/, url);
      assert.equal(sent.length, 1, 'nothing refused was sent');
    },
  );
});

test('a redirect is shown, never followed; an image comes back as an image', async () => {
  await withFetch(
    (u) =>
      u.pathname === '/moved'
        ? new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } })
        : new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }),
    async () => {
      const [moved] = await relayCall({ url: 'https://api.contoso.example.com/moved' }, op);
      assert.equal(
        (moved as { text: string }).text,
        'HTTP 302: redirect to https://elsewhere.example.com/, not followed.',
      );
      const [, img] = await relayCall({ url: 'https://up.contoso.example.com/pic' }, op);
      assert.deepEqual(img, { type: 'image', data: 'AQID', mimeType: 'image/png' });
    },
  );
});
