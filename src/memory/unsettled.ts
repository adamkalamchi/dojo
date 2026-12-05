// The names and remarks a cleaning left open, for the owner to settle by talking. Each answer is a "heard as" statement on
// the node it names (or on "skip"): later cleanings read it (who.ts), and the stored ones it touches are put right here.
import type { Sql } from '../index/db.ts';
import type { Ctx } from '../topics/apply.ts';
import { keepClean, renamed, type Clean } from './clean.ts';
import { answers, sameHeard, type Heard } from './who.ts';

/** Every open name once, the newest meeting's first, as the numbered lines the owner reads and answers. */
export async function unsettled(sql: Sql): Promise<string[]> {
  const { rows } = await sql.query<{ text: string; title: string | null; day: string }>(
    `select m.text, s.title, to_char(s.last_at, 'YYYY-MM-DD') as day from memories m join sessions s on m.subject = 'clean:' || s.id
     where m.text like '%"unsure":[{%' order by s.last_at desc, s.id`,
  );
  const seen = new Set((await answers(sql)).map((a) => a.heard.toLowerCase()));
  return rows
    .flatMap((r) => (JSON.parse(r.text) as Clean).unsure!.map((u) => ({ ...u, ...r })))
    .filter((u) => !seen.has(u.heard.toLowerCase()) && !!seen.add(u.heard.toLowerCase()))
    .map(
      (u, i) =>
        `${i + 1}. "${u.heard}"${u.about && ` (${u.about})`}, ${u.title ?? 'untitled'}, ${u.day}${u.guess ? `: maybe ${u.guess}?` : ''}`,
    );
}

const put = (c: Clean, a: Heard): Clean => ({
  ...c,
  corrections: [...c.corrections.filter((x) => !sameHeard(x, a)), { heard: a.heard, name: a.name }],
  unsure: c.unsure?.filter((u) => !sameHeard(u, a)),
  facts: c.facts.map((f) => ({ ...f, who: renamed(f.who, a), fact: renamed(f.fact, a) })),
});

/** An answer puts right each stored cleaning whose record says the name and lacks it (answers given together all land). */
export async function applyAnswers({ sql, archive }: Ctx) {
  for (const a of (await answers(sql)).filter((x) => x.name)) {
    const { rows } = await sql.query<{ id: string; text: string }>(
      `select s.id, m.text from memories m join sessions s on m.subject = 'clean:' || s.id where not (case when m.text like '{%' then m.text::jsonb -> 'corrections' end)
       @> jsonb_build_array(jsonb_build_object('heard', $1::text, 'name', $2::text)) and s.id in (select session_id from turns where tsv @@ phraseto_tsquery('english', $1))`,
      [a.heard, a.name],
    );
    for (const r of rows) await keepClean(sql, archive, r.id, put(JSON.parse(r.text), a));
  }
}
