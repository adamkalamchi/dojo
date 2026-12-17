// A second, independent reader of each change, before it lands: the author's own tests share the author's blind spots,
// and the bugs that reached customers were ones a reader given only the code would have asked about (a failure path, a
// large input, a step taken out of order). It reads the change with its surrounding lines against the house rules
// (CLAUDE.md) and blocks only on a defect it can name a concrete failure for; style is the other gates' job, and a
// trade-off the change already names and accepts, or one it judges fine itself, is shown as a note that does not
// block. It runs with the privacy review (review.ts), on the same server, key and `review` budget. Text before the
// first file's diff is read as the author's note; a finding the author holds is wrong is argued to the reviewer (there,
// or in a comment in the code saying why), never around it. A reply that never came (a cut-off, a timeout) warns and
// does not block: the answer to an identical input is never paid for twice (src/llm/models.ts), so blocking would hold
// that change for good.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { dojoHome } from '../src/config.ts';
import { costUsd, recordCall, requireBudget } from '../src/llm/budget.ts';
import { ask } from '../src/llm/models.ts';

const CHUNK = 150_000; // characters of change per call, cut between files
const MODEL = 'claude-opus-5-5';
const MAX_OUT = 16_000; // the longest reply a call allows (src/llm/models.ts): a long list is not cut off
const Found = z.object({ found: z.array(z.object({ file: z.string(), why: z.string(), blocks: z.boolean() })) });

const RULES = readFileSync(new URL('../CLAUDE.md', import.meta.url), 'utf8');
const SYSTEM = `You are an independent reviewer of a change to dojo, a product whose customers' servers run this code
unattended. The house rules:\n\n${RULES}\n
Read the diff ("+" added, "-" removed, the rest surrounding code) and list each defect it adds that would really happen:
wrong or lost data, a crash or hang, a leak of a customer's data, a customer stuck or charged wrongly, a failure left
silent, an unbounded cost, or work that does not do what its own comments say. For each, think of the concrete input or
state that triggers it (a large or empty input, a failure of a network call, a step out of order, a retry, two at once).
A broken house rule above is a defect too. Never list style, naming, a missing test or a guess you cannot tie to a
trigger, and never something the surrounding lines already handle. Name only a file from a "+++ b/" line. For each give
its file and why: the trigger, then what goes wrong, in one or two sentences, and blocks: true. Give blocks: false, a
note that does not hold the change, only to what you yourself judge acceptable after all, or to a cost, speed or retry
trade-off the author's note or a comment in the change already names and accepts, when nothing is lost, broken or
charged past an approved budget. A defect you are unsure of still blocks. Return {"found": []} when there is none.`;

/** The author's note, then the change in pieces that each fit one call, cut where a file's diff begins (a file too
 * large for one call goes in several, all of it read). */
function pieces(change: string): { note: string; parts: string[] } {
  const [note, ...files] = change.split(/(?=^diff --git )/m);
  if (!files.length) return { note: '', parts: [note] };
  const parts = [''];
  for (const file of files)
    for (let i = 0; i < file.length; i += CHUNK) {
      const bit = file.slice(i, i + CHUNK);
      if (parts.at(-1)!.length + bit.length > CHUNK) parts.push('');
      parts[parts.length - 1] += bit;
    }
  return { note, parts };
}

/** The defects a change adds, each with its file and its trigger; its pieces are read at once, so a large change still
 * answers within the pre-commit hook's wait. */
export async function bugs(change: string): Promise<{ file: string; why: string; blocks: boolean }[]> {
  const home = dojoHome(),
    { note, parts } = pieces(change);
  const read = async (part: string) => {
    const prompt = note ? `The author's note:\n${note}\n\n${part}` : part;
    requireBudget(home, 'review', costUsd(MODEL, (SYSTEM.length + prompt.length) / 3, MAX_OUT));
    const a = await ask('top', Found, { job: 'review', system: SYSTEM, prompt, maxTokens: MAX_OUT });
    if (!a) return (console.warn('bug review: no answer for part of this change; that part is not blocked'), []);
    recordCall(home, 'review', a);
    return a.object.found;
  };
  return (await Promise.all(parts.filter((p) => p.trim()).map(read))).flat();
}
