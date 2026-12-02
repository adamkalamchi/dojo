// An app's rows (SPEC, Apps): each is the newest decision or source reading for its key, citing the records it
// came from. Every version stays in the archive; this table holds what is current and rebuilds with derive.
import type { DojoEvent } from './types.ts';
import type { Sql } from './db.ts';

/** An app's row (see SPEC, Apps): the newest decision or source reading for a key holds; every version stays in the archive. */
export const applyAppData = (sql: Sql, e: Extract<DojoEvent, { type: 'app.data' }>) =>
  sql.query(
    `insert into app_data values ($1, $2, $3, $4, $5, $6, $7) on conflict (app, dataset, key)
    do update set data = $4, cites = $5, reason = $6, at = $7 where app_data.at <= $7`,
    [e.app, e.dataset, e.key, JSON.stringify(e.data), e.cites, e.reason, e.at],
  );

/** An app's rows, newest decision per key, as JSON lines with what each cites. A decision of null retires its key. */
export async function appRows(sql: Sql, app: string, dataset?: string) {
  return (
    await sql.query<{ dataset: string; key: string; data: unknown; cites: string[]; reason: string; at: Date }>(
      `select dataset, key, data, cites, reason, at from app_data where app = $1 and ($2::text is null or dataset = $2) and data <> 'null'
      order by dataset, key`,
      [app, dataset ?? null],
    )
  ).rows;
}
