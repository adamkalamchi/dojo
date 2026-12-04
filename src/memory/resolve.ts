import { findPeople } from '../graph/query.ts';
import type { Sql } from '../index/db.ts';
import { slugify } from '../topics/events.ts';
import { topicIndex } from '../topics/route.ts';
import { docId, FACETS, type Subject } from './facets.ts';

const about = (kind: string, key: string, name: string): Subject => ({ id: key, kind, key, name, facet: 'about' });

type P = { id: string; name: string | null; sessions: number };
/** One clear person, or none: an exact unique name, the only match, or a match far more active than the next. */
function pickPerson(q: string, ps: P[]): P | null {
  const exact = ps.filter((p) => p.name?.toLowerCase() === q.trim().toLowerCase());
  if (exact.length === 1) return exact[0];
  if (ps.length === 1) return ps[0];
  if (ps.length > 1 && !exact.length && ps[0].sessions >= 3 * Math.max(1, ps[1].sessions)) return ps[0];
  return null;
}

/** The reply when a reference resolves to nothing: the people a name could be, to ask the owner to choose between, else `none`. */
export async function askWhich(sql: Sql, q: string, none: string, then = ''): Promise<string> {
  const ps = await findPeople(sql, q, 5);
  if (ps.length < 2 || pickPerson(q, ps)) return none;
  return `"${q}" could be several people; ask the owner which${then}:\n${ps.map((p) => `person:${p.id} ${p.name ?? ''} (${p.sessions} conversations)`).join('\n')}`;
}

/**
 * Any node by what the owner would call it: "me" (or one of their facets: profile, voice, speech), a node id,
 * a topic, a person (name, email, phone), a company (name or domain), a place, or any named node.
 */
export async function resolveSubject(sql: Sql, q: string): Promise<Subject | null> {
  const t = q.trim();
  if (/^(me|myself|i)$/i.test(t)) return about('owner', 'me', 'Me');
  if (t === 'skip') return about('owner', 'skip', 'skipped names'); // who.ts, answers
  if (FACETS.owner[t.toLowerCase()])
    return { id: docId('me', t.toLowerCase()), kind: 'owner', key: 'me', name: 'Me', facet: t.toLowerCase() };
  const node = (
    await sql.query<{ id: string; type: string; name: string }>(
      `select id, type, name from nodes where id = $1 limit 1`,
      [t],
    )
  ).rows[0];
  if (node) return about(node.type, node.id, node.name);
  const topic = (await topicIndex(sql)).get(slugify(t));
  if (topic) return about('topic', `topic:${topic.slug}`, topic.name);
  const people = await findPeople(sql, t, 3);
  const person = pickPerson(t, people);
  if (person) return about('person', `person:${person.id}`, person.name ?? t);
  if (people.length > 1) return null; // ambiguous: callers show the choices instead of guessing
  const other = (
    await sql.query<{ id: string; type: string; name: string }>(
      `select id, type, name from nodes where type <> 'person' and (lower(name) = lower($1)
       or id in (select 'company:' || id from companies where domain = lower($1) or domain like lower($1) || '.%'))
     order by type = 'company' desc limit 1`,
      [t],
    )
  ).rows[0];
  return other ? about(other.type, other.id, other.name) : null;
}
