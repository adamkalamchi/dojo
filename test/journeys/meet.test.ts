// Journey: a Meet transcript or Gemini notes doc in any connected account's Drive becomes one searchable meeting
// once it settles; a doc several accounts see is taken once, a later edit replaces it, and a doc that cannot be
// exported never holds up the rest.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withArchive } from '../../src/archive/serial.ts';
import { openSql } from '../../src/index/db.ts';
import { deriveInto } from '../../src/index/derive.ts';
import { captureMeet } from '../../src/sources/api/google.ts';
import { makeHome } from '../fixtures.ts';

const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const file = (id: string, name: string, modifiedTime = ago(5)) => ({
  id,
  name,
  createdTime: '2026-11-16T16:02:00Z',
  modifiedTime,
});
const text: Record<string, string> = {
  doc1: 'Lee Park: the glaze cracked at cone 6.',
  doc3: Array(3000).fill('Ann: kiln two is fine.').join(' '),
}; // doc3 runs past an email's length: a meeting keeps it all

function drive(pages: ReturnType<typeof file>[][]) {
  return (async (_acct: string, url: string) => {
    const id = /files\/([^/]+)\/export/.exec(url)?.[1];
    if (id) {
      if (!text[id]) throw new Error('google 403');
      return text[id];
    }
    const p = Number(new URL(url).searchParams.get('pageToken') ?? 0);
    return { files: pages[p], ...(p + 1 < pages.length && { nextPageToken: String(p + 1) }) };
  }) as <T>(a: string, u: string) => Promise<T>;
}

test('Meet docs: settled ones once across accounts and pages, edits replace, an unexportable doc is skipped', async () => {
  const h = makeHome();
  const pages = [
    [file('doc1', 'Kiln review - Notes by Gemini'), file('doc2', 'Locked - Transcript')],
    [file('doc3', 'Glaze - Transcript'), file('doc4', 'Live - Transcript', ago(0))],
  ];
  const log: string[] = [];
  const both = (a: Parameters<typeof captureMeet>[0], w: Parameters<typeof captureMeet>[1]) =>
    captureMeet(a, w, 'ann@example.com', { get: drive(pages), log: (m) => log.push(m) }).then(
      async (n) => n + (await captureMeet(a, w, 'ann@work.example', { get: drive(pages), log: (m) => log.push(m) })),
    );
  assert.equal(
    await withArchive(h.archive, both),
    2,
    'doc1 and doc3: doc2 cannot be exported, doc4 is still being written, the second account adds nothing',
  );
  assert.match(log[0], /Locked - Transcript not exported/);
  text.doc1 = 'Lee Park: the glaze cracked at cone 6. Edited: it was cone 5.';
  pages[0][0] = file('doc1', 'Kiln review - Notes by Gemini', ago(3));
  assert.equal(await withArchive(h.archive, both), 1, 'the edit is a new version');
  const sql = await openSql(h.pg);
  await deriveInto(sql, h.archive, false, () => {});
  const r = await sql.query<{ provider: string; text: string }>(
    "select s.provider, t.text from turns t join sessions s on s.id = t.session_id where s.id like 'meet:%' order by s.id",
  );
  assert.deepEqual(
    r.rows,
    [
      { provider: 'google-meet', text: text.doc1 },
      { provider: 'google-meet', text: text.doc3 },
    ],
    'a long meeting keeps all its text',
  );
  await sql.close();
});
