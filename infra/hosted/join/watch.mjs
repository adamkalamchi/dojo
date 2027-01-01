// Every five minutes (EventBridge, join.tf): each customer's server is checked from outside, and the owner hears on
// Telegram once it has stayed down 30 minutes, past what heals on its own (nothing of their data is read); a server left
// stopped outside a resize is started again; the hosted workflow's runs are followed to their end (jobs.mjs). At the
// top of each hour each server's content-free health decides a resize (rules.mjs), which the hosted workflow carries
// out (infra/hosted/resize.sh), each customer's place in the bucket is held to its quota, and their payment is checked
// (billing.mjs), and each morning the day's customer count is kept (usage.mjs). Each customer's work is bounded in time, so one cannot stall the others. It runs as its own function
// (join.tf), invoked by its schedule, which queues and retries an invocation a flood of public requests throttled.
import { DescribeInstancesCommand, StartInstancesCommand } from '@aws-sdk/client-ec2';
import { address, clip, dispatch, ec2, editList, event, github, keysUnder, read, tellOwner, write } from './store.mjs';
import { billing, monthly } from './billing.mjs';
import { followJobs } from './jobs.mjs';
import { nextSize, noticeKey } from './rules.mjs';
import { errorsToday, kindOnly, queueErrors } from './errors.mjs';
import { usage, USAGE_HOUR } from './usage.mjs';

const TEST = /^(c-test|t[0-9])/; // the hosted workflow's fictional customers: watched, but the owner is not paged
const QUOTA_GB = 200; // a customer's place in the bucket (their sealed archive, telemetry): about $5 a month at most
const HOUR = 3600_000;
const ago = (now, at) => now - new Date(at ?? 0);

export async function watch(now = new Date()) {
  const list = (await read('customers.json'))?.body ?? [];
  const was = (await read('watch.json'))?.body ?? {};
  // State only for customers still listed: one who left leaves nothing here either.
  const keep = (m = {}) => Object.fromEntries(list.filter((c) => c.id in m).map((c) => [c.id, m[c.id]]));
  const s = Object.fromEntries(
    ['down', 'seen', 'alerted', 'resizing', 'capped', 'quota', 'offered', 'erred'].map((k) => [k, keep(was[k])]),
  );
  const since = was.since ?? new Date(now - 10 * 60_000).toISOString(); // the last pass, so no failure is missed
  s.since = now.toISOString();
  const told = { failed: [], done: [], errors: [] }; // every customer's events since the last pass, told at its end
  // A customer whose events were not all read (a failure, out of time, a backlog) keeps its own start for next pass.
  const held = {};
  const readAll = new Set(); // customers whose read finished this pass: only their failures are queued
  const from = (c) => was.held?.[c.id] ?? since;
  const servers = await instances();
  const hourly = now.getUTCMinutes() < 5;
  await Promise.all(
    list.map((c) =>
      bounded(c.id, s, now, async () => {
        held[c.id] = from(c);
        const next = await activity(c, from(c), s.since, told);
        if (next) held[c.id] = next;
        else delete held[c.id];
        readAll.add(c.id); // with the window's move, in one tick: a timeout falls before both or after both
        if (!c.suspended) await health(c, s);
        await restart(c, servers[c.id], s, now);
        if (!hourly) return;
        await billing(c, servers[c.id], now);
        if (!c.suspended) await resize(c, s, now);
        await quota(c, s, now);
      }),
    ),
  );
  // Told once a pass, after every customer's checks, so Telegram refusing it stops nothing else. What it did not take
  // (a limit, an outage, more than a pass sends) is kept and told first next pass: the window moves on, nothing is told
  // twice or lost. The state is kept at once, so nothing failing later in the pass tells it again.
  s.held = { ...held }; // as it stands now: a read still running after its time keeps its window
  // Taken with the window, before any wait: a read that threw or ran out of time is read again, and queued then, once.
  // What the queue could not take is kept and queued first next pass, as the untold lines are.
  const queued = [...(was.unqueued ?? []), ...told.errors.filter((f) => readAll.has(f.id))];
  const untold = await tellAll([...(was.untold ?? []), ...told.failed, ...told.done]);
  s.untold = untold.slice(0, 500);
  if (untold.length > 500) console.error(`told: ${untold.length - 500} lines dropped after a long refusal`);
  s.unqueued = await queueErrors(
    queued,
    now,
    list.map((c) => c.id),
  ).then(
    () => [],
    (e) => (console.error(`errors: ${e.message}`), queued.slice(-500).map(({ id, e }) => ({ id, e: kindOnly(e) }))),
  ); // errors.mjs
  await write('watch.json', s);
  await followJobs(now);
  if (hourly) await promote().catch((e) => console.error(`stable: ${e.message}`));
  if (hourly) await rollout(list, now).catch((e) => console.error(`rollout: ${e.message}`));
  if (hourly && now.getUTCHours() >= USAGE_HOUR)
    // each hour from then until the day is counted, so a failed count is tried again
    await usage(
      list.filter((c) => !TEST.test(c.id)),
      recent,
      now,
      await errorsToday(now).catch(() => 'errors unknown (telemetry/errors.json unread)'),
    ).catch((e) => console.error(`usage: ${e.message}`));
  await write('watch.json', s);
  return { checked: list.length };
}

