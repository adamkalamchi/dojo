// The thread parts of each hook: set or keep the goal, send the anchor and new cards.
import type { DojoEvent } from '../index/types.ts';
import { MACHINE, typed } from '../persona/style.ts';
import { applyEvents, type Ctx } from '../topics/apply.ts';
import { recordEventsSoon } from '../topics/events.ts';
import { anchor, cards, currentGoal, ownerGoal } from './thread.ts';

/** A refinement sharpens the current chapter; a new goal opens the next one. A provisional goal is always refined. */
export async function setGoal(
  c: Ctx,
  session: string,
  {
    goal,
    by,
    change = 'new',
    use,
  }: { goal: string; by: 'owner' | 'agent' | 'first'; change?: 'refine' | 'new'; use?: string },
) {
  const cur = await currentGoal(c.sql, session);
  const refines = !!cur && (change === 'refine' || cur.by === 'first');
  const e: DojoEvent = {
    type: 'thread.goal',
    session,
    goal: goal.trim().slice(0, 400),
    by,
    refines,
    use: use ?? (by === 'first' ? null : cur?.use_case) ?? null,
    at: new Date().toISOString(),
  };
  recordEventsSoon(c.home, c.archive, [e]);
  await applyEvents(c.sql, [e]);
}

/** Each owner message: "goal: …" sets the goal; the first real message seeds it; then the anchor and new cards. */
export async function threadPrompt(c: Ctx, session: string, prompt: string): Promise<string> {
  if (!session || MACHINE.test(prompt)) return '';
  const said = ownerGoal(prompt),
    first = typed(prompt);
  if (said) await setGoal(c, session, { goal: said, by: 'owner' });
  else if (first.length >= 12 && !(await currentGoal(c.sql, session)))
    await setGoal(c, session, { goal: first.split('\n')[0].slice(0, 200), by: 'first' });
  return [await anchor(c.sql, session), await cards(c.sql, session, prompt)].filter(Boolean).join('\n\n');
}

/** After a compaction the summary is lossy; the recorded goal is not. */
export async function threadStart(c: Ctx, session: string, source?: string): Promise<string> {
  const a = await anchor(c.sql, session);
  return a && source === 'compact'
    ? `This conversation was just compacted. Trust the goal below over the summary.\n${a}`
    : a;
}
