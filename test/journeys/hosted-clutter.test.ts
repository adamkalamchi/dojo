// Journey: hosted dojo leaves nothing behind that bills: images older than the two approved releases go with their
// snapshots (infra/hosted/prune.sh), and a customer who leaves takes what an interrupted apply left outside
// Terraform's state (infra/hosted/leave.sh).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOSTED = fileURLToPath(new URL('../../infra/hosted/', import.meta.url));

/** The hosted scripts in a scratch folder; each command answers by the first pattern its arguments match, all logged. */
function operator(releases: string[], commands: Record<string, [string, string][]>) {
  const dir = mkdtempSync(join(tmpdir(), 'dojo-hosted-'));
  for (const f of ['prune.sh', 'leave.sh']) cpSync(join(HOSTED, f), join(dir, f));
  writeFileSync(join(dir, 'customers.sh'), 'edit_customers() { :; }\n'); // the list itself is not this journey's
  writeFileSync(join(dir, 'releases.json'), JSON.stringify(releases.map((version) => ({ version }))));
  mkdirSync(join(dir, 'bin'));
  for (const [name, answers] of Object.entries(commands)) {
    const cases = answers.map(([pattern, out]) => `*"${pattern}"*) echo '${out}';;`).join('\n');
    const file = join(dir, 'bin', name);
    writeFileSync(file, `#!/bin/bash\necho "${name} $*" >> "${dir}/log"\ncase "$*" in\n${cases}\nesac\n`);
    chmodSync(file, 0o755);
  }
  const env = {
    ...process.env,
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    CLOUDFLARE_API_TOKEN: 'token',
    TF_VAR_cloudflare_zone_id: 'zone',
    TF_VAR_zone: 'example.com',
  };
  const run = (script: string, ...args: string[]) =>
    spawnSync('bash', [join(dir, script), ...args], { encoding: 'utf8', env });
  const log = () => (existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '');
  return { run, log };
}

/** A store of images, one a day, each from the snapshot of the same day; `loose` snapshots have no image. */
function images(versions: string[], loose: number[] = []) {
  const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T08:00:00Z`;
  const Images = versions.map((v, i) => ({
    ImageId: `ami-${v}`,
    Name: `dojo-hosted-${v}`,
    CreationDate: at(i + 1),
    BlockDeviceMappings: [{ Ebs: { SnapshotId: `snap-${v}` } }],
  }));
  const Snapshots = [
    ...versions.map((v, i) => ({ SnapshotId: `snap-${v}`, StartTime: at(i + 1) })),
    ...loose.map((day) => ({ SnapshotId: `snap-loose${day}`, StartTime: at(day).replace('08:', '09:') })),
  ];
  return {
    aws: [
      ['describe-images', JSON.stringify({ Images })],
      ['describe-snapshots', JSON.stringify({ Snapshots })],
    ] as [string, string][],
  };
}

test('images older than the two approved releases go with their snapshots, and what a failed build left', () => {
  const { run, log } = operator(['a', 'b', 'c'], images(['never-released', 'a', 'b', 'c', 'building'], [2, 4]));
  const r = run('prune.sh');
  assert.equal(r.status, 0, r.stderr);
  const gone = [...log().matchAll(/(?:--image-id|--snapshot-id) (\S+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(gone, ['ami-a', 'ami-never-released', 'snap-a', 'snap-loose2', 'snap-never-released']);
  assert.match(log(), /describe-snapshots .*description,Values=al2023-attestable/, 'never a backup');
  assert.match(r.stdout, /removed: 3/);
});

test('with an approved image missing, or only approved ones there, nothing is removed', () => {
  for (const there of [
    ['a', 'c'],
    ['b', 'c'],
  ]) {
    const { run, log } = operator(['a', 'b', 'c'], images(there));
    assert.equal(run('prune.sh').status, 0);
    assert.doesNotMatch(log(), /deregister|delete/);
  }
});

test('a customer who leaves takes the alarms, address and DNS record Terraform no longer knows of', () => {
  const { run, log } = operator([], {
    terraform: [['output -json customers', '{}']],
    aws: [
      ['get-caller-identity', '123'],
      ['describe-alarms', 'dojo-ada-recover'],
      ['describe-addresses', 'eipalloc-1'],
      ['list-object-versions', '{}'],
    ],
    curl: [['?type=A&name=ada.example.com', '{"result":[{"id":"r1"}]}']],
  });
  const r = run('leave.sh', 'ada');
  assert.equal(r.status, 0, r.stderr);
  assert.match(log(), /delete-alarms --alarm-names dojo-ada-recover\n/);
  assert.match(log(), /release-address --allocation-id eipalloc-1/);
  assert.match(log(), /-X DELETE \S+\/zones\/zone\/dns_records\/r1\n/);
});
