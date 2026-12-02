import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withHooks } from '../../hooks/dojo-hook.mjs';

const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'dojo-hook.mjs');
// Keys live in 1Password (dojo's service account sees only its own vault) and Parameter Store, never the macOS
// Keychain; and no agent drives the screen, where it could open another 1Password account.
export const DENY = [
  'Bash(security:*)',
  'Bash(/usr/bin/security:*)',
  'Bash(op signin:*)',
  'Bash(op account:*)',
  'mcp__computer-use',
  'mcp__remote-devices__computer',
];

/** Add the dojo hooks to a Claude Code settings file (backed up first), keeping every other hook. */
export function installHooks(path: string, url: string) {
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const s = withHooks(before ? JSON.parse(before) : {}, url, (arg: string) => `node "${HOOK}" ${arg}`);
  s.cleanupPeriodDays = Math.max(s.cleanupPeriodDays ?? 0, 36500); // never let Claude Code delete transcripts
  s.permissions = { ...s.permissions, deny: [...new Set([...(s.permissions?.deny ?? []), ...DENY])] };
  const after = JSON.stringify(s, null, 2) + '\n';
  if (after === before) return; // every Mac update re-installs: an unchanged file is left alone
  if (before) copyFileSync(path, `${path}.bak-dojo-${Date.now()}`);
  writeFileSync(path, after);
}
