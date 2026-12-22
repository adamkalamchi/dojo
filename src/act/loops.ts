// Open loops: what the owner owes and what they wait on, gathered by code from what is already known, never a
// model's guess. A meeting's commitments come from its cleaning (paid once, memory/clean.ts); a conversation's last
// word comes from email threads and texts. Each loop closes when later contact answers it, or when the owner says so.
import { createHash } from 'node:crypto';
import type { Sql } from '../index/db.ts';
import { parse } from '../index/types.ts';
import { DRAFT } from '../index/normalize/email.ts';
import type { Clean } from '../memory/clean.ts';
import { commit } from '../topics/apply.ts';

export type Loop = {
  id: string;
  yours: boolean; // the owner's move, else theirs
  who: string;
  what: string;
  at: string;
  record: string;
  people: string[];
  done?: string; // the later contact that answered it
};
type Owner = { names: Set<string>; from: string[] }; // from: patterns for the From line of the owner's email

const MEETINGS = ['granola', 'google-meet', 'plaud', 'meeting', 'calendar']; // seeing each other again answers both ways
const WAIT_DAYS = 2; // an ask unanswered this long is waited on
const loopId = (...parts: string[]) => createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 10);
const iso = (v: string | Date) => new Date(v).toISOString(); // Postgres hands times back as dates
const day = (v: string) => iso(v).slice(0, 10);
// A loop is something to deliver: a promise to act, never one to refrain, a plan, a stance or a permission.
const PROMISE = /^(?!.*\b(will not|won't|not to|will never)\b).*\b(will|(offered|agreed|promised|committed) to)\b/i;
const HANDOFF = /\b(introduc(e|ing) you|loop(ing)? in|cc'?(ing)?|connect(ing)? you)\b/i; // handing the owner on to someone
const VAGUE = /^(them|they|the|other|speaker|unknown|someone)\b/i; // a cleaning that could not name who said it

async function ownerOf(sql: Sql): Promise<Owner> {
  const me = await sql.query<{ name: string }>( // the owner's name, its parts and every other name they go by
    "select lower(unnest(string_to_array(name, ' ') || name || aka)) name from people where me and name is not null",
  );
  const ids = await sql.query<{ value: string }>(
    "select pi.value from person_ids pi join people p on p.id = pi.person_id where p.me and pi.kind = 'email'",
  );
  const names = new Set(['me', ...me.rows.map((r) => r.name)]);
  return { names, from: ids.rows.flatMap((r) => [`%<${r.value}>%`, `from: ${r.value}`]) };
}

/** Whether the owner said a turn `t`: a text sent from their phone, or an email from one of their addresses (param `p`). */
const OWNER_SAID = (t: string, p: string) =>
  `(${t}.text like 'Me:%' or lower(split_part(${t}.text, E'\\n', 1)) like any(${p}))`;

/** An email's own words: after its headers, before the history it quotes. */
const ownWords = (text: string) =>
  text
    .slice(text.indexOf('\n\n') + 2)
    .split(/\nOn .{0,300}wrote:|\n>|\nFrom: /)[0]
    .replace(/\s+/g, ' ');

/**
 * Loops answered by later contact the right way round (the owner reaching them, or them reaching the owner), or by
 * meeting again, all in one query. A draft answers nothing: it was never sent.
 */
async function answered(sql: Sql, o: Owner, loops: Loop[]): Promise<Loop[]> {
  const asks = loops.map((l, i) => ({ i, after: new Date(Date.parse(l.at) + 2 * 3600_000), ...l })); // past the meeting's own notes
  const { rows } = await sql.query<{ i: number; session: string; at: string }>(
    `select l.i, x.session, x.at from jsonb_to_recordset($1) l(i int, after timestamptz, record text, yours bool, people text[])
     cross join lateral (select s.id session, t.at from session_ids si join sessions s on s.id = si.session_id
       join turns t on t.session_id = s.id where (si.kind, si.value) in (select kind, value from person_ids where person_id = any(l.people))
         and t.at > l.after and s.id <> l.record and t.text not like '${DRAFT}%'
         and (s.provider = any($2) or ${OWNER_SAID('t', '$3')} = l.yours) order by t.at limit 1) x`,
    [JSON.stringify(asks), MEETINGS, o.from],
  );
  const done = new Map(rows.map((r) => [r.i, `${r.session} (${day(r.at)})`]));
  return loops.map((l, i) => (done.has(i) ? { ...l, done: done.get(i) } : l));
}

/** The people on a record besides the owner, by person id and name. */
const PEOPLE_ON = `(select coalesce(array_agg(distinct pi.person_id), '{}') from session_ids si join person_ids pi using (kind, value)
  join people p on p.id = pi.person_id where si.session_id = s.id and not p.me) people,
  (select string_agg(distinct coalesce(p.name, pi.person_id), ', ') from session_ids si join person_ids pi using (kind, value)
  join people p on p.id = pi.person_id where si.session_id = s.id and not p.me) who`;

type Row = Record<'session' | 'provider' | 'at' | 'text' | 'title', string> & { people: string[]; who: string | null };
// A loop's id is what stays put: a call's commitment by its quoted words (a rewording keeps it), a conversation's by the
// id of its last message (a thread folding into another record keeps it).
type Said = { yours: boolean; what: string; who?: string; key?: string };
const loopOf = (r: Row, { yours, what, who = r.who ?? r.title ?? '', key = `${r.session}|${what}` }: Said): Loop => {
  return { id: loopId(key), yours, who, what, at: iso(r.at), record: r.session, people: r.people };
};

/** Every commitment a cleaned meeting holds: the owner's are theirs to keep, the rest are waited on. */
async function commitments(sql: Sql, o: Owner, days: number): Promise<Loop[]> {
  if (o.names.size < 2) return []; // no owner row yet: whose a commitment is cannot be told, so none is guessed
  const { rows } = await sql.query<Row>(
    `select s.id session, s.provider, s.started_at at, s.title, m.text, ${PEOPLE_ON} from memories m join sessions s on m.subject = 'clean:' || s.id
     where m.subject like 'clean:%' and s.started_at >= now() - make_interval(days => $1)`,
    [days],
  );
  return rows.flatMap((r) =>
    ((parse(r.text) as Clean | null)?.facts ?? [])
      .filter((f) => f.kind === 'commitment' && PROMISE.test(f.fact))
      .map((f) => {
        const yours = o.names.has(f.who.toLowerCase());
        const who = yours || VAGUE.test(f.who) ? undefined : f.who;
        return loopOf(r, { yours, what: f.fact, who, key: `${r.session}|${f.quote}` });
      }),
  );
}

/**
 * Conversations whose last word is open: the owner's question, unanswered for days (waited on), or theirs to the owner
 * in a conversation the owner is part of, a question or an introduction (the owner's move). Groups of more than three are left out.
 */
async function lastWords(sql: Sql, o: Owner, days: number): Promise<Loop[]> {
  const { rows } = await sql.query<Row & { turn: string; mine: boolean; wrote: boolean }>(
    `select * from (select distinct on (s.id) s.id session, t.id turn, s.provider, s.title, t.at, t.text, ${PEOPLE_ON}, ${OWNER_SAID('t', '$2')} mine,
       exists (select 1 from turns u where u.session_id = s.id and u.id <> t.id and u.text not like '${DRAFT}%' and ${OWNER_SAID('u', '$2')}) wrote
     from sessions s join turns t on t.session_id = s.id and t.text not like '${DRAFT}%'
     where s.provider in ('email', 'imessage') and s.last_at >= now() - make_interval(days => $1)
     order by s.id, t.at desc, t.id desc) x where cardinality(people) between 1 and 3`,
    [days, o.from],
  );
  const waited = Date.now() - WAIT_DAYS * 86400_000;
  return rows.flatMap((r) => {
    const words = (r.provider === 'email' ? ownWords(r.text) : r.text.replace(/^[^:]*:/, '')).trim();
    const asked = words.includes('?') || (!r.mine && HANDOFF.test(words)); // an introduction needs no question mark
    const open = asked && (r.mine ? Date.parse(r.at) < waited : r.wrote);
    return open ? [loopOf(r, { yours: !r.mine, what: words.slice(0, 200), key: r.turn })] : [];
  });
}

/** Every open loop, newest first: closed ones (the owner said so) left out, answered ones marked with what answered them. */
export async function openLoops(sql: Sql, days = 45): Promise<Loop[]> {
  const o = await ownerOf(sql);
  const closed = new Set(
    (await sql.query<{ id: string }>("select id from statement_facts where id like 'loop:%'")).rows.map((r) => r.id),
  );
  const all = [...(await commitments(sql, o, days)), ...(await lastWords(sql, o, days))];
  const open = all.filter((l) => !closed.has(`loop:${l.id}`));
  return (await answered(sql, o, open)).sort((a, b) => b.at.localeCompare(a.at));
}

const line = (l: Loop) => `- ${l.who || '?'} · ${l.what} · since ${day(l.at)} · ${l.record} · loop ${l.id}`;

/** Loops as the chat reads them: the owner's move, what they wait on, and what later contact probably answered. */
export function loopsText(loops: Loop[]): string {
  const part = (head: string, ls: Loop[]) => (ls.length ? [`## ${head}`, ...ls.map(line)] : []);
  const open = loops.filter((l) => !l.done);
  const answered = loops.filter((l) => l.done).map((l) => ({ ...l, what: `${l.what} → ${l.done}` }));
  const [yours, theirs] = [open.filter((l) => l.yours), open.filter((l) => !l.yours)];
  const out = [...part('Your move', yours), ...part('Waiting on them', theirs), ...part('Probably answered', answered)];
  return out.join('\n') || 'No open loops.';
}

/** The owner closes a loop in plain words: a statement on the person it is with, so a rebuild keeps it and their card learns it. */
export async function closeLoop(sql: Sql, archive: string, id: string, note: string): Promise<string> {
  const loop = (await openLoops(sql, 120)).find((l) => l.id === id); // as far back as open_loops reaches
  if (!loop) return `No open loop ${id}; see open_loops.`;
  const at = new Date().toISOString();
  const text = `Done by ${day(at)}: ${loop.what}${note ? ` (${note})` : ''}`;
  const node = loop.people[0] ? `person:${loop.people[0]}` : 'me';
  await commit(sql, archive, { type: 'statement.add', id: `loop:${id}`, node, facet: 'about', text, by: 'owner', at });
  return `Closed: ${loop.what}`;
}
