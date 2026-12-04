// The privacy check (SPEC.md, Layers): the whole tree, on every commit, holds only abstract code. It fails on emails,
// phone numbers, home paths, Keychain reads, the id patterns and the private terms SPEC.md names (the terms kept in this
// install's configuration, never the repo), hashed private names (src/privacy.ts), and any person, company, place or
// reading in the tests that the invented world (test/world.ts) does not hold. gitleaks, for secrets, runs beside it.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateRuns } from '../src/privacy.ts';
import { secret } from '../src/secrets.ts';
import { COMPANIES, PEOPLE, PHRASES, PLACES, WORDS } from '../test/world.ts';

// Reserved for documentation (RFC 2606) and fiction: never a real person.
const ALLOWED_EMAIL =
  /@((?:[\w-]+\.)*example\.(com|org|net)|[\w.-]+\.(test|example|invalid)|anthropic\.com|users\.noreply\.github\.com)$/i;
const FICTIONAL_PHONE = /555[ .-]?01\d\d/;

/** SPEC.md's privacy block: `id: <pattern>` lines, the world file and the title of the term list in configuration. */
function specRules() {
  const block =
    /```privacy\n([^]*?)```/.exec(readFileSync(fileURLToPath(new URL('../SPEC.md', import.meta.url)), 'utf8'))?.[1] ??
    '';
  const lines = block.split('\n').map((l) => /^(\w+): (.+)$/.exec(l.trim()));
  const all = (k: string) => lines.filter((m) => m?.[1] === k).map((m) => m![2]);
  return {
    ids: all('id').map((p) => new RegExp(p, 'g')),
    world: all('world')[0],
    terms: all('terms')[0],
  };
}
const spec = specRules();

/** This repo's own GitHub address (github.com/<owner>/), the one public place a private term may sit inside. */
function ownAddress(): RegExp[] {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: 'pipe' });
    const owner = /github\.com[/:]([\w-]+)\//.exec(url)?.[1];
    return owner ? [new RegExp(`github\\.com/${owner}/`, 'gi')] : [];
  } catch {
    return []; // no remote (a bare checkout): no exception
  }
}
const allowed = ownAddress();

const RULES: [string, RegExp][] = [
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['phone', /(?<![\d.])(?:\+?1[ .-]?)?\(?[2-9]\d{2}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)/g],
  ['home path', /\/(?:Users|home)\/(?!runner\b|user\b|me\b)[a-z][\w.-]+/g],
  ['keychain', /\b(?:find|dump|add|delete)-(?:generic|internet)-password\b|\b(?:dump|unlock)-keychain\b/g],
  ...spec.ids.map((re): [string, RegExp] => ['id', re]),
];

/** The install's private terms: CI's from Parameter Store, the owner's from the vault, a customer's from their DOJO_HOME. */
function privateTerms(): string[] {
  const local = join(homedir(), '.dojo', 'pii-terms.txt');
  const raw = [secret('PII_TERMS', spec.terms) ?? '', existsSync(local) ? readFileSync(local, 'utf8') : ''].join('\n');
  return raw
    .split('\n')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 4);
}

// The invented world: a capitalized pair in a test names someone only if the world does.
const WORLD = new Set([...PEOPLE, ...COMPANIES, ...PLACES, ...PHRASES]);
const outsideWorld = (line: string) =>
  [...line.matchAll(/\b[A-Z][a-z]+ [A-Z][a-z]+\b/g)].map((m) => m[0]).filter((n) => !WORLD.has(n));

// Deny by default: a capitalized word in a test or a code comment is a name unless the world declares it (its names, and
// WORDS: the vendors, products and plain words the repo uses) or the repo's own text uses it lowercase, as a word
// ("Lunch" is "lunch" somewhere; plain endings count, so "Adding" is "add"). A first name alone ("Renée") is caught.
const DECLARED = new Set([...WORLD, ...WORDS].flatMap((n) => n.split(' ')));
const ENDINGS = ['ing', 'ed', 'es', 's', 'ly', 'er', 'd'];
let vocabulary = new Set<string>();
const lowercase = (w: string) =>
  [
    w,
    ...ENDINGS.filter((e) => w.endsWith(e)).flatMap((e) => [w.slice(0, -e.length), w.slice(0, -e.length) + 'e']),
  ].some((s) => vocabulary.has(s));
