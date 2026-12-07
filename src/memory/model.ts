import { z } from 'zod';
import { costUsd, requireBudget, recordCall } from '../llm/budget.ts';
import { ask } from '../llm/models.ts';
import type { Facet } from './facets.ts';
import type { Done } from './engine.ts';

export type MemoryInput = {
  kind: string;
  facet: Facet;
  name: string;
  evidence: string;
  previous: string | null;
  asOf: string | null;
  extra?: string;
};
export type MemoryOutput = {
  memory: string;
  model: string;
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
} | null;
/** check: how much new material changes a summary (triage below); a model without one always rewrites. */
export type MemoryModel = { write(i: MemoryInput): Promise<MemoryOutput>; check?: Check };
export type Check = (home: string, i: MemoryInput, d: Done) => Promise<Change>;

export const Out = z.object({ memory: z.string() });
/** The facet's model picks the tier (its fallbacks follow); max_tokens leaves room for the thinking. */
const tierOf = (f: Facet) =>
  f.model === 'claude-opus-5-5' ? 'top' : f.model === 'claude-sonnet-5-5' ? 'large' : 'small';

// Update rules adapted from gbrain's enrich skill (MIT): change the compiled truth only when
// the new signal materially changes the picture; one data point is not a pattern; no boilerplate in gaps.
export function memoryPrompt(i: MemoryInput): string {
  const who = i.kind === 'owner' ? 'the user themself' : `the ${i.kind} "${i.name}"`;
  return [
    i.previous && !i.asOf
      ? `Update the working memory for ${who}: ${i.facet.ask}. Below are the current memory and the material that arrived since it was written.`
      : `Write the working memory for ${who}${i.asOf ? ` as it stood on ${i.asOf}` : ''}: ${i.facet.ask}.`,
    `At most ${i.facet.words} words, plain sentences, present tense${i.asOf ? ' as of that date' : ''}. After each claim from the sources, cite it by the source's own label in brackets, e.g. [a1b2c3]; use only labels that appear below. A claim from the standing statements is their word: say so ("they said on Nov 21 that …") and give it no bracket label.`,
    "State only what the sources support; when they conflict, the newer wins. A thread's goal says what it was for: weigh what it settled over what it passed through.",
    i.previous && !i.asOf
      ? 'Change the current memory only where the new material materially changes the picture; if it does not, return the current memory unchanged. Keep every claim it does not change, with its citation labels; drop nothing only because the new material does not mention it.'
      : '',
    'One mention is a data point, not a pattern: say "once" rather than "usually". Where the sources say nothing, write nothing; no filler.',
    'When the owner corrects something in a thread, their newest correction is the truth: replace the old claim with it.',
    i.extra
      ? `\nStanding statements by the user (the memory must honor every one; they outrank everything else):\n${i.extra}`
      : '',
    i.previous && !i.asOf ? `\nCurrent memory:\n${i.previous}` : '',
    `\n${i.previous && !i.asOf ? 'New material' : 'Sources'}:\n${i.evidence || '(none: only the standing statements changed)'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** The facet's tier (Haiku-level entities, Sonnet-level judgment), falling back across providers; an unfitting reply changes nothing. */
export function anthropicMemoryModel(): MemoryModel {
  return {
    check: triage,
    async write(i) {
      const o = { job: 'dream', maxTokens: 16000, prompt: memoryPrompt(i), effort: i.facet.effort };
      const a = await ask(tierOf(i.facet), Out, o);
      return a && { ...a.object, model: a.model, usage: a.usage }; // null: the subject stays stale and retries
    },
  };
}

// Triage. Most new material changes nothing that matters: a calendar invite repeats, a thread restates what the summary
// says. Before an Opus or Sonnet writer rewrites a summary, Haiku reads the summary and what is new and says how much it
// changes: nothing (the material is marked read, no rewrite), a little (Haiku writes the update) or materially (the
// tier's writer does). A first summary or a new correction from the owner skips the check.
export type Change = 'none' | 'minor' | 'material';
const Triage = z.object({
  change: z
    .enum(['none', 'minor', 'material'])
    .describe(
      'none: nothing an agent needs; minor: a detail to add or update; material: the state, a decision, a relationship or an open question changed',
    ),
});
const SYSTEM =
  'You decide whether new material changes a summary that AI agents rely on. Answer "none" when it repeats or adds nothing an agent needs, "minor" for a small fact or date to add, "material" when the current state, a decision, a relationship, a plan or an open question changed, or the summary is now wrong.';

export async function triage(home: string, input: MemoryInput, done: Done, judge = ask): Promise<Change> {
  if (!input.previous || !done.prev.includes(done.tag)) return 'material'; // a Haiku-tier summary too: new material that changes nothing must not rewrite it
  requireBudget(home, 'dream', costUsd('claude-haiku-5-5', 12000, 50));
  const a = await judge('small', Triage, {
    job: 'dream',
    maxTokens: 300,
    system: SYSTEM,
    prompt: `Current summary:\n${input.previous}\n\nNew material:\n${input.evidence}`,
  });
  if (!a) return 'material';
  recordCall(home, 'dream', a, { kind: 'triage', change: a.object.change });
  return a.object.change;
}

/** A minor change is Haiku's to write. */
export const minorWriter = (f: Facet): Facet => ({ ...f, model: 'claude-haiku-5-5', effort: 'high' });
