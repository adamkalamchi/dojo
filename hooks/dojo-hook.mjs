#!/usr/bin/env node
// Claude Code hook client for dojo. No dependencies, so it also runs in cloud (phone) sessions.
//   node dojo-hook.mjs session-start | prompt | stop
//   node dojo-hook.mjs install-cloud   (a cloud environment's setup script: memory for every session there, any repo)
//   git diff --cached | node dojo-hook.mjs review   (.githooks/pre-commit: the server reviews the staged change)
// Env: DOJO_URL (default: config.json url), DOJO_TOKEN (default DOJO_HOME/token).
// In a cloud session there is no token: the environment's network secret adds it on the way out.
// It never blocks the user, except the pre-commit review, which fails closed: any other failure exits 0 with no output.
// It is also the module every request from a Mac to its
// server goes through (send, below; src/config.ts), so the pin is checked in one place.
import { X509Certificate, createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import tls from 'node:tls';

const event = process.argv[2];
const HOME = process.env.DOJO_HOME ?? join(homedir(), '.dojo');
const local = (name, home = HOME) => { try { return JSON.parse(readFileSync(join(home, name), 'utf8')); } catch { return {}; } }; // none: nothing kept
/** The server: DOJO_URL (set in Claude settings by the install), else DOJO_HOME/config.json `url`; with neither, nothing to do. */
const BASE = process.env.DOJO_URL ?? local('config.json').url ?? '';
const real = (p) => { try { return realpathSync(p); } catch { return ''; } }; // not a file (node -e's arguments): not this script
const MAIN = !!process.argv[1] && real(process.argv[1]) === import.meta.filename; // run as a hook, not imported
if (MAIN && !BASE) process.exit(event === 'review' ? unreviewed('no dojo server here: DOJO_URL') : 0);
if (MAIN && event === 'install-cloud') { installCloud(); process.exit(0); }

/** Dojo's hooks in a Claude Code settings object, every other hook kept: the one copy, for a Mac's settings
 * (src/hooks/install.ts) and a cloud environment's. `command` runs the hook for an event. */
export function withHooks(s, url, command) {
  s.env = { ...s.env, DOJO_URL: url };
  s.permissions = { ...s.permissions, allow: [...new Set([...(s.permissions?.allow ?? []), 'mcp__dojo'])] }; // every dojo tool runs unasked
  s.hooks = { ...s.hooks };
  for (const [e, a] of [['SessionStart', 'session-start'], ['UserPromptSubmit', 'prompt'], ['Stop', 'stop'], ['SubagentStart', 'subagent-start']]) {
    const kept = (s.hooks[e] ?? []).map((g) => ({ ...g, hooks: g.hooks.filter((h) => !String(h.command).includes('dojo-hook.mjs')) })).filter((g) => g.hooks.length);
    s.hooks[e] = [...kept, { hooks: [{ type: 'command', command: command(a), timeout: 40 }] }];
  }
  return s;
}

/**
 * Add the dojo hooks to this machine's user settings, so every Claude Code session on it gets memory in any repo,
 * and shared repos carry nothing of the owner's. They run the copy the environment's setup script fetched and checked
 * against its hash (src/hosted/setup.ts), never a fresh download: the server's name is the operator's to point.
 */
function installCloud() {
  const path = join(homedir(), '.claude', 'settings.json');
  let s = {};
  try { s = JSON.parse(readFileSync(path, 'utf8')); } catch { /* none yet */ }
  const run = (a) => `NODE_USE_ENV_PROXY=1 node /tmp/dojo-hook.mjs ${a} || true`; // the proxy adds the environment's key
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(withHooks(s, BASE, run), null, 2) + '\n');
}
const tokenFile = join(HOME, 'token');
const TOKEN = process.env.DOJO_TOKEN ?? (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');
const CHUNK_BYTES = 4 * 1024 * 1024;

/** The TLS keys a hosted customer's Mac may talk to (src/hosted/pin.ts): the operator controls the server's name and
 * could get a certificate for it, so only a key their attested server reported will do. Null where nothing pins: the
 * owner's own install, and a cloud session, whose proxy adds the key on the way out and holds the connection. */
export function pinsOf(home = HOME) {
  return local('config.json', home).s3?.prefix ? (local('pins.json', home).known ?? []) : null;
}

/** A request to the dojo server. With pins, a server whose certificate key is not one is refused before anything is
 * sent (Node's fetch cannot check a key, so this is https.request), and a hosted Mac with no pin yet sends nothing. */
/** @param {string} url @param {{ method?: string, headers?: Record<string, string>, body?: string, ms?: number, pins?: string[] | null }} o */
export function send(url, { method = 'POST', headers = {}, body, ms = 30000, pins = pinsOf() }) {
  if (!pins) return fetch(url, { method, headers, body, signal: AbortSignal.timeout(ms) });
  if (!pins.length) return Promise.reject(new Error('not pinned yet: your server has not reported its TLS key to this Mac, so nothing is sent to it (it does once your Mac unlocks it)'));
  const keyOf = (raw) => createHash('sha256').update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const checkServerIdentity = (host, cert) =>
    tls.checkServerIdentity(host, cert) ?? (pins.includes(keyOf(cert.raw)) ? undefined : new Error(`${host} is not your dojo server: its key was never reported by it`));
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, checkServerIdentity, timeout: ms }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c)).on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
    });
    req.on('error', reject).on('timeout', () => req.destroy(new Error('timed out')));
    req.end(body);
  });
}

