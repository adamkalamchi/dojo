// What the join service does with Stripe, through a restricted key (read checkout sessions, customers and prices; write
// subscriptions, to move one to the size its customer chose or cancel it when they leave): a paid checkout is a
// customer's pass to claim a server, and a customer whose payment stopped has their server stopped. Owner-invited test
// users have no subscription and are never stopped here.
import { StopInstancesCommand, StartInstancesCommand } from '@aws-sdk/client-ec2';
import { dispatch, editList, ec2, event, fail, param, tellOwner, write } from './store.mjs';
import { noticeKey, purchase } from './rules.mjs';

const KEEP_DAYS = 30; // a stopped customer's sealed data waits this long for them to pay again, then all of it goes
const LAPSED = ['canceled', 'unpaid', 'incomplete_expired'];

/** Stripe's API with the restricted key, or null when there is none. */
async function stripe() {
  const key = await param('Stripe API key');
  return (
    key &&
    ((path, method = 'GET', form) =>
      fetch(`https://api.stripe.com/v1/${path}`, {
        method,
        body: form && new URLSearchParams(form),
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`stripe-${r.status}`)))))
  );
}

/** A leaving customer's subscription ends now, so nothing more is charged: whether Stripe confirmed it. */
export async function cancel(subscription) {
  const api = await stripe();
  return (
    Boolean(api) &&
    api(`subscriptions/${subscription}`, 'DELETE').then(
      () => true,
      () => false,
    )
  ); // they are told to cancel it themselves
}

/** Stripe's API and the price of a server size (the "Stripe prices" setting: {instance type: price id}). */
async function priced(type) {
  const [api, prices] = [await stripe(), JSON.parse((await param('Stripe prices')) ?? '{}')];
  if (!api || !prices[type]) throw fail(503, 'sizes are not priced yet; the operator sees this');
  return { api, price: prices[type] };
}

/** What a server size costs a month, in dollars, as Stripe holds its price. */
export async function monthly(type) {
  const { api, price } = await priced(type);
  return (await api(`prices/${price}`)).unit_amount / 100;
}

/** Their subscription moves to a size's price now; Stripe charges or credits the rest of the month. */
export async function reprice(subscription, type) {
  const { api, price } = await priced(type);
  const item = (await api(`subscriptions/${subscription}`)).items.data[0].id;
  await api(`subscriptions/${subscription}`, 'POST', {
    'items[0][id]': item,
    'items[0][price]': price,
    proration_behavior: 'create_prorations',
  });
}

/** What a checkout session bought, as Stripe holds it ({email, subscription}); refused unless it is complete and its
 * subscription live. */
export async function bought(id) {
  const api = await stripe();
  if (!api) throw fail(503, 'payments are not set up yet; the operator sees this');
  const s = await api(`checkout/sessions/${id}?expand[]=subscription`).catch((e) => {
    if (e.message === 'stripe-404') return null; // not a checkout of this operator's: refused below
    throw e;
  });
  return (
    purchase(s) ?? Promise.reject(fail(402, "that checkout has no live subscription; subscribe on the operator's site"))
  );
}

/** Checkout sessions created since a time, newest first, at most 500; null with no Stripe key. */
export async function checkoutsSince(since) {
  const api = await stripe();
  if (!api) return null;
  const all = [];
  for (let after = ''; all.length < 500; ) {
    const page = await api(`checkout/sessions?limit=100&created[gte]=${Math.floor(since / 1000)}${after}`);
    all.push(...page.data);
    if (!page.has_more) break;
    after = `&starting_after=${page.data.at(-1).id}`;
  }
  return all;
}

/** Each hour, for a paying customer: payment stopped (cancelled, or unpaid after Stripe's retries) stops their server,
 * their sealed data kept; paying again starts it; after KEEP_DAYS stopped, everything of theirs is deleted (leave).
 * The stop is a state, `suspended` in their customers.json entry, which every apply (customer/main.tf), resize and the
 * watch's restart keep to until they pay again. Their Mac reads billing.json and their agent tells them
 * (hooks/dojo-hook.mjs, notices). */
export async function billing(c, server, now) {
  const mark = (fields) => editList((list) => list.map((e) => (e.id === c.id ? { ...e, ...fields } : e)));
  const api = c.subscription && (await stripe());
  if (!api) return;
  const lapsed = LAPSED.includes((await api(`subscriptions/${c.subscription}`)).status);
  const notice = (status) =>
    write(noticeKey(c.id, 'billing.json'), { status, since: now.toISOString(), keep_days: KEEP_DAYS });
  if (lapsed && !c.suspended) {
    if (server) await ec2.send(new StopInstancesCommand({ InstanceIds: [server.id] }));
    await mark({ suspended: now.toISOString() });
    await notice('stopped');
    await tellOwner(`Hosted dojo ${c.id}: payment stopped (${KEEP_DAYS} days to pay before it is deleted).`);
    return event(c.id, 'billing', 'stopped');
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
    await tellOwner(`Hosted dojo ${c.id}: unpaid for ${KEEP_DAYS} days, deleting everything of theirs.`);
    await event(c.id, 'billing', 'deleting');
  }
}
