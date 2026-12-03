// Journey: a name the cleaning heard wrong and could not settle is looked up on the web with what the record ties to it;
// the name that sounds like it and recurs in the results is taken, and nothing is taken on one stray hit. Every name
// here, misheard forms included, is declared in the invented world (test/world.ts: PEOPLE, COMPANIES).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webNames } from '../../src/memory/web-names.ts';

const results: Record<string, { title: string; url: string; description: string }[]> = {
  'Aida Quil Heron Labs founder': [
    {
      title: 'Ada Quill - Founder, Heron Labs',
      url: 'https://example.com/a',
      description: 'Ada Quill started Heron Labs.',
    },
    { title: 'Heron Labs team', url: 'https://example.com/b', description: 'Led by Ada Quill since 2020.' },
  ],
  'Bo Fen kiln glazes': [
    { title: 'Bo Fenn on glazes', url: 'https://example.com/c', description: 'Kilns and glazes.' },
  ],
};

test('web names: a misheard name is settled by sound across results, never on one hit', async () => {
  process.env.BRAVE_API_KEY = 'test-key';
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    const q = new URL(url).searchParams.get('q')!;
    asked.push(q);
    return new Response(JSON.stringify({ web: { results: results[q] ?? [] } }));
  }) as typeof fetch;
  assert.deepEqual(
    await webNames([
      { heard: 'Aida Quil', about: 'Heron Labs founder' },
      { heard: 'Bo Fen', about: 'kiln glazes' },
    ]),
    [{ heard: 'Aida Quil', name: 'Ada Quill' }],
    'seen twice and sounding alike, it is taken; seen once, it is left as heard',
  );
  assert.equal(asked.length, 2);
  globalThis.fetch = (async () => new Response('limit', { status: 429 })) as typeof fetch;
  assert.deepEqual(
    await webNames([{ heard: 'Aida Quil', about: 'Heron Labs' }]),
    [],
    'a refused search leaves names as heard',
  );
});
