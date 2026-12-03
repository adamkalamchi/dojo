// What the join service reads from Stripe, read-only (a restricted key: checkout sessions, subscriptions and
// customers): paid sign-ups through the payment link become invitations, and a customer whose payment stopped has
// their server stopped. Owner-invited test users have no subscription and are never stopped here.
import { StopInstancesCommand, StartInstancesCommand } from '@aws-sdk/client-ec2';
import { dispatch, editList, ec2, event, fail, param, read, tellOwner, write } from './store.mjs';
import { noticeKey, signups, unpaidExpired } from './rules.mjs';

const KEEP_DAYS = 30; // a stopped customer's sealed data waits this long for them to pay again, then all of it goes
const LAPSED = ['canceled', 'unpaid', 'incomplete_expired'];

/** Stripe's API with the restricted key, or null when there is none. */
async function stripe() {
  const key = await param('Stripe API key');
  return (
    key &&
    ((path) =>
      fetch(`https://api.stripe.com/v1/${path}`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`stripe-${r.status}`)))))
  );
}

/** Paid sign-ups of the last 30 days, still subscribed and not invited yet, become invitations (none when `dry`): how
 * many Stripe listed and matched, or why it could not look. */
export async function paid(invite, dry = false) {
  const api = await stripe();
  if (!api) return 'no Stripe key';
  const sessions = await recent(api);
  const fresh = [];
  for (const p of signups(sessions)) {
    if (await read(`invites/${p.github}.json`)) continue; // invited already, or joined
    const sub = p.subscription && (await api(`subscriptions/${p.subscription}`));
    if (['active', 'trialing'].includes(sub?.status)) fresh.push(p); // one who cancelled (and left) is not invited back
  }
  if (!dry) for (const p of fresh) await invite(p.email, p.github, 'stripe', p.subscription);
  return { sessions: sessions.length, signups: signups(sessions).length, new: fresh.length };
}

/** Completed checkouts of the last 30 days, newest first. */
async function recent(api) {
  const since = Math.floor(Date.now() / 1000) - 30 * 86400;
  return (await api(`checkout/sessions?status=complete&limit=100&created[gte]=${since}`)).data;
}

/** The live subscription a GitHub account paid for through the payment page join.sh opened, if any. */
export async function payment(login) {
  const api = await stripe();
  if (!api) throw fail(503, 'payments are not set up yet; the operator sees this');
  for (const p of signups(await recent(api)).filter((s) => s.github === login)) {
    if (['active', 'trialing'].includes((await api(`subscriptions/${p.subscription}`)).status)) return p.subscription;
  }
}

/** Each hour, for a paying customer: payment stopped (cancelled, or unpaid after Stripe's retries) stops their server,
 * their sealed data kept; paying again starts it; after KEEP_DAYS stopped, everything of theirs is deleted (leave).
 * The stop is a state, `suspended` in their customers.json entry, which every apply (customer/main.tf), resize and the
 * watch's restart keep to until they pay again. Their Mac reads billing.json and their agent tells them
 * (hooks/dojo-hook.mjs, notices). */
export async function billing(c, server, now) {
  const mark = (fields) => editList((list) => list.map((e) => (e.id === c.id ? { ...e, ...fields } : e)));
  if (unpaidExpired(c, now)) {
    await mark({ leaving: now.toISOString() }); // a sign-up that never paid: their stopped server and all of theirs go
    await dispatch({ action: 'leave', customer: c.id });
    return event(c.id, 'billing', 'unpaid');
  }
  const api = c.subscription && (await stripe());
  if (!api) return;
  const lapsed = LAPSED.includes((await api(`subscriptions/${c.subscription}`)).status);
  const notice = (status) => write(noticeKey(c.id, 'billing.json'), { status, since: now.toISOString(), keep_days: KEEP_DAYS });
  if (lapsed && !c.suspended) {
    if (server) await ec2.send(new StopInstancesCommand({ InstanceIds: [server.id] }));
    await mark({ suspended: now.toISOString() });
    await notice('stopped');
    await event(c.id, 'billing', 'stopped');
    return tellOwner(`Hosted dojo ${c.id}: payment stopped, so its server is stopped; deleted in ${KEEP_DAYS} days.`);
  }
  if (!lapsed && c.suspended) {
    if (server) await ec2.send(new StartInstancesCommand({ InstanceIds: [server.id] }));
    await mark({ suspended: undefined, leaving: undefined });
    await notice('active');
    return event(c.id, 'billing', 'resumed');
  }
  if (lapsed && !c.leaving && now - new Date(c.suspended) > KEEP_DAYS * 86400_000) {
    await mark({ leaving: now.toISOString() });
    await dispatch({ action: 'leave', customer: c.id });
    await event(c.id, 'billing', 'deleting');
  }
}

