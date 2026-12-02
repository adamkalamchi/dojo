// Every run of the hosted workflow the join service starts is a job in the bucket (store.mjs, dispatch), which the run
// marks started and finished (.github/workflows/hosted.yml). GitHub drops a waiting run when a newer one waits in the
// same concurrency group, so no customer's apply, resize or leave may be lost silently: the watch dispatches a job again
// when its run never started, and tells the owner when one failed, never finished, or could not start three times.
import { dispatch, keysUnder, read, tellOwner, write } from './store.mjs';

const START_MIN = 20; // a run starts within minutes; one not started by then was dropped
const RUN_HOURS = 3; // the workflow's own limit is 150 minutes

/** One job: dispatched again, or told to the owner once; a finished, successful one needs nothing. */
async function follow(key, now) {
  const j = await read(key);
  const b = j?.body;
  if (!b || b.result === 'success' || b.done) return;
  const age = now - new Date(b.started ?? b.at);
  const lost = !b.started && age > START_MIN * 60_000;
  if (lost && b.tries < 3) {
    await write(key, { ...b, done: 'dispatched again' });
    return dispatch(b.inputs, b.tries + 1);
  }
  if (!b.result && !lost && age < RUN_HOURS * 3600_000) return; // still waiting or running
  await write(key, { ...b, done: now.toISOString() });
  const what = b.result ?? (b.started ? `not finished after ${RUN_HOURS} hours` : `never started (${b.tries} tries)`);
  await tellOwner(`Hosted job ${b.inputs.action} ${b.inputs.customer ?? ''}: ${what}; run ${b.run ?? 'none'}.`);
}

/** The jobs of the last two days (older ones were followed to their end already; the bucket expires them). */
export async function followJobs(now) {
  const { keys } = await keysUnder('jobs/', 2);
  const recent = keys.filter((k) => now - k.modified < 2 * 86400_000);
  await Promise.all(recent.map((k) => follow(k.key, now)));
}
