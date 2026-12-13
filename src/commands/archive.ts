// CLI commands that write to or check the archive: capture and imports, the owner's definitions (topics,
// style), the archive's own upkeep (status, push, verify, reindex, prune), and a hosted customer's Mac talking to
// their place in the bucket (key, telemetry).
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openArchive, rebuildIndex, statsApart, type Archive, type Writer } from '../archive/store.ts';
import { onlyOffsite, pullSegments, pushSegments, type Offsite } from '../archive/offsite.ts';
import { byKeys, pruneSegment, type Pruned } from '../archive/prune.ts';
import { withArchive } from '../archive/serial.ts';
import { collect, liveSteps } from '../collector/run.ts';
import { restoreConfig } from '../archive/configs.ts';
import { s3Offsite } from '../archive/s3.ts';
import { sendKey } from '../hosted/keys.ts';
import { sent, tell } from '../hosted/telemetry.ts';
import { paths, userConfig } from '../config.ts';
import { forgetPruned } from '../index/forget.ts';
import type { DojoEvent } from '../index/types.ts';
import { readStyleDir } from '../persona/style.ts';
import { importHistory } from '../sources/exports.ts';
import { captureTextFiles } from '../sources/text-files.ts';
import { recordEvents } from '../topics/events.ts';
import { withSql } from './derived.ts';

type V = Partial<Record<'text' | 'source' | 'import' | 'retire' | 'into' | 'file', string>>;

/** What `collect` captures: one import named by its flag, else every live chat store. */
function collectSteps(v: V) {
  if (v.import) return [{ name: 'history', run: (a: Archive, w: Writer) => importHistory(a, w, v.import!, v.source) }];
  if (v.text)
    return [
      {
        name: v.source ?? 'files',
        run: (a: Archive, w: Writer) =>
          captureTextFiles(a, w, v.source ?? 'files', v.text!, '', /\.(md|txt|json|jsonl|csv|ya?ml|html)$/i, (r) =>
            r.startsWith('transcripts/'),
          ),
      },
    ];
  return liveSteps();
}

type TopicDef = { slug: string; name: string; parent?: string; aliases?: string[]; paths?: string[] };

/** Define topics from a JSON list. Two levels, as the owner set: a parent must itself be top-level. */
async function importTopics(file: string) {
  const defs = JSON.parse(readFileSync(file, 'utf8')) as TopicDef[];
  const top = new Set(defs.filter((d) => !d.parent).map((d) => d.slug));
  const deep = defs.filter((d) => d.parent && !top.has(d.parent));
  if (deep.length)
    throw new Error(
      `topics are two levels deep; these have a parent that is not top-level: ${deep.map((d) => d.slug).join(', ')}`,
    );
  const n = await recordEvents(
    paths().archive,
    defs.map((d) => ({ type: 'topic.define' as const, at: new Date().toISOString(), ...d })),
  );
  console.log(`${defs.length} topics, ${n} new or changed; run \`dojo derive\` (or wait for the next tick)`);
}

/** Retire a topic: merged into another, or dissolved so its conversations are filed again. An archived event;
 * replay-safe. */
async function retireTopic(retire: string, into: string | undefined) {
  const events: DojoEvent[] = [
    { type: 'topic.retire', slug: retire, into: into ?? null, at: new Date().toISOString() },
  ];
  console.log(`${await recordEvents(paths().archive, events)} events recorded; applied on the next tick`);
}

/** Take the records keyed in `file` (and what was derived from them) out of the archive and the index for
 * good. One segment per lock, so capture and push run between them; a rewritten segment was already derived. */
async function prune(source: string, file: string) {
  const keys = readFileSync(file, 'utf8').split('\n').filter(Boolean),
    root = paths().archive,
    all: Pruned[] = [];
  await withSql(async (sql) => {
    const swap = async (p: Pruned) => {
      await sql.query(
        `with d as (delete from derived_segments where name = $1 returning 1) insert into derived_segments
        select $2::text where $2::text is not null and exists (select 1 from d) on conflict do nothing`,
        [p.from, p.to],
      );
    };
    for (const s of await withArchive(root, async (a) => a.segmentsOf([source]))) {
      const p = await withArchive(root, (a) => pruneSegment(a, s, byKeys(source, new Set(keys))));
      if (!p) continue;
      await swap(p);
      all.push(p);
      console.log(`pruned\t${p.from} -> ${p.to ?? '(nothing kept)'}`);
    }
    console.log(
      `${all.reduce((n, p) => n + p.dropped, 0)} records dropped, index:`,
      await forgetPruned(sql, source, keys),
    );
  });
}

