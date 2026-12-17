import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Sql } from '../index/db.ts';
import { ingestLines, onPrompt, onSessionStart, onStop, onSubagentStart, type Ctx } from '../hooks/handlers.ts';
import { buildServer } from './server.ts';
import { oauth, sameSecret } from './oauth.ts';
import { connectLink, finishConnect } from '../connect/google.ts';
import { type paths as Paths, publicUrl, reportZone } from '../config.ts';
import { appRoute } from '../apps.ts';
import { keepBytes } from '../act/keep.ts';
import { active } from '../hosted/telemetry.ts';

type P = ReturnType<typeof Paths>;

const MAX_BODY = 20 * 1024 * 1024;
const HOOK_JS = readFileSync(new URL('../../hooks/dojo-hook.mjs', import.meta.url));

export const authorized = (req: IncomingMessage, token: string) =>
  sameSecret(String(req.headers.authorization ?? ''), `Bearer ${token}`);

const pathOf = (req: IncomingMessage) => (req.url ?? '').split('?')[0];

export const json = (res: ServerResponse, status: number, v: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));

/** Stateless MCP over HTTP: a fresh server+transport per request, one shared database. */
async function mcp(server: McpServer, req: IncomingMessage, res: ServerResponse, body: unknown) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

const HOOKS: Record<string, (c: Ctx, body: any) => Promise<unknown>> = {
  '/hook/session-start': async (c, b) => ({ context: await onSessionStart(c, b) }),
  '/hook/prompt': async (c, b) => ({ context: await onPrompt(c, b) }),
  '/hook/stop': (c, b) => onStop(c, b),
  '/hook/subagent-start': async (c, b) => ({ context: await onSubagentStart(c, b) }),
  '/ingest': async (c, b) => ({ added: await ingestLines(c, b) }),
  '/keep': async (c, b) => ({ result: await keepBytes(c.archive, b) }),
  '/auth/google/link': async (_c, b) => ({ url: connectLink(publicUrl(), String(b.account ?? '')) }),
};

const page = (msg: string) =>
  `<!doctype html><meta charset="utf-8"><title>Dojo</title><body style="font:16px system-ui;margin:40px">${msg.replace(/[<>&]/g, '')}</body>`;

type Auth = ReturnType<typeof oauth>;

/** Google's redirect lands here with no bearer token; the one-time state is what authorizes it: an MCP sign-in, else a connect. */
async function googleCallback(req: IncomingMessage, res: ServerResponse, auth: Auth) {
  const q = new URL(req.url ?? '', 'http://x').searchParams;
  const back = await auth.finish(q);
  if (back) return void res.writeHead(302, { location: back }).end();
  try {
    const account = await finishConnect(publicUrl(), q);
    res.writeHead(200, { 'content-type': 'text/html' }).end(page(`Connected ${account}. You can close this tab.`));
  } catch (e) {
    res.writeHead(400, { 'content-type': 'text/html' }).end(page((e as Error).message));
  }
}

/** A hosted customer's sign-in form (oauth.ts keyPage) is back: on to the client, the form again for a wrong key, or
 * nowhere for a stale form. */
async function keySignIn(req: IncomingMessage, res: ServerResponse, auth: Auth, key: string) {
  const back = auth.finishKey(new URLSearchParams((await readRaw(req, 4096)).toString()), key);
  if (back?.to) return void res.writeHead(302, { location: back.to }).end();
  const expired = page('This sign-in expired. Start it again in Claude.');
  res.writeHead(back ? 200 : 400, { 'content-type': 'text/html' }).end(back?.page ?? expired);
}

export async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    if ((size += (c as Buffer).length) > max) throw new Error('too_large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function dispatch(sql: Sql, p: P, req: IncomingMessage, res: ServerResponse) {
  const url = pathOf(req);
  let body: unknown;
  try {
    const b = await readRaw(req, MAX_BODY);
    body = b.length ? JSON.parse(b.toString('utf8')) : undefined;
  } catch (e) {
    return json(res, (e as Error).message === 'too_large' ? 413 : 400, { error: 'invalid_json' });
  }
  active();
  reportZone(p.home, req.headers['x-dojo-zone']);
  if (url === '/mcp') return mcp(buildServer(sql, p, req.headers.host), req, res, body);
  const h = HOOKS[url];
  if (!h) return json(res, 404, { error: 'not_found' });
  json(res, 200, await h({ sql, archive: p.archive, home: p.home }, body ?? {}));
}

/** One process owns the derived database; every client (MCP and hooks) connects here. A hosted server's token can
 * change while it runs (the customer's Mac sends it), so it is read per request. */
export function listen(sql: Sql, p: P, o: { port: number; host: string; token: () => string }) {
  let auth: Auth | undefined;
  const a = () => (auth ??= oauth(p.home, publicUrl()));
  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const path = pathOf(req),
      app = appRoute(req.method, path);
    const runApp = () => app!.run(req, res, { sql, home: p.home, token: o.token() });
    if (path === '/health') return void res.writeHead(200).end('ok');
    if (req.method === 'GET' && path === '/auth/google/callback') return googleCallback(req, res, a());
    if (req.method === 'POST' && path === '/authorize/key') return keySignIn(req, res, a(), o.token());
    if (a().routes(path)) return a().handle(req, res);
    if (app?.public) return runApp();
    if (req.method === 'GET' && path === '/hook.mjs')
      return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(HOOK_JS); // public: a cloud setup script fetches it
    // The server token opens everything; a signed-in connector's token opens only /mcp.
    if (!authorized(req, o.token()) && !(path === '/mcp' && (await a().verify(req))))
      return void res.writeHead(401, path === '/mcp' ? { 'www-authenticate': a().challenge } : {}).end();
    if (app) return runApp();
    if (req.method !== 'POST') return void res.writeHead(405).end();
    return dispatch(sql, p, req, res);
  };
  // A request that fails (no public address configured yet, a bug) answers 500; the service keeps serving the rest.
  const http = createServer((req, res) =>
    route(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
    }),
  );
  return new Promise<typeof http>((resolve) => http.listen(o.port, o.host, () => resolve(http)));
}
