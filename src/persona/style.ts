// The owner's voice: the drafting guides (voice, drift checks, structures, destination formats) an agent reads when
// they ask for a draft (about "voice"). Whether they asked is the agent's to judge, from the whole conversation.
// Owner data: imported from a private folder into the archive, corrected in any session (save_guide), never in the repo.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { toServer } from '../config.ts';
import type { Sql } from '../index/db.ts';
import type { DojoEvent } from '../index/types.ts';
import { uncited } from '../memory/cite.ts';
import { listRules } from './rules.ts';

/** Where a guide lives: `profile`, `voice`, `check`, `structure/memo` → memory subject `style:…`. */
export const subjectOf = (name: string) => `style:${name}`;

/** Read profile.md, voice.md, check.md, structure/*.md and formatting/*.md into memory writes. */
export function readStyleDir(
  dir: string,
  at = new Date().toISOString(),
): Extract<DojoEvent, { type: 'memory.write' }>[] {
  const files: [string, string][] = [];
  for (const f of ['profile', 'agent-speech', 'voice', 'check'])
    if (existsSync(join(dir, `${f}.md`))) files.push([f, join(dir, `${f}.md`)]);
  for (const sub of ['structure', 'formatting']) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)
      .filter((x) => x.endsWith('.md'))
      .sort())
      files.push([`${sub}/${basename(f, '.md')}`, join(d, f)]);
  }
  return files.map(([name, path]) => ({
    type: 'memory.write',
    subject: subjectOf(name),
    at,
    sources: [`style:${name}`],
    text: readFileSync(path, 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  }));
}

/** Notifications, hand-backs and compaction summaries the harness sends as prompts are never the owner's own words. */
export const MACHINE =
  /^\s*<(wake|event|command-|local-command|bash-|system-reminder|task-|agent-|teammate-|webhook-|child-session|user-prompt)|^This session is being continued from a previous|<task-notification>|SYSTEM NOTIFICATION|<agent-message|\[Subagent hand-back\]/;
const PASTE = /<(pasted_content|system-reminder|ide_\w+)( id="[^"]*")?[^>]*>[^]*?(<\/\1\2>|$)/g;
/** What the user typed or spoke in a message: no paste, editor selection or harness note in it. */
export const typed = (text: string) => text.replace(PASTE, ' ').trim();

/** The guides a session can correct: how the owner writes, what to check for, one per kind of text and destination.
 * Never the profile or speech rules, which hold for every reply: those are the user's rules (rules.ts, add_preference). */
export const GUIDE_NAME = /^(voice|check|(structure|formatting)\/[a-z0-9-]+)$/;

/** A guide as corrected in any session. Its samples lead it: a summary of someone's writing drifts from it, so the agent reads the writing
 * itself, and that wins over the rules. */
export const guideWrite = (name: string, text: string, samples: string[], at: string) => ({
  type: 'memory.write' as const,
  subject: subjectOf(name),
  at,
  sources: [subjectOf(name)],
  text: `Written from: ${samples.join(', ')}. Read these in full before drafting; where they differ from a rule below, they win.\n\n${text.trim()}`,
});

/** A guide as the agent should read it, without citations. For the voice, one they corrected (guideWrite) holds for good;
 * else the one compiled from use, over the import it started from. Exported, in the shape it has
 * always had, as part of what apps load from core (docs/apps.md): one missing name there and the server does not start. */
export async function guide(sql: Sql, name: string): Promise<{ text: string }> {
  const q =
    "select text from memories where subject = $1 or ($1 = 'style:voice' and subject = 'me#voice') order by text like 'Written from: %' desc, subject";
  return { text: uncited((await sql.query<{ text: string }>(q, [subjectOf(name)])).rows[0]?.text ?? '') };
}

/** What an agent reads before drafting: how the user writes, their rules for drafts, what to check for and the names of
 * their structure and format guides; `which`: one of those in full. */
export async function draftingGuide(sql: Sql, which: string): Promise<string> {
  if (which) return (await guide(sql, which)).text || `No guide "${which}".`;
  const q =
    "select 'about(\"voice:' || substr(subject, 7) || '\")' call from memories where subject ~ '^style:(structure|formatting)/' order by 1";
  const kinds = (await sql.query<{ call: string }>(q)).rows.map((r) => r.call).join(', ');
  const parts = [
    ['How they write', (await guide(sql, 'voice')).text],
    ['Their rules for drafts', (await listRules(sql, 'work:draft')).map((r) => `- ${r.text}`).join('\n')],
    ['Check the draft against', (await guide(sql, 'check')).text],
    ['Guides for one kind of text: read the one that fits', kinds],
  ].filter(([, t]) => t);
  return parts.map(([title, t]) => `## ${title}\n${t}`).join('\n\n') || 'No voice guide yet: write plainly.';
}

// Agents without dojo hooks (Codex, Cursor) read instruction files. The collector mirrors the same
// session-start context Claude Code gets (persona, the user's rules, who the owner is) into those
// files every hour, so there is one source and no hand-kept copy to drift.
const HOUR = 60 * 60 * 1000;
let last = 0;

// The server's text is data in another agent's instructions: it goes only between dojo's two markers (the rest of
// the file is the user's), as printable text with no markup, fences or markers of its own, at most 16 KB.
const OPEN = '<!-- dojo identity: written hourly from your rules; edits inside are overwritten -->';
const CLOSE = '<!-- /dojo identity -->';
const plain = (s: string) => s.replace(/\n*session_id=\S*\s*$|[^\P{C}\n]|[<>]|^(```|---).*$/gmu, '').slice(0, 16_384);
type Wrap = (block: string, was: string) => string;
const splice: Wrap = (b, was) => {
  const [i, j] = [was.indexOf(OPEN), was.indexOf(CLOSE)];
  if (i >= 0 && j > i) return was.slice(0, i) + b + was.slice(j + CLOSE.length);
  const own = was.replace(/^<!-- Generated hourly by dojo[^]*/, '').trimEnd(); // the old mirror wrote it whole
  return `${own}${own && '\n\n'}${b}\n`;
};

/** Where each agent looks, and how dojo's block goes in: beside the user's own text, or as a rule file of its own. */
export const TARGETS = (home = homedir()): [string, Wrap][] => [
  [join(home, 'AGENTS.md'), splice],
  [join(home, '.codex', 'AGENTS.md'), splice],
  [
    join(home, '.cursor', 'rules', 'identity.mdc'),
    (b) => `---\ndescription: Owner identity from dojo\nglobs: "**/*"\nalwaysApply: true\n---\n${b}\n`,
  ],
];

/** Write the context to every target whose content changed. Returns how many files changed. */
export function writeMirrors(context: string, targets = TARGETS()): number {
  let n = 0;
  for (const [path, wrap] of targets) {
    if (!existsSync(join(path, '..'))) continue;
    const was = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const body = wrap(`${OPEN}\n${plain(context)}\n${CLOSE}`, was);
    if (was === body) continue;
    writeFileSync(path, body, { mode: 0o600 });
    n++;
  }
  return n;
}

/** Collector: at most hourly, fetch the session-start context from the server and mirror it. */
export async function mirrorIdentity(dojoHome: string): Promise<string> {
  if (Date.now() - last < HOUR) return 'mirror not due';
  last = Date.now();
  const r = await toServer('/hook/session-start', {}, dojoHome);
  const { context } = (await r.json()) as { context?: string };
  return context ? `mirrored to ${writeMirrors(context)} files` : `mirror failed (${r.status})`;
}
