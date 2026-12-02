import type { Sql } from '../index/db.ts';
import { slugify } from './events.ts';

export type TopicRef = { slug: string; name: string; parent: string | null };

export type Route =
  | { kind: 'topic'; topic: TopicRef; rest: string } // "falcon: ..." or "#falcon ..."
  | { kind: 'move'; topic: TopicRef } // "move to falcon"
  | { kind: 'none' };

const HEAD = /^\s*(?:#([\w-]+)\b|([^\n:]{2,40}?)\s*:)\s*/;
const SAID = /^\s*(?:\S+\s+){0,7}?topic\b[\s:,.-]*(?:(?:is|to)\s+)?#?(.+)/i; // "topic: falcon", "Um, so the topic is falcon"
const FILLER = /^\s*(?:(?:u+m+|u+h+|e+rm*|a+h+|o+h+|ok(?:ay)?|so|hey|well|alright)\b[\s,.!-]*)+/i; // speech opens with "Um,"
const MOVE =
  /^\s*(?:move|file|refile)\s+(?:this\s+)?(?:to|under|into)\s+(?:the\s+)?#?([\w -]{2,40}?)\s*(?:topic)?\s*[.!]?\s*$/i;

/** Every name, slug and alias, normalized, mapped to its topic. */
export async function topicIndex(sql: Sql): Promise<Map<string, TopicRef>> {
  const { rows } = await sql.query<TopicRef & { aliases: string[] }>(
    'select slug, name, parent, aliases from topics where retired_at is null',
  );
  const m = new Map<string, TopicRef>();
  for (const t of rows) {
    const ref = { slug: t.slug, name: t.name, parent: t.parent };
    for (const k of [t.slug, t.name, ...(t.aliases ?? [])]) m.set(slugify(k), ref);
  }
  return m;
}

/** A live topic by its name, slug or alias. */
export const findTopic = async (sql: Sql, name: string) => (await topicIndex(sql)).get(slugify(name));
/** The topic the longest leading one to four of these words name. */
function named(words: string[], index: Map<string, TopicRef>) {
  for (let n = Math.min(4, words.length); n > 0; n--) {
    const t = index.get(slugify(words.slice(0, n).join(' '))); // slugify drops trailing punctuation
    if (t) return t;
  }
}

/**
 * Deterministic routing on the first words of a message. Only an exact topic name, slug
 * or alias counts, so ordinary sentences never reroute; loose (a chat with no topic yet) also takes
 * a name anywhere in its first eight words.
 */
export function route(text: string, index: Map<string, TopicRef>, loose = false): Route {
  const message = text.replace(FILLER, '');
  const mv = MOVE.exec(message.split('\n')[0]);
  if (mv) {
    const t = index.get(slugify(mv[1]));
    if (t) return { kind: 'move', topic: t };
  }
  const said = SAID.exec(message.split('\n')[0]);
  const t = said && named(said[1].split(/\s+/), index);
  if (t) return { kind: 'topic', topic: t, rest: message.slice(said[0].length) };
  const h = HEAD.exec(message);
  const head = h && index.get(slugify(h[1] ?? h[2]));
  if (head) return { kind: 'topic', topic: head, rest: message.slice(h[0].length) };
  const words = message.split(/\s+/, 8);
  const near = loose && words.map((_, i) => named(words.slice(i), index)).find(Boolean);
  return near ? { kind: 'topic', topic: near, rest: message } : { kind: 'none' };
}