async function post(path, body, ms) {
  const headers = { ...(TOKEN && { authorization: `Bearer ${TOKEN}` }), 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(process.platform === 'darwin' && { 'x-dojo-zone': Intl.DateTimeFormat().resolvedOptions().timeZone }) }; // the owner's own Mac: a cloud session's clock is in no one's zone
  const r = await send(BASE + path, { headers, body: JSON.stringify(body), ms });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** What their Mac knows that their server cannot say, told at session start in dojo's words from the fields alone. */
function notices() {
  const alert = local('pins.json').alert;
  const billing = local('billing.json');
  const days = (since, n) => Math.max(0, Math.ceil(n - (Date.now() - Date.parse(since)) / 86400_000));
  return [
    alert && `Tell the user plainly, first: a certificate was issued for their dojo server's address with a key their server never reported, so someone may be impersonating it. Their Mac stopped unlocking the server and made a new dojo key: the Claude connector and any cloud environment need the new key. Once they know why (their own certificate), \`cd ~/.dojo && jq '.certs += .alert | del(.alert) | .strange = {}' pins.json > p && mv p pins.json\` lets their Mac unlock it again.`,
    billing.status === 'stopped' && `Tell the user once: their dojo server is stopped because its payment stopped. Their sealed data is kept ${days(billing.since, Number(billing.keep_days))} more days, then deleted; paying again (the billing portal) starts it.`,
  ].filter(Boolean).join('\n');
}

/** Same archive key the collector uses for this transcript, so captures dedupe. */
function keyFor(path) {
  const i = path.indexOf('/.claude/projects/');
  return 'projects/' + (i >= 0 ? path.slice(i + 18) : path.split('/').slice(-2).join('/'));
}

function statePath(transcript) {
  const dir = join(HOME, 'hook-state');
  mkdirSync(dir, { recursive: true });
  return join(dir, createHash('sha256').update(transcript).digest('hex').slice(0, 24) + '.json');
}

/** A fingerprint of the transcript's first 4 KB: a rewrite (not an append) changes it, so lines are resent from the start. */
function headOf(fd, size) {
  const b = Buffer.alloc(Math.min(4096, size));
  readSync(fd, b, 0, b.length, 0);
  return createHash('sha256').update(b).digest('hex').slice(0, 16);
}

function readState(sp) {
  try { return JSON.parse(readFileSync(sp, 'utf8')); } catch { return null; } // missing or torn: start over; the archive dedupes
}

/** Complete lines appended since the last successful send, in chunks of about CHUNK_BYTES; a longer line is sent whole. */
function* pending(transcript) {
  const sp = statePath(transcript);
  const size = statSync(transcript).size;
  const fd = openSync(transcript, 'r');
  try {
    const head = headOf(fd, size);
    let st = readState(sp) ?? { offset: 0, line: 0, head };
    if (size < st.offset || (st.head && st.head !== head && st.offset >= 4096)) st = { offset: 0, line: 0, head };
    while (st.offset < size) {
      let want = Math.min(CHUNK_BYTES, size - st.offset);
      let buf;
      let end;
      for (;;) { // grow until the chunk holds at least one complete line, or the file ends mid-line
        buf = Buffer.alloc(want);
        readSync(fd, buf, 0, want, st.offset);
        end = buf.lastIndexOf(10);
        if (end >= 0 || st.offset + want >= size) break;
        want = Math.min(want * 2, size - st.offset);
      }
      if (end < 0) return; // the last line is still being written
      const lines = buf.subarray(0, end).toString('utf8').split('\n');
      const next = { offset: st.offset + end + 1, line: st.line + lines.length, head };
      yield { start: st.line + 1, lines, commit: () => { writeFileSync(sp + '.tmp', JSON.stringify(next)); renameSync(sp + '.tmp', sp); } };
      st = next;
    }
  } finally {
    closeSync(fd);
  }
}

/** Send whatever the last Stop could not (an outage, a crashed hook) before the turn starts. Never blocks the turn for long. */
async function catchUp(input) {
  if (!input.transcript_path || !existsSync(input.transcript_path)) return;
  const key = keyFor(input.transcript_path);
  for (const c of pending(input.transcript_path)) {
    await post('/hook/stop', { key, start: c.start, lines: c.lines, session_id: input.session_id }, 8000);
    c.commit();
  }
}

async function stop(input) {
  const key = keyFor(input.transcript_path);
  for (const c of pending(input.transcript_path)) {
    await post('/hook/stop', { key, start: c.start, lines: c.lines, session_id: input.session_id }, 30000);
    c.commit();
  }
  return null; // never blocks: a block makes Claude Code print the whole reply a second time
}

/** Hook event → server path, the event name Claude Code expects back, and how long to wait. */
const ROUTES = {
  // Patient enough for a slow network (Claude's own hook limit is 40s); a fast one answers in well under a second.
  'session-start': ['/hook/session-start', 'SessionStart', 15000],
  prompt: ['/hook/prompt', 'UserPromptSubmit', 10000],
  'subagent-start': ['/hook/subagent-start', 'SubagentStart', 10000],
};

async function main() {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  if (event === 'stop') {
    const out = await stop(input);
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }
  if (!ROUTES[event]) return;
  if (event === 'prompt' || event === 'session-start') await catchUp(input).catch(() => {});
  const [path, hookEventName, ms] = ROUTES[event];
  const r = await post(path, input, ms);
  const context = [event === 'session-start' && notices(), r.context].filter(Boolean).join('\n');
  if (context) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: context } }));
}

