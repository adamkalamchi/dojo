// Who a recording is of, from lookups alone (no model call): the calendar event near its start that fits it better than a
// neighbouring recording does, the speakers another recording of the same call names, the person a note is titled after,
// and the companies from the user's email a misheard word sounds like (Double Metaphone: "Nor Wind" and Northwind, "Contoso" and Kontoso).
import { doubleMetaphone } from 'double-metaphone';
import { distance } from 'fastest-levenshtein';
import type { Sql } from '../index/db.ts';
import { MEETINGS } from '../index/providers.ts';

export type Event = { title: string | null; at: string; invitees: string[]; domains: string[] };
export type Heard = { heard: string; name: string };
export type Who = {
  event: Event | null;
  heard: string[];
  titled?: string;
  companies: string[];
  sounds: Heard[];
  glossary: Heard[];
  settled?: { label: string; name: string }[];
};
const SAME_CALL = 20 * 60e3; // recordings this close in start are copies of one call (a phone recording and the Meet transcript)
export const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const named = (text: string, name: string) =>
  [name, name.split(/\s+/)[0]].some((n) => n.length >= 3 && new RegExp(`\\b${esc(n)}\\b`, 'i').test(text));
/** Full names that open two lines or more ("Rowan Vale: ..."): a summary's "Action Items:" opens one, a "Speaker 2" names no one. */
const speakersIn = (text: string) => {
  const all = [...text.matchAll(/^(\p{Lu}[\p{L}'.-]+(?: \p{Lu}[\p{L}'.-]+)+): /gmu)]
    .map((m) => m[1])
    .filter((n) => !/^Speaker \d/.test(n));
  return [...new Set(all)].filter((n) => all.indexOf(n) !== all.lastIndexOf(n));
};

export async function whoIs(
  sql: Sql,
  r: { id: string; title: string | null; at: string; start?: string | null },
  text: string,
): Promise<Who> {
  const start = new Date(r.start ?? r.at).getTime(),
    title = r.title ?? '',
    head = text.slice(0, 20000);
  const near = await nearRecordings(sql, r.id, start);
  const heard = [...new Set(near.filter((o) => off(o.at, start) <= SAME_CALL).flatMap((o) => speakersIn(o.text)))];
  const others = near.filter((o) => off(o.at, start) > SAME_CALL);
  const events = await calendarNear(sql, start);
  const score = (e: Event) =>
    ((e.title ?? '').toLowerCase() === title.toLowerCase() ? 3 : 0) +
    3 * e.invitees.filter((n) => named(title, n)).length +
    2 * e.invitees.filter((n) => heard.includes(n)).length +
    Math.min(2, e.invitees.filter((n) => named(head, n)).length);
  const event =
    events
      .filter(
        (e) => score(e) > 0 && !others.some((o) => off(e.at, new Date(o.at).getTime()) + SAME_CALL < off(e.at, start)),
      ) // a neighbour started nearer
      .sort((a, b) => score(b) - score(a) || off(a.at, start) - off(b.at, start))[0] ?? null;
  const titled = await titledPerson(sql, title);
  const domains = event?.domains ?? [],
    companies = await invitedCompanies(sql, domains);
  return {
    event,
    heard,
    titled,
    companies,
    sounds: await soundsLike(sql, text, start, domains),
    glossary: await settled(sql),
  };
}

const off = (at: string, t: number) => Math.abs(new Date(at).getTime() - t);

/** Other recordings within three hours of the start, with their text. */
const nearRecordings = async (sql: Sql, id: string, start: number) =>
  (
    await sql.query<{ at: string; text: string }>(
      `select coalesce(s.started_at, s.last_at) at, coalesce((select string_agg(left(t.text, 60000), ' ')
     from turns t where t.session_id = s.id), '') text from sessions s where s.provider = any($1) and s.id <> $2
     and coalesce(s.started_at, s.last_at) between $3::timestamptz - interval '3 hours' and $3::timestamptz + interval '3 hours'`,
      [MEETINGS, id, new Date(start)],
    )
  ).rows;

/** Calendar events near the start, with their invitees and their addresses' domains. */
const calendarNear = async (sql: Sql, start: number) =>
  (
    await sql.query<Event>(
      `select s.title, s.last_at at, coalesce((select array_agg(distinct n.name) from edges e join nodes n on n.id = e.src
     where e.dst = s.id and n.type = 'person'), '{}') invitees, coalesce((select array_agg(distinct split_part(i.value, '@', 2)) from session_ids i
     where i.session_id = s.id and i.kind = 'email'), '{}') domains from sessions s where s.provider = 'calendar'
     and s.last_at between $1::timestamptz - interval '1 hour' and $1::timestamptz + interval '30 minutes'`,
      [new Date(start)],
    )
  ).rows;

