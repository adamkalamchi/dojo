// The names and remarks a cleaning left open, for the owner to settle by talking. Each answer is a "heard as" statement on
// the node it names (or on "skip"): later cleanings read it (who.ts), and the stored ones it touches are put right here.
import type { Sql } from '../index/db.ts';
import { sendTelegram } from '../notify/digest.ts';
import type { Ctx } from '../topics/apply.ts';
import { keepClean, renamed, type Clean } from './clean.ts';
import { answers, sameHeard, type Heard } from './who.ts';

/** Every open name once from the last week's meetings (or one meeting), the newest first, as the numbered lines the owner
 * answers: an older mention is too far back to remember. */
export async function unsettled(sql: Sql, session: string | null = null): Promise<string[]> {
  const { rows } = await sql.query<{ text: string; title: string | null; day: string }>(
    `select m.text, s.title, to_char(s.last_at, 'YYYY-MM-DD') as day from memories m join sessions s on m.subject = 'clean:' || s.id
     where m.text like '%"unsure":[{%' and s.last_at > now() - interval '7 days' and ($1::text is null or s.id = $1)
     order by s.last_at desc, s.id`,
    [session],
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

/** A meeting's open names, sent as soon as it is cleaned, while the owner still remembers who was meant. */
export async function askNames(sql: Sql, session: string, send = sendTelegram) {
  const names = await unsettled(sql, session);
  if (names.length) await send('needs-you', ['Who were these, from the meeting just summarized?', ...names].join('\n'));
}

const put = (c: Clean, a: Heard): Clean => ({
  ...c,
  corrections: [...c.corrections.filter((x) => !sameHeard(x, a)), { heard: a.heard, name: a.name }],
  unsure: c.unsure?.filter((u) => !sameHeard(u, a)),
  facts: c.facts.map((f) => ({ ...f, who: renamed(f.who, a), fact: renamed(f.fact, a) })),
});

/** An answer puts right each stored cleaning whose record says the name and lacks it (answers given together all land),
 * once: only a cleaning made before the answer, or one without that name yet, since a person's spelling can change
 * between people rebuilds and must not rewrite cleanings (and their cards) again and again. */
export async function applyAnswers({ sql, archive }: Ctx) {
  for (const a of (await answers(sql)).filter((x) => x.name)) {
    const { rows } = await sql.query<{ id: string; text: string }>(
      `select s.id, m.text from memories m join sessions s on m.subject = 'clean:' || s.id where not (case when m.text like '{%' then m.text::jsonb -> 'corrections' end)
       @> jsonb_build_array(jsonb_build_object('heard', $1::text, 'name', $2::text)) and s.id in (select session_id from turns where tsv @@ phraseto_tsquery('english', $1)) and (m.at < $3 or not m.text::jsonb -> 'corrections' @> jsonb_build_array(jsonb_build_object('heard', $1::text)))`,
      [a.heard, a.name, a.at],
    );
    for (const r of rows) await keepClean(sql, archive, r.id, put(JSON.parse(r.text), a));
  }
}
