import { readFileSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Ctx } from '../hooks/handlers.ts';
import type { Sql } from '../index/db.ts';
import { costUsd, requireBudget, recordCall } from '../llm/budget.ts';
import { costReport } from '../llm/costs.ts';
import { checkKeys } from '../llm/keys.ts';
import { readChange } from '../../ci/review.ts';
import { asOf, getMemory, writeMemory } from '../memory/engine.ts';
import { cite } from '../memory/cite.ts';
import { evidence } from '../memory/evidence.ts';
import { anthropicMemoryModel, type MemoryModel } from '../memory/model.ts';
import { askWhich, resolveSubject } from '../memory/resolve.ts';
import type { Subject } from '../memory/facets.ts';
import { draftingGuide } from '../persona/style.ts';
import { EVIDENCE } from '../graph/vocab.ts';
import { day, text, tools } from './format.ts';

/** "Tell me about X" and "what did I think about X then": memory plus timeline, recall rebuilt from evidence. */
export function registerMemoryTools(s: McpServer, c: Ctx, model: () => MemoryModel = anthropicMemoryModel) {
  const tool = tools(s);
  registerCostTools(s, c.home);
  tool(
    'about',
    'Anything in the owner\'s graph (a person, company, place, topic, a node of a type they defined, or "me"): its summary (cited), what they said about it, the latest timeline and its links. Start here for any "who/what is X" or "where are we on X". In the Claude app (chat or voice), call turn first instead: it returns this and more, and saves the chat. "dojo:" explains how dojo itself works, and "dojo:<part>" one part in full. "voice" is how the user writes, read before drafting or revising anything of theirs, with the guide it names for that kind of piece.',
    {
      subject: z.string().min(1).describe('a name, id (person:..., topic:...), email or domain'),
    },
    async (a) => text(await aboutOf(c, model, a.subject)),
  );
  tool(
    'recall_as_of',
    'What the user thought or knew about a subject on a past date: rebuilt from the evidence up to that date (a fresh model call, a few cents).',
    { subject: z.string().min(1), date: z.string().describe('YYYY-MM-DD') },
    async (a) => text(await recallAsOf(c, model, a.subject, a.date)),
  );
}

/** The subject's memory as it stands, with what they said, its timeline and links. A look-up counts as use, so the
 * background keeps it current for 30 days; the rewrite (minutes for a busy node) runs after the answer, and is waited
 * for only when nothing is written yet (the long tail is written on demand, within the budget). */
async function aboutOf({ sql, archive, home }: Ctx, model: () => MemoryModel, subject: string) {
  if (subject.startsWith('dojo:')) return guide(subject.slice(5).trim().toLowerCase());
  if (/^voice(:|$)/i.test(subject.trim())) return draftingGuide(sql, subject.trim().slice(6));
  const subj = await resolveSubject(sql, subject);
  if (!subj) return askWhich(sql, subject, `Nothing found for "${subject}". Try search.`);
  await sql.query(SEEN, [subj.key]);
  const mem = await getMemory(sql, subj.id);
  const done = () => rewriting.delete(subj.id);
  const rewrite = rewriting.get(subj.id) ?? writeMemory({ sql, archive, home }, model(), subj).catch(done); // no budget or key: the memory as it stands
  rewriting.set(subj.id, rewrite.finally(done));
  return aboutText(sql, subj, mem ?? (await rewrite.then(() => getMemory(sql, subj.id))));
}

const SEEN = `insert into thread_seen values ('about', $1, now()) on conflict (session_id, node) do update set at = now()`;
const rewriting = new Map<string, Promise<unknown>>(); // one rewrite per subject at a time: repeated look-ups never pay twice