/** The person a note is titled after. */
const titledPerson = async (sql: Sql, title: string) =>
  (
    await sql.query<{ name: string }>(
      'select name from people where not me and (lower(name) = lower($1) or lower($1) = any(aka)) order by sessions desc limit 1',
      [title],
    )
  ).rows[0]?.name;

/** The invitees' companies, from their addresses. */
const invitedCompanies = async (sql: Sql, domains: string[]) =>
  (
    await sql.query<{ name: string; domain: string }>('select name, domain from companies where domain = any($1)', [
      domains,
    ])
  ).rows.map((c) => companyWords(c.name, c.domain)[0]);

const code = (w: string) => doubleMetaphone(w)[0]; // the primary Double Metaphone code
const words = (x: string) => x.split(/[\s-]+/);
/** Two words sound alike when their codes match, or one starts the other and is at least three long, as when a sound at a name's end is lost. */
const wordAlike = (a: string, b: string) => {
  const [x, y] = [code(a), code(b)].sort((p, q) => p.length - q.length);
  return x.length >= 2 && (x === y || (x.length >= 3 && y.startsWith(x)));
};
/** Every word of three letters or more in `heard` sounds like one of the name's words. */
export const heardAs = (heard: string, name: string) =>
  words(heard).every((w) => w.length < 3 || words(name).some((n) => wordAlike(w, n)));

/** Every name dojo knows, lower-cased: people, their other names, and companies by name and by their domain's words. */
export const knownNames = async (sql: Sql) =>
  new Set([
    ...(
      await sql.query<{ n: string }>(
        'select lower(name) n from people where name is not null union select lower(unnest(aka)) from people',
      )
    ).rows.map((r) => r.n),
    ...(await sql.query<{ name: string; domain: string }>('select name, domain from companies')).rows.flatMap((c) =>
      [c.name, companyWords(c.name, c.domain)[0]].map((x) => x.toLowerCase()),
    ),
  ]);

/** A company is named by its domain's words: northwindgroup.com is "Northwind Group", atomixdata.com "Atomix Data"; the first word is what is said aloud. */
const SUFFIX =
  /^(.{2,}?)(group|data|team|labs?|capital|partners|financial|mortgage|insurance|bank|holdings|tech|systems|solutions|services|software|ai|inc|co)$/;
const companyWords = (name: string, domain: string) => {
  const m = SUFFIX.exec(domain.split('.')[0].toLowerCase());
  return m
    ? [
        `${m[1].toUpperCase().length <= 4 ? m[1].toUpperCase() : m[1][0].toUpperCase() + m[1].slice(1)} ${m[2][0].toUpperCase()}${m[2].slice(1)}`,
        m[1],
      ]
    : [name, name.split(/\s+/)[0]];
};

/** Rare words that sound like a company in their email: hints. Nearest spelling first (stable), then the invitees', then nearest in time. */
async function soundsLike(sql: Sql, text: string, at: number, domains: string[]): Promise<Heard[]> {
  const byCode = new Map<string, { full: string; said: string }[]>();
  for (const c of (
    await sql.query<{ name: string; domain: string }>(
      `select name, domain from companies where sessions >= 3 or domain = any($2)
     order by domain = any($2) desc, abs(extract(epoch from coalesce(last_at, 'epoch') - $1::timestamptz)), sessions desc`,
      [new Date(at), domains],
    )
  ).rows) {
    const [full, said] = companyWords(c.name, c.domain),
      list = byCode.get(code(said)) ?? [];
    if (code(said).length >= 2 && list.length < 8)
      byCode.set(code(said), [...list, { full, said: said.toLowerCase() }]);
  }
  const rare = (
    await sql.query<{ w: string }>(
      `select w from unnest($1::text[]) w where not exists (select 1 from lexicon l where l.word = any(tsvector_to_array(to_tsvector('english', w))))`,
      [[...new Set(text.match(/\b[A-Z][A-Za-z]{2,}\b/g) ?? [])]],
    )
  ).rows.map((r) => r.w);
  return rare
    .flatMap((w) => {
      const n = (byCode.get(code(w)) ?? [])
        .filter((x) => x.said !== w.toLowerCase())
        .sort((a, b) => distance(w.toLowerCase(), a.said) - distance(w.toLowerCase(), b.said)); // the fewest edits first: "atom" is nearer "atomix" than "anatomy"
      return n.length
        ? [
            {
              heard: w,
              name: n
                .slice(0, 2)
                .map((x) => x.full)
                .join(' or '),
            },
          ]
        : [];
    })
    .slice(0, 30);
}
export const sameHeard = (a: { heard: string }, b: { heard: string }) =>
  a.heard.toLowerCase() === b.heard.toLowerCase();
