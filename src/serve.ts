import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { join } from 'node:path';
import { backupConfig } from './archive/configs.ts';
import { dropUploaded, offsiteLag, pullSegments, pushSegments } from './archive/offsite.ts';
import { s3Offsite } from './archive/s3.ts';
import { withArchive } from './archive/serial.ts';
import { drainSpool } from './archive/spool.ts';
import { apiSteps, claudeWebSteps } from './collector/api.ts';
import { appleSteps, collect, liveSteps } from './collector/run.ts';
import { local, owner, type paths as Paths, userConfig } from './config.ts';
import { rebuildPeople } from './graph/people.ts';
import { kv, openSql, setKv, type Sql } from './index/db.ts';
import { deriveInto } from './index/derive.ts';
import { takeKeys } from './hosted/keys.ts';
import { shareSetup } from './hosted/setup-share.ts';
import { keep, tell, tellProgress } from './hosted/telemetry.ts';
import { watchCerts } from './hosted/pin.ts';
import { answerUnlocks } from './hosted/unlock.ts';
import { refreshLexicon } from './index/lexicon.ts';
import { warmSinceRestart } from './index/warm.ts';
import { hasFullDiskAccess } from './macapp.ts';
import { listen } from './mcp/http.ts';
import { anthropicBatches, collectBatch } from './memory/batch.ts';
import { batchCards, needCards, type Scope } from './memory/records.ts';
import { applyAnswers } from './memory/unsettled.ts';
import { digest, nightly, understand } from './nightly.ts';
import { sendTelegram, watchServer } from './notify/digest.ts';
import { mirrorIdentity } from './persona/style.ts';
import { deployBucket, publishHashes } from './privacy.ts';
import { loadSsmSecrets, ssmParam } from './secrets.ts';
import { readKept } from './act/read.ts';
import { apps } from './apps.ts';

type P = ReturnType<typeof Paths>;
type Log = (m: string) => void;
const stamp = () => new Date().toISOString();

const API = process.env.DOJO_API_SOURCES === '1'; // the cloud server runs the API collectors
// A collector (a Mac) captures and pushes offsite only: no index, no MCP; the cloud is the brain.
const COLLECTOR = process.env.DOJO_ROLE === 'collector';

const DERIVE_MS = 3 * 60 * 1000; // index at most ~3 min per tick; capture never waits on a backlog
const PEOPLE_MIN_MS = 30 * 60 * 1000; // people rebuild at most every 30 min, when new data arrived
const PEOPLE_MS = 24 * 60 * 60 * 1000; // and at least daily
const DREAM = process.env.DOJO_DREAM === '1'; // the cloud server rewrites topic memories nightly
const DREAM_HOUR = 3; // the owner's night, in their time zone (config.ts, zone)
const DIGEST_HOUR = 8; // and their morning
const ranOn = new Map<string, string>(); // job -> the period (UTC day or hour) it last ran in

/** At startup, in the background: word counts if this index has none yet, then search loaded into memory if Postgres restarted. */
function prepareSearch(sql: Sql, log: Log) {
  void (async () => {
    if (!(await sql.query("select 1 from derive_state where k = 'lexicon_docs'")).rows.length)
      log(`${stamp()} lexicon: ${await refreshLexicon(sql)} common words`);
    log(`${stamp()} search warmed: ${await warmSinceRestart(sql)}`);
  })().catch((e) => log(`startup search prep failed: ${(e as Error).message}`));
}

const TICK_MS = Number(process.env.DOJO_TICK_MS ?? 5 * 60 * 1000);

/** Bearer token for local clients, created once, mode 600, never in the repo. */
export function serverToken(p: P): string {
  const path = join(p.home, 'token');
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600 });
  return readFileSync(path, 'utf8').trim();
}

let reading: Promise<unknown> | null = null; // the kept-file reader's run, so ticks never overlap it

/** True the first time it is asked in a period (an ISO time's prefix: its day, its hour). */
function once(job: string, period: string): boolean {
  return ranOn.get(job) !== period && !!ranOn.set(job, period);
}

