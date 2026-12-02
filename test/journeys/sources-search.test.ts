// Journey: email, calendar, meetings and messages from every source become searchable text.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Stored } from '../../src/archive/types.ts';
import { attributedText } from '../../src/index/normalize/imessage.ts';
import { normalize } from '../../src/index/normalize/index.ts';

const rec = (source: string, key: string, body: unknown, at: string | null = null): Stored => ({
  source,
  kind: 'x',
  key,
  at,
  body: JSON.stringify(body),
  hash: 'h',
  captured_at: '2026-01-01T00:00:00Z',
});
const b64url = (s: string) => Buffer.from(s).toString('base64url');

test('a Gmail message reads as From/Subject/body, keyed by its message id', () => {
  const d = normalize(
    rec(
      'gmail',
      'me@example.com:m1',
      {
        threadId: 't1',
        payload: {
          headers: [
            { name: 'From', value: 'Pat <pat@example.com>' },
            { name: 'Subject', value: 'Quarry lease' },
          ],
          mimeType: 'multipart/alternative',
          parts: [{ mimeType: 'text/plain', body: { data: b64url('Lease renews in June.') } }],
        },
      },
      '2026-02-01T00:00:00Z',
    ),
  );
  assert.equal(d.turns[0].session, 'email:m1', 'the same id an imported copy keeps: one email, however it arrived');
  assert.match(d.turns[0].text, /Subject: Quarry lease[\s\S]*renews in June/);
});

test('a Granola transcript names who spoke: the identified name, a phone label, or whose side', () => {
  const d = normalize(
    rec('granola', 'not_aaaaaaaaaaaaaa', {
      note: { title: 'Kiln', created_at: '2026-05-01T10:00:00Z' },
      transcript: {
        transcript: [
          { speaker: { source: 'speaker', name: 'Lee Park' }, text: 'Cone 6.' },
          { speaker: { source: 'microphone', diarization_label: 'Speaker B' }, text: 'Agreed.' },
          { speaker: { source: 'microphone', attribution: 'me' }, text: 'Booked.' },
          { speaker: { source: 'speaker' }, text: 'Thanks.' },
          { speaker: 'Lee', text: 'Bye.' },
        ],
        hasMore: false,
        cursor: null,
      },
    }),
  );
  assert.equal(
    d.turns[0].text,
    'Lee Park: Cone 6.\nSpeaker B: Agreed.\nMe: Booked.\nThem: Thanks.\nLee: Bye.',
    'never "[object Object]"; the paged transcript shape too',
  );
});

test('iMessage text is recovered from attributedBody when text is empty', () => {
  const s = 'Dinner at 8?';
  const blob = Buffer.concat([
    Buffer.from('streamtyped\x81NSString\x01\x94\x84\x01+'),
    Buffer.from([s.length]),
    Buffer.from(s),
    Buffer.from([0x86]),
  ]);
  assert.equal(attributedText(blob.toString('base64')), s);
  const d = normalize(
    rec('imessage', 'message:5', {
      guid: 'g5',
      text: null,
      attributedBody: { b64: blob.toString('base64') },
      is_from_me: 1,
      handle_id: 2,
      date: 7e17,
    }),
  );
  assert.equal(d.turns[0].text, 'Me: Dinner at 8?');
  assert.match(d.turns[0].at ?? '', /^2023-/);
});

test('a Grok export conversation reads as user and assistant turns', () => {
  const d = normalize(
    rec('grok-export', 'c1', {
      conversation: { id: 'c1', title: 'Kiln temps', create_time: '2026-03-09T15:00:12Z' },
      responses: [
        {
          response: {
            _id: 'r1',
            message: 'Cone 6 in celsius?',
            sender: 'human',
            model: 'grok-4',
            create_time: { $date: { $numberLong: '1773068412752' } },
          },
        },
        { response: { _id: 'r2', message: 'About 1222 C.', sender: 'assistant', model: 'grok-4' } },
      ],
    }),
  );
  assert.deepEqual(
    d.turns.map((t) => [t.role, t.text]),
    [
      ['user', 'Cone 6 in celsius?'],
      ['assistant', 'About 1222 C.'],
    ],
  );
  assert.equal(d.turns[0].session, 'grok:c1');
  assert.match(d.turns[0].at ?? '', /^2026-03-09/);
});
