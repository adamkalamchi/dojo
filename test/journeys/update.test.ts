// Journey: a push to GitHub reaches every Mac on its own. infra/mac/follow.sh downloads the newest commit beside the
// service's copy (infra/mac/fetch.sh, no git), reinstalls packages only when the lock moved, and swaps it in only once
// they are in. GitHub's API is stood in for by a local server over a test repository.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

const FOLLOW = resolve('infra/mac/follow.sh'),
  FETCH = resolve('infra/mac/fetch.sh');
const git = (dir: string, ...a: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
    encoding: 'utf8',
  }).trim();
const run = promisify(execFile);

/** GitHub's three answers fetch.sh asks for, read from a bare repository; `down` names one it fails, as in an outage. */
async function github(origin: string, down: { what?: string }) {
  const ok = (ref: string) => {
    try {
      return git(origin, 'rev-parse', '--verify', `${ref}^{commit}`);
    } catch {
      return '';
    }
  };
  const server = createServer((req, res) => {
    const [what, ref] = (req.url ?? '').split('/').slice(4).map(decodeURIComponent);
    if (what === down.what) return res.writeHead(503).end();
    const [a, b] = ref.split('...').map(ok);
    if (!a || (what === 'compare' && !b)) return res.writeHead(404).end();
    if (what === 'commits') return res.end(a);
    if (what === 'tarball')
      return res.end(execFileSync('git', ['-C', origin, 'archive', '--format=tar.gz', '--prefix=r/', a]));
    const holds = () => {
      try {
        return git(origin, 'merge-base', '--is-ancestor', a, b) === '';
      } catch {
        return false; // not an ancestor, or no shared history at all
      }
    };
    res.end(JSON.stringify({ status: a === b ? 'identical' : holds() ? 'ahead' : 'diverged' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function repos() {
  const t = mkdtempSync(join(tmpdir(), 'dojo-follow-'));
  const [origin, dev, app, log, apps, home] = ['origin.git', 'dev', 'app', 'npm.log', 'apps', 'home'].map((d) =>
    join(t, d),
  );
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dev]);
  const push = (file: string, text: string, force = false) => {
    writeFileSync(join(dev, file), text);
    git(dev, 'add', '.');
    git(dev, 'commit', '-qm', file);
    git(dev, 'push', '-q', ...(force ? ['-f'] : []), 'origin', 'HEAD:main');
  };
  mkdirSync(join(dev, 'infra/mac'), { recursive: true });
  copyFileSync(FETCH, join(dev, 'infra/mac/fetch.sh'));
  writeFileSync(join(dev, 'package-lock.json'), '{}');
  push('a.ts', 'v1');
  const down: { what?: string } = {};
  const api = await github(origin, down);
  const env = { ...process.env, DOJO_GITHUB_API: api, DOJO_REPO: 'github.com/o/dojo' };
  await run('bash', [FETCH, app, 'main'], { env });
  // npm stands in as a logger; "fail" fails it, as offline would
  const npm = join(t, 'npm');
  writeFileSync(npm, `#!/bin/sh\necho "ci$*" >> ${log}\n[ "$NPM" = ok ]\n`, { mode: 0o755 });
  // DOJO_BUSY off: an app's long job running on this Mac (the guard's real job) must not skip the test's runs
  const follow = async (mode: 'ok' | 'fail' = 'ok', busy = '') => {
    try {
      const { stdout } = await run('bash', [FOLLOW, app], {
        encoding: 'utf8',
        env: {
          ...env,
          DOJO_SERVICE: '',
          DOJO_BUSY: busy,
          DOJO_NPM_CI: npm,
          NPM: mode,
          DOJO_APPS: apps,
          DOJO_HOME: home,
        },
      });
      return stdout;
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
  const at = () => readFileSync(join(app, '.commit'), 'utf8').trim();
  return { t, app, apps, home, dev, down, push, follow, npmRuns, at };
}

test('follow: the copy tracks main; packages reinstall only when the lock moved', async () => {
  const { app, push, follow, npmRuns } = await repos();
  assert.equal(await follow(), '', 'nothing new: no restart');
  push('a.ts', 'v2');
  assert.match(await follow(), /updated to [0-9a-f]{12}/);
  assert.equal(readFileSync(join(app, 'a.ts'), 'utf8'), 'v2');
  assert.deepEqual(npmRuns(), [], 'lock unchanged: no reinstall');
  push('package-lock.json', '{"v":2}');
  await follow();
  assert.deepEqual(npmRuns(), ['ci']);
  assert.equal(existsSync(`${app}.next`) || existsSync(`${app}.old`), false, 'nothing left beside it');
});

test('follow: failed packages leave the running code as it was, so the next run retries', async () => {
  const { app, push, follow, npmRuns, at } = await repos();
  const before = at();
  push('package-lock.json', '{"v":2}');
  assert.equal(await follow('fail'), 'failed');
  assert.equal(at(), before);
  assert.equal(readFileSync(join(app, 'package-lock.json'), 'utf8'), '{}');
  assert.deepEqual(npmRuns(), ['ci']);
  assert.match(await follow(), /updated to/, 'retried and moved');
});

test("follow: while an app's long job runs it waits, then moves on the next run", async () => {
  const { push, follow, at } = await repos();
  const before = at();
  push('a.ts', 'v2');
  const busy = spawn('sleep', ['31.4159']); // stands in for an app's long job
  try {
    assert.equal(await follow('ok', 'sleep 31.4159'), '', 'skipped quietly');
  } finally {
    busy.kill();
  }
  assert.equal(at(), before);
  assert.match(await follow(), /updated to/);
});

test("follow: the apps repo in this person's configuration is cloned beside core and followed; without one, core runs alone", async () => {
  const { t, app, apps, home, follow } = await repos();
  assert.equal(await follow(), '', 'no apps repo: nothing to follow');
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
  assert.match(await follow(), /apps from/);
  assert.equal(
    readFileSync(join(apps, 'core', 'a.ts'), 'utf8'),
    readFileSync(join(app, 'a.ts'), 'utf8'),
    'core beside',
  );
  push('v2');
  assert.match(await follow(), /apps updated to [0-9a-f]{12}/);
  assert.equal(readFileSync(join(apps, 'index.ts'), 'utf8'), 'v2');
  assert.equal(await follow(), '');
});

test('follow: a main whose history was rewritten is refused and stays marked until it follows again; after a day the Mac tells the owner, once a day', async () => {
  const { app, home, dev, push, follow, at } = await repos();
  mkdirSync(home, { recursive: true });
  const before = at();
  git(dev, 'commit', '-q', '--amend', '-m', 'rewritten'); // a force-push: main no longer holds what runs here
  push('a.ts', 'v2', true);
  assert.equal(await follow(), 'failed');
  assert.equal(at(), before);
  const stuck = join(home, 'follow-stuck');
  const since = readFileSync(stuck, 'utf8');
  await follow();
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
  writeFileSync(join(app, '.commit'), `${git(dev, 'rev-parse', 'HEAD')}\n`); // as after their agent fetched main afresh
  push('a.ts', 'v3');
  assert.match(await follow(), /updated to/);
  assert.equal(existsSync(stuck), false, 'following again clears the mark');
});

test('follow: GitHub not answering is no refusal: nothing is marked stuck, and the next run moves', async () => {
  const { home, down, push, follow, at } = await repos();
  const before = at();
  push('a.ts', 'v2');
  down.what = 'compare';
  assert.equal(await follow(), 'failed');
  assert.equal(at(), before);
  assert.equal(existsSync(join(home, 'follow-stuck')), false);
  down.what = undefined;
  assert.match(await follow(), /updated to/);
});
