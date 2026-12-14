// After a call: everything the owner needs to write it up, gathered by code, not by a model. The latest
// meeting with the person or company in full, the recent email both ways, how often they message, and
// what is already known about them. The chat writes the note; Gmail or an app takes it from there.
import type { Sql } from '../index/db.ts';
import { TEXTS_SQL } from '../index/providers.ts';
import type { Subject } from '../memory/facets.ts';

const MEETINGS = ['granola', 'google-meet', 'meeting']; // notes and transcripts; a phone call log says nothing of what was said
const EMAIL_CHARS = 1500;
const TEXTS = 15;

type Who = [cond: string, id: string];

/** Sessions where the subject is a participant: a person by their identifiers, a company by its email domain. */
function touching(subj: Subject): Who | null {
  if (subj.kind === 'person')
    return [
      `(si.kind, si.value) in (select kind, value from person_ids where person_id = $1)`,
      subj.key.slice('person:'.length),
    ];
  if (subj.kind === 'company')
    return [
      `si.kind = 'email' and split_part(si.value, '@', 2) in (select domain from company_domains where company_id = $1)`,
      subj.key.slice('company:'.length),
    ];
  return null;
}

type Row = { id: string; provider: string; title: string | null; at: string | null; sent: boolean };
type Text = { at: string | null; title: string | null; text: string };
const day = (v: string | null) => (v ? new Date(v).toISOString().slice(0, 10) : '????-??-??');

/** The subject's newest sessions from these providers. */
async function latest(sql: Sql, [cond, id]: Who, providers: string[], limit: number): Promise<Row[]> {
  return (
    await sql.query<Row>(
      `select s.id, s.provider, s.title, s.last_at at, bool_or(si.role = 'sender') sent
     from session_ids si join sessions s on s.id = si.session_id where ${cond} and s.provider = any($2)
     group by s.id order by s.last_at desc nulls last, s.id limit ${limit}`,
      [id, providers],
    )
  ).rows;
}

/**
 * The latest meeting with the subject. A note taken without its invite attached lists only the owner: it belongs
 * to the nearest event that began 30 minutes before to 10 after it (not an all-day one, stored at UTC midnight),
 * if the subject was invited to that event.
 */
async function latestMeeting(sql: Sql, [cond, id]: Who): Promise<Row | undefined> {
  return (
    await sql.query<Row>(
      `with mine as (select distinct si.session_id id from session_ids si where ${cond})
     select s.id, s.provider, s.title, s.last_at at, false sent from sessions s where s.provider = any($2) and s.id in (select id from mine)
     union all select s.id, s.provider, s.title, s.last_at, false from sessions s cross join lateral (select e.id from sessions e
       where e.provider = 'calendar' and e.started_at between s.started_at - interval '30 minutes' and s.started_at + interval '10 minutes'
         and (e.started_at at time zone 'UTC')::time <> '00:00' order by abs(extract(epoch from s.started_at - e.started_at)), e.id limit 1) near
     where s.provider = any($2) and near.id in (select id from mine) and not exists (select 1 from session_ids x where x.session_id = s.id and x.kind = 'email'
       and x.value not in (select pi.value from person_ids pi join people p on p.id = pi.person_id where p.me))
     order by 4 desc nulls last, 1 limit 1`,
      [id, MEETINGS],
    )
  ).rows[0];
}

/** The last texts with the subject, every number and shared group, oldest first. */
async function recentTexts(sql: Sql, [cond, id]: Who): Promise<Text[]> {
  return (
    await sql.query<Text>(
      `select * from (select t.at, s.title, t.text from turns t join sessions s on s.id = t.session_id where s.provider in (${TEXTS_SQL})
       and s.id in (select si.session_id from session_ids si where ${cond}) order by t.at desc nulls last, t.id desc limit ${TEXTS}) x order by at`,
      [id],
    )
  ).rows;
}

/** Each session's whole text, cut at cap characters. */
async function sessionTexts(sql: Sql, ids: string[], cap = Infinity): Promise<Map<string, string>> {
  return new Map(
    (
      await sql.query<{ session_id: string; text: string }>(
        `select session_id, string_agg(text, E'\n\n' order by at, id) text from turns where session_id = any($1) group by 1`,
        [ids],
      )
    ).rows.map((r) => [r.session_id, r.text.length > cap ? r.text.slice(0, cap) + ' …' : r.text]),
  );
}

const meetingPart = (meeting: Row | undefined, notes: string | null | undefined) =>
  meeting
    ? `\n## Latest meeting: ${meeting.title ?? '(untitled)'}, ${day(meeting.at)} (id=${meeting.id})\n${notes ?? ''}`
    : '\n## Latest meeting\nNone found: no Granola, Meet or call record with them. Say so; do not invent call notes.';

const emailPart = (emails: Row[], mail: Map<string, string>) => [
  `\n## Recent email (${emails.length}, newest first)`,
  ...emails.map(
    (e) =>
      `\n### ${day(e.at)} ${e.sent ? 'from them' : 'to them'}: ${e.title ?? '(no subject)'} (id=${e.id})\n${mail.get(e.id) ?? ''}`,
  ),
];

const textPart = (msgs: Text[]) => [
  `\n## Last ${msgs.length} texts, every number and shared group, oldest first`,
  ...(msgs.length
    ? msgs.map(
        (m) =>
          `- ${m.at ? new Date(m.at).toISOString().slice(0, 16).replace('T', ' ') : '?'} [${m.title ?? 'text'}] ${m.text}`,
      )
    : ['None.']),
];

export async function followupPack(sql: Sql, subj: Subject): Promise<string> {
  const who = touching(subj);
  if (!who) return `${subj.name} is a ${subj.kind}; a follow-up needs a person or a company.`;
  const meeting = await latestMeeting(sql, who);
  const [emails, msgs] = await Promise.all([latest(sql, who, ['email'], 10), recentTexts(sql, who)]);
  const mail = await sessionTexts(
    sql,
    emails.map((e) => e.id),
    EMAIL_CHARS,
  );
  const notes = meeting ? (await sessionTexts(sql, [meeting.id])).get(meeting.id) : null;
  const summary = (await sql.query<{ text: string }>('select text from memories where subject = $1', [subj.key]))
    .rows[0]?.text;
  return [
    `# Follow-up: ${subj.name} (${subj.key})`,
    summary ? `\n## What is known\n${summary}` : '\n## What is known\nNo summary yet.',
    meetingPart(meeting, notes),
    ...emailPart(emails, mail),
    ...textPart(msgs),
  ].join('\n');
}
