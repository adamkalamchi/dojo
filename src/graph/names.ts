// The owner's names for people. A person's name and other names (nicknames, spellings) are the owner's word over any
// contact card, and they outlive a people rebuild.
import type { Sql } from '../index/db.ts';

/** The owner's names win over a contact card's: a contact person (or one merged into it) takes the newest, and the card's
    name and every other name stay as other names. An added person node reads its name through the nodes view. */
export async function ownNames(sql: Sql) {
  await sql.exec(`update people p set name = n.name, aka = array(select distinct x from unnest(p.aka || n.aka || p.name) x where x is not null and x <> n.name)
    from person_names n where n.node = 'person:' || p.id or (n.node = 'me' and p.me) or exists (select 1 from person_redirects r where 'person:' || r.old = n.node and r.new = p.id)`);
}
