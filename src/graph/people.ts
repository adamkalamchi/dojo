import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Sql } from '../index/db.ts';
import { secretList } from '../secrets.ts';
import { rebuildEntities } from './entities.ts';
import { ownNames } from './names.ts';
import { normPhone } from './identifiers.ts';
import { exportRecords, type ErRecord } from './records.ts';
import { imessageNames } from '../index/normalize/imessage.ts';
import { savePeople, type Row } from './people-save.ts';

const SCORER = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'er', 'score.py');

function python(): string {
  const p = [process.env.DOJO_PY, join(homedir(), '.dojo', 'py', 'bin', 'python'), '/opt/dojo/py/bin/python'].find(
    (x) => x && existsSync(x),
  );
  if (!p) throw new Error('people: no Python with Splink (set DOJO_PY or create ~/.dojo/py from er/requirements.txt)');
  return p;
}

/** Score every candidate pair with Splink (er/score.py), awaited: the server keeps answering while it runs. */
async function score(records: ErRecord[]): Promise<Pair[]> {
  const dir = mkdtempSync(join(tmpdir(), 'dojo-er-'));
  try {
    const input = join(dir, 'records.jsonl');
    writeFileSync(input, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    await promisify(execFile)(python(), [SCORER, input, join(dir, 'out')], { timeout: 30 * 60 * 1000 }); // a failure carries its stderr
    return readFileSync(join(dir, 'out', 'pairs.csv'), 'utf8')
      .trim()
      .split('\n')
      .slice(1)
      .filter(Boolean)
      .map((l) => l.split(','))
      .map(([a, b, p]) => ({ a, b, p: Number(p) }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Pair scores from the scorer, and the owner's labels (final: they override any score). */
type Pair = { a: string; b: string; p: number };
type Labels = { same: [string, string][]; different: [string, string][] };

const LINK = 0.95; // link at or above
const REVIEW = 0.5; // ask the owner between REVIEW and LINK

/**
 * Greedy clustering, strongest evidence first. The owner's "same" pairs join first; no join ever
 * puts two records the owner called different into one cluster, however strong the scores.
 */
function cluster(ids: string[], pairs: Pair[], labels: Labels) {
  const parent = new Map(ids.map((i) => [i, i]));
  const members = new Map(ids.map((i) => [i, new Set([i])]));
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const apart = new Map<string, Set<string>>();
  for (const [a, b] of labels.different) {
    if (!parent.has(a) || !parent.has(b)) continue;
    apart.set(a, (apart.get(a) ?? new Set()).add(b));
    apart.set(b, (apart.get(b) ?? new Set()).add(a));
  }
  const conflict = (ra: string, rb: string) =>
    [...members.get(ra)!].some((x) => [...(apart.get(x) ?? [])].some((y) => members.get(rb)!.has(y)));
  const join = (a: string, b: string) => {
    const ra = find(a),
      rb = find(b);
    if (ra === rb || conflict(ra, rb)) return;
    parent.set(rb, ra);
    for (const x of members.get(rb)!) members.get(ra)!.add(x);
    members.delete(rb);
  };
  for (const [a, b] of labels.same) if (parent.has(a) && parent.has(b)) join(a, b);
  const sorted = [...pairs].filter((x) => parent.has(x.a) && parent.has(x.b)).sort((x, y) => y.p - x.p);
  for (const x of sorted) if (x.p >= LINK) join(x.a, x.b);
  const review = sorted.filter((x) => x.p >= REVIEW && x.p < LINK && find(x.a) !== find(x.b));
  return { groups: [...members.values()].map((s) => [...s]), review };
}

/** The owner's own addresses: declared, never matched. */
function ownerIdentifiers(): Set<string> {
  const declared = secretList('DOJO_OWNER_IDS', 'Dojo owner identifiers');
  const ids = declared.length ? declared : secretList('', 'Dojo Google accounts');
  return new Set(ids.map((s) => (s.includes('@') ? s.toLowerCase() : normPhone(s))).filter((s): s is string => !!s));
}

/**
 * The owner's same/different decisions, from both places they live (identity labels, and same_as /
 * not_same_as links on people or old-system ids), mapped to the records that hold their identifiers.
 * For any pair the newest decision wins.
 */
const valuesOf = (
  end: string,
) => `(select value from person_ids where person_id in (substr(${end}, 8), (select new from person_redirects where 'person:' || old = ${end}))
  and ${end} like 'person:%' union all select value from legacy_ids where old = ${end})`; // a person merged away since also reaches the one it became
async function labels(sql: Sql, holder: Map<string, string>): Promise<Labels> {
  const rows = (
    await sql.query<{ kind: string; a: string; b: string }>(
      `select kind, a, b, at from person_labels
     union all
     select case f.rel when 'same_as' then 'same' else 'different' end, ia.value, ib.value, f.at from edge_facts f
       join lateral ${valuesOf('f.src')} ia on true join lateral ${valuesOf('f.dst')} ib on true
     where f.rel in ('same_as', 'not_same_as') and f.by = 'owner' and f.removed_at is null
     order by at`,
    )
  ).rows;
  const decided = new Map<string, { kind: string; pair: [string, string] }>();
  for (const r of rows) {
    const [a, b] = [holder.get(r.a), holder.get(r.b)];
    if (!a || !b || a === b) continue;
    const pair = (a < b ? [a, b] : [b, a]) as [string, string];
    decided.set(pair.join('|'), { kind: r.kind, pair }); // later rows (newer decisions) replace earlier ones
  }
  const pick = (k: string) => [...decided.values()].filter((d) => d.kind === k).map((d) => d.pair);
  return { same: pick('same'), different: pick('different') };
}

/** Rebuild people: Splink scores, code clusters under the owner's labels, borderline pairs go to review. */
export async function rebuildPeople(sql: Sql, owner = ownerIdentifiers()): Promise<number> {
  if (!owner.size && (await sql.query('select 1 from people where me')).rows.length)
    // a CLI run without secrets would drop the owner
    throw new Error(
      'people: no owner identifiers (on the server run with DOJO_SSM_SECRETS=1); refusing to rebuild without the owner',
    );
  const records = await exportRecords(sql, owner);
  const holder = new Map<string, string>();
  for (const r of records) for (const v of [...r.emails, ...r.phones]) if (!holder.has(v)) holder.set(v, r.unique_id);
  const clusters = cluster(
    records.map((r) => r.unique_id),
    records.length > 1 ? await score(records) : [],
    await labels(sql, holder),
  );
  const n = await writePeople(sql, records, clusters, owner);
  await rebuildEntities(sql); // companies, places and edges follow people
  await imessageNames(sql, null); // texts and threads read with the names people now have
  await dropOrphanSummaries(sql);
  return n;
}

/** Stable id from the cluster's smallest record key (records are unique; identifiers can be shared). */
const idOf = (keys: string[]) =>
  'p_' +
  createHash('sha256')
    .update([...keys].sort()[0] ?? 'none')
    .digest('hex')
    .slice(0, 16);

/** Every name the records go by, best first: a real two-part name beats an initial or an email handle. */
const namesOf = (rs: ErRecord[]) =>
  [...new Set(rs.map((r) => r.full_name).filter((n): n is string => !!n))].sort(
    (x, y) => Number(y.includes(' ')) - Number(x.includes(' ')) || y.length - x.length,
  );
const bestName = (rs: ErRecord[]) => namesOf(rs)[0] ?? rs[0]?.email?.split('@')[0] ?? null;

/**
 * Ids are stable: a cluster keeps the id most of its identifiers already had, so links, memories and
 * cards attached to a person survive a rebuild. An id that no cluster keeps (a merge) redirects to the
 * cluster that took most of its identifiers.
 */
async function stableIds(sql: Sql, groups: string[][], groupIdents: (g: string[]) => string[]) {
  const prev = new Map(
    (
      await sql.query<{ kind: string; value: string; person_id: string }>(
        'select kind, value, person_id from person_ids',
      )
    ).rows.map((r) => [`${r.kind}:${r.value}`, r.person_id]),
  );
  const votes = groups.map((g) => {
    const n = new Map<string, number>();
    for (const i of groupIdents(g)) {
      const p = prev.get(i);
      if (p) n.set(p, (n.get(p) ?? 0) + 1);
    }
    return [...n].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  });
  const taken = new Map<string, number>(); // old id -> index of the group that keeps it
  const order = groups.map((_, i) => i).sort((x, y) => (votes[y][0]?.[1] ?? 0) - (votes[x][0]?.[1] ?? 0));
  for (const i of order) {
    const best = votes[i].find(([p]) => !taken.has(p));
    if (best) taken.set(best[0], i);
  }
  const ids = groups.map((g, i) => [...taken].find(([, gi]) => gi === i)?.[0] ?? idOf(g));
  const redirects: [string, string][] = [];
  for (const [i, v] of votes.entries())
    for (const [old] of v) if (!taken.has(old) && old !== ids[i]) redirects.push([old, ids[i]]);
  return { ids, redirects };
}

/** Every identifier the records hold, as "kind:value". */
const identsOf = (rs: ErRecord[]) => [
  ...new Set(rs.flatMap((r) => [...r.emails.map((e) => `email:${e}`), ...r.phones.map((p) => `phone:${p}`)])),
];

async function writePeople(
  sql: Sql,
  records: ErRecord[],
  { groups, review }: ReturnType<typeof cluster>,
  owner: Set<string>,
) {
  const byId = new Map(records.map((r) => [r.unique_id, r]));
  const { ids: pids, redirects } = await stableIds(sql, groups, (g) => identsOf(g.map((x) => byId.get(x)!)));
  const { people, ids, personOf } = peopleRows(groups, pids, byId, owner);
  await savePeople(sql, people, ids, redirects);
  await ownNames(sql); // the owner's names outlive a rebuild
  await saveReview(sql, review, personOf);
  return people.length;
}

/** One row per cluster (and one for the owner), each identifier tied to its person. */
function peopleRows(groups: string[][], pids: string[], byId: Map<string, ErRecord>, owner: Set<string>) {
  const personOf = new Map<string, string>();
  const people: Row[] = [];
  const ids: [string, string, string][] = [];
  groups.forEach((g, gi) => {
    const pid = pids[gi];
    const rs = g.map((x) => byId.get(x)!);
    people.push([pid, bestName(rs), false, namesOf(rs).slice(1)]);
    for (const x of g) personOf.set(x, pid);
    for (const i of identsOf(rs)) {
      const c = i.indexOf(':');
      ids.push([pid, i.slice(0, c), i.slice(c + 1)]);
    }
  });
  if (owner.size) {
    const me = idOf(['owner']);
    people.push([me, 'Me', true, []]);
    for (const v of owner) ids.push([me, v.includes('@') ? 'email' : 'phone', v]);
  }
  return { people, ids, personOf };
}

/** Borderline pairs between distinct people go to the owner's review queue. */
async function saveReview(sql: Sql, review: Pair[], personOf: Map<string, string>) {
  await sql.exec('truncate er_review');
  const rv = review
    .map((x) => [personOf.get(x.a)!, personOf.get(x.b)!, x.p] as const)
    .filter(([a, b]) => a && b && a !== b);
  if (rv.length)
    await sql.query(
      'insert into er_review select * from unnest($1::text[], $2::text[], $3::float8[]) on conflict do nothing',
      [rv.map((x) => x[0]), rv.map((x) => x[1]), rv.map((x) => x[2])],
    );
}

/**
 * Summaries of people, companies and places that no longer exist (merged without a summary to move, or gone
 * once the index held primary data only) leave the index; the archive keeps them. Also a stray
 * "profile" document an import left, now me#profile.
 */
export async function dropOrphanSummaries(sql: Sql): Promise<number> {
  const gone = `(subject = 'profile' or (subject ~ '^(person|company|place):' and not exists (select 1 from nodes n where n.id = split_part(subject, '#', 1))))`;
  for (const table of ['memory_covered', 'memory_versions']) await sql.query(`delete from ${table} where ${gone}`);
  return (
    await sql.query<{ n: number }>(
      `with d as (delete from memories where ${gone} returning 1) select count(*)::int n from d`,
    )
  ).rows[0].n;
}
