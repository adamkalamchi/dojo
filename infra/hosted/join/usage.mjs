// Each morning the operator's count of the hosted customers, for serving them early: servers made, paying, and active
// (their server took in new chats since yesterday's count). All from what the watch already holds: the customer list
// and each server's content-free hourly health, whose record counts per source are numbers only. The day's count is
// kept (telemetry/usage/<day>.json), for the owner's chart, and sent to him on Telegram, the one daily summary he asked
// for. Self-hosted installs send nothing, so GitHub's unique cloners over its 14-day window stand in for them.
import { chats, count, summary } from './rules.mjs';
import { github, read, tellOwner, write } from './store.mjs';

export const USAGE_HOUR = 13; // UTC hour: morning for an operator in the western hemisphere

/** Once a day: count, keep, and tell the owner. `recent` reads a customer's last three days of events (watch.mjs). */
export async function usage(list, recent, at) {
  const day = at.toISOString().slice(0, 10),
    key = (d) => `telemetry/usage/${d}.json`;
  if (await read(key(day))) return; // counted today
  const before = (await read(key(new Date(at - 86400_000).toISOString().slice(0, 10))))?.body;
  const now = Object.fromEntries(await Promise.all(list.map(async (c) => [c.id, chats(await recent(c.id, at))])));
  const cloners = await github('/traffic/clones', 'GET').then(
    async (r) => (r.ok ? (await r.json()).uniques : null),
    () => null, // no token or GitHub down: the summary says unknown
  );
  const u = count(day, list, now, before, cloners);
  await write(key(day), u);
  await tellOwner(summary(u));
}