/** True once per day, on the first tick in the given hour of the owner's day. */
function daily(job: string, hour: number): boolean {
  const [day, time] = local(new Date()).split(', ');
  return Number(time.slice(0, 2)) === hour && once(job, day);
}

/** A message that would repeat every tick (a budget reached) is logged once per run; on a hosted server a failure also
 * reaches the operator, as its step and HTTP status only, never its text. */
function quietOnce(log: Log, m: string) {
  if (!once(`quiet ${m}`, 'run')) return;
  log(m);
  if (process.env.DOJO_S3_PREFIX && / skipped|failed/.test(m))
    void tell('server', {
      step: m.split(/[ :]/)[0],
      status: 'failed',
      error: /\b[45]\d\d\b/.exec(m)?.[0] ?? 'error',
    }).catch((e) => log(`telemetry not sent: ${e.message}`));
}

/** Capture every live store (Apple's with Full Disk Access, the APIs on the server); returns how many records were added. */
async function capture(p: P, apple: boolean, log: Log): Promise<number> {
  const steps = [...liveSteps(), ...claudeWebSteps(), ...(apple ? appleSteps() : []), ...(API ? apiSteps() : [])];
  // Each skip reason once per run, and any step slower than 10 seconds.
  const got = await collect(p.archive, steps, (m) => /skipped| in \d\ds$/.test(m) && quietOnce(log, m));
  return Object.values(got).reduce((x, y) => x + y, 0);
}

/** A collector Mac: mirror the owner's identity, watch the server, and run the apps' Mac jobs. */
async function collectorJobs(p: P, apple: boolean, log: Log) {
  const m = await mirrorIdentity(p.home).catch((e) => `mirror failed: ${(e as Error).message}`);
  if (m !== 'mirror not due') log(m);
  const w = await watchServer(p.home);
  if (w !== 'server ok') log(w);
  await watchFollow(p.home);
  if (userConfig().s3?.prefix && once('hosting', stamp().slice(0, 13))) {
    log(await watchCerts(p.home, s3Offsite()!).catch((e) => `certificates: ${(e as Error).message}`));
    await keep(p.home, 'billing.json').catch((e) => log(`billing notice: ${(e as Error).message}`));
  }
  if (apple) for (const a of apps) a.mac?.(p.home, log);
}

/** A Mac whose copy of dojo stopped following main (infra/mac/follow.sh refuses a history that differs from GitHub's, as
 * after the repo moved) runs old code with nothing failing: after a day stuck it tells the owner, once a day. */
export async function watchFollow(home: string, send = sendTelegram) {
  const stuck = join(home, 'follow-stuck'),
    since = existsSync(stuck) ? readFileSync(stuck, 'utf8').trim() : '';
  if (!since || Date.now() - Date.parse(since) < 864e5 || !once('follow', stamp().slice(0, 10))) return;
  await send('needs-you', `Update this Mac's dojo, stuck since ${since.slice(0, 10)}: ask your agent.`);
}

/** Once a day each: the morning digest, then the nightly pipeline in the background (capture, push and serving keep running). */
async function dailyJobs(sql: Sql, p: P, log: Log) {
  if (daily('digest', DIGEST_HOUR)) log(`${stamp()} digest: ${await digest(sql, p)}`);
  if (daily('dream', DREAM_HOUR))
    void nightly(sql, p).then(
      (r) => log(`${stamp()} dream: ${r}`),
      (e) => log(`dream failed: ${(e as Error).message}`),
    );
}

/** File the summaries an Anthropic batch has finished, and file or send the cards' next step. */
async function batchJobs(sql: Sql, p: P, log: Log) {
  try {
    const b = anthropicBatches();
    if (!b) return;
    const n = await collectBatch({ sql, ...p }, b);
    await applyAnswers({ sql, ...p });
    const scope = owner().cards as Scope | undefined; // the owner's rollout; none is off
    const cards = scope && (await batchCards({ sql, ...p }, b, await needCards(sql, 50, scope)));
    if (n || cards) log(`${stamp()} batch: ${n} summaries filed${cards && `; ${cards}`}`);
  } catch (e) {
    quietOnce(log, `batch collect failed: ${(e as Error).message}`);
  }
}

