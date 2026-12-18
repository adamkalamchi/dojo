// Each morning the operator's customer funnel over GitHub's 14-day traffic window: visitors of the repo, its unique
// cloners (self-hosted installs send nothing, so these stand in for them), people who started a Stripe checkout and
// who paid; then the hosted servers: made, paying, and active (their own chats grew since yesterday's count, from each
// server's content-free hourly health). The owner's own servers (the "Hosted owner servers" setting, a list of server
// names) and their checkouts are left out. The day's count is kept (telemetry/usage/<day>.json), for the owner's chart,
// and told each morning on Telegram.
import { checkoutsSince } from './billing.mjs';
import { checkouts, chats, count } from './rules.mjs';
import { github, param, read, tellOwner, write } from './store.mjs';

export const USAGE_HOUR = 13; // UTC hour: morning for an operator in the western hemisphere
const WINDOW = 14 * 86400_000; // GitHub's traffic window, which the Stripe stages match

/** GitHub's unique count from a traffic endpoint, or null: no token or GitHub down, and the summary says unknown. */
const uniques = (path) =>
  github(`/traffic/${path}`, 'GET').then(
    async (r) => (r.ok ? (await r.json()).uniques : null),
    () => null,
  );

/** The owner's own server names (the "Hosted owner servers" setting); none when it is unset or not a JSON list. */
async function ownServers() {
  const setting = await param('Hosted owner servers');
  try {
    return new Set(JSON.parse(setting ?? '[]'));
  } catch {
    console.error('usage: "Hosted owner servers" is not a JSON list, so the owner\'s servers are counted'); // fix the setting
    return new Set();
  }
}

/** The funnel's stages before a server, and the list without the owner's own servers. */
async function outside(list, at) {
  const own = await ownServers();
  const mine = new Set(list.filter((c) => own.has(c.id)).map((c) => c.subscription));
  const sessions = await checkoutsSince(at - WINDOW).catch((e) => console.error(`usage: ${e.message}`)); // unknown
  const c = sessions ? checkouts(sessions, mine) : {};
  const funnel = { visitors: await uniques('views'), cloners: await uniques('clones') };
  return {
    funnel: { ...funnel, checkouts: c.started ?? null, paid: c.paid ?? null },
    theirs: list.filter((e) => !own.has(e.id)),
  };
}

/** Once a day: count and keep, then tell, with the error queue's last day (errors.mjs). The count is kept first, so a Telegram refusing it never loses the day; the
 * message is tried again each hour until it goes (or is refused for good), and the day is counted once. */
export async function usage(list, recent, at, errors) {
  const day = at.toISOString().slice(0, 10),
    key = (d) => `telemetry/usage/${d}.json`;
  let u = (await read(key(day)))?.body;
  if (u && u.told !== false) return; // counted and told today (a count from before telling was added is told already)
  if (!u) {
    const before = (await read(key(new Date(at - 86400_000).toISOString().slice(0, 10))))?.body;
    const { funnel, theirs } = await outside(list, at);
    const now = Object.fromEntries(await Promise.all(theirs.map(async (c) => [c.id, chats(await recent(c.id, at))])));
    u = count(day, theirs, now, before, funnel);
    await write(key(day), { ...u, told: false });
  }
  const n = (k) => u[k] ?? 'unknown';
  await tellOwner(
    `Hosted dojo, ${day}, last 14 days: ${n('visitors')} visited the repo, ${n('cloners')} cloned it, ` +
      `${n('checkouts')} started a checkout, ${n('paid')} paid. Servers: ${u.installs} (${u.new} new), ` +
      `${u.paying} paying, ${u.active} active; ${errors}.`,
  ).catch((e) => {
    if (e.again !== false) throw e; // refused for now: told again next hour
    console.error(`usage: ${e.message}`); // refused for good: never told
  });
  await write(key(day), { ...u, told: true });
}