/** How dojo works, for the user, from its one source (docs/dojo.md): the overview and its parts, or one part. */
function guide(part: string): string {
  const [intro, ...parts] = readFileSync(new URL('../../docs/dojo.md', import.meta.url), 'utf8').split(/^## /m);
  const hit = part && parts.find((p) => p.startsWith(part));
  return hit || `${intro}Parts (about "dojo:<part>"): ${parts.map((p) => p.split('\n')[0]).join(', ')}.`;
}

/** The subject's memory as it would have been written on that date, from the evidence up to it. */
async function recallAsOf(
  { sql, home }: Ctx,
  model: () => MemoryModel,
  subject: string,
  date: string,
): Promise<string> {
  const subj = await resolveSubject(sql, subject);
  if (!subj) return `Nothing found for "${subject}".`;
  const { items, facet, input } = await asOf(sql, subj, date);
  if (!items.length) return `No evidence about ${subj.name} before ${date}.`;
  requireBudget(home, 'recall', costUsd(facet.model, 9000, 900));
  const out = await model().write(input);
  if (!out) return 'The model declined; try search with a date range.';
  recordCall(home, 'recall', out, { subject: subj.id, date });
  return `# ${subj.name} as of ${date}\n${out.memory}\n\n## Evidence\n${items.map((i) => `[${i.n}] ${day(i.at)} ${i.title ?? ''} id=${i.session}`).join('\n')}`;
}

/** A node read in full: its summary with citations, what the owner said, the latest timeline, its links. */
async function aboutText(sql: Sql, subj: Subject, mem: Awaited<ReturnType<typeof getMemory>>): Promise<string> {
  const [items, said, links] = await Promise.all([
    evidence(sql, subj),
    sql.query<{ text: string }>(
      "select text from statements where node = $1 and facet = 'about' order by at desc limit 20",
      [subj.key],
    ),
    sql.query<{ rel: string; other: string; name: string | null; out: boolean }>(
      `select e.rel, case when e.src = $1 then e.dst else e.src end other, n.name, e.src = $1 out from edges e
       join nodes n on n.id = case when e.src = $1 then e.dst else e.src end where (e.src = $1 or e.dst = $1) and e.rel not in (${EVIDENCE.map((r) => `'${r}'`)}) limit 40`,
      [subj.key],
    ),
  ]);
  const cited = (mem?.sources ?? []).filter((x) => !/^(standing|upto|base):/.test(x));
  return [
    `# ${subj.name} (${subj.kind}) id=${subj.key}`,
    mem ? `\n## Memory (${day(mem.at)})\n${mem.text}` : '\n## Memory\n(not written yet)',
    cited.length
      ? `\n## Cited (label → id; get_session reads it)\n${cited.map((id) => `[${cite(id)}] id=${id}`).join('\n')}`
      : '',
    said.rows.length ? `\n## What you said\n${said.rows.map((r) => `- ${r.text}`).join('\n')}` : '',
    '\n## Latest timeline (newest first)',
    ...items
      .slice(0, 12)
      .map((i) => `[${cite(i.session)}] ${day(i.at)} ${i.provider} — ${i.title ?? '(untitled)'} id=${i.session}`),
    links.rows.length
      ? `\n## Links\n${links.rows.map((r) => `- ${r.out ? '' : '← '}${r.rel} ${r.name ?? r.other} (${r.other})`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** What dojo costs: the daily cost report by layer, key checks, and the paid review of a change. */
function registerCostTools(s: McpServer, home: string) {
  const tool = tools(s);
  tool(
    'costs',
    "What the setup cost by day, in three layers: fixed (AWS), intelligence (dojo's recurring model work: summaries, filing, embeddings) and variable (one-off work: tests in dojo, and Anthropic use outside dojo). Today first; AWS and Anthropic report a day hours late.",
    { days: z.number().int().min(1).max(31).optional() },
    async (a) => text(await costReport(home, a.days ?? 2)),
  );
  tool(
    'check_keys',
    "Prove every API key the server holds works right now: one tiny real request per key (a fraction of a cent), answering ok or the provider's refusal. Run it after any key change instead of waiting for a scheduled job.",
    {},
    async () => text(await checkKeys()),
  );
  tool(
    'review_change',
    "Before a commit to dojo's core: a model reads a diff's added lines for anything personal (SPEC.md, Layers) and a second reads it for bugs, the check CI runs after a push (ci/review.ts), within the review budget. The pre-commit hook calls it with the staged diff.",
    { diff: z.string().max(2_000_000) },
    async (a) => text((await readChange(a.diff)).text),
  );
}
