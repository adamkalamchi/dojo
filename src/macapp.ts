import { execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apps } from './apps.ts';
import type { paths as Paths } from './config.ts';
import { secret } from './secrets.ts';

export const APP = join(homedir(), 'Applications', 'Dojo.app');
export const APP_EXE = join(APP, 'Contents', 'MacOS', 'Dojo');
const LABEL = 'ai.dojo.serve';

const plist = (keys: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${keys}
</dict></plist>
`;

const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
/** The app's settings, and what it says when macOS asks the user on an app's behalf (`usage`). */
const info = () =>
  plist(`  <key>CFBundleExecutable</key><string>Dojo</string>
  <key>CFBundleIdentifier</key><string>ai.dojo.collector</string>
  <key>CFBundleName</key><string>Dojo</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${process.version.slice(1)}</string>
  <key>LSUIElement</key><true/>
  <key>NSAppSleepDisabled</key><true/>${apps
    .flatMap((a) => Object.entries(a.usage ?? {}))
    .map(([k, v]) => `\n  <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join('')}`);

function launchd(p: ReturnType<typeof Paths>, exe: string): string {
  const cli = resolve(dirname(fileURLToPath(import.meta.url)), 'cli.ts');
  return plist(`  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(exe)}</string><string>${xml(cli)}</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict><key>DOJO_HOME</key><string>${xml(p.home)}</string><key>DOJO_ROLE</key><string>collector</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(join(p.home, 'serve.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(p.home, 'serve.log'))}</string>`);
}

/** Run `dojo serve` at login as this Mac's collector: capture and push. Claude reaches the server through its connector. */
export async function install(p: ReturnType<typeof Paths>) {
  const path = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, launchd(p, ensureApp(p.home)));
  const domain = `gui/${process.getuid?.()}`;
  try {
    execFileSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' });
  } catch {
    /* not loaded */
  }
  for (let i = 0; ; i++) {
    // launchd needs a moment after bootout before it accepts the label again
    try {
      execFileSync('launchctl', ['bootstrap', domain, path], { stdio: 'ignore' });
      break;
    } catch (e) {
      if (i >= 5) throw e;
      execFileSync('sleep', ['1']);
    }
  }
  console.log(`launchd: ${LABEL} loaded`);
  const token = secret('DOJO_TOKEN', 'Dojo MCP token');
  if (!token) throw new Error('no cloud token: set DOJO_TOKEN or add "Dojo MCP token" to the vault');
  // The hook client reads DOJO_HOME/token; on a collector that is the cloud's token.
  writeFileSync(join(p.home, 'token'), token, { mode: 0o600 });
  // Claude reaches dojo through the account's one dojo connector, never a per-Mac entry; an older install's entry comes out.
  try {
    execFileSync('claude', ['mcp', 'remove', '--scope', 'user', 'dojo'], { stdio: 'ignore' });
  } catch {
    /* absent, or no CLI */
  }
  console.log(`For iMessage, Contacts, Notes and Calls (and what your apps read): grant Full Disk Access to ${APP}`);
}

/**
 * macOS grants Full Disk Access to an app, not a script. Dojo.app's executable IS the Node infra/mac/setup.sh installed
 * (the official binary at its pinned version, checksum-verified there, no Homebrew libraries), copied when it changed,
 * so the owner grants access once and it survives Homebrew upgrades.
 */
function ensureApp(home: string): string {
  const node = join(home, 'node', 'bin', 'node');
  const version = (exe: string) => execFileSync(exe, ['-v'], { encoding: 'utf8' }).trim();
  if (!existsSync(APP_EXE) || version(APP_EXE) !== version(node)) {
    mkdirSync(dirname(APP_EXE), { recursive: true });
    copyFileSync(node, APP_EXE);
  }
  writeFileSync(join(APP, 'Contents', 'Info.plist'), info()); // every run: keeps settings (e.g. no App Nap) current
  execFileSync('codesign', ['--force', '--sign', '-', '--identifier', 'ai.dojo.collector', APP]);
  return APP_EXE;
}

/**
 * True when Full Disk Access is granted. Probes chat.db, which fails fast without access;
 * Photos would instead raise a blocking consent prompt, so it is never the probe.
 */
export function hasFullDiskAccess(): boolean {
  try {
    closeSync(openSync(join(homedir(), 'Library', 'Messages', 'chat.db'), 'r'));
    return true;
  } catch {
    return false;
  }
}
