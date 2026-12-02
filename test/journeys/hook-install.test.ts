// Installing the hooks is idempotent, keeps unrelated hooks and backs up the file.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from '../fixtures.ts';
import { installHooks } from '../../src/hooks/install.ts';

test('hooks install cleanly over existing settings', () => {
  const dir = tempDir('dojo-settings-');
  const path = join(dir, 'settings.json');
  writeFileSync(
    path,
    JSON.stringify({
      model: 'x',
      hooks: {
        Stop: [
          {
            hooks: [
              { type: 'command', command: 'old-system/stop.js' },
              { type: 'command', command: 'say done' },
            ],
          },
        ],
      },
    }),
  );
  installHooks(path, 'https://mcp.example.com');
  installHooks(path, 'https://mcp.example.com');
  const s = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(s.model, 'x');
  assert.equal(s.env.DOJO_URL, 'https://mcp.example.com');
  assert.equal(s.cleanupPeriodDays, 36500, 'transcripts are never auto-deleted');
  assert.ok(
    s.permissions.deny.includes('Bash(security:*)') && s.permissions.deny.includes('mcp__computer-use'),
    'no Keychain, no screen control',
  );
  assert.equal(s.permissions.deny.length, new Set(s.permissions.deny).size, 'idempotent');
  const stop = s.hooks.Stop.flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command));
  assert.equal(stop.filter((c: string) => c.includes('dojo-hook.mjs')).length, 1, 'idempotent');
  assert.ok(stop.includes('old-system/stop.js') && stop.includes('say done'));
  assert.ok(readdirSync(dir).some((f) => f.startsWith('settings.json.bak-dojo-')));
  const backups = readdirSync(dir).length;
  installHooks(path, 'https://mcp.example.com');
  assert.equal(readdirSync(dir).length, backups, 'nothing to change: no new backup');
});
