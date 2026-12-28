// A key relay: any Claude session asks the server to call an outside API, and the server attaches the owner's key, which
// never goes back to the session. A key is relayed only when its 1Password item opts in: tag `relay`, its `hostname`
// field naming the host(s) it may go to, and optional `header` and `prefix` fields for how the API reads it. Each key
// goes only to its own hosts, over https, and never follows a redirect (custom headers would go with it, cross-origin). Each
// call is paid on the "relay" budget at the item's `price` field (USD a call), $0.01 when it names none. Several keys
// may serve one host (two accounts of one API): a call then names its key by the item's title, and none is guessed.
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { dojoHome } from '../config.ts';
import { BudgetError, pay } from '../llm/budget.ts';
import { opJson } from '../secrets.ts';

type Field = { id?: string; label?: string; value?: string; purpose?: string };
export type Item = { title?: string; fields?: Field[] };
type Key = { name: string; hosts: string[]; header: string; prefix: string; value: string; price: number };
type Call = { url: string; method?: string; headers?: Record<string, string>; body?: unknown; session_id?: string };
type Content = CallToolResult['content'][number];

// Infrastructure no relayed key may reach, whatever an item says: its own keys live elsewhere and a mistake there costs most.
const NEVER = /(^|\.)(amazonaws\.com|github\.com|githubusercontent\.com|cloudflare\.com|1password\.com)$/;
const TTL = 5 * 60_000; // 1Password rate-limits a service account by the hour
const MAX_READ = 5 << 20;
const MAX_FILE = 3_750_000; // an image or file handed to the chat: Claude refuses an image over 5 MB as base64
const TEXT = /^text\/|json|xml|javascript|urlencoded|^$/;
const MAGIC: Record<string, string> = { iVBO: 'image/png', '/9j/': 'image/jpeg', UklG: 'image/webp' };

const field = (i: Item, label: string) => i.fields?.find((f) => f.label?.toLowerCase() === label)?.value?.trim();

/** How an opted-in item is relayed: its credential, the hosts it may go to, and the header that carries it. */
export function keyOf(i: Item): Key | undefined {
  const value = i.fields?.find((f) => f.id === 'credential' || f.purpose === 'PASSWORD')?.value;
  const hosts = (field(i, 'hostname') ?? '').toLowerCase().match(/[^\s,]+/g) ?? [];
  if (!value || !hosts.length) return undefined;
  const header = field(i, 'header')?.toLowerCase() || 'authorization';
  const prefix = field(i, 'prefix') ?? (header === 'authorization' ? 'Bearer' : '');
  return { name: i.title ?? '', hosts, header, prefix, value, price: Number(field(i, 'price') ?? 0.01) };
}

let cache: { at: number; keys: Key[] } | undefined;
async function relayKeys(op: typeof opJson): Promise<Key[]> {
  if (cache && Date.now() - cache.at < TTL) return cache.keys;
  const list = (await op(['item', 'list', '--tags', 'relay'])) as { id: string; vault: { id: string } }[];
  // a service account must name the vault even for an item id: the one the list found it in
  const items = await Promise.all(list.map((i) => op(['item', 'get', i.id, '--vault', i.vault.id]) as Promise<Item>));
  return (cache = { at: Date.now(), keys: items.map(keyOf).filter((k) => !!k) }).keys;
}

/** Why a URL may not carry a key at all, or nothing when it may. */
function refusal(u: URL | null): string | undefined {
  if (u?.protocol !== 'https:') return 'Only an https URL.';
  if (u.port || u.username || u.password) return 'No port or user name in the URL.';
  if (NEVER.test(u.hostname)) return `${u.hostname} is infrastructure: never relayed.`;
}

/** The body up to MAX_READ bytes, streamed so a response without a length stops there too. */
async function readCapped(r: Response) {
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of r.body ?? []) {
    chunks.push(c);
    if ((n += c.length) >= MAX_READ) break; // leaving the loop cancels the rest of the stream
  }
  return Buffer.concat(chunks).subarray(0, MAX_READ);
}

