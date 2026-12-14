// Journey: a push to GitHub reaches every Mac on its own. infra/mac/follow.sh moves the service's clone
// to origin/main, reinstalls packages only when the lock moved, and steps back (to retry) when they fail.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const FOLLOW = resolve('infra/mac/follow.sh');
const git = (dir: string, ...a: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
    encoding: 'utf8',
  }).trim();

function repos() {
  const t = mkdtempSync(join(tmpdir(), 'dojo-follow-'));
  const [origin, dev, app, log, apps, home] = ['origin.git', 'dev', 'app', 'npm.log', 'apps', 'home'].map((d) =>
    join(t, d),
  );
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dev]);
  const push = (file: string, text: string) => {
    writeFileSync(join(dev, file), text);
    git(dev, 'add', '.');
    git(dev, 'commit', '-qm', file);
    git(dev, 'push', '-q', 'origin', 'HEAD:main');
  };
  push('a.ts', 'v1');
  execFileSync('git', ['clone', '-q', '--branch', 'main', origin, app]);
  // npm stands in as a logger; "fail" fails a plain install, as offline would, and lets the cache restore pass
  const npm = join(t, 'npm');
  writeFileSync(npm, `#!/bin/sh\necho "ci$*" >> ${log}\n[ "$NPM" = ok ] || [ "$1" = --offline ]\n`, { mode: 0o755 });
  // DOJO_BUSY off: an app's long job running on this Mac (the guard's real job) must not skip the test's runs
  const follow = (mode: 'ok' | 'fail' = 'ok', busy = '') => {
    try {
      return execFileSync('bash', [FOLLOW, app], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          ...process.env,
          DOJO_SERVICE: '',
          DOJO_BUSY: busy,
          DOJO_NPM_CI: npm,
          NPM: mode,
          DOJO_APPS: apps,
          DOJO_HOME: home,
        },
      });
    } catch {
      return 'failed';
    }
  };
  const npmRuns = () => {
    try {
      return readFileSync(log, 'utf8').trim().split('\n');
    } catch {
      return [];
    }
  };
  return { t, app, apps, home, push, follow, npmRuns };
}

test('follow: the clone tracks origin/main; packages reinstall only when the lock moved', () => {
  const { app, push, follow, npmRuns } = repos();
  assert.equal(follow(), '', 'nothing new: no restart');
  push('a.ts', 'v2');
  assert.match(follow(), /updated to [0-9a-f]{12}/);
  assert.equal(readFileSync(join(app, 'a.ts'), 'utf8'), 'v2');
  assert.deepEqual(npmRuns(), [], 'lock unchanged: no reinstall');
  push('package-lock.json', '{}');
  follow();
  assert.deepEqual(npmRuns(), ['ci']);
});

test('follow: failed packages step back to the old code and restore its packages, so the next run retries', () => {
  const { app, push, follow, npmRuns } = repos();
  const before = git(app, 'rev-parse', 'HEAD');
  push('package-lock.json', '{}');
  assert.equal(follow('fail'), 'failed');
  assert.equal(git(app, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(npmRuns(), ['ci', 'ci--offline'], 'old packages restored from the cache');
  assert.match(follow(), /updated to/, 'retried and moved');
});

test("follow: while an app's long job runs it waits, then moves on the next run", () => {
  const { app, push, follow } = repos();
  const before = git(app, 'rev-parse', 'HEAD');
  push('a.ts', 'v2');
  const busy = spawn('sleep', ['31.4159']); // stands in for an app's long job
  try {
    assert.equal(follow('ok', 'sleep 31.4159'), '', 'skipped quietly');
  } finally {
    busy.kill();
  }
  assert.equal(git(app, 'rev-parse', 'HEAD'), before);
  assert.match(follow(), /updated to/);
});

test("follow: the apps repo in this person's configuration is cloned beside core and followed; without one, core runs alone", () => {
  const { t, app, apps, home, follow } = repos();
  assert.equal(follow(), '', 'no apps repo: nothing to follow');
  const origin = join(t, 'origin-apps'),
    dev = join(t, 'dev-apps');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dev]);
  const push = (text: string) => {
    writeFileSync(join(dev, 'index.ts'), text);
    git(dev, 'add', '.');
    git(dev, 'commit', '-qm', text);
    git(dev, 'push', '-q', 'origin', 'HEAD:main');
  };
  push('v1');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ apps_repo: origin }));
  assert.match(follow(), /apps from/);
  assert.equal(
    readFileSync(join(apps, 'core', 'a.ts'), 'utf8'),
    readFileSync(join(app, 'a.ts'), 'utf8'),
    'core beside',
  );
  push('v2');
  assert.match(follow(), /apps updated to [0-9a-f]{12}/);
  assert.equal(readFileSync(join(apps, 'index.ts'), 'utf8'), 'v2');
  assert.equal(follow(), '');
});

test('follow: a clone whose history differs from main is refused and stays marked until it follows again; after a day the Mac tells the owner, once a day', async () => {
  const { app, home, push, follow } = repos();
  mkdirSync(home, { recursive: true });
  git(app, 'commit', '-q', '--allow-empty', '-m', 'only here'); // as after the repo moved: this clone's history is not main's
  push('a.ts', 'v2');
  assert.equal(follow(), 'failed');
  const stuck = join(home, 'follow-stuck');
  const since = readFileSync(stuck, 'utf8');
  follow();
  assert.equal(readFileSync(stuck, 'utf8'), since, 'the first refused day is kept');
  const { watchFollow } = await import('../../src/serve.ts');
  const sent: string[] = [];
  const send = async (_: string, text: string) => !!sent.push(text);
  await watchFollow(home, send);
  assert.deepEqual(sent, [], 'stuck under a day: quiet');
  writeFileSync(stuck, '2026-01-02T00:00:00Z\n');
  await watchFollow(home, send);
  await watchFollow(home, send);
  assert.deepEqual(sent, ["Update this Mac's dojo, stuck since 2026-01-02: ask your agent."], 'told once that day');
  git(app, 'reset', '-q', '--hard', 'origin/main');
  push('a.ts', 'v3');
  assert.match(follow(), /updated to/);
  assert.equal(existsSync(stuck), false, 'following again clears the mark');
});
