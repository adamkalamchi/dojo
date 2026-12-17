// Journey: Plaud recordings are captured raw once their transcript exists, each once. The sign-in's refresh token
// rotates on every use: the newest is saved, and held for the next refresh even when saving it failed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withArchive } from '../../src/archive/serial.ts';
import { apiSteps, capturePlaud } from '../../src/collector/api.ts';
import { makeHome } from '../fixtures.ts';

test('a source the customer never connected is not run, so it never fails or calls its API without a key', () => {
  process.env.DOJO_HOME = process.env.HOME = makeHome().home; // no real secrets file or vault token
  delete process.env.GRANOLA_API_KEY;
  delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
  const names = apiSteps().map((s) => s.name);
  assert.ok(!names.includes('granola') && !names.includes('plaud'), names.join(', '));
});

test('Plaud: transcribed recordings once, untranscribed ones wait, the rotated refresh token is kept', async () => {
  const h = makeHome();
  const real = globalThis.fetch;
  const sent: string[] = [];
  const saved: string[] = [];
  let n = 0;
  const files: Record<string, object> = {
    r1: { id: 'r1', created_at: 1763500000000, source_list: [{ data_type: 'transaction' }] },
    r2: { id: 'r2', source_list: [] },
  };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/access-token/refresh')) {
      sent.push(new URLSearchParams(String(init?.body)).get('refresh_token') ?? '');
      return new Response(JSON.stringify({ access_token: `a${++n}`, refresh_token: `r${n}`, expires_in: 0 }));
    }
    const id = /files\/([^/]+)$/.exec(u.pathname)?.[1];
    return new Response(JSON.stringify(id ? files[id] : { data: Object.values(files) }));
  }) as typeof fetch;
  const failing = {
    load: () => 'r0',
    save: async () => {
      throw new Error('ssm down');
    },
  };
  const keep = {
    load: () => 'never-read',
    save: async (_t: string, v: string) => {
      saved.push(v);
    },
  };
  try {
    await assert.rejects(
      withArchive(h.archive, (a, w) => capturePlaud(a, w, failing)),
      /ssm down/,
    );
    assert.equal(
      await withArchive(h.archive, (a, w) => capturePlaud(a, w, keep)),
      1,
      'r1 only: r2 has no transcript yet',
    );
    assert.equal(sent[0], 'r0');
    assert.equal(sent[1], 'r1', 'the token the failed save held is the one sent next');
    assert.ok(saved.includes('r2'), 'the newest token is saved');
    assert.equal(await withArchive(h.archive, (a, w) => capturePlaud(a, w, keep)), 0, 'once');
  } finally {
    globalThis.fetch = real;
  }
});

test('Plaud: a captured recording is searchable, summary then speaker-labelled transcript', async () => {
  const { normalize } = await import('../../src/index/normalize/index.ts');
  const body = JSON.stringify({
    id: 'r1',
    name: 'Acme meeting',
    start_time: 1763500000000,
    source_list: [
      {
        data_type: 'transaction',
        data_content: JSON.stringify([
          { speaker: 'Speaker 1', content: 'The kiln holds forty mugs.' },
          { speaker: 'Speaker 2', content: 'Start with one cohort.' },
        ]),
      },
      { data_type: 'auto_sum_note', data_content: '# Summary\nGlaze test on Friday.' },
    ],
  });
  const d = normalize({ source: 'plaud', kind: 'recording', key: 'r1', at: null, body, hash: '', captured_at: '' });
  assert.equal(d.sessions[0].title, 'Acme meeting');
  assert.equal(d.turns[0].provider, 'plaud');
  assert.equal(d.turns[0].at, new Date(1763500000000).toISOString());
  assert.match(
    d.turns[0].text,
    /Glaze test on Friday\.[\s\S]*Speaker 1: The kiln holds forty mugs\.\nSpeaker 2: Start with one cohort\./,
  );
});
