// Journey: after a call the owner says "follow up with Lena": code hands the chat the meeting in full and the
// recent email, nothing invented; drafts are built to Gmail's format and there is no way to send.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { followupPack } from '../../src/act/followup.ts';
import { mime } from '../../src/act/gmail.ts';
import { baseFont, googleCall, memoHtml } from '../../src/act/google.ts';
import { appendRecords } from '../../src/archive/serial.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { resolveSubject } from '../../src/memory/resolve.ts';
import { makeHome } from '../fixtures.ts';

const j = JSON.stringify;
const mail = (id: string, from: string, to: string, subject: string, at: string, text: string) => ({
  source: 'gmail',
  kind: 'json',
  key: `me@example.com:${id}`,
  at,
  body: j({
    payload: {
      mimeType: 'text/plain',
      body: { data: Buffer.from(text).toString('base64url') },
      headers: [
        { name: 'From', value: from },
        { name: 'To', value: to },
        { name: 'Subject', value: subject },
      ],
    },
  }),
});

test('follow-up: the latest meeting in full (a note without its invite found by the event before it) and the email both ways; no meeting is said plainly', async () => {
  const h = makeHome();
  await appendRecords(h.archive, [
    mail(
      'm1',
      'Lena Park <lena@acme.example.com>',
      'me@example.com',
      'Pilot terms',
      '2026-05-01T10:00:00Z',
      'Here are the pilot terms.',
    ),
    mail(
      'm2',
      'Me <me@example.com>',
      'lena@acme.example.com',
      'Re: Pilot terms',
      '2026-05-02T10:00:00Z',
      'Thanks, reviewing.',
    ),
    {
      source: 'granola',
      kind: 'json',
      key: 'n1',
      at: '2026-05-03T15:00:00Z',
      body: j({
        note: {
          title: 'Lena / pilot',
          created_at: '2026-05-03T15:00:00Z',
          attendees: [{ email: 'lena@acme.example.com' }, { email: 'me@example.com' }],
          summary_markdown: 'Agreed a six-week pilot starting June.',
        },
      }),
    },
    mail('m3', 'Otto <otto@example.org>', 'me@example.com', 'Lunch', '2026-05-04T10:00:00Z', 'Lunch?'),
    {
      source: 'gcal',
      kind: 'json',
      key: 'me@example.com:ev9',
      body: j({
        id: 'ev9',
        summary: 'Prep with Acme',
        start: { dateTime: '2026-05-06T14:45:00Z' },
        attendees: [{ email: 'lena@acme.example.com' }],
      }),
    },
    // back to back: a lone note goes to the nearest event (Bob's), a note listing Bob is Bob's; an all-day event (UTC midnight) catches no evening note
    {
      source: 'gcal',
      kind: 'json',
      key: 'me@example.com:ev10',
      body: j({
        id: 'ev10',
        summary: 'Lena 1:1',
        start: { dateTime: '2026-05-07T14:00:00Z' },
        attendees: [{ email: 'lena@acme.example.com' }],
      }),
    },
    {
      source: 'gcal',
      kind: 'json',
      key: 'me@example.com:ev11',
      body: j({
        id: 'ev11',
        summary: 'Bob sync',
        start: { dateTime: '2026-05-07T14:25:00Z' },
        attendees: [{ email: 'bob@other.example' }],
      }),
    },
    {
      source: 'gcal',
      kind: 'json',
      key: 'me@example.com:ev12',
      body: j({
        id: 'ev12',
        summary: 'Lena OOO',
        start: { date: '2026-05-09' },
        attendees: [{ email: 'lena@acme.example.com' }],
      }),
    },
    ...[
      ['n2', 'Acme prep', '2026-05-06T14:45:19Z', 'Lena wants a priced pilot.'],
      ['n3', 'Dentist', '2026-05-06T18:00:00Z', 'Cleaning.'],
      ['n4', 'Bob sync notes', '2026-05-07T14:26:00Z', 'Bob items.'],
      ['n5', 'Dinner', '2026-05-09T00:05:00Z', 'Family dinner.'],
    ].map(([key, title, at, text]) => ({
      source: 'granola',
      kind: 'json',
      key,
      at,
      body: j({ note: { title, created_at: at, attendees: [{ email: 'me@example.com' }], summary_markdown: text } }),
    })),
    {
      source: 'granola',
      kind: 'folders',
      key: 'n2:folders',
      at: null,
      body: j({ note: 'n2', folders: ['alpha'] }),
    },
    {
      source: 'granola',
      kind: 'json',
      key: 'n6',
      at: '2026-05-07T14:27:00Z',
      body: j({
        note: {
          title: 'Bob follow-up',
          created_at: '2026-05-07T14:27:00Z',
          attendees: [{ email: 'me@example.com' }, { email: 'bob@other.example' }],
          summary_markdown: 'More Bob.',
        },
      }),
    },
  ]);
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  assert.deepEqual(
    (await sql.query("select topic, how from filing where session_id = 'granola:n2'")).rows,
    [{ topic: 'alpha', how: 'import' }],
    'a Granola note is filed under the topic its folder names',
  );
  await sql.query("insert into people (id, name, me) values ('me1', 'Me', true)");
  await sql.query("insert into person_ids (person_id, kind, value) values ('me1', 'email', 'me@example.com')");
  for (const [id, name, email] of [
    ['p1', 'Lena Park', 'lena@acme.example.com'],
    ['p2', 'Otto Berg', 'otto@example.org'],
  ]) {
    // as the people pass leaves them
    await sql.query('insert into people (id, name) values ($1, $2)', [id, name]);
    await sql.query("insert into person_ids (person_id, kind, value) values ($1, 'email', $2)", [id, email]);
  }
  const pack = await followupPack(sql, (await resolveSubject(sql, 'Lena Park'))!);
  assert.match(
    pack,
    /Latest meeting: Acme prep, 2026-05-06[\s\S]*priced pilot/,
    'the note with only the owner on it, by the invite it followed',
  );
  assert.doesNotMatch(pack, /Dentist|Bob|Dinner/);
  assert.match(
    pack,
    /from them: Pilot terms[\s\S]*to them: Re: Pilot terms|to them: Re: Pilot terms[\s\S]*from them: Pilot terms/,
  );
  assert.doesNotMatch(pack, /Lunch/, 'only their email');
  assert.match(
    await followupPack(sql, (await resolveSubject(sql, 'otto@example.org'))!),
    /None found[\s\S]*do not invent/,
  );
  await sql.query("delete from sessions where title in ('Prep with Acme', 'Acme prep')");
  assert.match(
    await followupPack(sql, (await resolveSubject(sql, 'Lena Park'))!),
    /Latest meeting: Lena \/ pilot, 2026-05-03[\s\S]*six-week pilot/,
    'by attendees',
  );
  await sql.close();
});

