// The app pattern's shared tools (SPEC, Apps): keep a source's original whole under its topic, record rows the
// owner reviewed in the topic's chat as decisions that cite those originals, and read an app's rows back.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { driveId } from '../act/drive.ts';
import { keepDrive } from '../act/keep.ts';
import type { Sql } from '../index/db.ts';
import { commit } from '../topics/apply.ts';
import { appRows } from '../index/app-data.ts';
import { text, tools } from './format.ts';
import { onTopic } from './topic-tools.ts';

export function registerAppTools(s: McpServer, sql: Sql, archive: string) {
  registerKeep(s, sql, archive);
  registerRecord(s, sql, archive);
  registerRead(s, sql);
}

function registerKeep(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'keep_file',
    "Keep a source file whole for a topic's app (a sheet, a return, an export the owner hands over): the original goes into the archive as the canonical copy, so the app can always be rebuilt from it. A file uploaded into the chat is not in Drive: POST it to the dojo server's /keep as JSON {name, mime, topic, bytes (base64)} instead.",
    { ref: z.string().min(10).describe('a Drive link or file id'), topic: z.string() },
    async (a) =>
      onTopic(sql, a.topic, async (t) => {
        const id = driveId(a.ref);
        return text(id ? await keepDrive(archive, id, t.slug) : 'Give a Drive link or file id.');
      }),
  );
}

function registerRecord(s: McpServer, sql: Sql, archive: string) {
  const tool = tools(s);
  tool(
    'app_record',
    "Record rows the owner reviewed for a topic's app (a year's balance sheet, a corrected figure) as decisions: each row by key, citing the kept originals it came from (`files:drive:<id>`) and why. The newest decision per key holds (data null retires the key); rebuilds replay them.",
    {
      topic: z.string(),
      dataset: z.string().regex(/^[a-z][a-z0-9_]*$/),
      rows: z.array(z.object({ key: z.string().min(1), data: z.record(z.string(), z.unknown()).nullable() })).min(1),
      cites: z.array(z.string()).min(1),
      reason: z.string().min(3),
    },
    async (a) =>
      onTopic(sql, a.topic, async (t) => {
        const at = new Date().toISOString();
        const events = a.rows.map((r) => ({
          type: 'app.data' as const,
          app: t.slug,
          dataset: a.dataset,
          key: r.key,
          data: r.data,
          cites: a.cites,
          reason: a.reason,
          at,
        }));
        await commit(sql, archive, ...events);
        return text(`Recorded ${events.length} ${a.dataset} rows for ${t.slug}.`);
      }),
  );
}

function registerRead(s: McpServer, sql: Sql) {
  const tool = tools(s);
  tool(
    'app_data',
    "A topic's app data: every row by dataset and key, with the records it cites and the reason it holds (the owner's review, or the source it was read from).",
    { topic: z.string(), dataset: z.string().optional() },
    async (a) =>
      onTopic(sql, a.topic, async (t) => {
        const rows = await appRows(sql, t.slug, a.dataset);
        return text(
          rows.length ? rows.map((r) => JSON.stringify(r)).join('\n') : `No ${a.dataset ?? 'app'} data for ${t.slug}.`,
        );
      }),
  );
}
