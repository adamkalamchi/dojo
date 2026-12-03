// A name the cleaning could not settle is looked up on the web with the words the record ties to it (their company,
// role, place). The name in the results that sounds like what was heard, and recurs most, is taken.
import { braveSearch } from '../act/web.ts';
import { soundAlike } from './who.ts';

const MOST = 5; // lookups per record: each is a paid search
const NAME = /\p{Lu}[\p{L}'’-]+(?:\s+\p{Lu}[\p{L}'’-]+)*/gu;

const words = (s: string) => s.split(/\s+/);
/** Every heard word of three letters or more sounds like one of the name's (the same name is no correction: clean.ts). */
const soundsLike = (heard: string, name: string) =>
  words(heard).every((w) => w.length < 3 || words(name).some((n) => soundAlike(w, n)));
/** The runs of a capitalized span as long as the heard name, or one word longer (a middle or second surname). */
const runs = (span: string, k: number) =>
  [k, k + 1].flatMap((n) => words(span).flatMap((_, i, w) => (i + n <= w.length ? [w.slice(i, i + n).join(' ')] : [])));

/** The name one search settles: heard in at least two results, the most often seen; null when none is, undefined with no key. */
async function lookup(u: { heard: string; about: string }) {
  const hits = await braveSearch(`${u.heard} ${u.about}`);
  if (!hits) return undefined;
  const seen = new Map<string, number>(),
    k = words(u.heard).length;
  for (const run of hits.flatMap((h) => `${h.title}. ${h.description}`.match(NAME) ?? []).flatMap((s) => runs(s, k)))
    if (soundsLike(u.heard, run)) seen.set(run, (seen.get(run) ?? 0) + 1);
  const [name, n] = [...seen].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0] ?? [];
  return name && n >= 2 ? name : null;
}

/** The names the web settles; a refused or keyless search leaves the rest as heard. */
export async function webNames(unsure: { heard: string; about: string }[]): Promise<{ heard: string; name: string }[]> {
  const found: { heard: string; name: string }[] = [];
  try {
    for (const u of unsure.slice(0, MOST)) {
      const name = await lookup(u);
      if (name === undefined) break;
      if (name) found.push({ heard: u.heard, name });
    }
  } catch {
    // a refused search is not worth losing the cleaning over: those names stay as heard, and the card is still written
  }
  return found;
}
