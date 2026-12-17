import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pinsOf, send } from '../hooks/dojo-hook.mjs';
import { parse } from './index/types.ts';
import { PERSONA } from './persona/persona.ts';
import { secret } from './secrets.ts';

/** All user data lives under DOJO_HOME (default ~/.dojo). Never inside the repo. */
export function dojoHome(): string {
  return process.env.DOJO_HOME ?? join(homedir(), '.dojo');
}

export function paths(home = dojoHome()) {
  const archive = join(home, 'archive');
  return {
    home,
    archive,
    segments: join(archive, 'segments'),
    index: join(archive, 'index.sqlite'),
    pg: join(home, 'pg'),
  };
}

/** Default locations of each provider's local chat store. */
export function liveRoots(home = homedir()) {
  const cursorUser = join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage');
  return {
    claude: join(home, '.claude'),
    codex: join(home, '.codex'),
    cursorDbs: [join(cursorUser, 'state.vscdb'), join(cursorUser, 'state.vscdb.backup')],
    cursorProjects: join(home, '.cursor', 'projects'),
    claudeApp: join(home, 'Library', 'Application Support', 'Claude'),
    grok: join(home, '.grok'),
  };
}

/** The owner's own settings, never in the repo (SPEC.md, Layers): core reads these keys; apps read their own. */
export type Owner = {
  tags?: Record<string, string>; // reply label → tool-name regex
  drop_chats?: string[]; // chats that are not the owner's (a harness's test runs, agents' runs): first-message patterns
} & Record<string, unknown>;

/** The persona as this install runs it: the product's, then the owner's own lines for how it talks to them (`persona`). */
export const persona = () => [PERSONA, ...((owner().persona as string[]) ?? []).map((l) => `- ${l}`)].join('\n');

/** Parameter Store on the server (/dojo/secret/Dojo_owner_settings), DOJO_OWNER, or the vault item, as JSON. */
export function owner(): Owner {
  return (parse(secret('DOJO_OWNER', 'Dojo owner settings') ?? '{}') ?? {}) as Owner;
}

/** The owner's time zone: the one their Mac last reported (x-dojo-zone on its hooks), so it follows them as they travel,
 * else their `timezone` setting, else UTC. Every day and hour dojo names or schedules is one there. */
let reported: string | undefined;
export const zone = (home = dojoHome()) =>
  (reported ??= existsSync(join(home, 'zone')) ? readFileSync(join(home, 'zone'), 'utf8').trim() : '') ||
  ((owner().timezone as string) ?? 'UTC');
export function reportZone(home: string, z: unknown) {
  if (typeof z === 'string' && z !== reported && Intl.supportedValuesOf('timeZone').includes(z))
    writeFileSync(join(home, 'zone'), (reported = z));
}
const zoned = new Map<string, Intl.DateTimeFormat>(); // one each: days are formatted in bulk
/** "2031-03-11, 21:40:00" where the owner is (or in the zone given), and the day a time falls on there. */
export function local(t: Date, z = zone()) {
  const f =
    zoned.get(z) ??
    new Intl.DateTimeFormat('en-CA', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23', timeZone: z });
  return zoned.set(z, f).get(z)!.format(t);
}
export const day = (v: string | Date | null) => (v ? local(new Date(v)).slice(0, 10) : '????-??-??');
/** The owner's clock, on every turn: an agent's own is often in another zone. */
export const now = () =>
  `Now: ${new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'short', timeZone: zone() }).format(new Date())} (${zone()}).`;

/** s3.prefix: a hosted customer's place in the shared bucket, whose copy is sealed (archive/seal.ts). */
export type UserConfig = { s3?: { bucket: string; region?: string; prefix?: string }; url?: string };

/** The dojo server: DOJO_URL, else config.json `url`, else the one the Claude Code hooks were installed with, else "Dojo domain" (the vault, or Parameter Store on the server). */
export function serverUrl(home = dojoHome()): string {
  const settings = join(homedir(), '.claude', 'settings.json');
  const hooks = () =>
    existsSync(settings) ? (parse(readFileSync(settings, 'utf8'))?.env?.DOJO_URL as string) : undefined;
  const d = () => secret('DOJO_DOMAIN', 'Dojo domain'),
    url = process.env.DOJO_URL ?? userConfig(home).url ?? hooks() ?? (d() && `https://${d()}`);
  if (url) return url;
  throw new Error('no dojo server: set DOJO_URL, or "url" in DOJO_HOME/config.json');
}

/** POST JSON to the dojo server as this machine, with the token in DOJO_HOME/token; a hosted Mac's goes only to a
 * server whose TLS key is pinned (the hook's client, one copy). */
export const toServer = (path: string, body: unknown, home = dojoHome()) =>
  send(`${serverUrl(home)}${path}`, {
    body: JSON.stringify(body),
    pins: pinsOf(home),
    headers: {
      authorization: `Bearer ${readFileSync(join(home, 'token'), 'utf8').trim()}`,
      'content-type': 'application/json',
    },
  });

/** The address people and services reach this server at (sign-in links, OAuth, an app's images): DOJO_PUBLIC_URL on the server. */
export const publicUrl = () => process.env.DOJO_PUBLIC_URL ?? serverUrl();

/**
 * Configuration, kept apart from code (the repo) and data (the archive): what this install decided. The server
 * saves it beside the archive (archive/configs.ts), so a fresh machine starts from code + configuration + archive.
 * Everything else in DOJO_HOME is data or state that the archive or the sources rebuild.
 */
export const CONFIG_FILES = ['config.json', 'budgets.json'] as const;

/** One configuration file; {} when the install has none. A file that is not JSON throws rather than reading as empty. */
export function readConfig<T>(file: (typeof CONFIG_FILES)[number], home = dojoHome()): Partial<T> {
  const p = join(home, file);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Partial<T>) : {};
}

/** Per-install settings: DOJO_S3_BUCKET (cloud) or DOJO_HOME/config.json. */
export function userConfig(home = dojoHome()): UserConfig {
  const { DOJO_S3_BUCKET: bucket, AWS_REGION: region, DOJO_S3_PREFIX: prefix } = process.env;
  if (bucket) return { s3: { bucket, region, prefix } };
  return readConfig<UserConfig>('config.json', home);
}
