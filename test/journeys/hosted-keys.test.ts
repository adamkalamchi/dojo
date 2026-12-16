// Journey: a hosted customer's Mac gives their server its model key and their approved budget, sealed in transit.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sealedOffsite, sealKey } from '../../src/archive/seal.ts';
import { sendKey, takeKeys } from '../../src/hosted/keys.ts';
import { setupStep } from '../../src/hosted/setup.ts';
import { budgets } from '../../src/llm/budget.ts';
import { secret } from '../../src/secrets.ts';
import { memoryOffsite } from '../fixtures.ts';

test('the key lands in the server secrets on its disk, the budget as its configuration; newest wins', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dojo-hosted-'));
  Object.assign(process.env, { DOJO_HOME: home, DOJO_S3_PREFIX: 'customers/c-test/' });
  const { o } = memoryOffsite();
  const mine = sealedOffsite(o, sealKey(randomBytes(32).toString('hex')), 'customers/c-test/');
  await sendKey(mine, 'Anthropic API key', 'sk-old');
  await new Promise((r) => setTimeout(r, 5));
  await sendKey(mine, 'Anthropic API key', 'sk-new\n');
  await sendKey(mine, 'budgets.json', JSON.stringify({ dream: { max_usd: 20, approved_at: 'x', period: 'month' } }));
  await sendKey(mine, 'token', 'mac-made-token');
  await takeKeys(mine, join(home, 'key.tmp'));
  assert.equal(secret('ANTHROPIC_API_KEY', 'Anthropic API key'), 'sk-new');
  assert.equal(readFileSync(join(home, 'token'), 'utf8'), 'mac-made-token', "the bearer their Mac's hooks use");
  assert.equal(budgets(home).dream?.max_usd, 20);
  assert.match(readFileSync(join(home, 'secrets.json'), 'utf8'), /sk-new/);
  delete process.env.DOJO_S3_PREFIX;
  delete process.env.DOJO_HOME;
});

test('a hosted session start names the first setup step still open, in order, and nothing once setup is done', () => {
  const home = mkdtempSync(join(tmpdir(), 'dojo-hosted-'));
  Object.assign(process.env, { DOJO_HOME: home, DOJO_PUBLIC_URL: 'https://c-test.example.com' });
  assert.equal(setupStep(home), '', "the owner's own install has no setup steps");
  process.env.DOJO_S3_PREFIX = 'customers/c-test/';
  const open = () => {
    const say = setupStep(home);
    assert.doesNotMatch(say, /(&& |\| )dojo /, 'every command runs as printed: dojo is not on their PATH');
    return say;
  };
  const secrets: Record<string, string> = {};
  const add = (k: string, v = 'yes') =>
    writeFileSync(join(home, 'secrets.json'), JSON.stringify(Object.assign(secrets, { [k]: v })));
  assert.match(open(), /setup pace[^]*Add custom connector[^]*https:\/\/c-test\.example\.com\/mcp[^]*pbcopy/);
  assert.match(
    open(),
    /echo yes \| ~\/\.dojo\/node\/bin\/node src\/cli\.ts key "Setup done connector"/,
    'a step can be closed',
  );
  writeFileSync(join(home, 'oauth.json'), JSON.stringify({ clients: { c: {} }, tokens: {} }));
  assert.match(open(), /Add custom connector/, 'a sign-in cut short leaves the step open');
  writeFileSync(join(home, 'oauth.json'), JSON.stringify({ clients: { c: {} }, tokens: { t: {} } }));
  assert.match(
    open(),
    /part 2 of 5[^]*Required, and first[^]*needs no key[^]*ask\.sh "Anthropic API key"[^]*Small \$5/,
  );
  add('Anthropic API key');
  writeFileSync(join(home, 'budgets.json'), '{}');
  assert.match(open(), /Google accounts[^]*connect --google <address>/);
  add('Dojo Google accounts');
  assert.match(open(), /Data controls[^]*collect --import <file> --source[^]*collect --import <zip>/);
  add('Setup done history');
  assert.match(open(), /Granola[^]*Plaud/);
  add('Setup done meetings');
  assert.match(open(), /anything else[^]*collect --import <file>/);
  add('Setup done custom');
  const cloud = open();
  assert.match(cloud, /cloud sessions[^]*hook\.mjs[^]*sha256sum -c[^]*host c-test\.example\.com/);
  add('Setup done cloud', 'an-older-hook');
  assert.match(open(), /cloud sessions/, 'a hook that changed since opens the step again');
  add('Setup done cloud', /echo ([0-9a-f]{64}) \|/.exec(cloud)![1]);
  assert.match(
    open(),
    /part 4 of 5[^]*archive_status[^]*come back in about an hour[^]*employer[^]*add_node[^]*part 5 of 5[^]*calendar tomorrow/,
  );
  add('Setup done topics');
  assert.equal(open(), '');
  for (const k of ['DOJO_S3_PREFIX', 'DOJO_HOME', 'DOJO_PUBLIC_URL']) delete process.env[k];
});

test('a Google sign-in from the Mac adds its account to those the server reads', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dojo-hosted-'));
  Object.assign(process.env, { DOJO_HOME: home, DOJO_S3_PREFIX: 'customers/c-test/' });
  const { o } = memoryOffsite();
  const mine = sealedOffsite(o, sealKey(randomBytes(32).toString('hex')), 'customers/c-test/');
  for (const a of ['ann@example.com', 'ann@example.org', 'ann@example.com'])
    await sendKey(mine, `Google OAuth refresh token (${a})`, 'rt');
  await takeKeys(mine, join(home, 'key.tmp'));
  assert.equal(secret('', 'Dojo Google accounts'), 'ann@example.com,ann@example.org');
  delete process.env.DOJO_S3_PREFIX;
  delete process.env.DOJO_HOME;
});
