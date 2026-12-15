// Journey: a session calls an outside API through the server; the server attaches the owner's key for that host only
// (the one the call names when a host has several),
// and the key never comes back, not in the answer (plain or encoded) and not by a redirect.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from '../fixtures.ts';
import { spendLog } from '../../src/llm/budget.ts';
import { keyOf, relayCall, type Item } from '../../src/act/relay.ts';

const item = (name: string, fields: Record<string, string>): Item => ({
  title: name,
  fields: [
    { id: 'credential', value: `sk-${name}` },
    ...Object.entries(fields).map(([label, value]) => ({ label, value })),
  ],
});
const home = (process.env.DOJO_HOME = tempDir('dojo-relay-'));
writeFileSync(
  join(home, 'budgets.json'),
  JSON.stringify({ relay: { max_usd: 1, approved_at: '2026-12-07', period: 'month' } }),
);
const first = item('first', { hostname: 'API.example.com, up.example.com' });
const second = item('second', { hostname: 'api.example.org', header: 'X-Api-Key' });
const third = item('third', { hostname: 'up.example.com' });
const op = async (args: string[]) =>
  args[1] === 'list'
    ? ['first', 'second', 'third'].map((id) => ({ id, vault: { id: 'v' } }))
    : { first, second, third }[args[2]];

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
  assert.deepEqual(keyOf(first), {
    name: 'first',
    hosts: ['api.example.com', 'up.example.com'],
    header: 'authorization',
    prefix: 'Bearer',
    value: 'sk-first',
    price: 0.01,
  });
  assert.equal(
    keyOf(item('priced', { hostname: 'a.example.com', price: '0.04' }))?.price,
    0.04,
    'an item names its price',
  );
  assert.equal(keyOf(second)?.header, 'x-api-key');
  assert.equal(keyOf(second)?.prefix, '');
  assert.equal(keyOf(item('none', {})), undefined, 'no hostname: not relayed');
});

test('each key goes to its own host only; the answer never shows it; infrastructure and odd URLs are refused', async () => {
  const sent: Headers[] = [];
  await withFetch(
    (u, init) => {
      sent.push(init.headers as Headers);
      assert.equal(init.redirect, 'manual');
      if (u.pathname === '/b64')
        // the key echoed base64-encoded, in a file
        return new Response(Buffer.from(`x${btoa('sk-second')}x`), { headers: { 'content-type': 'application/zip' } });
      return Response.json({ echo: 'sk-second' });
    },
    async () => {
      const [r] = await relayCall({ url: 'https://api.example.org/v1/things' }, op);
      assert.equal(sent[0].get('x-api-key'), 'sk-second');
      assert.deepEqual(
        spendLog(home).at(-1)?.kind,
        'api.example.org',
        'each call is paid on the relay budget, by host',
      );
      assert.equal(sent[0].get('authorization'), null);
      assert.equal((r as { text: string }).text, 'HTTP 200 application/json: withheld, the answer holds the key.');
      const encoded = await relayCall({ url: 'https://api.example.org/b64' }, op);
      assert.deepEqual(encoded, [
        { type: 'text', text: 'HTTP 200 application/zip: withheld, the answer holds the key.' },
      ]);
      const [other] = await relayCall({ url: 'https://api.example.net/' }, op);
      assert.match(
        (other as { text: string }).text,
        /No key named for api\.example\.net\. Relayed keys: first \(api\.example\.com, up\.example\.com\)/,
      );
      for (const url of [
        'http://api.example.com/',
        'https://api.example.com:8443/',
        'https://u:p@api.example.com/',
        'https://s3.amazonaws.com/x',
      ])
        assert.doesNotMatch(((await relayCall({ url }, op))[0] as { text: string }).text, /^HTTP/, url);
      assert.equal(sent.length, 2, 'nothing refused was sent');
    },
  );
});

const png = `iVBOR${'A'.repeat(1200)}`; // a generated image, as an API sends it inside JSON

test('a redirect is shown, never followed; an image comes back as an image, also from inside JSON', async () => {
  await withFetch(
    (u) =>
      u.pathname === '/moved'
        ? new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/?k=sk-first' } })
        : u.pathname === '/gen'
          ? Response.json({ data: [{ b64_json: png }] })
          : new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }),
    async () => {
      const [moved] = await relayCall({ url: 'https://api.example.com/moved' }, op);
      assert.equal((moved as { text: string }).text, 'HTTP 302: redirect to [key], not followed.');
      const [unnamed] = await relayCall({ url: 'https://up.example.com/pic' }, op);
      assert.equal(
        (unnamed as { text: string }).text,
        'No key named for up.example.com. Relayed keys: first (api.example.com, up.example.com); second (api.example.org); third (up.example.com).',
      );
      const [, img] = await relayCall({ url: 'https://up.example.com/pic', key: 'first' }, op);
      assert.deepEqual(img, { type: 'image', data: 'AQID', mimeType: 'image/png' });
      const [said, made] = await relayCall({ url: 'https://up.example.com/gen', key: 'third' }, op);
      assert.match((said as { text: string }).text, /"b64_json":"\[image 1\]"/);
      assert.deepEqual(made, { type: 'image', data: png, mimeType: 'image/png' });
    },
  );
});

test('a long text answer comes back whole, not cut', async () => {
  const long = 'word '.repeat(30_000);
  await withFetch(
    () => new Response(long, { headers: { 'content-type': 'text/markdown' } }),
    async () => {
      const [a] = await relayCall({ url: 'https://api.example.org/transcripts/1' }, op);
      assert.ok(a.type === 'text' && a.text.endsWith(long), 'all 150,000 characters');
    },
  );
});
