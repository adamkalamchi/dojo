import type { Archive, Writer } from '../../archive/store.ts';
import { secret } from '../../secrets.ts';

const tokens = new Map<string, { token: string; until: number }>();
const dead = new Set<string>();

/** Accounts whose refresh token Google refused: the owner must reconnect them. */
export const reconnectNeeded = () => [...dead].sort();
/** A reconnect stored a new refresh token: drop the cached access token and the dead mark. */
export function forget(account: string) {
  tokens.delete(account);
  dead.delete(account);
}

/** A fresh access token from the account's refresh token (kept in memory only). */
async function accessToken(account: string): Promise<string> {
  const hit = tokens.get(account);
  if (hit && hit.until > Date.now() + 60_000) return hit.token;
  const refresh = secret('', `Google OAuth refresh token (${account})`);
  const id = secret('GOOGLE_CLIENT_ID', 'Google OAuth client ID');
  const sec = secret('GOOGLE_CLIENT_SECRET', 'Google OAuth client secret');
  if (!refresh || !id || !sec) throw new Error(`google: missing OAuth secrets for ${account}`);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: id,
      client_secret: sec,
    }),
  });
  const j = (await r.json()) as { access_token?: string; expires_in?: number; error?: string };
  if (!j.access_token) {
    if (j.error === 'invalid_grant' || j.error === 'unauthorized_client') dead.add(account);
    throw new Error(`google: token refresh for ${account} failed (${j.error ?? r.status}); reconnect needed`);
  }
  dead.delete(account);
  tokens.set(account, { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

/** A Google API call as the account: GET, or POST with a JSON body. */
export const gget = <T>(account: string, url: string, body?: unknown) =>
  gcall<T>(account, url, body === undefined ? {} : { body: JSON.stringify(body), type: 'application/json' });

/** Any Google API call as the account; a refusal carries Google's own reason, so a caller can fix the call. */
export async function gcall<T>(account: string, url: string, c: { method?: string; body?: string; type?: string }) {
  const r = await fetch(url, {
    method: c.method ?? (c.body === undefined ? 'GET' : 'POST'),
    signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${await accessToken(account)}`, ...(c.type ? { 'content-type': c.type } : {}) },
    body: c.body,
  });
  if (!r.ok)
    throw Object.assign(new Error(`google ${r.status} ${url.split('?')[0]} ${await r.text()}`), { status: r.status });
  const type = r.headers.get('content-type') ?? '';
  return (type.includes('json') ? r.json() : /^text\/|csv/.test(type) ? r.text() : r.arrayBuffer()) as Promise<T>; // JSON, text (a Docs export, a CSV) or bytes (an Excel file)
}

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const OVERLAP_S = 24 * 3600;
const PER_TICK = 400; // bounded work per tick; a backfill continues next tick

/**
 * Gmail: every message (text parts and headers; attachments as metadata) since the cursor,
 * one day of overlap so nothing at a boundary is missed. Known ids are not fetched again.
 */
export async function captureGmail(a: Archive, w: Writer, account: string, get = gget) {
  const from = Date.parse(process.env.DOJO_GMAIL_SINCE ?? '1990-01-01') / 1000; // all of it, mail imported from before Gmail too
  const ck = `gmail:${account}`;
  type Cursor = { since: number; from?: number; started?: number; upto?: number };
  const c = a.cursor<Cursor>(ck),
    resume = c && (c.from ?? Infinity) <= from ? c : undefined; // a cursor that started later passes over the history before it
  const since = resume?.since ?? from,
    started = resume?.started ?? Math.floor(Date.now() / 1000);
  const walk = (q: string, room: number) => walkMail(a, w, { account, q, room }, get);
  // A pass too big for one tick goes on down from the oldest mail it reached; the mail since it began comes first.
  const fresh = resume?.upto ? await walk(`after:${started - OVERLAP_S}`, PER_TICK) : { added: 0 };
  const before = resume?.upto ? ` before:${resume.upto + OVERLAP_S}` : '';
  const back = await walk(`after:${since - OVERLAP_S}${before}`, PER_TICK - fresh.added);
  w.setCursor(ck, back.done ? { since: started, from } : { since, from, started, upto: back.oldest ?? resume?.upto });
  return fresh.added + back.added;
}

/** Down one range of the mailbox, newest first, storing what is new, up to `room` messages: done when it reached the
 * range's end, else the oldest date (seconds) it stored. */
async function walkMail(a: Archive, w: Writer, r: { account: string; q: string; room: number }, get: typeof gget) {
  let page: string | undefined,
    added = 0,
    oldest: number | undefined;
  do {
    const q = new URLSearchParams({
      q: r.q,
      maxResults: '500',
      includeSpamTrash: 'true',
      ...(page ? { pageToken: page } : {}),
    });
    const list = await get<{ messages?: { id: string }[]; nextPageToken?: string }>(
      r.account,
      `${GMAIL}/messages?${q}`,
    );
    for (const { id } of list.messages ?? []) {
      const key = `${r.account}:${id}`;
      if (a.hasKey('gmail', key)) continue;
      if (added >= r.room) return { added, oldest, done: false };
      const m = await get<{ internalDate?: string }>(r.account, `${GMAIL}/messages/${id}?format=full`);
      const t = Number(m.internalDate ?? 0);
      oldest = Math.min(oldest ?? Infinity, Math.floor(t / 1000));
      const at = m.internalDate ? new Date(t).toISOString() : null;
      if (await w.put({ source: 'gmail', kind: 'message', key, at, body: JSON.stringify(m) })) added++;
    }
    page = list.nextPageToken;
  } while (page);
  return { added, oldest, done: true };
}

type Person = {
  resourceName: string;
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
  phoneNumbers?: { value?: string }[];
  organizations?: { name?: string }[];
};

/** Google Contacts: each of the account's contacts as a card, as the Mac's are, so each seeds a person; an edit is a new version. */
export async function captureContacts(_: Archive, w: Writer, account: string, get = gget) {
  let page: string | undefined,
    added = 0;
  do {
    const q = new URLSearchParams({
      personFields: 'names,emailAddresses,phoneNumbers,organizations',
      pageSize: '1000',
      ...(page ? { pageToken: page } : {}),
    });
    const r = await get<{ connections?: Person[]; nextPageToken?: string }>(
      account,
      `https://people.googleapis.com/v1/people/me/connections?${q}`,
    );
    for (const p of r.connections ?? []) {
      const card = {
        id: `${account}:${p.resourceName}`,
        name: p.names?.[0]?.displayName,
        emails: p.emailAddresses?.map((e) => e.value),
        phones: p.phoneNumbers?.map((e) => e.value),
        org: p.organizations?.[0]?.name,
      };
      if (await w.put({ source: 'contact-cards', kind: 'card', key: card.id, at: null, body: JSON.stringify(card) }))
        added++;
    }
    page = r.nextPageToken;
  } while (page);
  return added;
}

type EventsPage = { items?: { id: string; updated?: string }[]; nextPageToken?: string; nextSyncToken?: string };

/** Google Calendar: every calendar, every event version, deletions included (sync tokens). */
export async function captureCalendar(a: Archive, w: Writer, account: string) {
  const cals = await gget<{ items?: { id: string }[] }>(
    account,
    'https://www.googleapis.com/calendar/v3/users/me/calendarList',
  );
  let added = 0;
  for (const { id } of cals.items ?? []) added += await captureOneCalendar(a, w, account, id);
  return added;
}

/** One page of a calendar's events, or null when the sync token has expired (410) and a full resync is due. */
async function eventsPage(account: string, base: string, sync?: string, page?: string): Promise<EventsPage | null> {
  const q = new URLSearchParams({
    maxResults: '2500',
    showDeleted: 'true',
    ...(sync ? { syncToken: sync } : {}),
    ...(page ? { pageToken: page } : {}),
  });
  try {
    return await gget<EventsPage>(account, `${base}?${q}`);
  } catch (e) {
    if ((e as { status?: number }).status === 410 && sync) return null;
    throw e;
  }
}

/** Archive each event version on a page; returns how many were new. */
async function putEvents(w: Writer, account: string, cal: string, items: EventsPage['items']) {
  let added = 0;
  for (const ev of items ?? []) {
    if (
      await w.put({
        source: 'gcal',
        kind: 'event',
        key: `${account}:${cal}:${ev.id}`,
        at: ev.updated ?? null,
        body: JSON.stringify(ev),
      })
    )
      added++;
  }
  return added;
}

async function captureOneCalendar(a: Archive, w: Writer, account: string, cal: string) {
  const ck = `gcal:${account}:${cal}`;
  let sync = a.cursor<{ sync: string }>(ck)?.sync;
  let page: string | undefined;
  let added = 0;
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events`;
  for (;;) {
    const r = await eventsPage(account, base, sync, page);
    if (!r) {
      sync = undefined; // token expired: full resync
      page = undefined;
      continue;
    }
    added += await putEvents(w, account, cal, r.items);
    page = r.nextPageToken;
    if (!page) {
      if (r.nextSyncToken) w.setCursor(ck, { sync: r.nextSyncToken });
      return added;
    }
  }
}

// Google Meet: each meeting's transcript and Gemini notes, which Meet saves as Google Docs in the organizer's Drive
// and shares with invitees. Read with the Drive access every connected account already has. Each version of a doc
// is captured once, however many accounts see it; a later edit is a new version, and the newest wins in search.
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const Q =
  "mimeType='application/vnd.google-apps.document' and trashed=false and (name contains 'Transcript' or name contains 'Notes by Gemini')";
const SETTLE_MS = 2 * 3600_000; // Meet keeps writing a doc during and just after the call
const seen = new Set<string>(); // versions taken this run: the accounts share one writer before it commits
type File = { id: string; name: string; createdTime: string; modifiedTime: string };

/** Drive reads and the skip log, injected so a test can stand in for Google. */
type MeetIo = { get: <T>(account: string, url: string) => Promise<T>; log: (line: string) => void };

export async function captureMeet(
  a: Archive,
  w: Writer,
  account: string,
  io: MeetIo = { get: gget, log: console.log },
) {
  let page: string | undefined;
  let added = 0;
  do {
    const q = new URLSearchParams({
      q: Q,
      pageSize: '100',
      fields: 'nextPageToken,files(id,name,createdTime,modifiedTime)',
      corpora: 'allDrives',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
      ...(page && { pageToken: page }),
    });
    const r = await io.get<{ files?: File[]; nextPageToken?: string }>(account, `${DRIVE}?${q}`);
    for (const f of r.files ?? []) {
      const key = `${f.id}@${f.modifiedTime}`;
      if (seen.has(key) || a.hasKey('google-meet', key) || Date.now() - Date.parse(f.modifiedTime) < SETTLE_MS)
        continue;
      const isNew = await putDoc(w, account, f, io);
      if (isNew === undefined) continue;
      if (isNew) added++;
      seen.add(key);
    }
    page = r.nextPageToken;
  } while (page);
  return added;
}

/** One doc version into the archive: whether it was new, or undefined when it could not be exported. */
async function putDoc(w: Writer, account: string, f: File, io: MeetIo): Promise<boolean | undefined> {
  try {
    // one doc that cannot be exported (download turned off, over 10 MB) never holds up the rest
    const text = await io.get<string>(account, `${DRIVE}/${f.id}/export?mimeType=text/plain`);
    return await w.put({
      source: 'google-meet',
      kind: 'doc',
      key: `${f.id}@${f.modifiedTime}`,
      at: f.createdTime,
      body: JSON.stringify({ ...f, text }),
    });
  } catch (e) {
    io.log(`meet: ${f.name} not exported (${(e as Error).message})`);
    return undefined;
  }
}