/** People rebuilt at most every 30 minutes when new data arrived, and at least daily; the time is stored, so a restart
 * keeps the schedule instead of rebuilding at once. */
async function refreshPeople(sql: Sql, turns: number, log: Log) {
  const age = Date.now() - Date.parse((await kv(sql, 'people_at')) ?? '1970');
  if ((turns > 0 || age > PEOPLE_MS) && age > PEOPLE_MIN_MS) {
    await setKv(sql, 'people_at', stamp());
    log(`${stamp()} people: ${await rebuildPeople(sql).catch((e) => quietOnce(log, `people failed: ${e.message}`))}`);
  }
}

/** The server's work after capture, in order; the model-driven jobs only where DOJO_DREAM is set. */
async function serverJobs(sql: Sql, p: P, turns: number, log: Log) {
  if (DREAM) await dailyJobs(sql, p, log);
  if (DREAM)
    for (const a of apps)
      await a.server?.({ sql, home: p.home }, log).catch((e) => log(`${a.name}: ${(e as Error).message}`));
  if (DREAM) await batchJobs(sql, p, log);
  // Each dream: what is new is learned, embedded and filed (nightly.ts).
  if (DREAM)
    void understand(sql, p).then(
      (r) => r.split('; ').forEach((m) => m && (/ failed/.test(m) ? quietOnce(log, m) : log(`${stamp()} ${m}`))),
      (e) => quietOnce(log, `understand skipped: ${(e as Error).message}`),
    );
  // Kept originals read once by a model, in the background, one run at a time.
  if (DREAM && !reading)
    reading = readKept(p.home, p.archive)
      .then(
        (r) => r && log(`${stamp()} ${r}`),
        (e) => quietOnce(log, `read skipped: ${(e as Error).message}`),
      )
      .finally(() => (reading = null));
  // Summaries are rewritten nightly, not by day: same-day material reaches answers through search.
  await refreshPeople(sql, turns, log);
}

/** Capture every live store, then index what is new. Errors are logged, never fatal. */
export async function tick(sql: Sql | null, p: P, log = console.log) {
  const t = Date.now();
  try {
    if (API) await loadSsmSecrets(); // settings and keys changed in Parameter Store apply within a tick, no restart
    await drainSpool(p.home, p.archive).catch((e) => log(`spool drain failed: ${(e as Error).message}`)); // anything a crash left behind
    const apple = process.env.DOJO_APPLE !== '0' && process.platform === 'darwin' && hasFullDiskAccess();
    if (!apple && process.platform === 'darwin')
      quietOnce(log, 'Apple sources off: grant Full Disk Access to Dojo.app');
    const added = await capture(p, apple, log);
    const offsite = await syncOffsite(p).catch((e) => `OFFSITE FAILED: ${(e as Error).message}`);
    const turns = sql ? await deriveInto(sql, p.archive, false, () => {}, DERIVE_MS) : 0;
    if (COLLECTOR) await collectorJobs(p, apple, log);
    if (sql) await serverJobs(sql, p, turns, log);
    if (sql && process.env.DOJO_S3_PREFIX) {
      await tellProgress(p.home, sql).catch((e) => log(`telemetry not sent: ${(e as Error).message}`));
      await shareSetup(p.home, p.archive, sql).catch((e) => log(`setup chats not shared: ${(e as Error).message}`));
    }
    log(`${stamp()} tick: +${added} records, ${offsite}, ${turns} turns indexed (${Date.now() - t}ms)`);
  } catch (e) {
    log(`${stamp()} tick failed: ${(e as Error).message}`);
  }
}

let listedAll = 0; // when the pull last listed the whole archive

