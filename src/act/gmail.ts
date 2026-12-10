// Gmail drafts in one of the owner's accounts. Drafts only: the one endpoint used is drafts.create, and
// there is no send path here. The owner reads, edits and sends every message themselves.
import { randomBytes } from 'node:crypto';
import { marked } from 'marked';
import { gget } from '../sources/api/google.ts';

export type Attachment = { name: string; type?: string; data: string /* base64 */ };
export type Draft = { to: string; cc?: string; subject: string; body: string; attachments?: Attachment[] };

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
/** A header value: ASCII as is, otherwise RFC 2047 words of 11 code points (at most 44 bytes), one per folded line. */
const header = (s: string) =>
  /^[\x20-\x7e]*$/.test(s) ? s : s.replace(/[^]{1,11}/gu, (w) => `=?UTF-8?B?${b64(w)}?=\r\n `).trimEnd();
/** An attachment's disposition: the filename plain when safe ASCII, otherwise RFC 2231 percent-encoded. */
const disposition = (n: string) =>
  `Content-Disposition: attachment; ${/^[\x20-\x7e]*$/.test(n) && !/["\\]/.test(n) ? `filename="${n}"` : `filename*=UTF-8''${encodeURIComponent(n)}`}`;
const oneLine = (field: string, v: string) => {
  if (/[\r\n]/.test(v)) throw new Error(`${field} must be one line`);
  return v;
};
const wrap = (s: string) => s.replace(/.{76}/g, '$&\r\n');

const part = (heads: string[], data: string) => [...heads, 'Content-Transfer-Encoding: base64', '', wrap(data)];
// Gmail's composer writes each line as a <div> and a blank line as <div><br></div>, not <p>; drafts match it so
// they read as written in Gmail, and its "remove formatting" leaves them unchanged. A list follows its lead-in line
// with no blank line, as the owner writes it.
const lines = (_: string, p: string) => p.replace(/(.+?)(<br>\n?|$)/g, '<div>$1</div>') + '<div><br></div>';
const html = (md: string) =>
  `<div dir="ltr">${marked
    .parse(md, { async: false, breaks: true })
    .replace(/<p>(.*?)<\/p>\n?/gs, lines)
    .replace(/<div><br><\/div>(?=\s*(<[ou]l>|$))/g, '')}</div>`;
const text = (type: string, s: string) => part([`Content-Type: text/${type}; charset=UTF-8`], b64(s));
/** One MIME container of the given parts, each already headed. */
function multipart(kind: string, parts: string[][]) {
  const b = `dojo_${randomBytes(12).toString('hex')}`;
  return [
    `Content-Type: multipart/${kind}; boundary="${b}"`,
    '',
    ...parts.flatMap((p) => [`--${b}`, ...p]),
    `--${b}--`,
  ];
}

/** The message as RFC 822 text. The body is Markdown, sent as text and as HTML so bullets, bold and links arrive
 * in Gmail's own formatting; attachments are MIME parts. */
export function mime(d: Draft): string {
  const head = [
    `To: ${oneLine('to', d.to)}`,
    ...(d.cc ? [`Cc: ${oneLine('cc', d.cc)}`] : []),
    `Subject: ${header(d.subject)}`,
    'MIME-Version: 1.0',
  ];
  const body = multipart('alternative', [text('plain', d.body), text('html', html(d.body))]);
  const files = (d.attachments ?? []).map((a) =>
    part([`Content-Type: ${a.type ?? 'application/octet-stream'}`, disposition(a.name)], a.data),
  );
  return [...head, ...(files.length ? multipart('mixed', [body, ...files]) : body)].join('\r\n');
}

/** Creates the draft and returns its id. Never sends. */
export async function draftEmail(account: string, d: Draft): Promise<string> {
  if (!d.to.trim() || !d.subject.trim() || !d.body.trim()) throw new Error('a draft needs to, subject and body');
  const r = await gget<{ id: string }>(account, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
    message: { raw: Buffer.from(mime(d), 'utf8').toString('base64url') },
  });
  return r.id;
}