/** The release line customers follow moves on (stable.yml), each hour: GitHub's own schedule drops most runs. */
async function promote() {
  const r = await github('/actions/workflows/stable.yml/dispatches', 'POST', { ref: 'main' });
  if (!r.ok) throw new Error(`dispatch-${r.status}`);
}

const SERVER_CODE = /^(src|er|infra\/hosted\/image)\/|^package(-lock)?\.json$/; // what a customer image holds
const json = async (path) => (await github(path, 'GET')).json();

/** The newest release on stable, and when it got there. */
export async function newestRelease() {
  const [{ sha, commit }] = await json('/commits?sha=stable&path=infra/hosted/releases.json&per_page=1');
  const file = await json(`/contents/infra/hosted/releases.json?ref=${sha}`);
  return { newest: JSON.parse(Buffer.from(file.content, 'base64').toString()).at(-1), at: commit.committer.date };
}

/** Servers follow the newest release on stable, each moved while its Mac answers, so it unlocks at once: when its
 * customer is away (no use in half an hour), or whenever once the release is a day old. A new image waits until every
 * server runs the newest, so at most two releases are in use: the two the unlock approves (src/hosted/unlock.ts). */
async function rollout(list, now) {
  const { newest, at } = await newestRelease();
  const old = ago(now, at) > 24 * HOUR;
  const running = list.filter((c) => !c.suspended);
  const behind = running.filter((c) => c.release !== newest.version);
  const ready = async (c) => {
    const [use, mac] = await Promise.all(
      ['active', 'mac-answering'].map((n) => read(`customers/${c.id}/telemetry/${n}.json`)),
    );
    return ago(now, mac?.at) < 10 * 60_000 && (old || ago(now, use?.at) > HOUR / 2);
  };
  const due = (await Promise.all(behind.map(async (c) => ((await ready(c)) ? c.id : null)))).filter(Boolean);
  if (due.length) {
    await editList((l) => l.map((c) => (due.includes(c.id) ? { ...c, release: newest.version } : c)));
    return dispatch();
  }
  if (behind.length || !running.length) return; // no server runs: a build would only cost; the next one to start gets it
  const changed = await github(`/compare/${newest.commit}...stable`, 'GET'); // a release from a commit gone from history: build
  if (changed.ok && !(await changed.json()).files?.some((f) => SERVER_CODE.test(f.filename))) return;
  const runs = await json('/actions/workflows/hosted.yml/runs?per_page=20');
  if (!runs.workflow_runs.some((r) => r.status !== 'completed')) await dispatch({ action: 'image' });
}

/** One customer's work, given at most 40 seconds; a failure reaches the owner and the others carry on. */
const bounded = (id, s, now, work) =>
  Promise.race([
    work(),
    new Promise((_, no) => setTimeout(() => no(new Error('took too long')), 40_000).unref()),
  ]).catch((e) => trouble(id, e, s, now));

/** The watch failed on one customer: logged, and the owner hears it, once a day per customer. */
async function trouble(id, e, s, now) {
  console.error(`watch ${id}: ${e.message}`);
  if (TEST.test(id) || ago(now, s.erred[id]) < 24 * HOUR) return;
  s.erred[id] = now.toISOString();
  await tellOwner(`Look at hosted dojo ${id}: the watch failed on it (${e.message}).`).catch(
    () => {}, // Telegram down: the line above is in the log
  );
}

