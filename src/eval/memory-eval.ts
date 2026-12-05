import { z } from 'zod';
import type { Sql } from '../index/db.ts';
import { costUsd, recordSpend, requireBudget } from '../llm/budget.ts';
import { ask } from '../llm/models.ts';
import { standing } from '../memory/engine.ts';
import { evidence, fmtEvidence } from '../memory/evidence.ts';
import { anthropicMemoryModel, type MemoryModel } from '../memory/model.ts';
import { resolveSubject } from '../memory/resolve.ts';
import { facetOf } from '../memory/facets.ts';

/** One known truth: on `date`, the memory of `subject` should reflect `expect`. */
export type Case = { subject: string; date: string; expect: string };
export type Verdict = { reflected: boolean; why: string };
export type Judge = (expect: string, memory: string) => Promise<Verdict & { usage: number }>;

const JudgeOut = z.object({ reflected: z.boolean(), why: z.string() });

export function haikuJudge(): Judge {
  return async (expect, memory) => {
    const a = await ask('small', JudgeOut, {
      job: 'eval',
      maxTokens: 300,
      prompt: `Does this memory reflect the following point, in substance (wording may differ)?\nPoint: ${expect}\n\nMemory:\n${memory}`,
    });
    return { ...(a?.object ?? { reflected: false, why: 'unparsable' }), usage: a ? a.usage.input + a.usage.output : 0 };
  };
}

type Result = Case & Verdict & { evidence: number };
/** The model that rewrites a memory and the one that judges it: real ones, or a test's stand-ins. */
type Models = { memory: MemoryModel; judge: Judge };

/** One case: the subject's memory rebuilt as of its date from evidence only, then judged. */
async function evalCase(sql: Sql, home: string, c: Case, { memory, judge }: Models): Promise<Result> {
  const subj = await resolveSubject(sql, c.subject);
  if (!subj) return { ...c, reflected: false, why: 'subject not found', evidence: 0 };
  const until = `${c.date}T23:59:59Z`;
  const items = await evidence(sql, subj, until);
  if (!items.length) return { ...c, reflected: false, why: 'no evidence before date', evidence: 0 };
  const facet = await facetOf(sql, subj);
  requireBudget(home, 'eval', costUsd(facet.model, 9000, 900) + costUsd('claude-haiku-5-5', 2000, 100));
  const out = await memory.write({
    kind: subj.kind,
    facet,
    name: subj.name,
    evidence: fmtEvidence(items),
    previous: null,
    asOf: c.date,
    extra: await standing(sql, subj, until),
  });
  if (!out) return { ...c, reflected: false, why: 'model declined', evidence: items.length };
  const v = await judge(c.expect, out.memory);
  recordSpend(
    home,
    'eval',
    costUsd(out.model as never, out.usage.input, out.usage.output) + costUsd('claude-haiku-5-5', v.usage, 0),
  );
  return { ...c, reflected: v.reflected, why: v.why, evidence: items.length };
}

/** Rebuild each subject's memory as of the case date, from evidence only, and judge it. Budget: 'eval'. */
export async function runEval(
  sql: Sql,
  home: string,
  cases: Case[],
  models: Models = { memory: anthropicMemoryModel(), judge: haikuJudge() },
) {
  const results: Result[] = [];
  for (const c of cases) results.push(await evalCase(sql, home, c, models));
  const scored = results.filter((r) => r.evidence > 0);
  return {
    cases: results.length,
    withEvidence: scored.length,
    reflected: scored.filter((r) => r.reflected).length,
    results,
  };
}
