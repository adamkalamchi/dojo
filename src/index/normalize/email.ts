/** Email: Gmail API messages and the old database's email rows, one document per message. */
import type { Stored } from '../../archive/types.ts';
import { emailsIn } from '../../graph/identifiers.ts';
import { EMPTY, parse, type Derived, type Ident } from '../types.ts';
import { doc } from './docs.ts';

type Part = {
  mimeType?: string;
  body?: { data?: string };
  parts?: Part[];
  headers?: { name: string; value: string }[];
};

function plainText(p: Part | undefined): string {
  if (!p) return '';
  if (p.mimeType === 'text/plain' && p.body?.data) return Buffer.from(p.body.data, 'base64url').toString('utf8');
  for (const c of p.parts ?? []) {
    const t = plainText(c);
    if (t) return t;
  }
  if (p.mimeType === 'text/html' && p.body?.data) {
    return Buffer.from(p.body.data, 'base64url')
      .toString('utf8')
      .replace(/<style[\s\S]*?<\/style>|<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ');
  }
  return '';
}

/** Marks a draft's text: the reader of a thread must never take a draft for what was sent (copies.ts drops stale ones). */
export const DRAFT = 'Draft, not sent';

type Message = { threadId?: string; labelIds?: string[]; snippet?: string; payload?: Part; internalDate?: string };

/**
 * Gmail API messages (format=full): one document per message, keyed by Gmail's message id, the same id an
 * imported copy may keep; its thread key lets copies.ts fold a conversation into one record. Bulk mail (a
 * List-Unsubscribe header, or an import's newsletter flag) is "newsletter": still searchable, kept apart from
 * mail people sent the owner.
 */
export function fromGmail(r: Stored): Derived {
  const m = parse(r.body) as Message | null;
  if (!m?.payload) return EMPTY;
  const h = Object.fromEntries((m.payload.headers ?? []).map((x) => [x.name.toLowerCase(), x.value]));
  const account = r.key.split(':')[0];
  const draft = m.labelIds?.includes('DRAFT') ? `${DRAFT}\n` : '';
  const text = `${draft}From: ${h.from ?? ''}\nTo: ${h.to ?? ''}\nSubject: ${h.subject ?? ''}\n\n${plainText(m.payload) || m.snippet || ''}`;
  const session = `email:${r.key.slice(account.length + 1)}`;
  const ids: Ident[] = [
    ...emailsIn(h.from, session, 'sender'),
    ...emailsIn(h.to, session, 'to'),
    ...emailsIn(h.cc, session, 'cc'),
    ...messageId(h['message-id'], session),
  ];
  // Thread ids are per mailbox, so the account is part of the key.
  if (m.threadId) ids.push({ session, kind: 'thread', value: `${account}:${m.threadId}`, role: 'gmail' });
  return doc({
    session,
    provider: h['list-unsubscribe'] ? 'newsletter' : 'email',
    title: h.subject ?? '(no subject)',
    text,
    at: r.at ?? null,
    ids,
  });
}

/** An email's Message-ID header, the same in every mailbox that received it: copies across accounts share it. */
export const messageId = (v: unknown, session: string): Ident[] => {
  const id = typeof v === 'string' ? v.trim().replace(/^<|>$/g, '').toLowerCase() : '';
  return id.includes('@') ? [{ session, kind: 'message-id', value: id, role: 'header' }] : [];
};
