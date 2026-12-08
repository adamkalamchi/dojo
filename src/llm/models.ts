// Every paid model call names a tier, not a model. A tier is an ordered list across providers, the cheapest that
// does the job first; when a provider refuses (usage limit, outage, dropped connection) the next one answers. Built
// on the Vercel AI SDK (Apache-2.0), so one call shape works for Claude, Grok, Gemini and OpenAI. Spend is priced for the
// model that actually answered.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createXai } from '@ai-sdk/xai';
import { APICallError, generateText, LoadAPIKeyError, NoObjectGeneratedError, Output, RetryError } from 'ai';
import type { LanguageModel } from 'ai';
import type { z } from 'zod';
import { dojoHome, owner } from '../config.ts';
import { secret } from '../secrets.ts';
import { BudgetError, inputOf, keep, kept, paidInputs, recordCall, type PRICES } from './budget.ts';

/** Any model id from the four providers (its prefix names the provider); the priced ones are in PRICES. */
export type Model = keyof typeof PRICES | (string & {});
export const TIERS = {
  // the product's order: Anthropic, then xAI, then Google, OpenAI last; the `providers` setting chooses and orders them
  small: ['claude-haiku-5-5', 'grok-4.20-0309-non-reasoning', 'gemini-3.8-flash', 'gpt-5.4-mini'],
  large: ['claude-sonnet-5-5', 'grok-4.7', 'gemini-3.8-flash', 'gpt-5.4'],
  top: ['claude-opus-5-5', 'grok-4.7', 'gemini-3.8-flash', 'gpt-5.4'],
} as const satisfies Record<string, readonly (keyof typeof PRICES)[]>;
export type Tier = keyof typeof TIERS;

const KEYS = {
  claude: ['ANTHROPIC_API_KEY', 'Anthropic API key'],
  grok: ['XAI_API_KEY', 'xAI API key'],
  gemini: ['GOOGLE_AI_API_KEY', 'Google AI API key'],
  gpt: ['OPENAI_API_KEY', 'OpenAI API key'],
} as const;
const MAKE = { claude: createAnthropic, grok: createXai, gemini: createGoogleGenerativeAI, gpt: createOpenAI };

const connected = new Map<Model, LanguageModel | null>(); // a key is looked up once per process, "none" included

/** The model for an id, or null when its provider has no key on this machine. */
function connect(id: Model): LanguageModel | null {
  if (connected.has(id)) return connected.get(id)!;
  const p = id.split('-')[0] as keyof typeof KEYS;
  if (!KEYS[p]) return null; // not one of the four providers
  const apiKey = secret(KEYS[p][0], KEYS[p][1]);
  const m = apiKey ? MAKE[p]({ apiKey })(id) : null;
  connected.set(id, m);
  return m;
}

class NoProvider extends Error {}

/** A tier's models from the providers the install lists, in its order (`providers`: "claude", "grok", "gemini", "gpt"). */
const inOrder = (ids: readonly Model[], o = (owner().providers as string[] | undefined) ?? []) =>
  o.length ? o.flatMap((p) => ids.filter((id) => id.startsWith(`${p}-`))) : ids;
const PER_CALL_MS = 600_000; // a hung provider gives way to the next one; the longest reply (16,000 tokens) fits

