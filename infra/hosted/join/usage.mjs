// Each morning the operator's count of the hosted customers, for serving them early: servers made, paying, and active
// (their server took in new chats since yesterday's count). All from what the watch already holds: the customer list
// and each server's content-free hourly health, whose record counts per source are numbers only. The day's count is
// kept (telemetry/usage/<day>.json), for the owner's chart, and told each morning on Telegram. Self-hosted installs send nothing, so GitHub's unique cloners over its 14-day window stand in for them.
import { chats, count } from './rules.mjs';
import { github, read, tellOwner, write } from './store.mjs';

export const USAGE_HOUR = 13; // UTC hour: morning for an operator in the western hemisphere

/** Once a day: count and keep, then tell, with the error queue's last day (errors.mjs). The count is kept first, so a Telegram refusing it never loses the day; the
 * message is tried again each hour until it goes (or is refused for good), and the day is counted once. */
export async function usage(list, recent, at, errors) {
  const day = at.toISOString().slice(0, 10),
    key = (d) => `telemetry/usage/${d}.json`;
  let u = (await read(key(day)))?.body;
  if (u && u.told !== false) return; // counted and told today (a count from before telling was added is told already)
  if (!u) {
    const before = (await read(key(new Date(at - 86400_000).toISOString().slice(0, 10))))?.body;
    const now = Object.fromEntries(await Promise.all(list.map(async (c) => [c.id, chats(await recent(c.id, at))])));
    const cloners = await github('/traffic/clones', 'GET').then(
      async (r) => (r.ok ? (await r.json()).uniques : null),
      () => null, // no token or GitHub down: the summary says unknown
    );
    u = count(day, list, now, before, cloners);
    await write(key(day), { ...u, told: false });
  }
  await tellOwner(
    `Hosted dojo, ${day}: ${u.installs} servers (${u.new} new), ${u.paying} paying, ${u.active} active, ${u.cloners ?? 'unknown'} cloners of the repo in 14 days; ${errors}.`,
  ).catch((e) => {
    if (e.again !== false) throw e; // refused for now: told again next hour
    console.error(`usage: ${e.message}`); // refused for good: never told
  });
  await write(key(day), { ...u, told: true });
}
