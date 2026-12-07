// Kept originals read once by a model: a PDF or scan the owner kept (keep.ts) is read page by page into its text and
// every labeled value it reports, with what an app for its topic asks of each (`extract`). The reading is archived
// beside the file, keyed by the file's hash. Search finds the text, and an app may turn the values into its rows. A
// rebuild replays the reading and never calls the model again; a changed file is a new hash, so it is read again.
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import { apps, type App } from '../apps.ts';
import { appendRecords } from '../archive/serial.ts';
import { readSegment } from '../archive/segment.ts';
import { openArchive } from '../archive/store.ts';
import type { Stored } from '../archive/types.ts';
import { BudgetError, budgets, costUsd, requireBudget, recordCall } from '../llm/budget.ts';
import { ask, type Attachment } from '../llm/models.ts';

const PAGES = 8; // pages per call, so a long document's transcript fits one answer
const READABLE = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/(html|plain))$/;
const TEXT_CHARS = 40_000; // characters of a web page or text file per call

const VALUE = { name: z.string(), value: z.string(), page: z.number() };
/** A reading's shape: each page's text, and each labeled value with what the app for the file's topic adds to it. */
const reading = (extra: z.ZodRawShape = {}) =>
  z.object({
    pages: z.array(z.object({ page: z.number(), text: z.string() })),
    values: z.array(z.object({ ...VALUE, ...extra })),
  });
export type Reading = z.infer<ReturnType<typeof reading>> & {
  file: string;
  name: string;
  topic: string;
  model: string;
};

const SYSTEM = `You read one part of a document the owner kept: a report, a statement, a record, a form.
Return each page's full text as written, in reading order, tables as plain rows, and every labeled value it
reports (a total, a measurement, a date, an amount): its name exactly as printed, the value as printed with its unit,
and its page. Never guess a value that is not printed.`;

type Part = { first: number; file?: Attachment; text?: string };

/** The file's parts to read: a PDF in runs of PAGES pages, a web page or text file as its text in runs of
 * TEXT_CHARS characters, an image whole. */
async function parts(bytes: Uint8Array, mime: string): Promise<Part[]> {
  if (mime.startsWith('text/')) {
    const text = plain(Buffer.from(bytes).toString('utf8'), mime);
    return [...Array(Math.ceil(text.length / TEXT_CHARS)).keys()].map((i) => ({
      first: i + 1,
      text: text.slice(i * TEXT_CHARS, (i + 1) * TEXT_CHARS),
    }));
  }
  if (mime !== 'application/pdf') return [{ first: 1, file: { data: bytes, mediaType: mime } }];
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const out = [];
  for (let first = 0; first < src.getPageCount(); first += PAGES) {
    const doc = await PDFDocument.create();
    const idx = [...Array(Math.min(PAGES, src.getPageCount() - first)).keys()].map((i) => first + i);
    for (const p of await doc.copyPages(src, idx)) doc.addPage(p);
    out.push({ first: first + 1, file: { data: await doc.save(), mediaType: mime } });
  }
  return out;
}

