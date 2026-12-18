// The error queue: every kind of failure customers' setups, servers and this service reported, kept in the bucket
// (telemetry/errors.json) with how often each day, on how many servers and when, so the owner and a daily check work
// through them and fix each in the code. A kind not seen for a week leaves the queue: fixed, or gone. Kinds only, as the
// events carry them (a step and an HTTP status or error kind), never the text of a customer's data.
import { read, write } from './store.mjs';

const KEY = 'telemetry/errors.json';
const WEEK = 7 * 86400_000;
const KINDS = 200; // past this many, a new kind counts as "more kinds", so no writer can grow the queue without end

/** One failure's kind: who reported it, its step and its error, each only as a short word (a step name, an HTTP status,
 * "error"); free text, which a Mac's own events may hold, becomes "other", so the queue never holds what a customer
 * wrote and its log (hosted.yml errors, public) shows nothing of anyone. */
const word = (v) => (v == null || v === '' ? '' : /^[\w.:-]{1,40}$/.test(String(v)) ? String(v) : 'other');
/** What of an event its kind is made of: all a failure kept for the queue holds. */
export const kindOnly = ({ from, step, error }) => ({ from: word(from), step: word(step), error: word(error) });
export const kindOf = (e) => [e.from, e.step, e.error].map(word).filter(Boolean).join(' ');

/** The pass's failures (customer id and event each) into the queue, timed by this pass (never by what an event says
 * of itself), and kinds a week quiet out of it, with their days; servers only of customers still listed. */
export async function queueErrors(failures, now, listed) {
  const q = (await read(KEY))?.body ?? {};
  const at = now.toISOString(),
    day = at.slice(0, 10);
  for (const { id, e } of failures) {
    const k = kindOf(e) in q || Object.keys(q).length < KINDS ? kindOf(e) : 'more kinds';
    const was = q[k] ?? { count: 0, days: {}, servers: [], first: at };
    const days = { ...was.days, [day]: (was.days?.[day] ?? 0) + 1 };
    q[k] = { ...was, count: was.count + 1, days, last: at, servers: [...new Set([...was.servers, id])] };
  }
  for (const [k, v] of Object.entries(q)) {
    v.servers = v.servers.filter((id) => listed.includes(id)); // one who left leaves nothing here either
    if (now - new Date(v.last) > WEEK) delete q[k];
    else v.days = Object.fromEntries(Object.entries(v.days ?? {}).filter(([d]) => now - new Date(d) <= WEEK));
  }
  await write(KEY, q);
}

/** The morning line: each kind seen since yesterday (UTC), by how often since. */
export async function errorsToday(now) {
  const q = (await read(KEY))?.body ?? {};
  const days = [0, 1].map((n) => new Date(now - n * 86400_000).toISOString().slice(0, 10)); // today and yesterday
  const day = Object.entries(q)
    .map(([k, v]) => [k, v, days.reduce((n, d) => n + (v.days?.[d] ?? 0), 0)])
    .filter(([, , n]) => n)
    .sort((a, b) => b[2] - a[2]);
  if (!day.length) return 'no errors since yesterday';
  const kinds = day.slice(0, 5).map(([k, v, n]) => `${n}x (${k}; ${v.servers.length} server(s) this week)`);
  return `errors since yesterday to fix: ${kinds.join('; ')}${day.length > 5 ? `; and ${day.length - 5} more kinds` : ''}`;
}