/** Every step a customer's setup, server or this service took in (since, until] (their claim, keys, install, a resize,
 * a leave), what failed apart: by key time, never later than the pass (a Mac's clock, or a key it writes, may run
 * ahead), not a named note (active.json, rewritten in place) nor the hourly health sample, each field clipped. */
async function activity(c, since, until, told) {
  if (TEST.test(c.id)) return; // a trial's failures fail its run
  const Prefix = `customers/${c.id}/telemetry/`;
  const { keys, whole } = await keysUnder(Prefix, 1, Prefix + since); // one page; past it, read on next pass
  const all = keys.filter((k) => /^\d/.test(k.key.slice(Prefix.length)) && k.key <= Prefix + until);
  // Two hundred a pass at most, oldest first, so a backlog costs a pass little; the rest from the last one read, next
  // pass (and past a page of the listing, the same way).
  const timed = all.slice(0, 200);
  const more = all.length > 200 || (!whole && keys.at(-1).key <= Prefix + until);
  const next = more ? (timed.at(-1) ?? keys.at(-1)).key.slice(Prefix.length) : null;
  const events = (await Promise.all(timed.map((k) => read(k.key).catch(() => null)))).map((o) => o?.body);
  const say = (e) =>
    `${c.id}: ${[e.from, e.step, e.status, e.error]
      .filter(Boolean)
      .map((v) => clip(String(v).replace(/\s+/g, ' '), 60))
      .join(' ')}`;
  const kept = events.filter((e) => e?.step && e.step !== 'health');
  const failed = kept.filter((e) => /fail/.test(String(e.status)));
  told.errors.push(...failed.map((e) => ({ id: c.id, e })));
  for (const [list, these] of [
    [told.failed, failed],
    [told.done, kept.filter((e) => !failed.includes(e))],
  ]) {
    list.push(...these.slice(0, 10).map(say)); // ten a customer, so one busy Mac crowds out no one
    if (these.length > 10) list.push(`${c.id}: and ${these.length - 10} more`);
  }
  return next;
}

/** Lines to the owner in messages of at most 4000 characters, a second apart (Telegram's pace for one chat), five a
 * pass so it ends well within its time; the lines not sent are returned. A message refused for good (a 400: Telegram
 * itself refuses, so the log is all) is passed over; one refused for now (a limit, an outage, no answer) ends the pass. */
async function tellAll(lines) {
  const parts = [];
  for (const l of lines) parts.at(-1)?.join('\n').length + l.length < 4000 ? parts.at(-1).push(l) : parts.push([l]);
  for (const [i, p] of parts.entries()) {
    if (i === 5) return parts.slice(i).flat();
    if (i) await new Promise((r) => setTimeout(r, 1100));
    const refused = await tellOwner(p.join('\n')).then(
      () => false,
      (e) => (console.error(`told: ${e.message}`), e.again !== false),
    );
    if (refused) return parts.slice(i).flat();
  }
  return [];
}

/** Each customer's newest server by its tag: its instance, state, and when it last stopped. */
export async function instances() {
  const r = await ec2.send(new DescribeInstancesCommand({ Filters: [{ Name: 'tag-key', Values: ['dojo-customer'] }] }));
  const all = r.Reservations.flatMap((x) => x.Instances).filter((i) => i.State.Name !== 'terminated');
  all.sort((a, b) => a.LaunchTime - b.LaunchTime);
  const tag = (i) => i.Tags.find((t) => t.Key === 'dojo-customer').Value;
  const stopped = (i) => /\((\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) GMT\)/.exec(i.StateTransitionReason ?? '')?.[1];
  const since = (at) => at && new Date(`${at.replace(' ', 'T')}Z`);
  return Object.fromEntries(
    all.map((i) => [tag(i), { id: i.InstanceId, state: i.State.Name, since: since(stopped(i)) }]),
  );
}

