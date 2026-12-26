// The owner's voice, as memories the hooks send: a short profile with every session, and the
// drafting guides (voice, drift checks, one structure, one destination format) only when a prompt
// asks for a draft. Owner data: imported from a private folder into the archive, corrected in any session (save_guide), never in the repo.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { owner, toServer } from '../config.ts';
import type { Sql } from '../index/db.ts';
import type { DojoEvent } from '../index/types.ts';
import { uncited } from '../memory/cite.ts';

/** Where a guide lives: `profile`, `voice`, `check`, `structure/memo` → memory subject `style:…`. */
export const subjectOf = (name: string) => `style:${name}`;

/** Guides the engine compiles from use (kind id) over the owner's hand-written seed. */
const COMPILED: Record<string, string> = { profile: 'me#profile', voice: 'me#voice', 'agent-speech': 'me#speech' };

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

/** The guides a session can correct: how the owner writes, what to check for, one per kind of text and destination.
 * Never the profile or speech rules, which ride every session: those are written from their preferences (the
 * `statements` view gives each one to me#profile and me#speech, with a seed or without), so add_preference sets them. */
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

/** "draft" alone, or a writing verb aimed at something sendable. "write a test" is not a draft. */
const DRAFT = /\b(re)?draft\b/i;
const VERB = /\b(write|rewrite|compose|polish|edit|reply|respond|word)\b/i;
/** Notifications and agent hand-backs the harness sends as prompts are never the owner asking for a draft. */
export const MACHINE = /^\s*<|<task-notification>|SYSTEM NOTIFICATION|<agent-message|\[Subagent hand-back\]/;
const CODE = /\b(commit|error|log|test|code|function|parser|script|regex|schema|api)\b/i;
const SENDABLE =
  /\b(e-?mail|text|message|note|letter|reply|response|post|memo|proposal|speech|essay|intro|follow-?up|thank(?:-you| you))\b/i;

/** A structure or format guide the owner keeps, and the phrases that call it: its own name and their `guide_words`. */
export type Guide = { name: string; words: string[] };

/** The owner's own structure and format guides, whatever they named them (`structure/<kind>`, `formatting/<where>`). */
export async function guideList(sql: Sql): Promise<Guide[]> {
  const extra = (owner().guide_words ?? {}) as Record<string, string[]>;
  const q =
    "select substr(subject, 7) as name from memories where subject ~ '^style:(structure|formatting)/' order by subject";
  return (await sql.query<{ name: string }>(q)).rows.map(({ name }) => ({
    name,
    words: [name.split('/')[1].replace(/-/g, ' '), ...(extra[name] ?? [])],
  }));
}

/** Words as a phrase match sees them: lowercase, punctuation as spaces, padded so a phrase matches whole words only. */
const words = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
/** The longest phrase of a guide's that the prompt says ("personal essay" over "essay"), or 0. */
const fit = (prompt: string, g: Guide) =>
  Math.max(0, ...g.words.filter((w) => words(prompt).includes(words(w))).map((w) => w.length));

/** The guides a prompt needs: none unless it asks for a draft; then its best kind and format, the general voice and the drift check (cut from the end when context is full, so the closest guide arrives whole). */
export function guidesFor(prompt: string, guides: Guide[]): string[] {
  if (MACHINE.test(prompt)) return [];
  const sendable = SENDABLE.test(prompt) || guides.some((g) => fit(prompt, g));
  if (!DRAFT.test(prompt) && !(VERB.test(prompt) && sendable && !CODE.test(prompt))) return [];
  const pick = (group: string) =>
    guides
      .filter((g) => g.name.startsWith(`${group}/`) && fit(prompt, g))
      .sort((a, b) => fit(prompt, b) - fit(prompt, a))[0]?.name;
  return [pick('structure'), pick('formatting'), 'voice', 'check'].filter((x): x is string => !!x);
}

/** A guide as the agent should read it: the compiled version once one exists, else the seed; citations dropped. */
export async function guide(sql: Sql, name: string): Promise<{ text: string; at: string | null; compiled: boolean }> {
  const r = (
    await sql.query<{ text: string; at: string }>(
      'select subject, text, at from memories where subject = any($1) order by (subject = $2) desc limit 1',
      [[COMPILED[name] ?? '', subjectOf(name)], COMPILED[name] ?? ''],
    )
  ).rows[0] as { subject?: string; text?: string; at?: string } | undefined;
  return { text: uncited(r?.text ?? ''), at: r?.at ?? null, compiled: !!r && r.subject === COMPILED[name] };
}

/** The drafting guides for this prompt, labeled, or '' when it is not a drafting request. */
export async function styleContext(sql: Sql, prompt: string): Promise<string> {
  const parts: string[] = [];
  for (const g of guidesFor(prompt, await guideList(sql))) {
    const t = (await guide(sql, g)).text;
    if (t) parts.push(`## Owner's ${g} guide\n${t}`);
  }
  return parts.length
    ? `This is a drafting request. Write the sendable text in the owner's own voice using these guides and check it against the drift list; your words around the draft stay in Miyagi's voice.\n\n${parts.join('\n\n')}`
    : '';
}

/** Spoken sessions add the agent's speech rules on top of the text profile. */
export async function modalityContext(sql: Sql, modality?: string): Promise<string> {
  return modality === 'speech' ? (await guide(sql, 'agent-speech')).text : '';
}

// Agents without dojo hooks (Codex, Cursor) read instruction files. The collector mirrors the same
// session-start context Claude Code gets (persona, compiled profile, who the owner is) into those
// files every hour, so there is one source and no hand-kept copy to drift.
const HOUR = 60 * 60 * 1000;
let last = 0;

// The server's text is data in another agent's instructions: it goes only between dojo's two markers (the rest of
// the file is the user's), as printable text with no markup, fences or markers of its own, at most 16 KB.
const OPEN = '<!-- dojo identity: written hourly from your profile; edits inside are overwritten -->';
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
