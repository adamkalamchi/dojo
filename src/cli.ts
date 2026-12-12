#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { parseArgs } from 'node:util';
import { draftEmail } from './act/gmail.ts';
import { archiveCommands, offsite } from './commands/archive.ts';
import { connectHere } from './connect/google.ts';
import { derivedCommands } from './commands/derived.ts';
import { paths, serverUrl, toServer, userConfig } from './config.ts';
import { installHooks } from './hooks/install.ts';
import { install } from './macapp.ts';
import { sendKey } from './hosted/keys.ts';
import { rotateToken } from './hosted/pin.ts';
import { loadSsmSecrets } from './secrets.ts';
import { loadApps } from './apps.ts';

const HELP = `dojo <command>
  collect                    capture all live chat stores into the archive
  collect --text <dir> --source <name>    import every text file in a tree (old notes, people pages)
  collect --import <export> | <file.txt> --source chatgpt|claude|gemini|grok   a ChatGPT, Claude or Grok data export (zip or folder), or what that assistant knows about you
  topics --import <file>     define topics from a JSON list (slug, name, parent, aliases, paths)
  key "<title>" < value      a hosted customer's Mac: give your server a secret (model key), sealed so only it reads it
  telemetry                  a hosted customer's Mac: every content-free event sent to the operator
  rotate-token               a hosted customer's Mac: a new dojo key for its hooks and server (connectors sign in again)
  connect --google <email>   connect or reconnect a Google account (opens Google's sign-in in the browser)
  style --import <dir>       the owner's profile and drafting guides (profile, voice, check, structure/, formatting/)
  draft --file <payload.json>  Gmail drafts, attachments read from this machine ({account, drafts: [{to, cc, subject, body, attachments: [path]}]}); never sends
  status                     record counts by source
  push                       upload sealed segments to the S3 archive (never overwrites)
  hooks --install <settings.json>   add the dojo hooks
  export <folder>            everything in the S3 archive, readable, as a dojo home (theirs to keep or to move)
  restore                    a fresh machine takes this install's configuration back from the S3 archive
  verify                     every indexed record reads back from the archive
  reindex                    rebuild the archive index from segments
  prune --source <s> --file <keys>  take those records, and what was read from them, out of the archive and index for good (old objects offsite are removed separately)
  derive [--full]            update (or rebuild) the search index from the archive
  search-check --cases <file> run fixed questions through message search: rank of the right record, time
  quote                      price each paid pass from the real data (spends nothing)
  memories [--subject <id>]  bring every summary (or one, e.g. topic:falcon) with something new up to date now (budgeted)
  rewrite [--after <iso>]    write every summary again from scratch from its threads (budgeted; dojo quote prices it); --after resumes a stopped run
  infer-topics               file unfiled conversations with Haiku (needs an approved budget)
  filing-eval                how often the model's topic for a new thread matches the owner's own filings (budget 'topics')
  embed                      embed every distinct turn (OpenAI small, 512 dims; needs an approved budget)
  eval --cases <file>        test memories against known truths (budget 'eval')
  dream [--step <name>]      run the nightly pass now (embed, file, link, summarize; budgeted), or one step of it (linked)
  people                     rebuild people from contacts and identifiers
  private-names              publish the hashed private-name list CI checks the repo against (server)
  serve                      serve MCP on 127.0.0.1:4370, every job in a work process beside it
  work                       own the index: capture every 5 min, index, and the server's jobs
  install
                             run at login (launchd); register the MCP endpoint with Claude Code`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    google: { type: 'string' },
    cases: { type: 'string' },
    install: { type: 'string' },
    text: { type: 'string' },
    url: { type: 'string' },
    import: { type: 'string' },
    retire: { type: 'string' },
    into: { type: 'string' },
    source: { type: 'string' },
    full: { type: 'boolean' },
    after: { type: 'string' },
    subject: { type: 'string' },
    step: { type: 'string' },
    file: { type: 'string' },
  },
});

const server = () => import('./serve.ts'); // lazy: the whole server (MCP, index, every job, model SDKs)

const commands: Record<string, (v: typeof values) => Promise<void>> = {
  ...archiveCommands,
  ...derivedCommands,
  async draft(v) {
    if (!v.file) throw new Error('usage: dojo draft --file <payload.json>');
    const TYPES: Record<string, string> = {
      '.pdf': 'application/pdf',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.txt': 'text/plain',
    };
    const p = JSON.parse(readFileSync(v.file, 'utf8')) as {
      account: string;
      drafts: { to: string; cc?: string; subject: string; body: string; attachments?: string[] }[];
    };
    for (const d of p.drafts) {
      const attachments = (d.attachments ?? []).map((f) => ({
        name: basename(f),
        type: TYPES[extname(f).toLowerCase()],
        data: readFileSync(f).toString('base64'),
      }));
      console.log(`draft ${await draftEmail(p.account, { ...d, attachments })} to ${d.to}: ${d.subject}`);
    }
    console.log('nothing was sent');
  },
  async connect(v) {
    if (!v.google) throw new Error('usage: dojo connect --google <email>');
    if (userConfig().s3?.prefix) return connectFromMac(v.google);
    const r = await toServer('/auth/google/link', { account: v.google });
    const { url } = (await r.json()) as { url?: string };
    if (!url) throw new Error(`connect failed (${r.status})`);
    execFileSync('open', [url]);
    console.log(
      `Opened Google consent for ${v.google} in your browser. Sign in as that account; the link works once, for 15 minutes.`,
    );
  },
  async hooks(v) {
    if (!v.install) throw new Error('usage: dojo hooks --install <settings.json> [--url https://host]');
    installHooks(v.install, v.url ?? serverUrl());
    console.log(`hooks installed in ${v.install}`);
  },
  async serve() {
    await (await server()).serve(paths());
  },
  async work() {
    await (await server()).work(paths());
  },
  async install() {
    await install(paths());
  },
  async 'rotate-token'() {
    await rotateToken(paths().home, await offsite());
    console.log('new dojo key made and sealed for your server; connectors sign in again with it');
  },
};

/** A hosted customer's Mac: Google's sign-in comes back to this Mac, and the token goes to their server sealed. */
async function connectFromMac(account: string) {
  const token = await connectHere(account, (url) => execFileSync('open', [url]));
  await sendKey(await offsite(), `Google OAuth refresh token (${account.toLowerCase()})`, token);
  console.log(`Connected ${account}; your server starts reading it within a minute.`);
}

const cmd = commands[positionals[0] ?? ''];
if (!cmd) {
  console.log(HELP);
  process.exit(positionals[0] ? 1 : 0);
}
// on the server, secrets come from SSM, as in `serve`
if (process.env.DOJO_SSM_SECRETS === '1') await loadSsmSecrets();
await loadApps();
await cmd(values);
