import { apps } from '../apps.ts';
import type { Archive, Writer } from '../archive/store.ts';
import { putSsmSecret, secret, secretList } from '../secrets.ts';
import { captureGmail } from '../sources/api/gmail.ts';
import { captureCalendar, captureContacts, captureMeet } from '../sources/api/google.ts';
import { captureClaudeWeb, claudeWebHere } from '../sources/claude-web.ts';
import type { Step } from './run.ts';

const EVERY_MS = Number(process.env.DOJO_API_EVERY_MS ?? 5 * 60 * 1000);
const lastRun = new Map<string, number>();

/** Run a step at most every EVERY_MS; otherwise report 0 without calling the API. */
export function throttled(s: Step): Step {
  return {
    name: s.name,
    run: async (a, w) => {
      if (Date.now() - (lastRun.get(s.name) ?? 0) < EVERY_MS) return 0;
      lastRun.set(s.name, Date.now());
      return s.run(a, w);
    },
  };
}

/** Cloud-side collectors for API sources (no Mac needed): Gmail, Google Calendar, Meet transcripts, Google Contacts, Granola, Plaud, and each app's. */
export function apiSteps(): Step[] {
  const accounts = secretList('DOJO_GOOGLE_ACCOUNTS', 'Dojo Google accounts');
  return [
    ...accounts.flatMap((acct) => [
      { name: `gmail ${acct}`, run: (a: Archive, w: Writer) => captureGmail(a, w, acct) },
      { name: `gcal ${acct}`, run: (a: Archive, w: Writer) => captureCalendar(a, w, acct) },
      { name: `meet ${acct}`, run: (a: Archive, w: Writer) => captureMeet(a, w, acct) },
      { name: `contacts ${acct}`, run: (a: Archive, w: Writer) => captureContacts(a, w, acct) },
    ]),
    // A source the customer never connected is not run, so it neither fails each tick nor calls its API keyless. Asking
    // costs nothing and never throws, as for the accounts above: secret() reads memory and files (SSM is loaded once a
    // tick, before this), and `live` and `SSM` are this module's Plaud token, below.
    ...(secret('GRANOLA_API_KEY', 'Granola API key')
      ? [{ name: 'granola', run: (a: Archive, w: Writer) => captureGranola(a, w) }]
      : []),
    ...((live ?? SSM.load()) ? [{ name: 'plaud', run: (a: Archive, w: Writer) => capturePlaud(a, w) }] : []),
    ...apps.flatMap((a) => a.steps?.() ?? []),
  ].map(throttled);
}

/** The owner's Claude app chats from claude.ai, on the Mac where the desktop app is signed in. */
export const claudeWebSteps = (): Step[] =>
  claudeWebHere() ? [throttled({ name: 'claude-web', run: (a, w) => captureClaudeWeb(a, w) })] : [];

/** GET JSON from an API with a bearer token; an HTTP error carries its status. */
async function getJson<T>(name: string, base: string, path: string, token: string): Promise<T> {
  const r = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) throw Object.assign(new Error(`${name} ${r.status} ${path.split('?')[0]}`), { status: r.status });
  return r.json() as Promise<T>;
}

