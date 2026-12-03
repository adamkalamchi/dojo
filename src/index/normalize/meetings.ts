/** Meetings: Granola notes, Google Meet transcripts, Plaud recordings and the old transcript rows. */
import type { Stored } from '../../archive/types.ts';
import { EMPTY, iso, parse, type Derived } from '../types.ts';
import { attendees, doc } from './docs.ts';
import { slugify } from '../../topics/events.ts';

type Speaker =
  | string
  | { name?: string; diarization_label?: string; attribution?: string; source?: string }
  | null
  | undefined;
/** Who said a Granola line: the identified name, a phone's "Speaker A", else the owner's side ("Me") or the other ("Them"). */
function speakerLabel(s: Speaker): string {
  if (!s || typeof s === 'string') return s ?? '';
  const side = s.attribution ?? { microphone: 'me', speaker: 'them' }[s.source ?? ''];
  return s.name || s.diarization_label || (side === 'me' ? 'Me' : side === 'them' ? 'Them' : '');
}

/** A transcript line: "Who: text", or the text alone when no one is named. */
const said = (speaker: Speaker, text: string) => {
  const who = speakerLabel(speaker);
  return `${who ? who + ': ' : ''}${text}`;
};

/** Meetings: Granola notes (API) and old transcript rows. Summary first, then the transcript. */
export function fromGranola(r: Stored): Derived {
  const j = parse(r.body) as Record<string, any> | null;
  if (r.kind === 'folders') return filed(j as { note: string; folders: string[] } | null, r.captured_at);
  const n = j?.note ?? j;
  if (!n) return EMPTY;
  const segs = j?.transcript?.transcript ?? j?.transcript?.segments ?? j?.transcript ?? n.transcript ?? []; // paged /transcript, or the note's own
  const transcript = Array.isArray(segs)
    ? segs.map((s: { text?: string; speaker?: Speaker }) => said(s.speaker, s.text ?? '')).join('\n')
    : '';
  const text = [n.summary_markdown ?? n.notes_markdown ?? n.summary, transcript].filter(Boolean).join('\n\n');
  const session = `granola:${r.key}`;
  return doc({
    session,
    provider: 'granola',
    title: n.title ?? 'Meeting',
    text,
    at: iso(n.created_at),
    ids: attendees(n.attendees ?? n.calendar_event?.attendees, session),
  });
}

/** The owner's Granola folder is the meeting's topic: his own filing, from another tool, so a word in dojo still wins. */
const filed = (f: { note: string; folders: string[] } | null, at: string): Derived =>
  f?.folders[0]
    ? {
        ...EMPTY,
        events: [
          { type: 'session.file', session: `granola:${f.note}`, topic: slugify(f.folders[0]), how: 'import', at },
        ],
      }
    : EMPTY;

/** Google Meet: a transcript or Gemini notes doc, as one meeting document. */
export function fromMeet(r: Stored): Derived {
  const f = parse(r.body) as { id?: string; name?: string; text?: string; createdTime?: string } | null;
  const id = `meet:${f?.id ?? r.key}`; // every version of a doc is one meeting
  return f?.text
    ? doc({
        session: id,
        provider: 'google-meet',
        title: f.name ?? 'Meeting',
        text: f.text,
        at: iso(f.createdTime ?? null),
      })
    : EMPTY;
}

/** Plaud recordings: the summary first, then the transcript. Each source item's content is text or a JSON string. */
export function fromPlaud(r: Stored): Derived {
  const f = parse(r.body) as Record<string, any> | null;
  if (!f) return EMPTY;
  const items: { data_type?: string; data_content?: unknown }[] = f.source_list ?? f.content_list ?? [];
  const content = (t: string) =>
    items
      .filter((s) => s.data_type === t)
      .map((s) => (typeof s.data_content === 'string' ? (parse(s.data_content) ?? s.data_content) : s.data_content));
  const segs = content('transaction').flatMap((c) => (Array.isArray(c) ? c : []));
  const transcript = segs
    .map((s: { speaker?: Speaker; content?: string; text?: string }) => said(s.speaker, s.content ?? s.text ?? ''))
    .join('\n');
  const summary = content('auto_sum_note')
    .filter((c) => typeof c === 'string')
    .join('\n\n');
  const session = `plaud:${r.key}`;
  return doc({
    session,
    provider: 'plaud',
    title: f.name ?? f.filename ?? 'Recording',
    text: [summary, transcript].filter(Boolean).join('\n\n'),
    at: iso(f.start_time ?? f.created_at) ?? r.at ?? null,
  });
}
