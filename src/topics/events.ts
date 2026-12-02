import { randomUUID } from 'node:crypto';
import { appendRecords } from '../archive/serial.ts';
import { drainSpool, spool } from '../archive/spool.ts';
import type { Rec } from '../archive/types.ts';
import type { DojoEvent } from '../index/types.ts';

/** Topic slugs: lowercase words joined by hyphens. Accents fold to their base letter, so Renée Lark is renee-lark. */
export const slugify = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

function rec(e: DojoEvent, key: string): Rec {
  const at = 'at' in e ? (e.at ?? null) : null;
  return { source: 'dojo', kind: 'event', key: `${e.type}:${key}`, at, body: JSON.stringify(e) };
}

/** Durably record decisions in the archive. The derived layer replays them. */
export async function recordEvents(archiveRoot: string, events: DojoEvent[]): Promise<number> {
  return appendRecords(archiveRoot, toRecs(events));
}

/** For the owner's turn: spool the decisions (durable now) and move them into the archive in the background. */
export function recordEventsSoon(home: string, archiveRoot: string, events: DojoEvent[]): Promise<unknown> {
  spool(home, toRecs(events));
  return drainSpool(home, archiveRoot).catch(() => 0); // the next tick retries; the spool keeps them
}

function toRecs(events: DojoEvent[]): Rec[] {
  const now = new Date().toISOString();
  return events.map((e) => rec(e, (KEYS[e.type] as (e: DojoEvent, now: string) => string)(e, now)));
}

type Of<K extends DojoEvent['type']> = Extract<DojoEvent, { type: K }>;
const byId = (e: { id: string }) => e.id;
const idAt = (e: { id: string; at: string }) => `${e.id}:${e.at}`;
const pair = (e: { a: string; b: string }) => `${e.a}|${e.b}`;
const edge = (e: Of<'edge.add' | 'edge.remove'>) => `${e.src}|${e.rel}|${e.dst}:${e.at}`;

/** Each event's record key. */
const KEYS: { [K in DojoEvent['type']]: (e: Of<K>, now: string) => string } = {
  'topic.define': (e) => e.slug,
  'topic.refile': (e) => `refile:${e.at}`,
  'session.file': (e, now) => `${e.session}:${e.at ?? now}`,
  'fact.add': byId,
  'pref.add': byId,
  'review.add': byId,
  'statement.add': byId,
  'pref.remove': idAt,
  'review.resolve': idAt,
  'node.define': idAt,
  'card.move': idAt,
  'topic.retire': (e) => `${e.slug}:${e.at}`,
  'topic.infer': (e) => `${e.session}:${e.model}`,
  'thread.goal': (e) => `${e.session}:${e.at}`,
  'link.check': (e) => e.key,
  'memory.write': (e) => `${e.subject}:${e.at}`,
  'type.define': (e) => `${e.name}:${e.at}`,
  'person.same': pair,
  'person.different': pair,
  'person.name': (e) => `${e.node}:${e.at}`,
  'edge.add': edge,
  'edge.remove': edge,
  'legacy.id': (e) => `${e.old}|${e.kind}|${e.value}`,
  'source.spec': (e) => `${e.source}:${e.at}`,
  'app.data': (e) => `${e.app}/${e.dataset}/${e.key}:${e.at}`,
};

export function newFact(topic: string, text: string, session?: string | null): DojoEvent {
  return {
    type: 'fact.add',
    id: randomUUID(),
    topic,
    text: text.trim(),
    session: session ?? null,
    at: new Date().toISOString(),
  };
}

export function fileSession(session: string, topic: string): DojoEvent {
  return { type: 'session.file', session, topic, how: 'explicit', at: new Date().toISOString() };
}
