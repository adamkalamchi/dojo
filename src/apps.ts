// Personal apps (docs/apps.md): each person's own code, kept in their own private repo and loaded only by their own
// install, from DOJO_APPS (default DOJO_HOME/apps). Core names no app: it mounts each one's parts where it already
// has them (MCP tools, HTTP routes, record readers, API capture, the server's and the Mac's ticks). Hosted images
// carry core alone.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import type { Stored } from './archive/types.ts';
import type { Step } from './collector/run.ts';
import { dojoHome } from './config.ts';
import type { Sql } from './index/db.ts';
import type { Derived } from './index/types.ts';
import type { SqliteSource } from './sources/sqlite.ts';

export type AppCtx = { sql: Sql; home: string };
/** An HTTP route: the server token opens it, unless it is public (it then checks its own key). */
export type Route = {
  public?: boolean;
  run: (req: IncomingMessage, res: ServerResponse, c: AppCtx & { token: string }) => Promise<unknown>;
};

export type App = {
  name: string;
  /** Sources whose records `read` turns into rows, each with its reader's version: a bump replays that source. */
  reads?: Record<string, number>;
  read?: (r: Stored, core: Derived) => Derived;
  tools?: (s: McpServer, c: AppCtx) => void;
  /** By "METHOD /path"; a path ending in * matches everything under it. */
  routes?: Record<string, Route>;
  /** API capture on the server, throttled like core's. */
  steps?: () => Step[];
  /** Each tick on the owner's server. */
  server?: (c: AppCtx, log: (m: string) => void) => Promise<void>;
  /** For files kept under its topic, what the reader also takes from each value it finds (act/read.ts). */
  extract?: { topic: string; ask: string; fields: z.ZodRawShape };
  /** Its own configuration files in DOJO_HOME, backed up and restored like core's. */
  configs?: string[];
  /** Each message of a chat, before its context is built (a switch the message turns on, say). */
  prompt?: (c: AppCtx, session: string, prompt: string) => Promise<void>;
  /** A Mac's local databases it wants kept in the archive, captured with core's Apple stores (read by the app, or raw). */
  stores?: (home: string) => SqliteSource[];
  /** What Dojo.app says when macOS asks the user to let it reach something for the app, by Info.plist key. */
  usage?: Record<string, string>;
  /** Each tick on a Mac with Apple access, in the background: capture never waits on it. */
  mac?: (home: string, log: (m: string) => void) => void;
};

export const apps: App[] = [];

/** Load this install's apps once, before anything mounts them. */
export async function loadApps() {
  const index = join(process.env.DOJO_APPS ?? join(dojoHome(), 'apps'), 'index.ts');
  if (apps.length || !existsSync(index)) return;
  apps.push(...((await import(pathToFileURL(index).href)) as { default: App[] }).default);
}

export const reading = (source: string) => apps.filter((a) => a.read && a.reads?.[source] !== undefined);

/** A record as core read it, then as each app that reads its source adds to it. */
export const withAppRows = (r: Stored, d: Derived) => reading(r.source).reduce((x, a) => a.read!(r, x), d);

/** A source's version from the apps that read it, added to core's: a change to either replays the source. */
export const appVersion = (source: string) => reading(source).reduce((n, a) => n + a.reads![source], 0);

export function appRoute(method: string | undefined, path: string): Route | undefined {
  const k = `${method} ${path}`;
  return apps
    .flatMap((a) => Object.entries(a.routes ?? {}))
    .find(([p]) => p === k || (p.endsWith('*') && k.startsWith(p.slice(0, -1))))?.[1];
}