/** The provider refused the call itself (HTTP error, network, timeout, no key), as opposed to a reply that did not fit. */
export const refused = (e: unknown) =>
  APICallError.isInstance(e) ||
  RetryError.isInstance(e) ||
  LoadAPIKeyError.isInstance(e) ||
  e instanceof NoProvider ||
  (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError'));

/** A refusal for money (a spending limit or no credit left) stops the job: a budget spans every provider, so the
 * next one never takes it over. An outage still goes to the next provider. */
const capped = (e: unknown) => /usage limit|spend(ing)? limit|credit|billing|quota/i.test(String(e));

/** How hard each provider thinks. Filing and checks need little (low, the default); summaries are the memory itself (high). */
export type Effort = 'low' | 'medium' | 'high';
const think = (e: Effort) => ({
  anthropic: { effort: e },
  openai: { reasoningEffort: e },
  google: { thinkingConfig: { thinkingLevel: e === 'medium' ? 'high' : e } },
}); // xAI: its non-reasoning model

export type Usage = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
export type Answer<T> = { object: T; model: Model; usage: Usage; input?: string };

/** A file the model reads beside the prompt: a PDF or an image, as bytes. */
export type Attachment = { data: Uint8Array; mediaType: string };
/** `job`: the budget the call spends from, so a reply that does not fit is counted there too. */
type Ask = { job: string; system?: string; prompt: string; maxTokens: number; effort?: Effort; files?: Attachment[] };

/** One model's structured answer, priced by what it used. Throws when the provider refuses or the reply does not fit. */
async function askModel<T>(model: LanguageModel, id: Model, schema: z.ZodType<T>, o: Ask): Promise<Answer<T>> {
  const instructions = o.system && {
    role: 'system' as const,
    content: o.system,
    providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' as const } } },
  }; // cached on Claude
  const r = await generateText({
    model,
    output: Output.object({ schema }),
    maxOutputTokens: o.maxTokens,
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(PER_CALL_MS),
    providerOptions: think(o.effort ?? 'low'),
    ...(instructions && { instructions }),
    ...(o.files?.length
      ? {
          messages: [
            {
              role: 'user' as const,
              content: [
                ...o.files.map((f) => ({ type: 'file' as const, data: f.data, mediaType: f.mediaType })),
                { type: 'text' as const, text: o.prompt },
              ],
            },
          ],
        }
      : { prompt: o.prompt }),
  });
  return {
    object: r.output as T,
    model: id,
    usage: {
      input: r.usage.inputTokens ?? 0,
      output: r.usage.outputTokens ?? 0,
      cacheRead: r.usage.inputTokenDetails?.cacheReadTokens ?? 0,
      cacheWrite: r.usage.inputTokenDetails?.cacheWriteTokens ?? 0,
    },
  };
}

/** A failed call is billed all the same: its spend goes on the job's log with why, where budgets see it and stop a job
 * that keeps failing (budget.ts). A call given up on is priced at its most, as its bill is unknown. */
function failed(id: Model, o: Ask, e: unknown, input?: string) {
  const end = NoObjectGeneratedError.isInstance(e) ? e : undefined,
    u = end?.usage;
  const late = e instanceof Error && /Abort|Timeout/.test(e.name);
  const usage = late
    ? { input: o.prompt.length / 4, output: o.maxTokens }
    : { input: u?.inputTokens ?? 0, output: u?.outputTokens ?? 0 };
  const kind = late ? 'timeout' : end?.finishReason === 'length' ? 'cut off' : 'unfit';
  if (u || late) recordCall(dojoHome(), o.job, { model: id, usage, input }, { kind });
}

/**
 * The first model in the tier that answers. A malformed reply is null (no answer: the caller moves on); when every
 * provider refuses, the last refusal is thrown, so the caller stops and asks again later.
 */
export async function ask<T>(tier: Tier, schema: z.ZodType<T>, o: Ask, use = connect): Promise<Answer<T> | null> {
  const home = dojoHome(),
    input = o.files?.length ? undefined : inputOf([o.system, o.prompt]); // a file's reader keeps each reading once
  const again = input && kept<Answer<T>>(home, 'answers', input);
  if (again) return { ...again, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }; // asked before: the paid answer, free
  if (input && paidInputs(home, o.job).has(input)) return null; // paid for and unanswered: not paid again
  let last: unknown = new NoProvider(`models: no provider in "${tier}" has a key`);
  for (const id of inOrder(TIERS[tier])) {
    const model = use(id);
    if (!model) continue;
    try {
      const a = { ...(await askModel(model, id, schema, o)), input };
      return input ? keep(home, 'answers', input, a) : a;
    } catch (e) {
      failed(id, o, e, input);
      if (!refused(e)) return null;
      if (capped(e))
        throw new BudgetError(`${id} reached its spending limit, so no other provider takes the job: ${e}`);
      last = e;
    }
  }
  throw last;
}
