// An app's sources kept whole (SPEC, Apps): the original file goes into the archive as received, under the topic
// it belongs to, so the app can be rebuilt from the archive alone. A Google file is kept in its Office form.
import { appendRecords } from '../archive/serial.ts';
import type { Stored } from '../archive/types.ts';
import { EMPTY, parse, type Derived } from '../index/types.ts';
import { DRIVE, openDrive, type File } from './drive.ts';
import { gget } from '../sources/api/google.ts';
import type { Reading } from './read.ts';

const OFFICE: Record<string, string> = {
  'application/vnd.google-apps.spreadsheet': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.google-apps.document': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.google-apps.presentation':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
type Kept = { name: string; mime: string; modified: string | null; topic: string; bytes: string };

/** The file's bytes, base64: a Google file exported (to PDF when it has no Office form), anything else as stored. */
async function bytesOf(a: string, f: File): Promise<{ mime: string; bytes: string }> {
  const native = f.mimeType.startsWith('application/vnd.google-apps');
  const mime = native ? (OFFICE[f.mimeType] ?? 'application/pdf') : f.mimeType;
  const url = native ? `${DRIVE}/${f.id}/export?mimeType=${encodeURIComponent(mime)}` : `${DRIVE}/${f.id}?alt=media`;
  const r = await gget<ArrayBuffer | string | object>(a, url); // a text or JSON file comes back decoded
  const data = r instanceof ArrayBuffer ? Buffer.from(r) : Buffer.from(typeof r === 'string' ? r : JSON.stringify(r));
  return { mime, bytes: data.toString('base64') };
}

/** Keep one Drive file for a topic; a file kept before and unchanged adds nothing. */
export async function keepDrive(archiveRoot: string, id: string, topic: string): Promise<string> {
  const open = await openDrive(id);
  if (!open) return 'None of the connected Google accounts can open that file.';
  if (open.f.mimeType.endsWith('folder')) return `${open.f.name} is a folder: keep its files one by one.`;
  const k = { name: open.f.name, modified: open.f.modifiedTime, topic, ...(await bytesOf(open.a, open.f)) };
  return keepBytes(archiveRoot, k, `drive:${open.f.id}`);
}

/** Keep a file's bytes (base64) for a topic: from Drive, or uploaded into a chat (POST /keep), keyed by its name;
 * the same file sent again adds nothing. */
export async function keepBytes(archiveRoot: string, k: Partial<Kept>, key = `upload:${k.name}`): Promise<string> {
  if (!k.name || !k.mime || !k.bytes || !/^[a-z0-9-]+$/.test(k.topic ?? '')) return 'Give name, mime, topic and bytes.';
  const at = k.modified ?? null; // the body's fields in their first order, so a file kept before is recognized
  const body = JSON.stringify({ name: k.name, mime: k.mime, modified: at, topic: k.topic, bytes: k.bytes });
  const added = await appendRecords(archiveRoot, [{ source: 'files', kind: 'file', key, at, body }]);
  return `${added ? 'Kept' : 'Already kept'}: ${k.name} (${Math.round(k.bytes.length / 1365)} KB) under ${k.topic}.`;
}

/** A kept file reads as one line in its topic's list of originals, so search finds what was kept and where. */
export function fromKept(r: Stored): Derived {
  if (r.kind === 'read') return fromReading(r, parse(r.body));
  const k = parse(r.body) as Kept | null;
  if (!k?.name) return EMPTY;
  const session = `files:${k.topic}`;
  const line = `Original kept for ${k.topic}: ${k.name} (${k.mime.split(/[./]/).pop()}, modified ${k.modified?.slice(0, 10) ?? 'unknown'}, ${r.key})`;
  return {
    turns: [
      {
        id: `files:${r.key}:${r.hash.slice(0, 12)}`,
        session,
        provider: 'files',
        role: 'doc',
        text: line,
        at: r.at ?? null,
      },
    ],
    sessions: [{ id: session, provider: 'files', title: `Original files: ${k.topic}`, at: r.at ?? null }],
  };
}

/** A kept file's reading (read.ts): each page searchable in the file's own record, filed under its topic. */
function fromReading(r: Stored, x: Partial<Reading> | null): Derived {
  if (!x?.pages?.length || !x.file) return EMPTY;
  const session = `files:read:${x.file}`,
    at = r.at ?? null;
  return {
    turns: x.pages.map((p) => ({
      id: `${session}:${p.page}`,
      session,
      provider: 'files',
      role: 'doc' as const,
      text: `${x.name}, page ${p.page}:\n${p.text}`,
      at,
    })),
    sessions: [{ id: session, provider: 'files', title: x.name ?? x.file, at }],
    events: x.topic ? [{ type: 'session.file', session, topic: x.topic, how: 'import' }] : [],
  };
}
