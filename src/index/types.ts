/** One message in a conversation, derived from archive records. */
export type Turn = {
  id: string; // stable: source:key[:part]; later versions of the same record replace earlier ones
  session: string;
  provider: string;
  role: 'user' | 'assistant' | 'doc';
  text: string;
  at: string | null;
  model?: string | null;
};

/** Facts about a session learned from any record (title, model, start, folder). */
export type SessionInfo = {
  id: string;
  provider: string;
  title?: string | null;
  model?: string | null;
  cwd?: string | null;
  at?: string | null;
};

/** Where a source's records keep their text, speaker, time and thread: dot paths into each record's JSON. */
export type SourceSpec = {
  text: string[];
  role?: string;
  at?: string;
  session?: string;
  title?: string;
  skip?: { path: string; equals: string[] };
};

/** A decision recorded in the archive: replayed in order to rebuild topics, filing and facts. */
export type DojoEvent =
  | {
      type: 'topic.define';
      slug: string;
      name: string;
      parent?: string | null;
      aliases?: string[];
      paths?: string[];
      at?: string;
      description?: string;
      icon?: string;
      order?: number;
      chats?: boolean;
    }
  | { type: 'topic.retire'; slug: string; into?: string | null; at: string }
  | { type: 'topic.refile'; sessions: string[]; at: string }
  | { type: 'session.file'; session: string; topic: string; how: 'explicit' | 'import' | 'rule'; at?: string | null }
  | { type: 'fact.add'; id: string; topic: string; text: string; session?: string | null; at: string }
  // place: where the rule applies ("every", "topic:<slug>", "work:<use case>"); said: the user's own words it came from
  | { type: 'pref.add'; id: string; text: string; at: string; place?: string; said?: string }
  | { type: 'pref.remove'; id: string; at: string; by?: string } // by: the rule that replaced it
  // review.*: history only, from an approval queue that is gone (the newest correction wins)
  | { type: 'review.add'; id: string; topic: string; text: string; why: string; at: string }
  | { type: 'review.resolve'; id: string; accepted: boolean; at: string }
  | {
      type: 'memory.write';
      subject: string;
      text: string;
      at: string;
      sources: string[];
      covered?: { session: string; at: string }[];
    }
  | { type: 'person.same' | 'person.different'; a: string; b: string; at: string }
  | { type: 'person.name'; node: string; name: string; aka: string[]; at: string } // the owner's name for a person and their other names
  | { type: 'topic.infer'; session: string; model: string; topic: string | null; confident: boolean; at: string }
  | {
      type: 'thread.goal';
      session: string;
      goal: string;
      by: 'owner' | 'agent' | 'first';
      refines?: boolean;
      use?: string | null;
      at: string;
    }
  | { type: 'card.move'; id: string; lane: string; at: string }
  | { type: 'statement.add'; id: string; node: string; facet: string; text: string; by: string; at: string }
  | { type: 'type.define'; name: string; ask: string; words: number; at: string }
  | { type: 'node.define'; id: string; nodeType: string; name: string; note: string | null; at: string }
  | {
      type: 'edge.add';
      src: string;
      rel: string;
      dst: string;
      note: string | null;
      by: string;
      at: string;
      origin?: string | null;
      until?: string | null;
    }
  | { type: 'edge.remove'; src: string; rel: string; dst: string; at: string }
  | { type: 'legacy.id'; old: string; kind: string; value: string }
  | {
      type: 'link.check';
      key: string;
      domain: string | null;
      company: boolean;
      name: string | null;
      about: string | null;
      distinct: boolean;
      model: string;
      at: string;
    }
  | { type: 'source.spec'; source: string; spec: SourceSpec; model: string; at: string }
  | {
      type: 'app.data';
      app: string;
      dataset: string;
      key: string;
      data: unknown;
      cites: string[];
      reason: string;
      at: string;
    };

/** An email address or phone number seen in a session, and how (sender, to, cc, attendee, handle). */
export type Ident = {
  session: string;
  kind: 'email' | 'phone' | 'place' | 'message-id' | 'event-key' | 'link' | 'thread';
  value: string;
  role: string;
  name?: string | null;
};

/** A contact card: the seed of a person. */
export type Card = { key: string; name: string | null; emails: string[]; phones: string[]; org?: string | null };

export type Derived = {
  turns: Turn[];
  sessions: SessionInfo[];
  events?: DojoEvent[];
  ids?: Ident[];
  cards?: Card[];
  vectors?: { model: string; text_hash: string; vec: number[] }[];
  /** This record's session is a copy of another (see copies.ts). */
  aliases?: { alias: string; canonical: string }[];
};

export const EMPTY: Derived = { turns: [], sessions: [] };

export function parse(body: unknown): any {
  if (typeof body !== 'string') return body;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Text from string content or an array of {type:'text'|'input_text'|'output_text', text} blocks. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b.text === 'string' && /text/.test(b.type ?? 'text'))
    .map((b) => b.text)
    .join('\n');
}

const ZONELESS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** Timestamps to ISO UTC. Zone-less "YYYY-MM-DD HH:MM:SS" is UTC (SQLite's datetime()). */
export function iso(v: unknown): string | null {
  if (v == null || v === '') return null;
  const str = String(v).trim();
  const d =
    typeof v === 'number'
      ? new Date(v < 1e12 ? v * 1000 : v)
      : new Date(ZONELESS.test(str) ? str.replace(' ', 'T') + 'Z' : str);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
