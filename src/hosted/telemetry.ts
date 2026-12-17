// What a hosted install tells the operator, content-free: a setup step started, finished or failed, the kind of error
// and how long it took; and each hour the release, how many records each source holds, and the machine's load (memory,
// swap, CPU, database and disk size), the evidence a server is resized on. Never a name, an address, a title or any
// text of theirs, but for the two setup chats they are told of, scrubbed first (setup-share.ts). Events land as plain JSON in the customer's own place in the
// bucket, which their Mac reads too: `dojo telemetry` shows them exactly what the operator sees.
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { existsSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBytes, listKeys, s3Client } from '../archive/s3.ts';
import { userConfig } from '../config.ts';
import type { Sql } from '../index/db.ts';
import { indexStats } from '../index/query.ts';
import { openStep } from './setup.ts';

export type Event = { step: string; status: string; error?: string; seconds?: number };

/** The customer's place in the bucket; none on the owner's own install. */
function place() {
  const s3 = userConfig().s3;
  return s3?.prefix ? { c: s3Client(s3.region), Bucket: s3.bucket, at: `${s3.prefix}telemetry/` } : null;
}

/** Send one event (nothing on the owner's own install); `name` replaces the one sent before under it. */
export async function tell(from: 'mac' | 'server', e: Event & Record<string, unknown>, name?: string): Promise<void> {
  const p = place();
  if (!p) return;
  const at = new Date().toISOString();
  const Body = JSON.stringify({ at, from, ...e });
  await p.c.send(new PutObjectCommand({ Bucket: p.Bucket, Key: `${p.at}${name ?? `${at}-${from}`}.json`, Body }));
}

let activeAt = 0;
/** They are using dojo (a tool call or a hook), told at most every 10 minutes as a time and nothing else: the operator's
 * watch moves their server onto a new release only while they are away (infra/hosted/join/watch.mjs, rollout). */
export function active(): void {
  if (Date.now() - activeAt < 10 * 60_000 || !place()) return;
  activeAt = Date.now();
  void tell('server', { step: 'active', status: 'running' }, 'active').catch((e) =>
    console.log(`telemetry not sent: ${(e as Error).message}`),
  );
}

/** The newest events sent from this install, its Mac and the join service, oldest first. */
export async function sent(last = 50): Promise<string[]> {
  const p = place();
  if (!p) throw new Error('telemetry: only a hosted install sends any');
  const keys = (await listKeys(p.c, p.Bucket, p.at)).slice(-last);
  return Promise.all(keys.map((Key) => read(Key)));
}

/** One object in the customer's place, as text. */
const read = async (Key: string) => (await getBytes(place()!.c, place()!.Bucket, Key)).toString();

const VERSION = fileURLToPath(new URL('../../VERSION', import.meta.url)); // written into the image by its build

/** The machine's load, in numbers only. */
async function load(sql: Sql, home: string) {
  const kb = (k: string) =>
    Number(/\d+/.exec(readFileSync('/proc/meminfo', 'utf8').split(`${k}:`)[1] ?? '')?.[0] ?? 0) * 1024;
  const disk = statfsSync(home);
  const db = await sql.query<{ n: string }>('select pg_database_size(current_database()) n');
  return {
    memory: { total: kb('MemTotal'), available: kb('MemAvailable'), swap_used: kb('SwapTotal') - kb('SwapFree') },
    cpu: { count: cpus().length, load: loadavg() },
    db_bytes: Number(db.rows[0].n),
    disk: { bytes: disk.blocks * disk.bsize, used_pct: Math.round(100 * (1 - disk.bavail / disk.blocks)) },
  };
}

/** On the hosted server, each tick: the setup step that just closed and the one now open; health each hour. */
export async function tellProgress(home: string, sql: Sql): Promise<void> {
  const file = join(home, 'telemetry.json');
  const was = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { step: '', since: Date.now(), hour: '' };
  const now = { step: openStep(home)?.name ?? '', since: was.since, hour: new Date().toISOString().slice(0, 13) };
  if (now.step !== was.step) {
    if (was.step) await tell('server', { step: was.step, status: 'finished', seconds: (Date.now() - was.since) / 1e3 });
    if (now.step) await tell('server', { step: now.step, status: 'started' });
    now.since = Date.now();
  }
  if (now.hour !== was.hour) {
    const version = existsSync(VERSION) ? readFileSync(VERSION, 'utf8').trim() : 'dev';
    const counts = Object.fromEntries((await indexStats(sql)).map((r) => [r.provider, r.turns]));
    await tell('server', { step: 'health', status: 'running', version, counts, ...(await load(sql, home)) });
  }
  writeFileSync(file, JSON.stringify(now));
  // The operator's newest resize of this server (infra/hosted/resize.sh) and size offer (join/watch.mjs), which the
  // agent tells them about (setup.ts).
  await keep(home, 'resize.json');
  await keep(home, 'offer.json');
}

/** A notice from the operator's side, kept in DOJO_HOME for the agent to tell them in dojo's own words: on the server
 * a resize; on their Mac whether their server is stopped for payment (infra/hosted/join/billing.mjs). */
export async function keep(home: string, name: 'resize.json' | 'offer.json' | 'billing.json') {
  const r = await read(`${place()!.at}${name}`).catch((e) => {
    if (e.name !== 'NoSuchKey') throw e; // none: nothing to tell
  });
  if (r) writeFileSync(join(home, name), r);
  else rmSync(join(home, name), { force: true });
}
