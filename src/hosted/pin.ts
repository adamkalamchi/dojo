// A hosted server's TLS key, as the attested server itself reports it (infra/hosted/image/root/usr/local/bin/dojo-pin).
// The operator controls the customer's DNS name and could get a certificate for it, so the customer's Mac pins the
// keys: its hooks never hand their dojo key to another server answering at that name (hooks/dojo-hook.mjs). And it
// watches Certificate Transparency for every certificate issued for the name, so one with another key is seen even
// where nothing can pin (the Claude connector, a cloud session's network secret): then the Mac stops unlocking the
// server, makes a new dojo key, and their agent tells them at the next session.
import { randomBytes, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Offsite } from '../archive/offsite.ts';
import { serverUrl } from '../config.ts';
import { sendKey } from './keys.ts';

/** What the Mac knows: every key its server reported (the pins), the reports and certificates already checked, those
 * with an unknown key and when each was first seen, and the alert once one stayed unknown. */
type Pins = { known: string[]; seen: string[]; certs?: string[]; strange?: Record<string, string>; alert?: string[] };
const file = (home: string) => join(home, 'pins.json');
export const readPins = (home: string): Pins =>
  existsSync(file(home)) ? JSON.parse(readFileSync(file(home), 'utf8')) : { known: [], seen: [] };
const savePins = (home: string, p: Pins) => writeFileSync(file(home), JSON.stringify(p), { mode: 0o600 });

/** A server's report of its TLS key ("<domain> <key> <time>"), taken only when signed by the key inside the attested
 * request `ask` (already checked against a published release) and naming this customer's own server. */
export function acceptPin(home: string, ask: string, report: { message: string; sig: string }, bootKey: Buffer) {
  const p = readPins(home);
  const [domain, key] = report.message.split(' ');
  const signer = { key: bootKey, format: 'der' as const, type: 'spki' as const };
  if (!verify('sha256', Buffer.from(report.message), signer, Buffer.from(report.sig, 'base64')))
    throw new Error('its TLS key report is not signed by the attested server');
  if (domain !== new URL(serverUrl(home)).host) throw new Error(`its TLS key report names ${domain}, not this server`);
  savePins(home, { ...p, known: [...new Set([...p.known, key])], seen: [...p.seen, ask] });
}

/** Each hour: every certificate CT logs list for their server's name (wildcards included). The first look trusts what
 * is there; after that a certificate whose key the server never reported, still unknown an hour later, is an alert:
 * unlocking stops (unlock.ts) and the dojo key is replaced. */
export async function watchCerts(home: string, o: Offsite): Promise<string> {
  const host = new URL(serverUrl(home)).host;
  const r = await fetch(`https://api.certspotter.com/v1/issuances?domain=${host}&match_wildcards=true`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`certificate transparency: HTTP ${r.status}`);
  const p = readPins(home);
  const ok = new Set(p.certs);
  const strange: Record<string, string> = {};
  for (const c of (await r.json()) as { id: string; pubkey_sha256: string }[])
    if (!p.certs || p.known.includes(c.pubkey_sha256)) ok.add(c.id);
    else if (!ok.has(c.id)) strange[c.id] = p.strange?.[c.id] ?? new Date().toISOString();
  const late = Object.keys(strange).filter((id) => Date.now() - Date.parse(strange[id]) > 50 * 60_000);
  const fresh = late.some((id) => !p.alert?.includes(id));
  savePins(home, { ...p, certs: [...ok], strange, alert: fresh ? late : p.alert });
  if (!fresh) return `certificates: ${ok.size} known, ${Object.keys(strange).length} waiting for a report`;
  await rotateToken(home, o);
  return `certificate alert for ${host}: a key the server never reported; unlocking stopped, new dojo key made`;
}

/** A new dojo key: kept on this Mac for its hooks, and sent sealed to their server, which signs out every connector
 * that used the old one (keys.ts). The connector and a cloud environment's network secret then need the new key. */
export async function rotateToken(home: string, o: Offsite) {
  const token = randomBytes(32).toString('hex');
  const secrets = join(home, 'secrets.json');
  writeFileSync(secrets, JSON.stringify({ ...JSON.parse(readFileSync(secrets, 'utf8')), DOJO_TOKEN: token }));
  writeFileSync(join(home, 'token'), token, { mode: 0o600 });
  await sendKey(o, 'token', token);
}
