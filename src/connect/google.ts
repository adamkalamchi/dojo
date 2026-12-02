// Connect or reconnect a Google account from the user's own browser; nothing passes through chat. The owner's Mac asks
// their server (authenticated) for a one-time link and Google sends the browser back to the server. A hosted customer's
// Mac signs in on its own (connectHere): Google's flow for desktop apps, back to a loopback address with PKCE, so the
// code is traded on their Mac and the refresh token goes to their server sealed. Either way the account must be the
// one asked for.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parse } from '../index/types.ts';
import { putSsmSecret, secret } from '../secrets.ts';
import { forget } from '../sources/api/google.ts';

const SCOPES = [
  'openid',
  'email',
  'profile',
  ...[
    'gmail.readonly',
    'gmail.send',
    'gmail.compose',
    'gmail.labels',
    'gmail.settings.basic',
    'gmail.settings.sharing',
    'calendar',
    'contacts',
    'drive',
    'documents',
    'spreadsheets',
    'presentations',
  ].map((s) => `https://www.googleapis.com/auth/${s}`),
];
const TTL = 15 * 60_000;
const pending = new Map<string, { account: string; until: number }>();

export const redirectUri = (base: string) => `${base.replace(/\/$/, '')}/auth/google/callback`;
export const client = () => ({
  id: secret('GOOGLE_CLIENT_ID', 'Google OAuth client ID'),
  sec: secret('GOOGLE_CLIENT_SECRET', 'Google OAuth client secret'),
});

/** Google's sign-in page, coming back to `redirect` with `state`; `ask` says what the sign-in is for. */
export function signInUrl(redirect: string, state: string, ask: Record<string, string>): string {
  const { id } = client();
  if (!id) throw new Error('google: GOOGLE_CLIENT_ID is missing');
  const q = new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: 'code', state, ...ask });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

/** Offline access, for one account, to everything dojo reads. */
const consent = (account: string) => ({
  access_type: 'offline',
  prompt: 'consent',
  scope: SCOPES.join(' '),
  login_hint: account,
});

/** A single-use consent link for one account, valid 15 minutes. */
export function connectLink(base: string, account: string): string {
  const state = randomBytes(24).toString('hex');
  pending.set(state, { account: account.toLowerCase(), until: Date.now() + TTL });
  return signInUrl(redirectUri(base), state, consent(account));
}

/** The verified email in a Google ID token; it came straight from Google over TLS, so its signature is not rechecked. */
export const emailOf = (idToken?: string) => {
  const c = parse(Buffer.from(idToken?.split('.')[1] ?? '', 'base64url').toString());
  return c?.email_verified === true ? String(c.email ?? '').toLowerCase() : '';
};

/** Trade a code from Google's redirect for its tokens. */
export async function googleCode(form: Record<string, string>, fetcher = fetch) {
  const { id, sec } = client();
  const r = await fetcher('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: id ?? '',
      client_secret: sec ?? '',
      ...form,
    }),
  });
  return { ...((await r.json()) as { refresh_token?: string; id_token?: string; error?: string }), status: r.status };
}

/** The refresh token a code brings, when the account signed in is the one asked for. */
async function refreshToken(account: string, form: Record<string, string>, fetcher: typeof fetch): Promise<string> {
  const j = await googleCode(form, fetcher);
  if (!j.refresh_token) throw new Error(`No refresh token from Google (${j.error ?? j.status}).`);
  const got = emailOf(j.id_token);
  if (got !== account)
    throw new Error(`You signed in as ${got || 'an unknown account'}, not ${account}. Nothing was saved.`);
  return j.refresh_token;
}

/** Finish a connect: the state must be live and the signed-in account must be the one asked for. */
export async function finishConnect(
  base: string,
  q: URLSearchParams,
  store = putSsmSecret,
  fetcher = fetch,
): Promise<string> {
  const p = pending.get(q.get('state') ?? '');
  pending.delete(q.get('state') ?? '');
  if (!p || p.until < Date.now())
    throw new Error('This link expired or was already used. Run the connect command again.');
  if (q.get('error')) throw new Error(`Google said: ${q.get('error')}`);
  const token = await refreshToken(p.account, { code: q.get('code') ?? '', redirect_uri: redirectUri(base) }, fetcher);
  await store(`Google OAuth refresh token (${p.account})`, token);
  forget(p.account);
  return p.account;
}

/** On a hosted customer's Mac: sign in through their browser and back to this Mac; the account's refresh token. */
export async function connectHere(account: string, open: (url: string) => void, fetcher = fetch): Promise<string> {
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(24).toString('hex');
  let answered: (q: URLSearchParams) => void = () => {};
  const back = new Promise<URLSearchParams>((resolve) => (answered = resolve));
  const server = createServer((req, res) => {
    const q = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
    if (q.get('state') !== state) return void res.writeHead(404).end(); // a stray request (a favicon), not Google
    res.end('Signed in. You can close this tab and go back to Claude.');
    answered(q);
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  open(signInUrl(redirect, state, { ...consent(account), code_challenge: challenge, code_challenge_method: 'S256' }));
  const q = await back.finally(() => server.close());
  if (q.get('error')) throw new Error(`Google said: ${q.get('error')}`);
  const form = { code: q.get('code') ?? '', redirect_uri: redirect, code_verifier: verifier };
  return refreshToken(account.toLowerCase(), form, fetcher);
}