test('drafts: Gmail-ready text and formatting with attachments; the code has no send path', () => {
  const m = mime({
    to: 'a@x.example',
    subject: 'Résumé',
    body: 'Hi,\n\nAttached.',
    attachments: [{ name: 'cv.pdf', type: 'application/pdf', data: 'JVBERi0=' }],
  });
  assert.match(m, /^To: a@x.example\r\nSubject: =\?UTF-8\?B\?/);
  assert.match(m, /multipart\/mixed[\s\S]*filename="cv.pdf"[\s\S]*JVBERi0=/);
  const parts = mime({ to: 'a', subject: 's', body: 'Hi,\n\n- Yes\n- **No**' })
    .split(/\r\n\r\n/)
    .map((p) => Buffer.from(p.split('\r\n--')[0].replace(/\r\n/g, ''), 'base64').toString());
  assert.equal(parts[2], 'Hi,\n\n- Yes\n- **No**', 'the text part is the body as written');
  assert.match(
    parts[3],
    /^<div dir="ltr"><div>Hi,<\/div><ul>\s*<li>Yes<\/li>\s*<li><strong>No<\/strong><\/li>/,
    "Gmail's own markup: a div per line, a <br> div between paragraphs, a list right under its lead-in",
  );
  assert.doesNotMatch(
    readFileSync(new URL('../../src/act/gmail.ts', import.meta.url), 'utf8'),
    /\/send|messages\.send/,
  );
});

test('drafts: no header can be smuggled in; odd filenames and long subjects stay valid', () => {
  assert.throws(() => mime({ to: 'a@x.example\r\nBcc: spy@x.example', subject: 's', body: 'b' }), /one line/);
  assert.throws(
    () => mime({ to: 'a@x.example', cc: 'b@x.example\nReply-To: z@x.example', subject: 's', body: 'b' }),
    /one line/,
  );
  const m = mime({
    to: 'a',
    subject: 'é'.repeat(600),
    body: 'b',
    attachments: [
      { name: 'Q3 "final".pdf', data: 'AA==' },
      { name: 'résumé.pdf', data: 'AA==' },
    ],
  });
  assert.ok(
    m.split('\r\n').every((l) => l.length <= 998),
    'no line over 998',
  );
  assert.match(m, /filename\*=UTF-8''Q3%20%22final%22\.pdf/);
  assert.match(m, /filename\*=UTF-8''r%C3%A9sum%C3%A9\.pdf/);
});

test('the owner edits a Google file from chat: only Google file APIs, never a delete past the trash', async () => {
  assert.match(await googleCall({ url: 'https://example.com/x' }), /Only the Docs/);
  const del = await googleCall({
    url: 'https://www.googleapis.com/drive/v3/files/abcdefghijklmnopqrstuv',
    method: 'DELETE',
  });
  assert.match(del, /trash/);
});

test('a memo is plain Markdown by default; the printed one needs no restyling', () => {
  const md =
    '# Acme: Pilot\n\n**To:** Kiln\n\n## Why now\n\nText.\n\n- **Lead:** one\n\n- two\n\n| A | Long column |\n|---|---|\n| x | y |\n\n---\n\n## Appendix';
  assert.match(memoHtml(md), /<h1>Acme: Pilot<\/h1>[^]*<hr>/);
  process.env.DOJO_OWNER = JSON.stringify({ memo_css: '*{font-family:Kilnface;font-size:11pt}', memo_print: true });
  const h = memoHtml(md).replaceAll('\n', '');
  const font = JSON.stringify(baseFont());
  delete process.env.DOJO_OWNER;
  assert.match(h, /<style>\*\{font-family:Kilnface/);
  assert.match(font, /NORMAL_TEXT.*"fontFamily":"Kilnface"/, 'set on the base style, so bold is kept');
  assert.equal(baseFont(), undefined, 'no font in the look, none set');
  const gap = '<p><br></p>';
  const head = (t: string) => `<p style="page-break-after:avoid"><b>${t}</b></p>`;
  assert.ok(
    h.includes(`<p style="text-align:center"><b>Acme: Pilot</b></p>${gap}<p><strong>To:</strong> Kiln</p>${gap}`),
  );
  assert.ok(
    h.includes(
      `${head('Why now')}<p>Text.</p>${gap}<ul><li><p><strong>Lead:</strong> one</p></li><li><p>two</p></li></ul>${gap}`,
    ),
  );
  assert.match(h, /<td style="width:27%"><b>A<\/b><\/td><td style="width:73%"><b>Long column/);
  assert.ok(h.includes(`</table>${gap}<hr class="pb">${head('Appendix')}`), 'the rule is a page break Docs imports');
});
