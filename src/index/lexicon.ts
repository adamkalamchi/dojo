// How common each word is across everything captured, so a search can drop words that appear almost
// everywhere (inverse document frequency). A word in nearly half of all turns turns a millisecond search into seconds.
// Rebuilt nightly from the search index itself; only common words are kept, so the table stays small.
import { kv, setKv, type Sql } from './db.ts';

const KEEP = 1_000; // words rarer than this are never slow, so they are not stored: absent means rare
export const COMMON = 0.004; // a word in more than this share of turns adds time, not meaning
const EVERYWHERE = 0.03; // ...unless it is one of a question's three rarest words and not nearly everywhere
const MIN_WORDS = 3;

export async function refreshLexicon(sql: Sql): Promise<number> {
  const docs = (await sql.query<{ n: number }>('select count(*)::int n from turns')).rows[0].n;
  await sql.tx(async (t) => {
    await t.query('delete from lexicon');
    await t.query(`insert into lexicon select word, ndoc from ts_stat('select tsv from turns') where ndoc >= $1`, [
      KEEP,
    ]);
    await setKv(t, 'lexicon_docs', String(docs));
  });
  return (await sql.query<{ n: number }>('select count(*)::int n from lexicon')).rows[0].n;
}

/**
 * The words that narrow a search, rarest first. A word in more than COMMON of all records adds time,
 * not meaning, and goes; but the three rarest always stay unless one is nearly everywhere (EVERYWHERE),
 * so a question made of ordinary words ("my firing temperature trend") still searches by its words. A
 * hyphenated word counts by its specific part: "non-compete" is not as common as "non".
 */
export async function distinctive(sql: Sql, words: string[], max = 8): Promise<string[]> {
  if (!words.length) return [];
  const docs = Number((await kv(sql, 'lexicon_docs')) ?? 0);
  const { rows } = await sql.query<{ w: string; df: number }>(
    `select w, min(coalesce(l.ndoc, 0))::int df from unnest($1::text[]) with ordinality u(w, i)
     cross join lateral unnest(tsvector_to_array(to_tsvector('english', w))) x(lexeme)
     left join lexicon l on l.word = x.lexeme
     group by w, i order by df, i`,
    [words],
  );
  const keep = rows.filter((r) => r.df <= Math.max(docs * COMMON, KEEP));
  for (const r of rows)
    if (keep.length < MIN_WORDS && !keep.includes(r) && r.df <= Math.max(docs * EVERYWHERE, KEEP)) keep.push(r);
  return keep.slice(0, max).map((r) => r.w);
}
