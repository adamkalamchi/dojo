// Synthetic provider stores. No real data ever appears in tests.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Offsite } from '../src/archive/offsite.ts';

process.env.DOJO_URL ??= 'https://dojo.example.com'; // tests never reach a real server

export const CLAUDE_SESSION = '11111111-1111-4111-8111-111111111111';
export const CODEX_SESSION = '22222222-2222-4222-8222-222222222222';
export const CURSOR_COMPOSER = '33333333-3333-4333-8333-333333333333';

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export const claudeLine = (type: 'user' | 'assistant', text: string, ts: string, uuid: string) =>
  JSON.stringify({
    type,
    sessionId: CLAUDE_SESSION,
    uuid,
    timestamp: ts,
    cwd: '/work/demo',
    message: {
      role: type,
      model: type === 'assistant' ? 'claude-test' : undefined,
      content: type === 'user' ? text : [{ type: 'text', text }],
    },
  }) + '\n';

// Every temp dir a test makes is removed when its process exits: test runs leave nothing behind.
const dirs: string[] = [];
process.on('exit', () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** The only way tests make a temp dir. */
export function tempDir(prefix = 'dojo-test-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** A fake home with Claude Code, Codex and Cursor stores holding a few known facts. */
export function makeHome() {
  const home = tempDir();
  const claudeFile = join(home, '.claude', 'projects', '-work-demo', `${CLAUDE_SESSION}.jsonl`);
  write(
    claudeFile,
    claudeLine('user', 'Remember that the falcon launch code is amber-seven.', '2026-01-02T10:00:00Z', 'u1') +
      claudeLine('assistant', 'Noted: falcon launch code amber-seven.', '2026-01-02T10:00:05Z', 'a1') +
      JSON.stringify({ type: 'ai-title', sessionId: CLAUDE_SESSION, title: 'Falcon launch planning' }) +
      '\n',
  );
  write(
    join(home, '.claude', 'history.jsonl'),
    JSON.stringify({
      display: 'what is the falcon launch code',
      timestamp: 1767348000000,
      project: '/work/demo',
      sessionId: CLAUDE_SESSION,
    }) + '\n',
  );
  const codexFile = join(
    home,
    '.codex',
    'sessions',
    '2026',
    '01',
    '03',
    `rollout-2026-01-03T09-00-00-${CODEX_SESSION}.jsonl`,
  );
  write(
    codexFile,
    [
      { timestamp: '2026-01-03T09:00:00Z', type: 'session_meta', payload: { id: CODEX_SESSION, cwd: '/work/demo' } },
      { timestamp: '2026-01-03T09:00:01Z', type: 'turn_context', payload: { model: 'gpt-test' } },
      {
        timestamp: '2026-01-03T09:00:02Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'The heron budget is forty thousand.' }],
        },
      },
      {
        timestamp: '2026-01-03T09:00:03Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Heron budget recorded at forty thousand.' }],
        },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  const cursorDb = join(home, 'cursor', 'state.vscdb');
  mkdirSync(dirname(cursorDb), { recursive: true });
  const db = new DatabaseSync(cursorDb);
  db.exec(
    'create table cursorDiskKV (key text unique on conflict replace, value blob); create table ItemTable (key text unique on conflict replace, value blob)',
  );
  const put = db.prepare('insert into cursorDiskKV values (?, ?)');
  put.run(
    `composerData:${CURSOR_COMPOSER}`,
    JSON.stringify({ composerId: CURSOR_COMPOSER, name: 'Osprey rollout', createdAt: 1767520800000 }),
  );
  put.run(
    `bubbleId:${CURSOR_COMPOSER}:b1`,
    JSON.stringify({ type: 1, text: 'Osprey ships on the ninth of March.', createdAt: '2026-01-04T10:00:00Z' }),
  );
  put.run(
    `bubbleId:${CURSOR_COMPOSER}:b2`,
    JSON.stringify({ type: 2, text: 'Confirmed, osprey ships March ninth.', createdAt: '2026-01-04T10:00:09Z' }),
  );
  put.run('agentKv:blob:abc', new Uint8Array([0, 159, 146, 150]));
  db.close();
  const roots = {
    claude: join(home, '.claude'),
    codex: join(home, '.codex'),
    cursorDbs: [cursorDb],
    cursorProjects: join(home, '.cursor', 'projects'),
    claudeApp: join(home, 'claude-app'),
    grok: join(home, '.grok'),
  };
  return {
    home,
    roots,
    claudeFile,
    codexFile,
    cursorDb,
    archive: join(home, 'dojo', 'archive'),
    pg: join(home, 'dojo', 'pg'),
  };
}

export const append = appendFileSync;

/** In-memory stand-in for the S3 archive, with the same no-overwrite rule. */
export function memoryOffsite() {
  const objects = new Map<string, string>();
  const bodies = new Map<string, Buffer>();
  const o: Offsite = {
    async put(key, body, sha) {
      if (objects.has(key)) return 'exists';
      objects.set(key, sha);
      bodies.set(key, body);
      return 'created';
    },
    async checksum(key) {
      return objects.get(key) ?? null;
    },
    async list(prefix) {
      return [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
    async download(key, dest) {
      writeFileSync(dest, bodies.get(key)!);
    },
  };
  return { o, objects };
}

let contactN = 0;
/** A contact card (the people pass needs contacts to learn base rates). */
export const contactCard = (name: string, emails: string[], phones: string[] = []) => ({
  source: 'contact-cards',
  kind: 'line',
  key: `cards.jsonl:${++contactN}`,
  body: JSON.stringify({ id: `c${contactN}`, name, emails, phones }),
});

/** 150 unrelated contacts, so the scorer learns realistic base rates. */
export function contactFillers() {
  const F = [
    'ana',
    'ben',
    'cleo',
    'dara',
    'eli',
    'fay',
    'gus',
    'hana',
    'ivo',
    'jun',
    'kemi',
    'luca',
    'maya',
    'nils',
    'odin',
  ];
  const L = ['abbot', 'brandt', 'castro', 'dunn', 'ekwueme', 'frost', 'grieg', 'holm', 'ito', 'jensen'];
  return Array.from({ length: 150 }, (_, i) =>
    contactCard(
      `${F[i % 15]} ${L[(i * 7) % 10]}${i}`,
      [`${F[i % 15]}${i}@example.net`],
      [`+120155502${String(i).padStart(2, '0')}`],
    ),
  );
}
