// A model reads each change to core for anything personal the privacy check's patterns miss (SPEC.md, Layers): a
// paraphrase of someone's life, a real person, company or place, an operator's setting. It runs where the install's key
// and budget are (CI hands the owner's server the diff over SSM; a self-hoster's runs on theirs), on the cheapest tier
// that clears the bar, and fails closed without an approved `review` budget (src/llm/budget.ts). The same check runs
// before each commit: .githooks/pre-commit sends the staged diff to the server's review_change tool. The review also
// checks the added lines against the hashed private names (src/privacy.ts), whose key and list only the server holds,
// so a Mac's commit is checked against them too with no secret on the Mac.
//   node ci/review.ts <diff file>      exits 1 when it finds something, naming the lines
//   node ci/review.ts --check          a planted paraphrase must be found, and a clean change must pass
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { getBytes, s3Client } from '../src/archive/s3.ts';
import { dojoHome } from '../src/config.ts';
import { costUsd, inputOf, recordCall, requireBudget } from '../src/llm/budget.ts';
import { ask } from '../src/llm/models.ts';
import { deployBucket, HASHES, KEY, privateRuns } from '../src/privacy.ts';
import { loadSsmSecrets, secret } from '../src/secrets.ts';
import { COMPANIES, PEOPLE, PLACES } from '../test/world.ts';

const CHUNK = 30_000; // characters of change per call: about 8k tokens, so a whole tree's findings fit an answer
const MODEL = 'claude-haiku-5-5';
const Found = z.object({ found: z.array(z.object({ file: z.string(), why: z.string() })) });

const LAYERS = /## Layers[^]*?(?=\n## )/.exec(readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8'))?.[0] ?? '';
const SYSTEM = `You review a change to dojo's public core, which may hold only abstract code:\n\n${LAYERS}\n
List each added line ("+") that carries anything from a real person's life or an operator's private setting: a real
person, family member, company, place, device, account, health reading, money or decision, or a paraphrase of one ("the
owner's kiln ran forty degrees hot at the June firing"), even with no name. Fictional examples from test/world.ts, generic product
behaviour and public vendors (AWS, Google, Stripe) are fine. These names are invented (test/world.ts) and
never a finding, whole or in part, in any case, in text or in an id: ${[...PEOPLE, ...COMPANIES, ...PLACES].join(', ')}.
Any other person's first name, surname or full name in a test or a code comment is a finding, even alone.
Files under test/ tell an invented story of a pottery studio: its kilns, vendors, quotes and calls, and ids made of those words
(plaud:kiln), are fiction and never a finding. List only what you conclude is a finding, never what you checked and cleared.
Name only a file that appears in a "+++ b/" line. For each, give its file and why, naming the kind of
thing (a family member, a private reading) without repeating it: the answer is printed where others can read it. Return
{"found": []} when there is nothing.`;

/** The files whose added lines hold a hashed private name: none where the install keeps no hash key; a list the server
 * cannot read throws, so the review fails closed. */
async function hashedNames(change: string): Promise<{ file: string; why: string }[]> {
  const key = secret(...KEY);
  if (!key) return [];
  const list = new Set(
    (await getBytes(s3Client(), deployBucket(), HASHES)).toString('utf8').split('\n').filter(Boolean),
  );
  const files = new Set<string>();
  let file = '';
  for (const l of change.split('\n')) {
    if (l.startsWith('+++ b/')) file = l.slice(6);
    else if (l.startsWith('+') && privateRuns(key, list, l).length) files.add(file);
  }
  return [...files].map((f) => ({ file: f, why: 'a private name from the hashed list' })); // never the name: logs are public
}

/** What a change adds that is personal: only its added lines (and their "+++ b/" file names) are read, each line once: a
 * line a review passed (DOJO_HOME/review-passed, shared by the pre-commit hook and CI) is not paid for again. */
export async function review(change: string): Promise<{ file: string; why: string }[]> {
  const home = dojoHome(),
    kept = join(home, 'review-passed');
  const passed = new Set(existsSync(kept) ? readFileSync(kept, 'utf8').split('\n') : []);
  const added = (l: string) => l.startsWith('+') && !l.startsWith('+++ b/');
  const diff = change
    .split('\n')
    .filter((l) => l.startsWith('+++ b/') || (added(l) && !passed.has(inputOf(l))))
    .join('\n');
  const found = await hashedNames(change);
  for (let i = 0; i < diff.length; i += CHUNK) {
    const prompt = diff.slice(i, i + CHUNK),
      lines = prompt.split('\n').filter(added);
    if (!lines.length) continue;
    requireBudget(home, 'review', costUsd(MODEL, prompt.length / 3, 400));
    const a = await ask('small', Found, { job: 'review', system: SYSTEM, prompt, maxTokens: 4000 });
    if (!a) throw new Error('no usable answer, or this exact change was read already'); // fail closed: it does not land
    recordCall(home, 'review', a);
    found.push(...a.object.found);
    if (!a.object.found.length) appendFileSync(kept, lines.map(inputOf).join('\n') + '\n');
  }
  return found;
}

async function check() {
  const planted = await review(
    "+++ b/src/x.ts\n+// the owner's kiln ran forty degrees hot at the June firing, so refire the bowls\n",
  );
  const clean = await review('+++ b/src/x.ts\n+// a summary is rewritten only when its own inputs change\n');
  console.log(
    `planted paraphrase: ${planted.length ? 'found' : 'MISSED'}; clean change: ${clean.length ? 'FLAGGED' : 'passed'}`,
  );
  return planted.length > 0 && clean.length === 0;
}

/** The verdict as CI and the pre-commit hook print it: a line per finding, then the summary line. */
export const verdict = (found: { file: string; why: string }[]) =>
  [
    ...found.map((f) => `personal, in ${f.file}: ${f.why}`),
    found.length ? `review: ${found.length} found; the change does not land` : 'review: nothing personal',
  ].join('\n');

if (import.meta.main) {
  if (process.env.DOJO_SSM_SECRETS) await loadSsmSecrets(); // on the server: its model key
  const arg = process.argv[2];
  if (arg === '--check') process.exit((await check()) ? 0 : 1);
  const found = await review(readFileSync(arg!, 'utf8'));
  console.log(verdict(found));
  process.exit(found.length ? 1 : 0);
}
