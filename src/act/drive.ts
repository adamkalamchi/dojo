// The owner's Google Drive, read on their word: Google files, CSV, Excel and PDF. Reading keeps nothing; keep.ts keeps an
// app's originals and google.ts changes files.
import { secretList } from '../secrets.ts';
import { gget } from '../sources/api/google.ts';

export const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const PAGE = 20_000;
export const driveAccounts = () => secretList('DOJO_GOOGLE_ACCOUNTS', 'Dojo Google accounts');
export type File = { id: string; name: string; mimeType: string; modifiedTime?: string };
type Read = { head?: string; body: string };
const META = 'id,name,mimeType,modifiedTime';
const listed = (f: File, where = '') =>
  `- ${f.name} (${f.mimeType.split(/[./]/).pop()}, ${f.modifiedTime?.slice(0, 10)}${where}) id=${f.id}`;
const files = (a: string, q: string, more: string) =>
  gget<{ files: File[] }>(a, `${DRIVE}?q=${encodeURIComponent(q)}${more}&fields=files(${META})`);
const a1 = (tab: string) => encodeURIComponent(`'${tab.replaceAll("'", "''")}'`);

/** Anything that is not a link or id: a search by name and content across every account. */
async function searchDrive(ref: string): Promise<string> {
  const w = ref.replace(/'/g, "\\'"),
    q = `trashed = false and (name contains '${w}' or fullText contains '${w}')`;
  const found = await Promise.all(
    driveAccounts().map(async (a) => {
      const r = await files(a, q, '&pageSize=25').catch(() => ({ files: [] })); // an account Google refuses (a lapsed grant) adds nothing; the rest still answer
      return r.files.map((f) => listed(f, `, ${a.split('@')[1]}`));
    }),
  );
  return found.flat().join('\n') || `Nothing in Drive matches "${ref}".`;
}

/** A Google sheet: the asked tab (else the first) as rows, headed by the list of tabs. */
async function readSheet(a: string, f: File, tab?: string): Promise<Read> {
  const tabs = (
    await gget<{ sheets: { properties: { title: string } }[] }>(a, `${SHEETS}/${f.id}?fields=sheets.properties.title`)
  ).sheets.map((s) => s.properties.title);
  const t = tab && tabs.includes(tab) ? tab : tabs[0],
    v = await gget<{ values?: string[][] }>(a, `${SHEETS}/${f.id}/values/${a1(t)}`);
  return {
    head: `${f.name} — tab "${t}" of: ${tabs.map((x) => `"${x}"`).join(', ')}`,
    body: (v.values ?? []).map((r) => r.join('\t')).join('\n'),
  };
}

/** A folder: its files, to read one by id. */
async function listFolder(a: string, f: File): Promise<Read> {
  const r = await files(a, `'${f.id}' in parents and trashed = false`, '&pageSize=200&orderBy=name');
  return { body: r.files.map((x) => listed(x)).join('\n') };
}

/** A PDF's text layer; a scan has none. */
async function readPdf(a: string, f: File): Promise<Read> {
  const { extractText, getDocumentProxy } = await import('unpdf'); // heavy (pdf.js): loaded only when a PDF is read
  const pdf = await getDocumentProxy(new Uint8Array(await gget<ArrayBuffer>(a, `${DRIVE}/${f.id}?alt=media`)));
  return { body: (await extractText(pdf, { mergePages: true })).text || '(no text: a scanned PDF)' };
}

/** An Excel upload: the asked sheet (else the first) as rows. */
async function readExcel(a: string, f: File, tab?: string): Promise<Read> {
  const { default: readXlsx } = await import('read-excel-file/node'); // loaded only when an Excel file is read
  const all = await readXlsx(Buffer.from(await gget<ArrayBuffer>(a, `${DRIVE}/${f.id}?alt=media`))),
    x = all.find((v) => v.sheet === tab) ?? all[0];
  return {
    head: `${f.name} — tab "${x.sheet}" of: ${all.map((v) => `"${v.sheet}"`).join(', ')}`,
    body: x.data
      .map((r) => r.map((c) => (c instanceof Date ? c.toISOString().slice(0, 10) : (c ?? ''))).join('\t'))
      .join('\n'),
  };
}

/** One file's contents by its type (a sheet tab as rows, a doc as text, a CSV as is), or null when unreadable here. */
async function readFile(a: string, f: File, tab?: string): Promise<Read | null> {
  if (f.mimeType.endsWith('spreadsheet')) return readSheet(a, f, tab);
  if (f.mimeType.endsWith('folder')) return listFolder(a, f);
  if (f.mimeType === 'application/pdf') return readPdf(a, f);
  if (f.mimeType.startsWith('application/vnd.google-apps'))
    return { body: await gget<string>(a, `${DRIVE}/${f.id}/export?mimeType=text/plain`) };
  if (/^text\/|csv|json/.test(f.mimeType)) return { body: await gget<string>(a, `${DRIVE}/${f.id}?alt=media`) };
  if (f.mimeType.includes('spreadsheetml')) return readExcel(a, f, tab);
  return null;
}

/** The file id in a Drive link, or the ref itself when it is an id. */
export const driveId = (ref: string) =>
  ref.match(/\/(?:d|folders)\/([\w-]{20,})/)?.[1] ?? (/^[\w-]{25,}$/.test(ref.trim()) ? ref.trim() : null);

/** The file and the first connected account that can open it, or null when none can. */
export async function openDrive(id: string): Promise<{ a: string; f: File } | null> {
  for (const a of driveAccounts()) {
    const f = await gget<File>(a, `${DRIVE}/${id}?fields=${META}&supportsAllDrives=true`).catch(() => null); // this account cannot open it: try the next
    if (f) return { a, f };
  }
  return null;
}

/** A link or id: the file's contents from whichever account can open it; anything else: a search by name and content. */
export async function readDrive(ref: string, tab?: string, at = 0): Promise<string> {
  const id = driveId(ref);
  if (!id) return searchDrive(ref);
  const open = await openDrive(id);
  if (!open) return 'None of the connected Google accounts can open that file.';
  const r = await readFile(open.a, open.f, tab);
  if (!r) return `${open.f.name} is a ${open.f.mimeType} file, not readable here.`;
  const { head = open.f.name, body } = r,
    end = Math.min(body.length, at + PAGE);
  return `${head}\n${body.slice(at, end)}${end < body.length ? `\n… ${body.length - end} more characters: at=${end}` : ''}`;
}
