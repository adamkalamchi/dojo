import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { apps } from '../apps.ts';
import { withArchive } from '../archive/serial.ts';
import { salvageOrphans, type Archive, type Writer } from '../archive/store.ts';
import { liveRoots } from '../config.ts';
import { captureClaude, captureCodex, captureCursorTranscripts, captureGrokCli } from '../sources/chat-stores.ts';
import { captureCursorDb, captureSqlite, type SqliteSource } from '../sources/sqlite.ts';
import { captureTextFiles } from '../sources/text-files.ts';

const APP_DIRS = ['claude-code-sessions', 'local-agent-mode-sessions'];

export type Step = { name: string; run: (a: Archive, w: Writer) => Promise<number> };

/** Live provider stores on this machine. */
export function liveSteps(roots = liveRoots()): Step[] {
  return [
    { name: 'claude-code', run: (a, w) => captureClaude(a, w, roots.claude) },
    { name: 'codex', run: (a, w) => captureCodex(a, w, roots.codex) },
    { name: 'cursor-transcripts', run: (a, w) => captureCursorTranscripts(a, w, roots.cursorProjects) },
    { name: 'grok-cli', run: (a, w) => captureGrokCli(a, w, roots.grok) },
    ...roots.cursorDbs.map((db) => ({
      name: `cursor-db ${db.split('/').pop()}`,
      run: (a: Archive, w: Writer) => captureCursorDb(a, w, db),
    })),
    ...APP_DIRS.map((d) => ({
      name: `claude-desktop ${d}`,
      run: (a: Archive, w: Writer) => captureTextFiles(a, w, 'claude-desktop', join(roots.claudeApp, d), d + '/'),
    })),
  ];
}

/** iMessage. chat.db row ids differ on each Mac: a message carries its conversation and sender, a chat its members, by handle. */
const imessage = (lib: string): SqliteSource => ({
  source: 'imessage',
  path: join(lib, 'Messages', 'chat.db'),
  tables: [
    {
      table: 'message',
      mode: 'append',
      extra: `(select c.chat_identifier from chat_message_join j join chat c on c.ROWID = j.chat_id
          where j.message_id = t.ROWID order by j.chat_id limit 1) chat_key, (select h.id from handle h where h.ROWID = t.handle_id) sender`,
    },
    { table: 'chat_message_join', mode: 'append' },
    { table: 'attachment', mode: 'append' },
    { table: 'message_attachment_join', mode: 'append' },
    {
      table: 'chat',
      mode: 'full',
      extra:
        '(select json_group_array(h.id) from chat_handle_join j join handle h on h.ROWID = j.handle_id where j.chat_id = t.ROWID) members',
    },
    { table: 'handle', mode: 'full' },
    { table: 'chat_handle_join', mode: 'full' },
  ],
});

/**
 * WhatsApp desktop. A JID is a phone (…@s.whatsapp.net) or a private id (…@lid) that the app's own contacts map to
 * the phone: rows carry the phone wherever it is known, so a chat joins the person's texts and calls.
 */
export function whatsapp(lib: string): SqliteSource {
  const dir = join(lib, 'Group Containers', 'group.net.whatsapp.WhatsApp.shared');
  const phone = (jid: string) =>
    `coalesce((select ZWHATSAPPID from other.ZWAADDRESSBOOKCONTACT where ZLID = ${jid}), ${jid})`;
  const member = (col: string) => `(select ${col} from ZWAGROUPMEMBER where Z_PK = t.ZGROUPMEMBER)`;
  return {
    source: 'whatsapp',
    path: join(dir, 'ChatStorage.sqlite'),
    attach: join(dir, 'ContactsV2.sqlite'),
    tables: [
      {
        table: 'ZWAMESSAGE',
        mode: 'append',
        extra: `(select ZCONTACTJID from ZWACHATSESSION where Z_PK = t.ZCHATSESSION) chat_key,
          ${phone(`coalesce(${member('ZMEMBERJID')}, t.ZFROMJID)`)} sender, coalesce(${member('ZCONTACTNAME')}, t.ZPUSHNAME) sender_name,
          (select ZTITLE from ZWAMEDIAITEM where Z_PK = t.ZMEDIAITEM) caption`,
      },
      {
        table: 'ZWACHATSESSION',
        mode: 'full',
        extra: `${phone('t.ZCONTACTJID')} partner,
          (select json_group_array(${phone('m.ZMEMBERJID')}) from ZWAGROUPMEMBER m where m.ZCHATSESSION = t.Z_PK) members`,
      },
    ],
  };
}

/** Contacts: the main address book and one per synced account under Sources/, each tagged so its rows can be joined. */
function contactBooks(lib: string): SqliteSource[] {
  const ab = join(lib, 'Application Support', 'AddressBook');
  let abSources: string[] = [];
  try {
    abSources = readdirSync(join(ab, 'Sources')).map((d) => join(ab, 'Sources', d, 'AddressBook-v22.abcddb'));
  } catch {
    /* no access or none */
  }
  return [join(ab, 'AddressBook-v22.abcddb'), ...abSources].map((path) => ({
    source: 'contacts',
    path,
    tables: 'all' as const,
    tag: path.includes('/Sources/') ? basename(dirname(path)) : 'main',
  }));
}

/**
 * Apple's local stores on this Mac. All of them need Full Disk Access for Dojo.app; without it each step reports and skips.
 * Big, append-mostly tables are read incrementally; small ones in full.
 */
export function appleSteps(home = homedir()): Step[] {
  const lib = join(home, 'Library');
  const calendar = [
    join(lib, 'Group Containers', 'group.com.apple.calendar', 'Calendar.sqlitedb'),
    join(lib, 'Calendars', 'Calendar.sqlitedb'),
  ].find(existsSync);
  const sources: SqliteSource[] = [
    imessage(lib),
    whatsapp(lib),
    ...contactBooks(lib),
    {
      source: 'notes',
      path: join(lib, 'Group Containers', 'group.com.apple.notes', 'NoteStore.sqlite'),
      tables: 'all',
    },
    {
      source: 'calls',
      path: join(lib, 'Application Support', 'CallHistoryDB', 'CallHistory.storedata'),
      tables: 'all',
    },
    ...(calendar ? [{ source: 'calendar', path: calendar, tables: 'all' as const }] : []),
    ...apps.flatMap((a) => a.stores?.(home) ?? []),
  ];
  return sources.map((s) => ({
    name: `${s.source} ${s.path.split('/').pop()}`,
    run: (a: Archive, w: Writer) => captureSqlite(a, w, s),
  }));
}

/** Run every step through the shared archive writer (serialized with all other writes). */
export async function collect(archiveRoot: string, steps: Step[], log = console.log) {
  return withArchive(archiveRoot, async (a, w) => {
    const salvaged = await salvageOrphans(a);
    if (salvaged) log(`salvaged ${salvaged} records from an interrupted run`);
    const result: Record<string, number> = {};
    for (const s of steps) {
      try {
        const t = Date.now();
        result[s.name] = await s.run(a, w);
        log(`${s.name}: +${result[s.name]} in ${Math.round((Date.now() - t) / 1000)}s`);
      } catch (e) {
        result[s.name] = 0; // one unreadable source never blocks the others
        log(`${s.name}: skipped (${(e as Error).message})`);
      }
    }
    return result;
  });
}