const undeclared = (text: string) =>
  [...text.matchAll(/(?<![\p{L}\p{N}_])\p{Lu}\p{Ll}{2,}(?![\p{L}\p{N}_])/gu)]
    .map((m) => m[0])
    .filter((w) => !DECLARED.has(w) && !DECLARED.has(w.replace(/s$/, '')) && !lowercase(w.toLowerCase()));
/** A line's comment, by the file's syntax; none in prose files (docs are read by the model review). */
const commentOf = (file: string, line: string) =>
  /\.(ts|mjs|js)$/.test(file)
    ? (/(?:^|\s)\/\/(.*)|^\s*\/?\*+(.*)/.exec(line)?.slice(1).join(' ') ?? '')
    : /\.(sh|tf|yml|py)$|^\.githooks\//.test(file)
      ? (/(?:^|\s)#(.*)/.exec(line)?.[1] ?? '')
      : '';

const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter(
    (f) =>
      f &&
      existsSync(f) &&
      statSync(f).isFile() &&
      !/\.(png|jpg|gif|ico|woff2?)$/i.test(f) &&
      f !== 'package-lock.json',
  );

const terms = privateTerms();
// Hashed private names (see src/privacy.ts): the key and the list come from AWS in CI; locally from the environment.
const key = process.env.PII_KEY ?? '',
  listFile = process.env.PII_HASHES_FILE ?? '';
const hashed =
  key && listFile && existsSync(listFile)
    ? new Set(readFileSync(listFile, 'utf8').split('\n').filter(Boolean))
    : new Set<string>();
if (process.env.PII_REQUIRED === '1' && !hashed.size) {
  console.error('PII scan: no hashed private names to check against; refusing to pass');
  process.exit(1);
}
const texts = new Map(tracked.map((f) => [f, readFileSync(f, 'utf8')]));
vocabulary = new Set(
  [...texts.values()].flatMap((t) => [...t.matchAll(/(?<=^|[\s("'`])\p{Ll}+(?=$|[\s,.;:!?)"'`])/gmu)].map((m) => m[0])),
);
const hits: string[] = [];
for (const [file, text] of texts) {
  const test = file.startsWith('test/') && file !== spec.world;
  text.split('\n').forEach((line, i) => {
    for (const [name, re] of RULES) {
      for (const m of line.matchAll(re)) {
        if (name === 'email' && ALLOWED_EMAIL.test(m[0])) continue;
        if (name === 'phone' && FICTIONAL_PHONE.test(m[0])) continue;
        hits.push(`${file}:${i + 1} ${name}: ${m[0]}`);
      }
    }
    const lower = allowed.reduce((l, re) => l.replace(re, ' '), line).toLowerCase(); // its own address, out
    for (const t of terms) if (lower.includes(t)) hits.push(`${file}:${i + 1} private term`); // never printed: logs may be public
    if (hashed.size && privateRuns(key, hashed, lower).length) hits.push(`${file}:${i + 1} private name`);
    if (test)
      for (const _ of outsideWorld(line)) hits.push(`${file}:${i + 1} not in the invented world (test/world.ts)`);
    if (file !== spec.world)
      for (const _ of undeclared(test ? line : commentOf(file, line)))
        hits.push(`${file}:${i + 1} a name not declared in test/world.ts`); // never printed: logs may be public
  });
}

if (hits.length) {
  console.error(`PII scan failed (${hits.length}):\n` + hits.slice(0, 50).join('\n'));
  process.exit(1);
}
console.log(`pii ok: ${tracked.length} files, ${terms.length} private terms, ${hashed.size} hashed names`);
