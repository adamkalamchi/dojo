// Journey: a paid call asks a tier, not a model. When a provider is down the next one in the
// tier answers and is the one priced; a reply that does not fit is no answer, yet its spend is counted on its job; when
// every provider refuses, the refusal reaches the caller so it can stop and ask again later. A provider's spending limit
// stops the job: budgets span every provider, so none takes over.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { BudgetError, spendLog } from '../../src/llm/budget.ts';
import { ask, type Model } from '../../src/llm/models.ts';

const usage = {
  inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};
const says = (text: string) =>
  new MockLanguageModelV4({
    doGenerate: async () =>
      ({
        content: [{ type: 'text', text }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage,
        warnings: [],
      }) as never,
  });
const refusing = (message: string) => () =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      throw new APICallError({ message, url: 'x', requestBodyValues: {}, statusCode: 400, isRetryable: false });
    },
  });
const refuses = refusing('the service is overloaded');
const Out = z.object({ topic: z.string() });

test('the next provider answers when one refuses; an unfitting reply is no answer; all refusing is thrown', async () => {
  process.env.DOJO_HOME = mkdtempSync(join(tmpdir(), 'dojo-models-'));
  const tried: Model[] = [];
  const with3 = (m: Partial<Record<Model, () => MockLanguageModelV4>>) => (id: Model) => {
    tried.push(id);
    return m[id]?.() ?? null;
  };
  const a = await ask(
    'small',
    Out,
    { job: 'topics', prompt: 'kiln?', maxTokens: 50 },
    with3({
      'claude-haiku-5-5': refuses,
      'grok-4.20-0309-non-reasoning': refuses,
      'gemini-3.8-flash': () => says('{"topic":"studio"}'),
    }),
  );
  assert.deepEqual(a, {
    object: { topic: 'studio' },
    model: 'gemini-3.8-flash',
    usage: { input: 120, output: 8, cacheRead: 0, cacheWrite: 0 },
    input: a?.input,
  });
  assert.deepEqual(
    tried,
    ['claude-haiku-5-5', 'grok-4.20-0309-non-reasoning', 'gemini-3.8-flash'],
    "in the owner's order, stopping at the first answer",
  );
  assert.equal(
    await ask(
      'small',
      Out,
      { job: 'topics', prompt: 'wheel?', maxTokens: 50 },
      with3({ 'claude-haiku-5-5': () => says('not json') }),
    ),
    null,
  );
  assert.deepEqual(
    spendLog(process.env.DOJO_HOME).map((e) => [e.job, e.kind, e.in]),
    [['topics', 'unfit', 120]],
    'the reply that did not fit was billed, so its spend is on its job',
  );
  tried.length = 0;
  const again = await ask('small', Out, { job: 'topics', prompt: 'wheel?', maxTokens: 50 }, with3({}));
  assert.equal(again, null, 'the same ask is never paid for twice, answered or not');
  assert.deepEqual(tried, [], 'no provider was asked');
  const studio = { 'claude-haiku-5-5': () => says('{"topic":"studio"}') };
  await ask('small', Out, { job: 'topics', prompt: 'clay?', maxTokens: 50 }, with3(studio));
  tried.length = 0;
  const kept = await ask('small', Out, { job: 'topics', prompt: 'clay?', maxTokens: 50 }, with3(studio));
  assert.deepEqual(
    [kept?.object, kept?.usage.input, tried],
    [{ topic: 'studio' }, 0, []],
    'asked again: the paid answer, free',
  );
  await assert.rejects(
    ask(
      'large',
      Out,
      { job: 'topics', prompt: 'glaze?', maxTokens: 50 },
      with3({ 'claude-sonnet-5-5': refuses, 'grok-4.7': refuses, 'gemini-3.8-flash': refuses, 'gpt-5.4': refuses }),
    ),
    /overloaded/,
  );
  tried.length = 0;
  const capped = {
    'claude-haiku-5-5': refusing('You have reached your specified API usage limits'),
    'gemini-3.8-flash': () => says('{"topic":"studio"}'),
  };
  await assert.rejects(
    ask('small', Out, { job: 'topics', prompt: 'glaze?', maxTokens: 50 }, with3(capped)),
    BudgetError,
  );
  assert.deepEqual(tried, ['claude-haiku-5-5'], 'a spending limit is not passed to the next provider');
  await assert.rejects(
    ask('small', Out, { job: 'topics', prompt: 'glaze?', maxTokens: 50 }, () => null),
    /no provider/,
  );
});