const GRANOLA = 'https://public-api.granola.ai/v1';
type Folder = { id: string; name: string; parent_folder_id?: string | null };
/** Every item of a Granola list, page by page, each page as large as it allows. */
async function* listed<T>(key: string, path: string, k: 'notes' | 'folders' | 'transcript'): AsyncGenerator<T> {
  let cursor: string | undefined;
  do {
    const at = `${path.includes('?') ? '&' : '?'}page_size=${k === 'transcript' ? 100 : 30}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await getJson<Record<string, any>>('granola', GRANOLA, path + at, key);
    yield* page[k] ?? page.data ?? [];
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
}
/** A Granola note's whole transcript, page by page; null when the workspace keeps transcripts from the API (403). */
async function transcript(key: string, id: string): Promise<unknown[] | null> {
  const all: unknown[] = [];
  try {
    for await (const line of listed(key, `/notes/${id}/transcript`, 'transcript')) all.push(line);
  } catch (e) {
    if ((e as { status?: number }).status === 403) return null;
    throw e;
  }
  return all;
}

const GRANOLA_VERSION = 2; // version 1 kept only a long transcript's first page: every note is captured once more, replacing its record
/** Granola meetings: each note with its summary and full transcript, captured once it exists. */
export async function captureGranola(a: Archive, w: Writer) {
  const key = secret('GRANOLA_API_KEY', 'Granola API key');
  if (!key) throw new Error('granola: no API key');
  const again = a.cursor<number>('granola:version') !== GRANOLA_VERSION,
    last = !again && a.cursor<string>('granola:listed'),
    started = new Date().toISOString();
  // Only notes made since a week before the last listing: a summary that comes days late still lands, unlisted ones stay unread.
  const path = last ? `/notes?created_after=${new Date(Date.parse(last) - 7 * 864e5).toISOString()}` : '/notes';
  let added = 0;
  for await (const n of listed<{ id: string; created_at?: string }>(key, path, 'notes')) {
    if (!again && a.hasKey('granola', n.id)) continue;
    const full = {
      note: await getJson('granola', GRANOLA, `/notes/${n.id}`, key),
      transcript: await transcript(key, n.id),
    };
    if (
      await w.put({ source: 'granola', kind: 'note', key: n.id, at: n.created_at ?? null, body: JSON.stringify(full) })
    )
      added++;
  }
  await captureFolders(key, w);
  w.setCursor('granola:version', GRANOLA_VERSION);
  w.setCursor('granola:listed', started);
  return added;
}

/** Each note's folders as the owner keeps them now, the innermost ones: a record again only when they change (the archive
 * keeps one copy of the same content). The owner files a meeting by its folder (normalize: meetings.ts). */
async function captureFolders(key: string, w: Writer) {
  const of = new Map<string, Folder[]>();
  for await (const f of listed<Folder>(key, '/folders', 'folders'))
    for await (const n of listed<{ id: string }>(key, `/notes?folder_id=${f.id}`, 'notes'))
      of.set(n.id, [...(of.get(n.id) ?? []), f]);
  for (const [note, fs] of of) {
    const folders = fs.filter((f) => !fs.some((g) => g.parent_folder_id === f.id)).map((f) => f.name);
    await w.put({
      source: 'granola',
      kind: 'folders',
      key: `${note}:folders`,
      at: null,
      body: JSON.stringify({ note, folders }),
    });
  }
}

// Plaud recordings: each file with its transcript and summaries, raw, through Plaud's own API and the sign-in its
// CLI made. The refresh token rotates on every use (the old one dies), so the newest is held here and saved to SSM.
const PLAUD = 'https://platform.plaud.ai/developer/api';
const PLAUD_TITLE = 'Plaud refresh token';
let live: string | undefined; // the newest refresh token, kept even if saving it failed
let access: { token: string; until: number } | undefined;

type Keep = { load: () => string | undefined; save: (title: string, v: string) => Promise<void> };
const SSM: Keep = { load: () => secret('', PLAUD_TITLE), save: putSsmSecret };

type Refresh = { access_token?: string; refresh_token?: string; expires_in?: number };

async function plaudToken(k: Keep): Promise<string> {
  if (access && access.until > Date.now() + 60_000) return access.token;
  const r = await fetch(`${PLAUD}/oauth/third-party/access-token/refresh`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ refresh_token: live ?? k.load() ?? '' }),
  });
  const j: Refresh = await r.json().catch(() => ({})); // a non-JSON reply has no token: the throw below names its status
  if (!j.access_token) throw new Error(`plaud: refresh failed (${r.status}); run plaud login and save the token again`);
  live = j.refresh_token ?? live;
  access = { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
  if (j.refresh_token) await k.save(PLAUD_TITLE, j.refresh_token);
  return access.token;
}

type Recording = { id: string; created_at?: unknown; source_list?: { data_type?: string }[] };
const when = (v: unknown) => (typeof v === 'number' ? new Date(v).toISOString() : typeof v === 'string' ? v : null);

/** Each Plaud recording once its transcript exists (a short one waits until the owner taps Generate in the app). */
export async function capturePlaud(a: Archive, w: Writer, k = SSM) {
  const get = async <T>(path: string) => getJson<T>('plaud', `${PLAUD}/open/third-party`, path, await plaudToken(k));
  let added = 0;
  for (let page = 1; ; page++) {
    const { data = [] } = await get<{ data?: Recording[] }>(`/files/?page=${page}&page_size=100`);
    for (const f of data) {
      if (a.hasKey('plaud', f.id)) continue;
      const full = await get<Recording>(`/files/${encodeURIComponent(f.id)}`);
      if (!full.source_list?.some((s) => s.data_type === 'transaction')) continue;
      if (
        await w.put({
          source: 'plaud',
          kind: 'recording',
          key: f.id,
          at: when(full.created_at ?? f.created_at),
          body: JSON.stringify(full),
        })
      )
        added++;
    }
    if (data.length < 100) return added;
  }
}