/** Down 30 minutes (six checks) after it has served once: a server that never came up is a join failure instead. */
async function health(c, s) {
  const ok = await fetch(`https://${address(c.id)}/health`, { signal: AbortSignal.timeout(10_000) }).then(
    (r) => r.ok,
    () => false, // unreachable counts as down
  );
  s.down[c.id] = ok ? 0 : (s.down[c.id] ?? 0) + 1;
  if (ok) s.seen[c.id] = true;
  if (TEST.test(c.id) || !s.seen[c.id]) return;
  if (ok)
    delete s.alerted[c.id]; // back on its own: nothing to tell
  else if (s.down[c.id] >= 6 && !s.alerted[c.id]) {
    s.alerted[c.id] = true;
    await tellOwner(`Look at hosted dojo ${c.id}: unreachable for about 30 minutes (locked, or down).`);
  }
}

/** A server stopped for half an hour outside a resize (a resize whose runner died between stopping and starting it) and
 * not stopped for payment starts again, once its Mac is answering so it unlocks soon after. */
async function restart(c, server, s, now) {
  if (server?.state !== 'stopped' || c.suspended || ago(now, s.resizing[c.id]) < HOUR) return;
  if (!server.since || ago(now, server.since) < HOUR / 2) return; // no stop time from AWS: left for the owner's look
  const mac = await read(`customers/${c.id}/telemetry/mac-answering.json`);
  if (!mac || ago(now, mac.at) > 10 * 60_000) return;
  await ec2.send(new StartInstancesCommand({ InstanceIds: [server.id] }));
  await event(c.id, 'restart', 'started'); // healed: the event is the record, the owner has nothing to do
}

/** Their last three days of the server's and the operator's events, oldest first (keys start with their time); what
 * their Mac writes is never read here, so it cannot steer a resize or swamp the watch. */
async function recent(id, now) {
  const Prefix = `customers/${id}/telemetry/`;
  const { keys } = await keysUnder(Prefix, 5, Prefix + new Date(now - 3 * 86400_000).toISOString());
  const ours = keys.map((k) => k.key).filter((k) => /-(server|operator)\.json$/.test(k));
  return (await Promise.all(ours.slice(-500).map(read))).map((o) => o?.body).filter(Boolean);
}

/** One server's resize, decided from its health and done by the hosted workflow: at most one every two hours, and past
 * what the price pays for (rules.mjs, AUTO) a question to the owner instead, once a day. */
async function resize(c, s, now) {
  if (ago(now, s.resizing[c.id]) < 2 * HOUR) return;
  const d = nextSize(c, await recent(c.id, now));
  if (!d || (d.alert && ago(now, s.capped[c.id]) < 24 * HOUR)) return;
  if (d.offer) return offer(c, d.offer, s, now);
  if (d.alert) {
    s.capped[c.id] = now.toISOString();
    return tellOwner(`Approve a resize for hosted dojo ${c.id}: ${d.alert}.`);
  }
  s.resizing[c.id] = now.toISOString();
  await dispatch({ action: 'resize', customer: c.id, size: d.size }).then(
    () => event(c.id, 'resize', 'started'),
    (e) => event(c.id, 'resize', 'failed', e.message),
  );
}

/** A size for them to accept (offer.json, which their agent tells them with both prices: src/hosted/setup.ts), once a
 * day while their server's health still calls for it; they accept with infra/hosted/resize-mac.sh (index.mjs, accept). */
async function offer(c, type, s, now) {
  if (ago(now, s.offered[c.id]) < 24 * HOUR) return;
  s.offered[c.id] = now.toISOString();
  const [usd_from, usd_to] = [await monthly(c.type ?? 'm7g.medium'), await monthly(type)];
  await write(noticeKey(c.id, 'offer.json'), { type_to: type, usd_from, usd_to, at: now.toISOString() });
  await event(c.id, 'offer', 'sent');
}

/** Their place in the bucket against its quota (current objects; old versions expire in 30 days): past it, or too
 * many objects to count, the owner hears once a day. */
async function quota(c, s, now) {
  const { keys, whole } = await keysUnder(`customers/${c.id}/`, 50);
  const gb = keys.reduce((n, k) => n + k.size, 0) / 2 ** 30;
  if ((whole && gb <= QUOTA_GB) || ago(now, s.quota[c.id]) < 24 * HOUR) return;
  s.quota[c.id] = now.toISOString();
  const held = whole ? `${Math.round(gb)} GB` : 'more than 50,000 objects';
  await tellOwner(`Deal with hosted dojo ${c.id}'s storage: ${held} in the bucket, past its ${QUOTA_GB} GB quota.`);
}
