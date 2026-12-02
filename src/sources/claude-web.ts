// The owner's Claude app chats (regular and voice), read from claude.ai with the desktop app's own sign-in. dojo's turn
// tool sees each message and each reply one message late, so a chat's last reply only exists here; once a chat is read,
// claude.ai's copy is its record. The app's cookie key comes from the vault, never the Keychain.
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Archive, Writer } from '../archive/store.ts';
import { secret } from '../secrets.ts';

export const COOKIES = join(homedir(), 'Library/Application Support/Claude/Cookies');

/** The desktop app's claude.ai cookies, decrypted the way Chromium stores them on macOS. */
export function claudeCookies(file = COOKIES): string {
  const pass = secret('DOJO_CLAUDE_COOKIE_KEY', 'Claude app cookie key');
  if (!pass) throw new Error('no "Claude app cookie key" in the vault');
  const key = pbkdf2Sync(pass, 'saltysalt', 1003, 16, 'sha1');
  const dir = mkdtempSync(join(tmpdir(), 'claude-')),
    copy = join(dir, 'Cookies'); // the app holds the live file open
  copyFileSync(file, copy);
  try {
    const db = new DatabaseSync(copy, { readOnly: true });
    const version = Number(
      (db.prepare(`select value from meta where key = 'version'`).get() as { value: string } | undefined)?.value ?? 0,
    );
    const rows = db
      .prepare(`select host_key, name, encrypted_value from cookies where host_key like '%claude.ai'`)
      .all() as { host_key: string; name: string; encrypted_value: Uint8Array }[];
    db.close();
    return rows
      .map((r) => {
        const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
        let v = Buffer.concat([d.update(Buffer.from(r.encrypted_value).subarray(3)), d.final()]);
        if (version >= 24 && v.subarray(0, 32).equals(createHash('sha256').update(r.host_key).digest()))
          v = v.subarray(32);
        return `${r.name}=${v.toString()}`;
      })
      .join('; ');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
export type Get = (path: string) => Promise<any>;
export const claudeApi =
  (cookie: string): Get =>
  async (path) => {
    const r = await fetch(`https://claude.ai/api${path}`, {
      headers: { cookie, 'user-agent': UA, accept: 'application/json' },
    });
    if (!r.ok)
      throw new Error(
        `claude.ai ${path.split('?')[0]}: HTTP ${r.status}${r.headers.get('cf-ray') ? ' (Cloudflare)' : ''}`,
      );
    return r.json();
  };

type Msg = {
  uuid: string;
  sender: string;
  text?: string;
  created_at?: string;
  content?: { type: string; text?: string }[];
};
/** What was said: the text blocks, without tool calls and their results. */
const said = (m: Msg) =>
  (m.content?.length
    ? m.content
        .filter((c) => c.type === 'text' && c.text)
        .map((c) => c.text)
        .join('\n\n')
    : (m.text ?? '')
  ).trim();

export type Chat = { name?: string; created_at?: string; chat_messages: Msg[] };

/** One chat's records, its title and each message that said something; how many were new. claude.ai's own, read here
 * or from its data export, or another assistant's (`provider`, src/sources/exports.ts) in the same shape. */
export async function putChat(w: Writer, chat: string, full: Chat, provider?: string): Promise<number> {
  const [source, tag] = provider ? ['chat-export', { provider }] : ['claude-web', {}];
  let added = 0;
  if (
    full.name &&
    (await w.put({
      source,
      kind: 'chat',
      key: chat,
      at: full.created_at ?? null,
      body: JSON.stringify({ chat, ...tag, title: full.name }),
    }))
  )
    added++;
  for (const m of full.chat_messages) {
    const text = said(m);
    if (
      text &&
      (await w.put({
        source,
        kind: 'line',
        key: `${chat}:${m.uuid}`,
        at: m.created_at ?? null,
        body: JSON.stringify({ chat, ...tag, role: m.sender === 'assistant' ? 'assistant' : 'user', text }),
      }))
    )
      added++;
  }
  return added;
}

/** Every chat changed since it was last read (at most `max` per run): one record per message, one per title. */
export async function captureClaudeWeb(a: Archive, w: Writer, get: Get = claudeApi(claudeCookies()), max = 100) {
  let added = 0;
  for (const o of (await get('/organizations')) as { uuid: string }[]) {
    const seen = a.cursor<Record<string, string>>(`claude-web:${o.uuid}`) ?? {};
    const chats = (await get(`/organizations/${o.uuid}/chat_conversations`)) as { uuid: string; updated_at: string }[];
    for (const c of chats.filter((x) => seen[x.uuid] !== x.updated_at).slice(0, max)) {
      const full = (await get(
        `/organizations/${o.uuid}/chat_conversations/${c.uuid}?tree=True&rendering_mode=messages`,
      )) as Chat;
      added += await putChat(w, c.uuid, full);
      seen[c.uuid] = c.updated_at;
    }
    w.setCursor(`claude-web:${o.uuid}`, seen);
  }
  return added;
}

/** Only where the desktop app is signed in. */
export const claudeWebHere = () => process.platform === 'darwin' && existsSync(COOKIES);
