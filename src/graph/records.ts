import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../index/db.ts';
import { NOT_A_PERSON } from './identifiers.ts';

/** One input row for the scorer: a contact card, or an identity seen in mail, calendar or messages. */
export type ErRecord = {
  unique_id: string;
  first_name: string | null;
  surname: string | null;
  full_name: string | null;
  email: string | null;
  emails: string[];
  phone: string | null;
  phones: string[];
};

const RESERVED = new Set<string>(
  JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'er', 'reserved-local-parts.json'), 'utf8'),
  ),
);

/** Role and bulk mailboxes (open-source reserved list + common patterns) never identify a person. */
export function isRoleEmail(e: string): boolean {
  const local = e.split('@')[0].replace(/\+.*/, '');
  return RESERVED.has(local) || NOT_A_PERSON.test(e) || /\d{10,}/.test(local);
}

const SUFFIX = /^(jr|sr|ii|iii|iv|md|phd|mba|cfa|cpa|esq|jd|dds|rn|pe|pmp)\b/i;
/** "Quinn, Avery" (Outlook's Last, First) is Avery Quinn; "Ann Lee, MD" drops the credential. */
export const unComma = (n: string) =>
  n
    .replace(/^\s*([^\s,]+)\s*,\s*([^,]+?)\s*(?:,.*)?$/, (_, last, rest) =>
      SUFFIX.test(rest) ? last : `${rest} ${last}`,
    )
    .replace(/,.*$/, '');

function split(name: string | null): Pick<ErRecord, 'first_name' | 'surname' | 'full_name'> {
  const t = unComma((name ?? '').replace(/\([^)]*\)|"|<[^>]*>/g, ' '))
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w)); // a stray "\\" or "-" is not a name part
  if (!t.length || t[0].includes('@')) return { first_name: null, surname: null, full_name: null };
  return { first_name: t[0], surname: t.length > 1 ? t.at(-1)! : null, full_name: t.join(' ') };
}

function record(
  id: string,
  { name, emails, phones }: { name: string | null; emails: string[]; phones: string[] },
  owner: Set<string>,
): ErRecord | null {
  const e = emails.filter((x) => !isRoleEmail(x) && !owner.has(x));
  const p = phones.filter((x) => !owner.has(x));
  if (!e.length && !p.length) return null;
  return { unique_id: id, ...split(name), email: e[0] ?? null, emails: e, phone: p[0] ?? null, phones: p };
}

/**
 * Cards are records. An identity outside every card becomes a record only if it was seen in two
 * sessions, once as a recipient (bulk senders only send), and somewhere besides calendar invites. The owner's identifiers are removed:
 * the owner is declared, never matched.
 */
export async function exportRecords(sql: Sql, owner: Set<string>): Promise<ErRecord[]> {
  // A card named only by its organization is a company's card (Apple's "show as company"): neither it nor its
  // numbers and addresses are a person.
  const all = (
    await sql.query<{ key: string; name: string | null; emails: string[]; phones: string[]; company: boolean }>(
      "select key, name, emails, phones, org is not null and lower(coalesce(name, '')) = lower(org) company from contact_cards",
    )
  ).rows;
  const cards = all.filter((c) => !c.company);
  const inCard = new Set(all.flatMap((c) => [...c.emails, ...c.phones]));
  const seen = (
    await sql.query<{ kind: string; value: string; name: string | null }>(
      `select kind, value, max(name) name from session_ids si join sessions s on s.id = si.session_id group by kind, value
     having bool_or(role in ('to', 'cc', 'bcc', 'attendee', 'handle')) and (count(distinct session_id) >= 2 or kind = 'phone')
       and bool_or(s.provider <> 'calendar')`,
    )
  ).rows; // seen only on invites: a room or shared calendar, not someone met
  return dropCompanyLines(
    [
      ...cards.map((c) => record(`card:${c.key}`, c, owner)),
      ...seen
        .filter((s) => !inCard.has(s.value))
        .map((s) =>
          record(
            `${s.kind}:${s.value}`,
            { name: s.name, emails: s.kind === 'email' ? [s.value] : [], phones: s.kind === 'phone' ? [s.value] : [] },
            owner,
          ),
        ),
    ].filter((r) => r !== null),
  );
}

const FREEMAIL =
  /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|pm|gmx|fastmail|hey|comcast|verizon|att)\.[a-z.]+$/;
const domainOf = (r: ErRecord) => r.emails.map((e) => e.split('@')[1]).find((d) => d && !FREEMAIL.test(`@${d}`));

/**
 * A phone held by differently named people who share a company email domain is the company's
 * line (reception, main number), not anyone's: drop it from every record before scoring.
 */
function dropCompanyLines(records: ErRecord[]): ErRecord[] {
  const holders = new Map<string, ErRecord[]>();
  for (const r of records) for (const p of r.phones) holders.set(p, [...(holders.get(p) ?? []), r]);
  const company = new Set<string>();
  for (const [p, rs] of holders) {
    const names = new Set(rs.map((r) => r.full_name).filter(Boolean));
    const domains = rs.map(domainOf).filter(Boolean);
    if (names.size > 1 && domains.length > 1 && new Set(domains).size < domains.length) company.add(p);
  }
  if (!company.size) return records;
  return records
    .map((r) => {
      const phones = r.phones.filter((p) => !company.has(p));
      return phones.length === r.phones.length ? r : { ...r, phones, phone: phones[0] ?? null };
    })
    .filter((r) => r.emails.length || r.phones.length);
}
