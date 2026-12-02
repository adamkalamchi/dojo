// Journey: a hosted customer leaves from their Mac (infra/hosted/leave-mac.sh): first it only says what goes; once they
// agree, their hosted dojo is deleted, and only then everything dojo put on the Mac, every other setting kept.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../infra/hosted/leave-mac.sh', import.meta.url));
const HOOK = { hooks: [{ type: 'command', command: 'node "/x/.dojo/app/hooks/dojo-hook.mjs" stop' }] };
const THEIRS = { hooks: [{ type: 'command', command: 'say done' }] };

/** A hosted Mac in a scratch home; the join service answers `reply`, launchctl and curl log what they were asked. */
function mac(reply: string) {
  const home = mkdtempSync(join(tmpdir(), 'dojo-leave-'));
  const put = (path: string, text = '') => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  };
  put('.dojo/join.json', JSON.stringify({ id: 'c-test', claim: 'c1aim', url: 'https://c-test.example.com' }));
  put('.dojo/app/hooks/dojo-hook.mjs');
  put('Library/LaunchAgents/ai.dojo.serve.plist');
  put('Library/LaunchAgents/ai.dojo.follow.plist');
  put('Library/LaunchAgents/com.other.plist');
  put('Applications/Dojo.app/Contents/Info.plist');
  put('Desktop/dojo-recovery-c-test.txt');
  put('Desktop/notes.txt');
  const settings = { env: { DOJO_URL: 'https://c-test.example.com', OTHER: '1' }, cleanupPeriodDays: 36500 };
  put('.claude/settings.json', JSON.stringify({ ...settings, hooks: { Stop: [THEIRS, HOOK], SessionStart: [HOOK] } }));
  // The operator's settings (a fictional operator's); every other request is the join service, logged.
  const operator = JSON.stringify({
    portal_link: 'https://billing.example.com/portal',
    join_url: 'https://join.test/',
  });
  put(
    'bin/curl',
    `#!/bin/bash\ncase "$*" in *hosted.json*) echo '${operator}'; exit;; esac\ncat >> "${home}/posted"; echo "$@" >> "${home}/posted"; echo '${reply}'\n`,
  );
  put('bin/launchctl', `#!/bin/bash\necho "$@" >> "${home}/launchctl"\n`);
  for (const b of ['curl', 'launchctl']) chmodSync(join(home, 'bin', b), 0o755);
  const run = (...args: string[]) =>
    spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        DOJO_HOME: join(home, '.dojo'),
        PATH: `${join(home, 'bin')}:${process.env.PATH}`,
      },
    });
  return { home, run, at: (p: string) => existsSync(join(home, p)) };
}

test('leaving first lists what goes and changes nothing', () => {
  const { run, at } = mac('{}');
  const r = run();
  assert.equal(r.status, 0);
  for (const p of [
    'ai.dojo.serve.plist',
    'ai.dojo.follow.plist',
    'Dojo.app',
    '.dojo',
    'dojo-recovery-c-test.txt',
    'hooks',
  ])
    assert.ok(r.stdout.includes(p), p);
  assert.doesNotMatch(r.stdout, /com\.other|notes\.txt/);
  assert.ok(at('.dojo/join.json') && !at('posted'), 'nothing deleted, the join service not asked');
});

test('a leave the join service refuses removes nothing from the Mac', () => {
  const { run, at } = mac('{"error":"not yours"}');
  const r = run('--yes');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /nothing was removed: not yours/);
  assert.ok(at('.dojo/join.json') && at('Applications/Dojo.app') && at('Desktop/dojo-recovery-c-test.txt'));
});

test('once they agree, the cloud side goes first, then everything dojo put on the Mac, and nothing else', () => {
  const { home, run, at } = mac('{"leaving":"c-test","deleted":"within the hour"}');
  const r = run('--yes');
  assert.equal(r.status, 0, r.stderr);
  const posted = readFileSync(join(home, 'posted'), 'utf8');
  assert.match(posted, /"id": "c-test"[^]*"claim": "c1aim"[^]*leave/);
  assert.match(readFileSync(join(home, 'launchctl'), 'utf8'), /bootout gui\/\d+\/ai\.dojo\.follow\n.*ai\.dojo\.serve/);
  for (const p of [
    '.dojo',
    'Applications/Dojo.app',
    'Desktop/dojo-recovery-c-test.txt',
    'Library/LaunchAgents/ai.dojo.serve.plist',
  ])
    assert.ok(!at(p), `${p} removed`);
  assert.ok(at('Desktop/notes.txt') && at('Library/LaunchAgents/com.other.plist'));
  const s = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(s.hooks, { Stop: [THEIRS] }, 'only dojo hooks go');
  assert.deepEqual(s.env, { OTHER: '1' });
  assert.equal(s.cleanupPeriodDays, 36500, 'their transcripts are still kept');
  assert.match(r.stdout, /billing\.example\.com[^]*Connectors/);
});