/** The S3 archive, for the commands that need it. */
export async function offsite() {
  const o = s3Offsite();
  if (!o) throw new Error('no s3 bucket: set DOJO_S3_BUCKET or "s3" in DOJO_HOME/config.json');
  return o;
}

/** The archive and configuration in `o`, readable, written to `dir` as a dojo home. */
export async function exportHome(o: Offsite, dir: string) {
  const a = openArchive(join(dir, 'archive'));
  try {
    const segments = await pullSegments(a, o, () => {});
    return { segments, records: a.count(), configs: (await restoreConfig(o, dir)).length };
  } finally {
    a.close();
  }
}

export const archiveCommands: Record<string, (v: V) => Promise<void>> = {
  async collect(v) {
    const p = paths();
    mkdirSync(p.archive, { recursive: true });
    const got = await collect(p.archive, collectSteps(v));
    // A landed import closes a hosted server's history setup step (src/hosted/setup.ts).
    if (got.history && userConfig().s3?.prefix) await sendKey(await offsite(), 'Setup done history', 'yes');
  },
  async style(v) {
    if (!v.import) throw new Error('usage: dojo style --import <dir>');
    const writes = readStyleDir(v.import);
    const n = await recordEvents(paths().archive, writes);
    console.log(
      `${writes.length} guides (${writes.map((w) => w.subject).join(', ')}), ${n} new or changed; the next tick indexes them`,
    );
  },
  async topics(v) {
    if (v.retire) return retireTopic(v.retire, v.into);
    if (!v.import) throw new Error('usage: dojo topics --import <topics.json> | --retire <slug> [--into <slug>]');
    await importTopics(v.import);
  },
  async status() {
    console.table(await statsApart(paths().archive));
    const a = openArchive(paths().archive);
    console.log(`segments: ${a.segments().length}, records: ${a.count()}`);
    a.close();
  },
  async push() {
    const o = await offsite();
    const a = openArchive(paths().archive);
    try {
      console.log(await pushSegments(a, o));
    } finally {
      a.close();
    }
  },
  async key() {
    const title = process.argv[3];
    if (!title) throw new Error('usage: dojo key "<title>" < value');
    await sendKey(await offsite(), title, readFileSync(0, 'utf8'));
    console.log(`sealed "${title}" for your server; it takes it within a minute`);
  },
  async telemetry() {
    // With a step: this Mac reports it (join.sh, ask.sh). Without: every event sent, as the operator sees it.
    const [step, status, error, seconds] = process.argv.slice(3);
    if (!step) return console.log((await sent()).join('\n'));
    await tell('mac', { step, status, ...(error && { error }), ...(seconds && { seconds: Number(seconds) }) });
  },
  async restore() {
    const got = await restoreConfig(await offsite(), paths().home);
    console.log(got.length ? `configuration restored: ${got.join(', ')}` : 'configuration: nothing to restore');
  },
  async export() {
    // Everything the S3 archive holds for this install, readable: a dojo home to keep or to run a dojo from. A rerun
    // into the same folder takes only what it lacks.
    const dir = process.argv[3];
    if (!dir) throw new Error('usage: dojo export <folder>');
    const { segments, records, configs } = await exportHome(await offsite(), dir);
    console.log(`${dir}: ${segments} segments more (${records} records) and ${configs} configuration files`);
    console.log(`to run a dojo from it: DOJO_HOME=${dir} dojo derive --full`);
  },
  async verify() {
    // records whose segment lives only in S3 (a capture-only Mac) are not expected here
    const a = openArchive(paths().archive);
    let read = 0;
    for await (const _ of a.read()) read++;
    const indexed = a.count() - onlyOffsite(a);
    a.close();
    console.log(`indexed ${indexed}, readable ${read}`);
    if (read < indexed) process.exit(1);
  },
  async prune(v) {
    if (!v.source || !v.file) throw new Error('usage: dojo prune --source <source> --file <keys, one a line>');
    await prune(v.source, v.file);
  },
  async reindex() {
    const a = openArchive(paths().archive);
    if (onlyOffsite(a))
      throw new Error('this Mac keeps its segments only in S3: its record list cannot be rebuilt from here');
    console.log(`indexed ${await rebuildIndex(a)} records`);
    a.close();
  },
};
