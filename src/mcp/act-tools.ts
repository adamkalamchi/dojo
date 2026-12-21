// Things the owner asks for in plain words after a call or for outreach: code gathers and writes, the chat
// composes. Nothing here sends a message: email is drafted for them to send.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { followupPack } from '../act/followup.ts';
import { closeLoop, loopsText, openLoops } from '../act/loops.ts';
import { draftEmail } from '../act/gmail.ts';
import { readDrive } from '../act/drive.ts';
import { relayCall } from '../act/relay.ts';
import { braveSearch } from '../act/web.ts';
import { googleCall, writeMemo } from '../act/google.ts';
import type { Sql } from '../index/db.ts';
import { askWhich, resolveSubject } from '../memory/resolve.ts';
import { owner } from '../config.ts';
import { text, tools } from './format.ts';

export function registerActTools(s: McpServer, sql: Sql, home: string, archive: string) {
  registerContextTools(s, sql);
  registerLoopTools(s, sql, archive);
  registerEmailTool(s);
  registerWebTools(s);
  registerGoogleTools(s);
  registerRelayTool(s);
}

/** What a note or a reply is written from: a Drive file, or everything recent with a person or company. */
function registerContextTools(s: McpServer, sql: Sql) {
  const tool = tools(s);
  tool(
    'read_drive',
    "The owner's Google Drive, read-only: give a Drive, Docs, Sheets, PDF or folder link (or id) to read it (a folder lists its files) (a sheet one tab at a time, as tab-separated rows), or words to find files by name and content across their Google accounts.",
    {
      ref: z.string().min(2).describe('a link, a file id, or search words'),
      tab: z.string().optional().describe('sheet tab name (default: the first)'),
      at: z.coerce.number().int().min(0).optional().describe('character to continue from, as the last page says'),
    },
    async (a) => text(await readDrive(a.ref, a.tab, a.at)),
  );
  tool(
    'followup_context',
    'After a call or meeting with a person or company ("follow up on my call with Ann"): the latest meeting notes in full, recent email both ways, the last texts (every number and shared group) and what is known; also where you last left off with someone. Write the call note from this, never from guesswork.',
    { who: z.string().min(2).describe('a name, email, domain or node id') },
    async (a) => {
      const subj = await resolveSubject(sql, a.who);
      return text(
        subj
          ? await followupPack(sql, subj)
          : await askWhich(sql, a.who, `No person or company matches "${a.who}".`, ', then call again with the id'),
      );
    },
  );
}

/** What the owner owes and waits on, from commitments in calls and the last word in email and texts. */
function registerLoopTools(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'open_loops',
    'What is in the owner\'s court and what they wait on ("what do I owe", "what follow-ups are left"): commitments from calls and open questions left as the last word in email threads and texts, each with its record and loop id; later contact the right way round marks one probably answered. Read a record before calling a loop open or done.',
    {
      who: z.string().min(2).optional().describe('only loops with this person or company'),
      days: z.number().int().min(1).max(120).optional(),
    },
    async (a) => {
      const subj = a.who ? await resolveSubject(sql, a.who) : null;
      if (a.who && subj?.kind !== 'person') return text(await askWhich(sql, a.who, `No person matches "${a.who}".`));
      const loops = await openLoops(sql, a.days);
      return text(loopsText(subj ? loops.filter((l) => l.people.includes(subj.key.slice('person:'.length))) : loops));
    },
  );
  tool(
    'close_loop',
    'The owner says a loop is done or no longer theirs ("that call is already booked", "no longer relevant"): closes it by its loop id from open_loops, kept as their statement on the person.',
    { id: z.string().min(6), note: z.string().optional().describe("the owner's words on why") },
    async (a) => text(await closeLoop(sql, archive, a.id, a.note ?? '')),
  );
}

function registerEmailTool(s: McpServer) {
  const tool = tools(s);
  tool(
    'draft_email',
    'Create a Gmail draft in one of the owner\'s accounts for them to review and send. Never sends. Body is Markdown ("- " bullets, **bold**, links), one blank line between paragraphs; the draft carries Gmail\'s own formatting.',
    {
      account: z.string().email(),
      to: z.string().min(3),
      cc: z.string().optional(),
      subject: z.string().min(1),
      body: z.string().min(1),
    },
    async (a) =>
      text(`Draft created in ${a.account} (id ${await draftEmail(a.account, a)}), to ${a.to}. Nothing was sent.`),
  );
}

function registerWebTools(s: McpServer) {
  const tool = tools(s);
  tool(
    'brave_search',
    "Web search by Brave's keyword index: titles, links and snippets. " + ((owner().search_order as string) ?? ''),
    { query: z.string().min(2), count: z.number().int().min(1).max(20).optional() },
    async (a) => {
      try {
        const hits = await braveSearch(a.query, a.count);
        if (!hits) return text('Brave is not set up: the server holds no "Brave Search API key".');
        return text(
          hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.description}`).join('\n') ||
            `Brave found nothing for "${a.query}".`,
        );
      } catch (e) {
        return text((e as Error).message);
      }
    },
  );
}

/** The owner's Google Docs, Sheets and Slides, changed from chat. */
function registerGoogleTools(s: McpServer) {
  const tool = tools(s);
  tool(
    'google',
    "Create, change, share or trash the owner's Google Docs, Sheets and Slides in any of their accounts: one call to the Docs (https://docs.googleapis.com/v1/documents), Sheets (https://sheets.googleapis.com/v4/spreadsheets), Slides (https://slides.googleapis.com/v1/presentations) or Drive (https://www.googleapis.com/drive/v3) API, as the account that can open the file (else the one named, else their first). Read structure with GET and a fields mask, edit with :batchUpdate or a values range, create with POST, rename, move, share or trash through Drive (PATCH {trashed: true}). A refusal is Google's own message: fix the call and retry.",
    {
      url: z.url(),
      method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).optional(),
      body: z.unknown().optional().describe('the JSON body'),
      account: z.string().optional(),
    },
    async (a) => text(await googleCall(a)),
  );
  tool(
    'memo',
    'Write a whole Google Doc from Markdown: headers, bullets (indent to nest), tables, and "---" as a rule. It replaces the doc\'s contents (version history keeps the earlier one); with no doc, it makes a new one. ' +
      ((owner().memo_guide as string) ?? ''),
    {
      markdown: z.string().min(1),
      ref: z.string().optional().describe('the doc link or id to replace'),
      title: z.string().optional().describe("a new doc's name"),
      account: z.string().optional().describe('the account for a new doc'),
    },
    async (a) => text(await writeMemo(a)),
  );
}

/** Any outside API the owner holds a key for, called through the server so the key never reaches the session. */
function registerRelayTool(s: McpServer) {
  const tool = tools(s);
  tool(
    'call_api',
    "One HTTPS request to an outside API with the owner's key for its host attached by the server; the key never comes back. Only hosts the owner has opted a key in for (a refusal lists them). Redirects are shown, not followed. Images come back as images, other files as a resource, text cut at 20,000 characters.",
    {
      url: z.url(),
      key: z.string().optional().describe('which key, by name, when a host has several (a refusal lists them)'),
      method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).optional(),
      headers: z.record(z.string(), z.string()).optional().describe('extra headers'),
      body: z.unknown().optional().describe('JSON, or a string sent as is'),
      session_id: z.string().optional().describe('this session, for the call log'),
    },
    async (a) => ({ content: await relayCall(a) }),
  );
}