/** What the owner said of misheard names: their note on a node that it is "heard as" something (a build card's note only tells of one); one they skipped has no name.
 * The newest answer for a name holds, so a skip withdraws an earlier answer (the archive keeps both). */
export const answers = async (sql: Sql): Promise<(Heard & { node: string; at: string })[]> =>
  (
    await sql.query<Heard & { node: string; at: string }>(
      `select distinct on (lower(h.heard)) h.heard, coalesce(n.name, '') as name, s.node, s.at::text as at from statements s left join nodes n on n.id = s.node
       cross join lateral regexp_matches(s.text, 'heard as (?:["“]([^"”]+)["”]|([^"“,.;]+))', 'gi') m cross join lateral (select trim(coalesce(m[1], m[2])) heard) h
       where n.type <> 'card' or s.node = 'skip' order by lower(h.heard), s.at desc`,
    )
  ).rows;
/** The misheard names they settled, applied everywhere. */
export const settled = async (sql: Sql): Promise<Heard[]> =>
  (await answers(sql)).flatMap(({ heard, name }) => (name ? [{ heard, name }] : []));

/** Speaker labels from the transcript's own cues (as in Adobe Research's text-based speaker identification, 2024): "I'm Kit" names the speaker;
    "Kit, how are you?" or "thanks, Kit" names whoever answers or spoke last, never the speaker; two votes or an introduction settle a label. */
export function knownSpeakers(
  text: string,
  owner: string,
  title: string | null,
  w: Who,
): { label: string; name: string }[] {
  const names = [owner, ...(w.event?.invitees ?? []), ...w.heard, ...(w.titled ? [w.titled] : [])];
  const votes = cueVotes(text, names);
  const them =
    w.titled ??
    [...(w.event?.invitees ?? []), ...w.heard].find((n) => title && named(title, n)) ??
    (w.event?.invitees.length === 1 ? w.event.invitees[0] : undefined);
  const out = [
    ...(/^Me: /m.test(text) ? [{ label: 'Me', name: owner }] : []),
    ...(them && /^Them: /m.test(text) ? [{ label: 'Them', name: them }] : []),
  ];
  for (const [k] of [...votes].filter(([, v]) => v >= 2).sort((a, b) => b[1] - a[1])) {
    const [label, name] = k.split('\t');
    if (!out.some((o) => o.label === label || o.name === name)) out.push({ label, name });
  }
  return out;
}

/** Votes for "label\tname": an introduction counts two; a name addressed counts for whoever answers or spoke last, and against the speaker. */
function cueVotes(text: string, names: string[]) {
  const turns = [...text.matchAll(/^(Speaker \d+|Me|Them): (.*)$/gm)];
  const votes = new Map<string, number>(),
    vote = (label: string | undefined, n: string, by: number) =>
      label && votes.set(`${label}\t${n}`, (votes.get(`${label}\t${n}`) ?? 0) + by);
  turns.forEach(([, label, say], i) =>
    names.forEach((n) => {
      const f = esc(n.split(/\s+/)[0]),
        other = (d: number) =>
          turns
            .slice(d > 0 ? i + 1 : 0, d > 0 ? undefined : i)
            .filter((t) => t[1] !== label)
            .at(d > 0 ? 0 : -1)?.[1];
      if (new RegExp(`\\b(I'm|I am|my name is|this is) ${f}\\b`, 'i').test(say)) vote(label, n, 2);
      if (new RegExp(`^(hey |hi |thanks,? |thank you,? )?${f}\\b[,!?]`, 'i').test(say)) {
        vote(other(1), n, 1);
        vote(label, n, -9);
      }
      if (new RegExp(`,? ${f}[.!?]?$`, 'i').test(say)) {
        vote(other(-1), n, 1);
        vote(label, n, -9);
      }
    }),
  );
  return votes;
}