/** Push our sealed segments offsite; a collector then drops its uploaded copies, the server pulls other machines'. Failures are reported every tick. */
async function syncOffsite(p: P): Promise<string> {
  const o = s3Offsite();
  if (!o) return 'offsite not configured';
  return withArchive(p.archive, async (a) => {
    try {
      // Pull first: a push that fails (a restore drill's read-only role) must not stop the pull.
      // Each tick looks in today's folder; once an hour in all, for what a Mac sealed earlier and uploaded late.
      const all = Date.now() - listedAll > 3600_000;
      const day = all ? '' : stamp().slice(0, 10).replaceAll('-', '/');
      const pulled = COLLECTOR ? 0 : await pullSegments(a, o, () => {}, day);
      if (all) listedAll = Date.now();
      const pushed = await pushSegments(a, o, () => {}, COLLECTOR);
      if (COLLECTOR) await dropUploaded(a, o);
      const config = !COLLECTOR ? await backupConfig(o, p.home) : 0;
      if (!COLLECTOR && process.env.DOJO_S3_PREFIX) await takeKeys(o, join(p.home, 'key.tmp'));
      return `offsite +${pushed.uploaded} up, +${pulled} down${config ? `, ${config} config saved` : ''}`;
    } catch (e) {
      return `OFFSITE FAILED (${offsiteLag(a)} segments waiting): ${(e as Error).message}`;
    }
  });
}

/** The cloud: answer MCP here and run every job in a second process, so no job ever holds up a request. A Mac
 * collector serves nothing and runs its jobs in this process. */
export async function serve(p: P, port = Number(process.env.DOJO_PORT ?? 4370)) {
  if (COLLECTOR) return work(p);
  if (API) console.log(`loaded ${await loadSsmSecrets()} secrets from SSM`);
  const sql = await openSql(p.pg);
  const kept = process.env.DOJO_TOKEN_PARAM && (await ssmParam(process.env.DOJO_TOKEN_PARAM));
  await listen(sql, p, { port, host: '127.0.0.1', token: () => kept || serverToken(p) });
  console.log(`dojo serving MCP on http://127.0.0.1:${port}/mcp`);
  if (API) setInterval(() => void loadSsmSecrets().catch(() => 0), TICK_MS); // keys stay as loaded until the next try
  if (process.env.DATABASE_URL) jobsApart();
  else await work(p, sql); // embedded Postgres (a dev box) takes one process only
}

/** The jobs process, below the server's CPU priority and started again whenever it ends (its errors are in the log). */
function jobsApart() {
  const c = spawn(process.execPath, [...process.execArgv, process.argv[1], 'work'], { stdio: 'inherit' });
  if (c.pid) setPriority(c.pid, 10);
  c.on('exit', () => setTimeout(jobsApart, 10_000));
}

/** Every job on its tick: capture, push, index and, on the cloud, the server's work. */
export async function work(p: P, open?: Sql) {
  const sql = open ?? (COLLECTOR ? null : await openSql(p.pg));
  if (sql) prepareSearch(sql, console.log);
  // A hosted server that restarted (a release, a resize) waits locked for its Mac, so the Mac looks every minute from the
  // start, and says it is answering then, not on a tick a large capture holds up past the watch's ten minutes
  // (infra/hosted/join/watch.mjs). Looks never pile up: an S3 request idle two minutes fails (archive/s3.ts).
  // A Mac's share and S3 keys are read where used (secrets.ts), not loaded by a tick, so the first look needs none.
  const unlock = () => answerUnlocks(console.log, true).catch((e) => console.log(`unlock failed: ${e}`));
  if (COLLECTOR) void (unlock(), setInterval(unlock, 60_000)); // now, then each minute whether this look returns or not
  let running: Promise<void> | null = null; // a slow tick is never overlapped by the next
  const loop = () => (running ??= tick(sql, p).finally(() => (running = null)));
  await loop(); // its first step loads the keys the private-name list needs
  setInterval(loop, TICK_MS);
  // Each deploy republishes CI's private-name list, so changes show at once, not overnight.
  if (sql && DREAM)
    void publishHashes(sql, deployBucket()).then(
      (n) => console.log(`private names: ${n}`),
      (e) => console.log(`private names failed: ${(e as Error).message}`),
    );
}
