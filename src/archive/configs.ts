import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { apps } from '../apps.ts';
import { CONFIG_FILES } from '../config.ts';
import type { Offsite } from './offsite.ts';

// Saved like segments: never overwritten, so every earlier version stays restorable. Keys start with the time,
// so the newest sorts last, and end with the content hash, so an unchanged file is not saved again.
const prefix = (file: string) => `config/${file}/`;
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').slice(0, 19);
const saved = new Map<string, string>(); // file -> hash of the newest saved version, so a quiet tick lists nothing
// A hosted customer's copy is sealed under their share (seal.ts), so their secrets (Google sign-ins) are kept too: a
// server rebuilt on a new disk needs no reconnecting. The owner's secrets live in Parameter Store instead.
const files = () => [
  ...CONFIG_FILES,
  ...apps.flatMap((a) => a.configs ?? []),
  ...(process.env.DOJO_S3_PREFIX ? ['secrets.json'] : []),
];

/** Save each configuration file that changed since its newest saved version; the count saved. */
export async function backupConfig(o: Offsite, home: string): Promise<number> {
  let n = 0;
  for (const file of files()) {
    const p = join(home, file);
    if (!existsSync(p)) continue;
    const raw = readFileSync(p);
    const hex = createHash('sha256').update(raw).digest('hex');
    if (!saved.has(file)) saved.set(file, (await o.list(prefix(file))).at(-1)?.slice(-67, -3) ?? '');
    if (saved.get(file) === hex) continue;
    const body = gzipSync(raw);
    await o.put(`${prefix(file)}${stamp()}-${hex}.gz`, body, createHash('sha256').update(body).digest('base64'));
    saved.set(file, hex);
    n++;
  }
  return n;
}

/** A fresh machine takes the newest saved version of each configuration file it lacks; one it has is never replaced. */
export async function restoreConfig(o: Offsite, home: string): Promise<string[]> {
  const got: string[] = [];
  for (const file of files()) {
    const p = join(home, file);
    const key = existsSync(p) ? undefined : (await o.list(prefix(file))).at(-1);
    if (!key) continue;
    await o.download(key, `${p}.gz`);
    writeFileSync(p, gunzipSync(readFileSync(`${p}.gz`)), { mode: 0o600 });
    unlinkSync(`${p}.gz`);
    got.push(file);
  }
  return got;
}