/** The text of an answer, with any image an API sends as base64 inside JSON (OpenAI and xAI `b64_json`, Gemini
 * `inlineData`) lifted out as an image; MAX_READ already keeps each under MAX_FILE. */
function lift(head: string, text: string): Content[] {
  const images: Content[] = [];
  const rest = text.replace(/"((?:iVBO|\/9j\/|UklG)[A-Za-z0-9+/]{1000,}={0,2})"/g, (_, data: string) => {
    images.push({ type: 'image', data, mimeType: MAGIC[data.slice(0, 4)] });
    return `"[image ${images.length}]"`;
  });
  return [{ type: 'text', text: `${head}\n${rest}` }, ...images]; // whole: a cut answer is a paid call wasted
}

/** The API's answer as the chat sees it: text, an image or a file, never with the key in it. An answer that echoes the
 * key (as sent, base64 or URL-encoded, in any content type) is withheld whole. */
async function answer(r: Response, uri: string, key: Key): Promise<Content[]> {
  const forms = [key.value, Buffer.from(key.value).toString('base64'), encodeURIComponent(key.value)];
  const holds = (t: string | Buffer) => forms.some((f) => t.includes(f));
  const type = (r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const to = r.headers.get('location') ?? '';
  if (r.status >= 300 && r.status < 400)
    return [{ type: 'text', text: `HTTP ${r.status}: redirect to ${holds(to) ? '[key]' : to}, not followed.` }];
  const bytes = await readCapped(r);
  const head = `HTTP ${r.status} ${type}${bytes.length >= MAX_READ ? `, the first ${MAX_READ} bytes` : ''}`;
  if (holds(bytes)) return [{ type: 'text', text: `${head}: withheld, the answer holds the key.` }];
  if (TEXT.test(type)) return lift(head, bytes.toString('utf8'));
  if (bytes.length > MAX_FILE) return [{ type: 'text', text: `${head}: ${bytes.length} bytes, too big for a chat.` }];
  const data = bytes.toString('base64');
  const file: Content = type.startsWith('image/')
    ? { type: 'image', data, mimeType: type }
    : { type: 'resource', resource: { uri, mimeType: type, blob: data } };
  return [{ type: 'text', text: head }, file];
}

/** One HTTPS call with the owner's key for its host attached; one log line per call, never the path, query, body or key. */
export async function relayCall(c: Call & { key?: string }, op = opJson): Promise<Content[]> {
  const u = URL.parse(c.url);
  const refused = refusal(u);
  if (refused || !u) return [{ type: 'text', text: refused ?? '' }];
  const keys = await relayKeys(op);
  const [key, more] = keys.filter((k) => k.hosts.includes(u.hostname) && (!c.key || k.name === c.key));
  const all = keys.map((k) => `${k.name} (${k.hosts.join(', ')})`).join('; ') || 'none';
  if (!key || more) return [{ type: 'text', text: `No key named for ${u.hostname}. Relayed keys: ${all}.` }];
  const headers = new Headers(c.headers);
  const raw = c.body === undefined || typeof c.body === 'string';
  if (!raw && !headers.has('content-type')) headers.set('content-type', 'application/json');
  headers.set(key.header, key.prefix ? `${key.prefix} ${key.value}` : key.value);
  const body = raw ? (c.body as string | undefined) : JSON.stringify(c.body);
  try {
    pay(dojoHome(), 'relay', key.price, { kind: u.hostname });
  } catch (e) {
    if (e instanceof BudgetError) return [{ type: 'text', text: e.message }];
    throw e;
  }
  const signal = AbortSignal.timeout(280_000); // a model reasoning at length answers in minutes; Node gives up at 300 s
  const r = await fetch(u, { method: c.method, headers, body, redirect: 'manual', signal });
  console.log(`relay ${c.session_id ?? '-'} ${u.hostname} ${r.status}`);
  return answer(r, c.url, key);
}
