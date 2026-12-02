// A hosted customer gives their server a secret (their model key, their Google sign-in app) or their approved budgets
// from their own Mac: sealed under their share into their place in the bucket, so the operator relays it unread.
import { existsSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { putSsmSecret, secretList } from '../secrets.ts';
import type { Offsite } from '../archive/offsite.ts';
import { forget } from '../sources/api/google.ts';

const stamp = () => new Date().toISOString().replace(/[-:]/g, '');

/** On the Mac: leave a secret for the server; a newer one for the same title replaces it there. */
export const sendKey = (o: Offsite, title: string, value: string) =>
  o.put(`keys/${encodeURIComponent(title)}/${stamp()}`, Buffer.from(value.trim()), '');

const taken = new Map<string, string>(); // title -> newest key already stored, so a quiet tick downloads nothing

/** On the hosted server, each tick: keep the newest of each title on the encrypted disk (scratch is on it too). */
export async function takeKeys(o: Offsite, scratch: string): Promise<void> {
  const newest = new Map<string, string>();
  for (const k of await o.list('keys/')) newest.set(decodeURIComponent(k.split('/')[1]), k);
  for (const [title, k] of newest) {
    if (taken.get(title) === k) continue;
    await o.download(k, scratch);
    // budgets.json is the customer's own approval of their paid jobs (configuration, as the owner's is); token is the
    // bearer their Mac's hooks use, which the server checks per request.
    const target = join(dirname(scratch), title);
    const was = title === 'token' && existsSync(target) && readFileSync(target, 'utf8');
    if (title === 'budgets.json' || title === 'token') renameSync(scratch, target);
    else await putSsmSecret(title, readFileSync(scratch, 'utf8')).then(() => unlinkSync(scratch));
    if (was && was !== readFileSync(target, 'utf8')) {
      // A new dojo key (pin.ts, rotateToken) signs out every Claude connector that signed in with the old one: their
      // grants go, and the service exits so systemd starts it again without them in memory.
      rmSync(join(dirname(target), 'oauth.json'), { force: true });
      process.exit(0);
    }
    await addAccount(title);
    taken.set(title, k);
  }
}

/** A Google account their Mac just connected (src/connect/google.ts) joins the accounts dojo reads. */
async function addAccount(title: string) {
  const account = /^Google OAuth refresh token \((.+)\)$/.exec(title)?.[1];
  if (!account) return;
  const all = secretList('', 'Dojo Google accounts');
  await putSsmSecret('Dojo Google accounts', [...new Set([...all, account])].join(','));
  forget(account); // a reconnected account is captured again at once
}
