// What the join service decides on its own, from content-free evidence only. No I/O here, so the journeys test it
// (test/journeys/hosted-resize.test.ts).

// The sizes a customer's server moves through: it starts on the first. Each step up doubles memory
// and processors, so a step down halves them.
export const TYPES = ['m7g.medium', 'm7g.large', 'm7g.xlarge'];
export const DISK_GB = 50; // where a disk starts (infra/hosted/customer/main.tf); it only grows
// A paying customer's size is theirs to choose: each has its own price (billing.mjs, reprice), and their agent offers the
// next size up while the server still runs well, or down after three roomy days. An invited test user pays nothing, so
// theirs resizes on its own up to what the smallest price pays for: an m7g.medium (about $30 a month), its address ($4)
// and a disk up to 150 GB ($12); anything larger the owner approves on Telegram with the hosted workflow's resize.
export const AUTO = { type: 'm7g.medium', disk_gb: 150 };

// One hourly health sample (src/hosted/telemetry.ts): short of memory, swapping, or more work than processors.
const tight = (h) =>
  h.memory.available < 0.1 * h.memory.total || h.memory.swap_used > 0.1 * h.memory.total || h.cpu.load[1] > h.cpu.count;
// Nearing that: a size up is offered here, before it slows them down.
const near = (h) =>
  h.memory.available < 0.25 * h.memory.total ||
  h.memory.swap_used > 0.05 * h.memory.total ||
  h.cpu.load[1] > 0.8 * h.cpu.count;
// Would fit, with room, on half the memory and half the processors.
const roomy = (h) => h.memory.total - h.memory.available < 0.35 * h.memory.total && h.cpu.load[1] < 0.35 * h.cpu.count;

/** The next size for one customer's server, from its events since its last resize: {size, reason} to resize (an
 * instance type, or a disk in GB), {offer} of a size for a paying customer to accept, {alert} when it needs more than
 * the price pays for, or null to leave it. Up on 3 tight hours of the last 6 (offered on 3 near ones); down only after
 * 3 roomy days; the disk grows by half at 80% full. */
export function nextSize(customer, events) {
  const sorted = [...events].sort((a, b) => (a.at < b.at ? -1 : 1));
  const since = sorted.findLast((e) => e.step === 'resize' && e.status === 'finished')?.at ?? '';
  const health = sorted.filter((e) => e.step === 'health' && e.memory && e.cpu && e.at > since);
  const disk = customer.disk_gb ?? DISK_GB;
  const approve = (size) => `; ${size} costs more than its price pays: approve it with the hosted workflow's resize`;
  if (health.at(-1)?.disk?.used_pct >= 80) {
    const size = String(Math.ceil((disk * 1.5) / 10) * 10);
    return Number(size) > AUTO.disk_gb
      ? { alert: `its disk is 80% full${approve(`${size} GB`)}` }
      : { size, reason: 'disk' };
  }
  const i = TYPES.indexOf(customer.type ?? TYPES[0]);
  if (i < 0) return null; // a size the owner chose by hand stays
  const paying = Boolean(customer.subscription);
  if (paying && TYPES[i + 1] && health.slice(-6).filter(near).length >= 3) return { offer: TYPES[i + 1] };
  if (health.slice(-6).filter(tight).length >= 3) {
    const up = TYPES[i + 1];
    if (!up) return { alert: 'it is short of memory or processors at the largest size' };
    return i + 1 > TYPES.indexOf(AUTO.type)
      ? { alert: `it is short of memory or processors${approve(up)}` }
      : { size: up, reason: 'up' };
  }
  if (i > 0 && health.length >= 72 && health.slice(-72).every(roomy))
    return paying ? { offer: TYPES[i - 1] } : { size: TYPES[i - 1], reason: 'down' };
  return null;
}

/** What a checkout session (its subscription expanded) bought: the email they paid with and the subscription, when the
 * checkout is complete and the subscription live; otherwise null. */
export function purchase(s) {
  const live = s?.status === 'complete' && ['active', 'trialing'].includes(s.subscription?.status);
  return live ? { email: s.customer_details?.email ?? null, subscription: s.subscription.id } : null;
}

/** Where the operator's side leaves a notice for a customer's Mac (billing.json): their telemetry, which
 * their Mac reads (src/hosted/telemetry.ts, keep) and cannot write (customer/main.tf). */
export const noticeKey = (id, name) => `customers/${id}/telemetry/${name}`;

// The morning customer count (usage.mjs): a customer is active when their own chat sessions grew since yesterday.
const CHATS = new Set(['claude-code', 'claude', 'codex', 'cursor', 'gpt', 'gemini']); // a person's own sessions

/** Chat records a server's newest health holds, or null when it has sent none. */
export function chats(events) {
  const h = events.findLast((e) => e.step === 'health' && e.counts);
  return h ? Object.entries(h.counts).reduce((n, [s, c]) => n + (CHATS.has(s) ? c : 0), 0) : null;
}

/** Stripe's checkouts of the funnel's window: how many people started one and how many paid, leaving out the owner's
 * own (`mine`: their servers' subscriptions, and every checkout by an email that paid for one). */
export function checkouts(sessions, mine) {
  const email = (s) => s.customer_details?.email;
  const own = new Set(
    sessions
      .filter((s) => s.subscription && mine.has(s.subscription))
      .map(email)
      .filter(Boolean),
  );
  const theirs = sessions.filter((s) => !(s.subscription && mine.has(s.subscription)) && !own.has(email(s)));
  const people = (list) => new Set(list.map((s) => email(s) ?? s.id)).size; // no email yet: the session
  return { started: people(theirs), paid: people(theirs.filter((s) => s.payment_status === 'paid')) };
}

/** The day's count from the customer list, each one's chat records now, yesterday's count, and the funnel's outside
 * stages over GitHub's 14-day window: repo visitors, cloners, checkouts started and paid. */
export function count(day, list, now, before, funnel) {
  const was = before?.chats ?? {};
  return {
    day,
    ...funnel,
    installs: list.length,
    new: list.filter((c) => !(c.id in was)).length,
    paying: list.filter((c) => c.subscription && !c.suspended).length,
    active: list.filter((c) => now[c.id] != null && now[c.id] > (was[c.id] ?? Infinity)).length,
    chats: Object.fromEntries(list.map((c) => [c.id, now[c.id] ?? was[c.id] ?? 0])),
  };
}
