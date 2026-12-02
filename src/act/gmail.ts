// Gmail drafts in one of the owner's accounts. Drafts only: the one endpoint used is drafts.create, and
// there is no send path here. The owner reads, edits and sends every message themselves.
import { randomBytes } from 'node:crypto';
import { gget } from '../sources/api/google.ts';

export type Attachment = { name: string; type?: string; data: string /* base64 */ };
export type Draft = { to: string; cc?: string; subject: string; body: string; attachments?: Attachment[] };

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
/** A header value: ASCII as is, otherwise RFC 2047 words of at most 45 bytes, folded so no line passes 998. */
function header(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words: string[] = [];
  let cur = '';
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch) > 45) {
      words.push(cur);
      cur = '';
    }
    cur += ch;
  }
  return [...words, cur].map((w) => `=?UTF-8?B?${b64(w)}?=`).join('\r\n ');
}
/** A filename parameter: plain when safe ASCII, otherwise RFC 2231 percent-encoded. */
const fileParam = (key: string, n: string) =>
  /^[\x20-\x7e]*$/.test(n) && !/["\\]/.test(n) ? `${key}="${n}"` : `${key}*=UTF-8''${encodeURIComponent(n)}`;
const oneLine = (field: string, v: string) => {
  if (/[\r\n]/.test(v)) throw new Error(`${field} must be one line`);
  return v;
};
const wrap = (s: string) => s.replace(/.{76}/g, '$&\r\n');

/** The message as RFC 822 text: plain body, attachments as MIME parts. */
export function mime(d: Draft): string {
  const head = [
    `To: ${oneLine('to', d.to)}`,
    ...(d.cc ? [`Cc: ${oneLine('cc', d.cc)}`] : []),
    `Subject: ${header(d.subject)}`,
    'MIME-Version: 1.0',
  ];
  const body = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(b64(d.body))];
  if (!d.attachments?.length) return [...head, ...body].join('\r\n');
  const bound = `dojo_${randomBytes(12).toString('hex')}`;
  return [
    ...head,
    `Content-Type: multipart/mixed; boundary="${bound}"`,
    '',
    `--${bound}`,
    ...body,
    ...d.attachments.flatMap((a) => [
      `--${bound}`,
      `Content-Type: ${a.type ?? 'application/octet-stream'}; ${fileParam('name', a.name)}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; ${fileParam('filename', a.name)}`,
      '',
      wrap(a.data),
    ]),
    `--${bound}--`,
  ].join('\r\n');
}

/** Creates the draft and returns its id. Never sends. */
export async function draftEmail(account: string, d: Draft): Promise<string> {
  if (!d.to.trim() || !d.subject.trim() || !d.body.trim()) throw new Error('a draft needs to, subject and body');
  const r = await gget<{ id: string }>(account, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
    message: { raw: Buffer.from(mime(d), 'utf8').toString('base64url') },
  });
  return r.id;
}
