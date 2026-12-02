// Private names never enter the repo. The server keeps keyed hashes (HMAC, key in Parameter Store) of every name worth
// protecting: people the owner has dealt with and their own settings. CI hashes every run of one to
// three words in the repo the same way and fails on a match. The list says nothing without the key.
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { putObject } from './archive/s3.ts';
import { owner } from './config.ts';
import { kv, setKv, type Sql } from './index/db.ts';
import { sendTelegram } from './notify/digest.ts';
import { secret } from './secrets.ts';

export const KEY = ['DOJO_PII_KEY', 'PII hash key'] as const;
export const HASHES = 'ci/pii-hashes.txt'; // in the deploy bucket, where CI reads it

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z]+/g, ' ')
    .trim();
export const hash = (key: string, words: string) =>
  createHmac('sha256', key).update(words).digest('base64url').slice(0, 12);

// Real people only: a two-word name seen twice that also has a phone number (texted, called or a contact). Mail-only
// senders ("Google Calendar"), companies and places are mostly public names the code rightly mentions (GitHub, Google):
// on the first list they flagged most of MAP.md and blocked every ship.
const NAMES = `select 'people' kind, p.name from people p where p.name like '% %' and (p.sessions >= 2 or p.me)
  and exists (select 1 from person_ids i where i.person_id = p.id and i.kind = 'phone')`;

/** Every name worth protecting: people the owner has a number for and has dealt with twice, and every text setting of theirs. */
export async function privateNames(sql: Sql): Promise<string[]> {
  const o = owner();
  // A contact saved as "Billing -" is one word once punctuation goes: a person's name is two words or more.
  const people = (await sql.query<{ name: string }>(NAMES)).rows
    .map((r) => r.name)
    .filter((n) => norm(n).includes(' '));
  return [...people, ...Object.values(o).filter((s): s is string => typeof s === 'string')];
}

/** What the list should hold, by kind (counts only), and what was last published: a short list shows why. */
export async function namesStatus(sql: Sql): Promise<string> {
  const by = (
    await sql.query<{ kind: string; n: number }>(`select kind, count(*)::int n from (${NAMES}) x group by 1 order by 1`)
  ).rows;
  const last = (await kv(sql, 'private_names')) ?? 'never';
  const found = await kv(sql, 'private_names_found');
  return `Private names for the repo check: ${by.map((r) => `${r.kind} ${r.n}`).join(', ') || 'none in the index'}; last published: ${last}; in the shipped code: ${found === undefined ? 'not scanned yet' : found || 'none'}`;
}

export const hashesOf = (key: string, names: string[]) =>
  [
    ...new Set(
      names
        .map(norm)
        .filter((n) => n.length >= 4)
        .map((n) => hash(key, n)),
    ),
  ].sort();

/** Runs of one to three words in a line whose hash is on the list. */
export function privateRuns(key: string, list: Set<string>, line: string): string[] {
  const w = norm(line).split(' ').filter(Boolean),
    out: string[] = [];
  for (let i = 0; i < w.length; i++)
    for (let n = 1; n <= 3 && i + n <= w.length; n++) {
      const run = w.slice(i, i + n).join(' ');
      if (run.length >= 4 && list.has(hash(key, run))) out.push(run);
    }
  return out;
}

/** The deploy bucket sits beside the archive bucket (both named per account in infra/server/main.tf). */
export const deployBucket = () => (process.env.DOJO_S3_BUCKET ?? '').replace(/^dojo-archive-/, 'dojo-deploy-');

/** Nightly on the server: publish the list for CI. Needs the key; without one there is nothing to publish. */
export async function publishHashes(sql: Sql, bucket: string): Promise<number> {
  const key = secret(...KEY);
  if (!key) throw new Error('no PII hash key in Parameter Store');
  const list = hashesOf(key, await privateNames(sql));
  await setKv(sql, 'private_names', `${list.length} on ${new Date().toISOString().slice(0, 16)}Z`);
  await putObject(bucket, HASHES, list.join('\n') + '\n', 'text/plain');
  await watchShipped(sql, key, new Set(list));
  return list.length;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = /(^|\/)(node_modules|\.git)(\/|$)|\.(png|jpe?g|gif|ico|woff2?|gz)$|package-lock\.json$/;

/** Every line of the code at `root` that holds a name on the list: file:line, never the name. */
export function scanTree(key: string, list: Set<string>, root = ROOT): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name),
        rel = relative(root, p);
      if (SKIP.test(rel)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && statSync(p).size < 2e6)
        readFileSync(p, 'utf8')
          .split('\n')
          .forEach((l, i) => {
            if (privateRuns(key, list, l).length) out.push(`${rel}:${i + 1}`);
          });
    }
  };
  walk(root);
  return out;
}

/**
 * CI blocks a push that adds a private name. This catches the rest: a name already in the code that a newer list
 * covers, or one shipped while CI could not read the list. The server scans the code it runs at every publish; any hit
 * shows in archive_status and reaches the owner on Telegram whenever the set changes, until it is fixed.
 */
async function watchShipped(sql: Sql, key: string, list: Set<string>) {
  const found = scanTree(key, list).join(', ');
  const before = (await kv(sql, 'private_names_found')) ?? '';
  await setKv(sql, 'private_names_found', found);
  if (!found || found === before) return;
  await sendTelegram(`Private names in the shipped dojo code, to remove: ${found.slice(0, 1500)}`).catch((e) =>
    console.error(`privacy: Telegram alert not sent (${(e as Error).message}); archive_status still shows it`),
  );
}