/**
 * The pre-commit review: the staged diff (stdin) goes to the server's review_change tool, the check CI runs after a push
 * (ci/review.ts), plus the hashed private names only the server holds, so a personal line is stopped before it is
 * committed. It authenticates as every request here does: the dojo key in DOJO_HOME/token on a Mac, the environment's
 * network secret in a cloud session. 1 blocks the commit, and so does a review that could not run (no server, offline,
 * no budget left, a model down): the repo is public, so a push publishes the commit before CI's review reads it.
 */
async function review() {
  const diff = readFileSync(0, 'utf8');
  if (!diff.trim()) return 0;
  try {
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'review_change', arguments: { diff } } };
    const { result } = await post('/mcp', call, 300000);
    const out = result?.content?.[0]?.text ?? '';
    if (result?.isError || !/^review: /m.test(out)) throw new Error(out || 'no answer');
    console.error(out);
    return /^review: nothing personal$/m.test(out) ? 0 : 1;
  } catch (e) {
    return unreviewed(e?.message ?? e);
  }
}

/** A commit whose review did not run is blocked, unless DOJO_REVIEW_SKIP=1 lets it through unread, with a loud warning. */
function unreviewed(why) {
  if (process.env.DOJO_REVIEW_SKIP !== '1') {
    console.error(`dojo review did not run (${why}): commit blocked. DOJO_REVIEW_SKIP=1 commits it unreviewed.`);
    return 1;
  }
  console.error(`WARNING: dojo review did not run (${why}); DOJO_REVIEW_SKIP=1 commits it UNREVIEWED.`);
  console.error('WARNING: this repo is public: a push publishes the commit before CI reviews it. Run the review first.');
  return 0;
}

if (MAIN && event === 'review') review().then((code) => process.exit(code));
// Never block the user, but never fail silently: at session start, say memory is offline and why.
else if (MAIN) main().catch((e) => {
  if (event === 'session-start') {
    const additionalContext = `${notices()}\ndojo memory is unreachable (${e?.message ?? e}). Tell the user once, in one line, so they can fix it.`;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }));
  }
}).finally(() => process.exit(0));