/** A web page's words, one block per line (scripts and styles dropped); a text file as it is. */
const plain = (s: string, mime: string) =>
  mime !== 'text/html'
    ? s
    : s
        .replace(/<(script|style)[^]*?<\/\1>/gi, '')
        .replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)[^>]*>/gi, '\n')
        .replace(/<\/t[dh]>/gi, ' ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim();

/** One part read by the model, its pages numbered as in the whole file; the spend is recorded under the file's topic
 * (budget job "read-<topic>", approved with infra/server/budget.sh read-<topic> <usd>). */
async function readPart(home: string, job: string, part: Part, extract?: App['extract']) {
  requireBudget(home, job, costUsd('claude-sonnet-5-5', PAGES * 3000, PAGES * 1500));
  const a = await ask('large', reading(extract?.fields), {
    job,
    system: extract ? `${SYSTEM}\n${extract.ask}` : SYSTEM,
    prompt: part.text
      ? `This is part ${part.first} of a page saved as text; give it as page ${part.first}.\n\n${part.text}`
      : `These are pages ${part.first} onward. Number pages from ${part.first}.`,
    maxTokens: 32_000,
    files: part.file ? [part.file] : [],
  });
  if (!a) throw new Error('the reading did not fit its shape');
  recordCall(home, job, a);
  return { ...a.object, model: a.model };
}

/** Kept files not yet read, oldest first, with the segment that holds each one's bytes. */
function unread(archiveRoot: string): { hash: string; segment: string }[] {
  const a = openArchive(archiveRoot);
  try {
    return a.db
      .prepare(
        `select f.hash, f.segment from records f where f.source = 'files' and f.kind = 'file'
        and not exists (select 1 from records r where r.source = 'files' and r.key = 'read:' || f.hash)
        order by f.captured_at`,
      )
      .all() as { hash: string; segment: string }[];
  } finally {
    a.close();
  }
}

/** Files marked skipped by an earlier reader that the reader now reads (a web page, a text file), with no reading
 * since: looked up once per run from the reading records, which sit in small segments of their own. */
let retry: Map<string, string> | null = null; // file hash -> its segment

async function skippedEarlier(archiveRoot: string): Promise<Map<string, string>> {
  type Row = { hash: string; key: string; segment: string };
  const a = openArchive(archiveRoot);
  const q = a.db.prepare(`select hash, key, segment from records where source = 'files' and kind = ?`);
  let reads: Row[], files: Map<string, string>;
  try {
    reads = q.all('read') as Row[];
    files = new Map((q.all('file') as Row[]).map((f) => [f.hash, f.segment]));
  } finally {
    a.close();
  }
  const done = new Set<string>(),
    skipped = new Set<string>();
  for (const seg of new Set(reads.map((r) => r.segment)))
    for await (const r of readSegment(join(archiveRoot, 'segments', seg))) {
      if (r.kind !== 'read') continue;
      const was = (JSON.parse(String(r.body)) as { skipped?: string }).skipped;
      const file = r.key.slice('read:'.length);
      if (!was) done.add(file);
      else if (READABLE.test(was)) skipped.add(file);
    }
  return new Map([...skipped].filter((h) => !done.has(h) && files.has(h)).map((h) => [h, files.get(h)!]));
}

async function load(archiveRoot: string, f: { hash: string; segment: string }): Promise<Stored | null> {
  for await (const r of readSegment(join(archiveRoot, 'segments', f.segment))) if (r.hash === f.hash) return r;
  return null;
}

/** One kept file read and its reading archived. A file that is not a PDF or an image is marked as not for the model
 * (its app reads it), so it is never loaded again. */
async function readOne(home: string, archiveRoot: string, f: { hash: string; segment: string }): Promise<boolean> {
  const r = await load(archiveRoot, f);
  if (!r) return false;
  const k = JSON.parse(String(r.body)) as { name: string; mime: string; topic: string; bytes: string };
  const head = { file: r.key, name: k.name, topic: k.topic };
  let body: Reading | (typeof head & { skipped: string }) = { ...head, skipped: k.mime };
  if (READABLE.test(k.mime)) {
    const got = [],
      extract = apps.find((a) => a.extract?.topic === k.topic)?.extract;
    try {
      for (const part of await parts(Buffer.from(k.bytes, 'base64'), k.mime))
        got.push(await readPart(home, `read-${k.topic}`, part, extract));
      body = {
        ...head,
        model: got[0]?.model ?? '',
        pages: got.flatMap((g) => g.pages),
        values: got.flatMap((g) => g.values),
      };
    } catch (e) {
      if (e instanceof BudgetError) throw e; // unpaid: it waits for budget room
      body = { ...head, skipped: `the reading failed: ${(e as Error).message}` }; // paid: archived, never paid for again
    }
  }
  await appendRecords(archiveRoot, [
    { source: 'files', kind: 'read', key: `read:${f.hash}`, at: r.at ?? null, body: JSON.stringify(body) },
  ]);
  return !('skipped' in body);
}

// Files whose topic has no budget room wait unloaded until the owner's budgets change.
const waiting = new Set<string>();
let budgetsSeen = '';

/** Read every kept file not yet read, while its topic's budget allows.
 * Returns a line for the log, or '' with nothing new. */
export async function readKept(home: string, archiveRoot: string): Promise<string> {
  const now = JSON.stringify(budgets(home));
  if (now !== budgetsSeen) waiting.clear();
  budgetsSeen = now;
  let n = 0;
  const notes: string[] = [];
  retry ??= await skippedEarlier(archiveRoot);
  const todo = [...unread(archiveRoot), ...[...retry].map(([hash, segment]) => ({ hash, segment }))];
  for (const f of todo.filter((x) => !waiting.has(x.hash))) {
    try {
      n += Number(await readOne(home, archiveRoot, f));
      retry.delete(f.hash);
    } catch (e) {
      waiting.add(f.hash); // no budget room: retried after a restart or a budget change
      notes.push(`${f.hash.slice(0, 12)}: ${(e as Error).message}`);
    }
  }
  return [n ? `read: ${n} kept files` : '', ...notes.map((x) => `read waiting ${x}`)].filter(Boolean).join('; ');
}
