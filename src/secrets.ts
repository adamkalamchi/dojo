import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parse } from './index/types.ts';

/** launchd's PATH lacks Homebrew, so look for the 1Password CLI where it installs. */
const OP_BIN = ['/opt/homebrew/bin/op', '/usr/local/bin/op'].find(existsSync) ?? 'op';

function opToken(): string | undefined {
  const f = join(homedir(), '.dojo', 'op-token');
  return process.env.OP_SERVICE_ACCOUNT_TOKEN || (existsSync(f) ? readFileSync(f, 'utf8').trim() : undefined);
}

const ssm = new Map<string, string>();
const loaded = new Map<string, number>(); // when each parameter's loaded value was written
const ssmClient = async () => {
  const m = await import('@aws-sdk/client-ssm'); // AWS SDK: only the cloud reads Parameter Store
  return { m, c: new m.SSMClient({ region: process.env.AWS_REGION ?? 'us-east-1' }) };
};

// A hosted customer's secrets stay on their encrypted disk (DOJO_HOME/secrets.json), never in the operator's
// Parameter Store: the hosted server's role cannot read it, and the operator must not hold their sign-ins.
const hosted = () => !!process.env.DOJO_S3_PREFIX;
const homeFile = (name: string) => join(process.env.DOJO_HOME ?? join(homedir(), '.dojo'), name);
/** A JSON file in DOJO_HOME (secrets.json, config.json), or {} when there is none. */
const homeJson = (name: string) => (existsSync(homeFile(name)) && parse(readFileSync(homeFile(name), 'utf8'))) || {};
/** The vault this install reads: DOJO_OP_VAULT, else `vault` in config.json (infra/mac/vault.sh), else "dojo". */
const vault = (): string => process.env.DOJO_OP_VAULT ?? homeJson('config.json').vault ?? 'dojo';

/** Cloud: store a secret in SSM (encrypted), or a hosted customer's on their disk, and use it at once. */
export async function putSsmSecret(title: string, value: string) {
  if (hosted()) {
    const all = { ...homeJson('secrets.json'), [title]: value };
    return writeFileSync(homeFile('secrets.json'), JSON.stringify(all), { mode: 0o600 });
  }
  const { m, c } = await ssmClient();
  await c.send(
    new m.PutParameterCommand({ Name: ssmName(title), Value: value, Type: 'SecureString', Overwrite: true }),
  );
  ssm.set(ssmName(title), value);
}

/** SSM parameter names allow [A-Za-z0-9_.-/]; vault titles map onto that. */
export const ssmName = (title: string) => '/dojo/secret/' + title.replace(/[^A-Za-z0-9_.-]+/g, '_');

/** Cloud: load the /dojo/secret/* parameters when one was written since the last load (the server never sees the
 * vault). Every tick asks and each decryption is billed, so the dates written are compared first, decrypting nothing. */
export async function loadSsmSecrets() {
  if (hosted()) return 0;
  const { m, c } = await ssmClient();
  const read = async (WithDecryption: boolean) => {
    const all = { Path: '/dojo/secret/', Recursive: true, WithDecryption };
    return (await Array.fromAsync(m.paginateGetParametersByPath({ client: c }, all))).flatMap(
      (r) => r.Parameters ?? [],
    );
  };
  if ((await read(false)).every((p) => loaded.get(p.Name!) === +p.LastModifiedDate!)) return ssm.size;
  for (const p of await read(true)) {
    ssm.set(p.Name!, p.Value!.trim());
    loaded.set(p.Name!, +p.LastModifiedDate!);
  }
  return ssm.size;
}

/** Cloud: one SSM parameter outside /dojo/secret/ (the server's bearer token, DOJO_TOKEN_PARAM). */
export async function ssmParam(name: string): Promise<string> {
  const { m, c } = await ssmClient();
  const v = (await c.send(new m.GetParameterCommand({ Name: name, WithDecryption: true }))).Parameter?.Value;
  if (!v) throw new Error(`token parameter ${name} is empty`);
  return v.trim();
}

/** A Mac without the vault, or a hosted server, keeps its secrets in DOJO_HOME/secrets.json (mode 600), by env name or title. */
function fileSecret(env: string, title: string): string | undefined {
  const all = homeJson('secrets.json');
  return (env && all[env]) || all[title];
}

/** A comma-separated secret (the Google accounts, the owner's identifiers) as its items. */
export const secretList = (env: string, title: string) =>
  (secret(env, title) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** A secret by env var, secrets.json, cloud SSM, else the 1Password vault by item title; undefined when none has it. */
export function secret(env: string, title: string): string | undefined {
  const known = (env && process.env[env]) || fileSecret(env, title) || ssm.get(ssmName(title));
  if (known) return known;
  const token = opToken();
  if (!token) return undefined;
  try {
    return execFileSync(OP_BIN, ['read', `op://${vault()}/${title}/credential`], {
      env: { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token },
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

const run = promisify(execFile);
/** 1Password CLI's JSON answer (`op item list`, `op item get`), read with this Mac's token, else the server's copy in
 * Parameter Store. A Mac's token may also see the admin vault, so it names the install's vault; the server's service
 * account sees only the main vault, which op then takes as given (a caller may name one itself). */
export async function opJson(args: string[]): Promise<unknown> {
  const local = opToken();
  const token = local ?? ssm.get(ssmName('1Password service account token'));
  if (!token) throw new Error('no 1Password service account token');
  const vaultFlag = local && !args.includes('--vault') ? ['--vault', vault()] : [];
  const env = { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token };
  const { stdout } = await run(OP_BIN, [...args, ...vaultFlag, '--format', 'json'], { env, timeout: 20_000 });
  return JSON.parse(stdout);
}
