// Sign-in for MCP clients that cannot hold a static token: a claude.ai connector (any Claude account, so the
// phone and cloud sessions too) or any app that speaks MCP's standard OAuth. The SDK's router serves discovery,
// registration, /authorize and /token; /authorize sends the browser to Google, and only the owner's accounts
// (DOJO_GOOGLE_ACCOUNTS) get a code. A hosted customer's server signs in with its own key instead: the operator's
// Google sign-in app is a desktop one, which can come back only to the customer's Mac, never to their server.
// Tokens are random, stored only as hashes in <home>/oauth.json.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import express from 'express';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull as Client, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { client as google, emailOf, googleCode, redirectUri, signInUrl } from '../connect/google.ts';
import { parse } from '../index/types.ts';
import { secret } from '../secrets.ts';

const ACCESS_S = 24 * 3600;
const REFRESH_S = 180 * 24 * 3600; // rolling: each use trades it for a new one
const MAX_CLIENTS = 100;
type Grant = { kind: 'access' | 'refresh'; client: string; exp: number };
type Waiting = { client: string; params: AuthorizationParams; until: number };

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const list = (s?: string) =>
  (s ?? '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
const bare = (u: string) => u.replace(/#.*$/, '').replace(/\/$/, '');
const live = (m: Map<string, Waiting>, k: string, client: string) => {
  const w = m.get(k);
  return w && w.until >= Date.now() && w.client === client ? w : undefined;
};

/** A code may go only to Claude's connector callback (or full addresses the owner adds) or to this machine. */
export function allowedRedirect(uri: string): boolean {
  const u = URL.parse(uri);
  if (!u || !['http:', 'https:'].includes(u.protocol)) return false;
  if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
  const ok = list(
    process.env.DOJO_OAUTH_REDIRECTS ??
      'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback',
  );
  return !u.search && !u.hash && ok.includes(u.href.toLowerCase());
}

/** Registered clients and live tokens, on disk; expired tokens and the oldest idle clients beyond the cap drop on save. */
export function grants(file: string) {
  const db: { clients: Record<string, Client>; tokens: Record<string, Grant> } = (existsSync(file) &&
    parse(readFileSync(file, 'utf8'))) || { clients: {}, tokens: {} }; // none on the first run
  const save = () => {
    for (const [k, g] of Object.entries(db.tokens)) if (g.exp < now()) delete db.tokens[k];
    const held = new Set(Object.values(db.tokens).map((g) => g.client));
    const idle = Object.values(db.clients)
      .filter((c) => !held.has(c.client_id))
      .sort((a, b) => (a.client_id_issued_at ?? 0) - (b.client_id_issued_at ?? 0));
    for (const c of idle.slice(0, Math.max(0, Object.keys(db.clients).length - MAX_CLIENTS)))
      delete db.clients[c.client_id];
    writeFileSync(`${file}.tmp`, JSON.stringify(db), { mode: 0o600 });
    renameSync(`${file}.tmp`, file); // a crash mid-write never signs every connector out
  };
  const issue = (client: string): OAuthTokens => {
    const [access, refresh] = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
    db.tokens[hash(access)] = { kind: 'access', client, exp: now() + ACCESS_S };
    db.tokens[hash(refresh)] = { kind: 'refresh', client, exp: now() + REFRESH_S };
    save();
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_S, refresh_token: refresh };
  };
  /** Take (or, for access, read) the live grant of this kind for this token and client. */
  const use = (token: string, kind: Grant['kind'], client?: string) => {
    const g = db.tokens[hash(token)];
    if (!g || g.kind !== kind || g.exp < now() || (client && g.client !== client))
      throw kind === 'access'
        ? new InvalidTokenError('token expired or unknown')
        : new InvalidGrantError('refresh token expired or unknown');
    if (kind === 'refresh') delete db.tokens[hash(token)];
    return g;
  };
  return { db, save, issue, use };
}

/** Registration takes only clients whose every redirect is allowed. */
const clients = (g: ReturnType<typeof grants>): OAuthServerProvider['clientsStore'] => ({
  getClient: (id) => g.db.clients[id],
  registerClient: (c) => {
    if (!c.redirect_uris.every((u) => allowedRedirect(String(u))))
      throw new InvalidClientMetadataError('redirect_uri not allowed');
    g.db.clients[(c as Client).client_id] = c as Client;
    g.save();
    return c as Client;
  },
});

/** This authorization, remembered under a fresh state for 15 minutes while the user signs in. */
function remember(waiting: Map<string, Waiting>, client: string, params: AuthorizationParams) {
  const state = randomBytes(24).toString('hex');
  for (const [k, w] of waiting) if (w.until < Date.now()) waiting.delete(k);
  waiting.set(state, { client, params, until: Date.now() + 15 * 60_000 });
  return state;
}

/** A hosted server's sign-in page: the customer pastes their dojo key, which their Mac put on their clipboard. */
const keyPage = (state: string, wrong = false) =>
  `<!doctype html><meta charset="utf-8"><title>Dojo</title><form method="post" action="/authorize/key" style="font:16px system-ui;margin:40px">${wrong ? "That is not this dojo's key. Ask Claude Code to copy it again, then paste it here.<br><br>" : ''}Your dojo key (Claude Code put it on your clipboard)<br><input type="password" name="key" autofocus> <input type="hidden" name="state" value="${state}"><button>Sign in</button></form>`;

/** Equal secrets, compared in constant time. */
export const sameSecret = (a: string, b: string) =>
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function provider(home: string, base: string, resource: string) {
  const g = grants(join(home, 'oauth.json'));
  const waiting = new Map<string, Waiting>(); // Google sign-ins in flight, by our state
  const codes = new Map<string, Waiting>(); // codes handed back, not yet traded
  const p: OAuthServerProvider = {
    clientsStore: clients(g),
    async authorize(client, params, res) {
      if (params.resource && bare(params.resource.href) !== resource)
        throw new InvalidTargetError(`this server is ${resource}`);
      const state = remember(waiting, client.client_id, params);
      if (process.env.DOJO_S3_PREFIX) return void res.type('html').send(keyPage(state));
      if (!google().id) throw new ServerError('Google sign-in is not configured');
      res.redirect(signInUrl(redirectUri(base), state, { scope: 'openid email', prompt: 'select_account' }));
    },
    challengeForAuthorizationCode: async (client, code) =>
      live(codes, code, client.client_id)?.params.codeChallenge ??
      Promise.reject(new InvalidGrantError('code expired or unknown')),
    async exchangeAuthorizationCode(client, code, _verifier, uri) {
      const w = live(codes, code, client.client_id);
      codes.delete(code);
      if (!w || (uri && uri !== w.params.redirectUri)) throw new InvalidGrantError('code expired or unknown');
      return g.issue(client.client_id);
    },
    exchangeRefreshToken: async (client, refresh) => (
      g.use(refresh, 'refresh', client.client_id),
      g.issue(client.client_id)
    ),
    async verifyAccessToken(token) {
      const t = g.use(token, 'access');
      return { token, clientId: t.client, scopes: [], expiresAt: t.exp, resource: new URL(resource) };
    },
  };
  return { p, waiting, codes };
}

/** The browser goes back to the client: with a code when the sign-in proved the owner, else with why not. */
function grant(s: ReturnType<typeof provider>, w: Waiting, denied: string): string {
  const back = new URL(w.params.redirectUri);
  if (w.params.state) back.searchParams.set('state', w.params.state);
  const code = randomBytes(32).toString('hex');
  if (!denied) s.codes.set(code, { ...w, until: Date.now() + 5 * 60_000 });
  const why = denied ? { error: 'access_denied', error_description: denied } : { code };
  for (const [k, v] of Object.entries(why)) back.searchParams.set(k, v);
  return back.href;
}

/** The sign-in this state started, taken once; undefined when the state is not ours. */
function take(s: ReturnType<typeof provider>, state: string | null) {
  const w = s.waiting.get(state ?? '');
  s.waiting.delete(state ?? '');
  return w;
}

/** Google is back from a sign-in we started: a code for the owner, access_denied for anyone else. */
async function finish(s: ReturnType<typeof provider>, base: string, q: URLSearchParams, fetcher = fetch) {
  const w = take(s, q.get('state'));
  if (!w) return undefined;
  const signedIn = w.until >= Date.now() && !q.get('error');
  const form = { code: q.get('code') ?? '', redirect_uri: redirectUri(base) };
  const token = signedIn ? await googleCode(form, fetcher).catch(() => null) : null; // a failed exchange is a sign-in that did not finish
  const email = token ? emailOf(token.id_token) : '';
  const ok = email && list(secret('DOJO_GOOGLE_ACCOUNTS', 'Dojo Google accounts')).includes(email);
  return grant(s, w, ok ? '' : email ? `${email} is not the owner of this dojo` : 'sign-in did not finish');
}

/** A hosted customer signed in with their dojo key: on to the client when it is this server's; a wrong one (a stale
 * clipboard, most often) gets the form again with why, since the client would only say it could not connect. */
function finishKey(s: ReturnType<typeof provider>, form: URLSearchParams, key: string) {
  const state = form.get('state') ?? '',
    w = s.waiting.get(state);
  if (!w || w.until < Date.now()) return undefined;
  const ok = !!key && sameSecret(form.get('key')?.trim() ?? '', key); // a server without its key yet takes none
  return ok ? { to: grant(s, take(s, state)!, '') } : { page: keyPage(state, true) };
}

/** The sign-in endpoints, mounted on the plain HTTP server, and a check for the tokens they issue. */
export function oauth(home: string, base: string) {
  const root = bare(base),
    resource = `${root}/mcp`;
  const s = provider(home, root, resource);
  const app = express().set('trust proxy', 'loopback'); // Caddy, on this machine, passes the caller's address
  app.use(
    mcpAuthRouter({
      provider: s.p,
      issuerUrl: new URL(root),
      resourceServerUrl: new URL(resource),
      resourceName: 'Dojo',
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  ); // a connector's secret must outlive its refresh token
  return {
    routes: (path: string) =>
      ['/authorize', '/token', '/register'].includes(path) || path.startsWith('/.well-known/oauth-'),
    handle: (req: IncomingMessage, res: ServerResponse) => void app(req as express.Request, res as express.Response),
    challenge: `Bearer resource_metadata="${getOAuthProtectedResourceMetadataUrl(new URL(resource))}"`,
    finish: (q: URLSearchParams, fetcher = fetch) => finish(s, root, q, fetcher),
    finishKey: (form: URLSearchParams, key: string) => finishKey(s, form, key),
    verify: (req: IncomingMessage) =>
      s.p.verifyAccessToken(String(req.headers.authorization ?? '').replace(/^Bearer /, '')).then(
        () => true,
        () => false,
      ),
  };
}
