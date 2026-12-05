// The join service: a hosted customer's Mac claims the server it was invited to, with no step by the owner.
// An invitation (an email and a GitHub handle) comes from the owner (the `hosted` workflow, action onboard) or from a
// paid sign-up (watch.mjs); it is kept in the hosted bucket, never in the repo. The code is public, so the customer's
// agent clones it with no step of ours and runs infra/hosted/join.sh, which signs them in to GitHub with dojo's
// sign-in app and no scopes (GitHub's device flow): a token that proves who they are and can reach nothing else. This
// asks GitHub whose it is and forgets it. The invited account claims a name (their address): matched by GitHub's numeric
// user id, kept at invite time, since a handle can be renamed and registered again by someone else. The claim
// joins the customer list, and the hosted workflow is dispatched to make their server. Their Mac then asks for its S3
// keys with the claim secret it chose, and gets them straight from IAM: neither the owner nor any store holds them.
// Each step leaves a content-free event the owner reads (src/hosted/telemetry.ts has the format).
import { CreateAccessKeyCommand, DeleteAccessKeyCommand, ListAccessKeysCommand } from '@aws-sdk/client-iam';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { lookup } from 'node:dns/promises';
import { HANDLE, invitedAccount, noticeKey } from './rules.mjs';
import {
  BUCKET,
  address,
  dispatch,
  editList,
  event,
  fail,
  iam,
  missing,
  param,
  read,
  s3,
  sha,
  write,
  writeIf,
} from './store.mjs';
import { billing, cancel, payment, reprice } from './billing.mjs';
import { instances, paid, watch } from './watch.mjs';

// A name is a DNS label directly under the operator's zone: lowercase, 3 to 24 characters, not one the operator keeps
// for itself (the service's, and the common names a company's own site and mail use).
const NAME = /^[a-z][a-z0-9-]{1,22}[a-z0-9]$/;
const NAMING = 'a name is 3 to 24 lowercase letters, digits or hyphens, starting with a letter';
const RESERVED = new Set(
  `www api app apps mcp join admin dojo mail email smtp imap mx ns ns1 ns2 status auth sso oauth login signin signup
  account accounts billing pay payments checkout docs doc help support blog news about team jobs careers legal privacy
  terms security press media shop store home web dev staging test beta demo cdn static assets img images files download
  downloads console dashboard portal cloud server hosted ops internal root owner robot robotdojo miyagi git ci hooks
  webhooks community forum events`.split(/\s+/),
);
const named = (n) => NAME.test(String(n)) && !RESERVED.has(n);
const CLAIM = /^[0-9a-f]{64}$/; // the claim secret join.sh makes: 32 random bytes, hex
const TOKEN = /^gho_[A-Za-z0-9]{36,251}$/; // an OAuth app's token, as GitHub's device flow gives join.sh

/** Whose GitHub token this is ({login, id}), asked of GitHub itself; the token is used for this one request and kept
 * nowhere. Only a token with no scopes is taken (GitHub lists them on every answer), so nobody hands over one that
 * reaches their code. */
export async function githubLogin(token, fetcher = fetch) {
  const r = await fetcher('https://api.github.com/user', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'dojo-join' },
  });
  if (!r.ok) throw fail(401, 'GitHub did not accept that sign-in; run join.sh again');
  if ((r.headers.get('x-oauth-scopes') ?? '').trim())
    throw fail(400, 'send a sign-in with no scopes: run join.sh again');
  const u = await r.json();
  return { login: String(u.login).toLowerCase(), id: u.id };
}

/** The numeric id of the GitHub account a handle names today (public, so no token): what a claim is matched on. */
export async function githubId(handle, fetcher = fetch) {
  const r = await fetcher(`https://api.github.com/users/${encodeURIComponent(handle)}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'dojo-join' },
  });
  if (!r.ok) throw fail(400, `no GitHub account ${handle} (GitHub answered ${r.status})`);
  return (await r.json()).id;
}

/** The name is free: well formed, not reserved, never used (the bucket keeps every old customer's shares), and no
 * address in the zone yet. */
async function free(name, list) {
  if (!named(name)) throw fail(400, NAMING);
  const used = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `customers/${name}/`, MaxKeys: 1 }));
  const inDns = await lookup(address(name)).then(Boolean, () => false); // an address the operator already uses
  if (list.some((c) => c.id === name) || used.KeyCount || inDns)
    throw fail(409, `${name} is taken; choose another name`);
}

const record = (id) => ({ id, bucket: BUCKET, url: `https://${address(id)}` });

/** The invited account claims its name, once; asking again with the same claim secret answers the same. The invitation
 * is spent first, written only over the copy read, so of two claims at once only one gets a server. `id` is the signed-in
 * account's numeric id; only the operator's direct invoke (a trial's fictional handle) has none. */
export async function claim(login, name, secret, id) {
  // An account with no invitation signs up: one unpaid server per account, until it pays (settle) or a day passes.
  const held = (await read(`invites/${login}.json`)) ?? (await signUp(login, id));
  if (!invitedAccount(held.body, id)) throw fail(403, 'this GitHub account cannot claim that invitation');
  if (held.body.id) {
    if (held.body.claim !== sha(secret)) throw fail(409, 'already joined; on a new Mac, use your recovery file');
    return record(held.body.id);
  }
  await free(name, (await read('customers.json'))?.body ?? []);
  const spent = { ...held.body, id: name, claim: sha(secret), at: new Date().toISOString() };
  if (!(await writeIf(`invites/${login}.json`, spent, held))) throw fail(409, 'busy; run join.sh again');
  const { subscription, by } = held.body; // a paid sign-up's, which the watch follows (watch.mjs, billing)
  const unpaid = by === 'signup' && { unpaid: spent.at, suspended: spent.at, github: login }; // made stopped
  const joined = async (list) => {
    await free(name, list); // checked again on the list as written: another may have taken the name meanwhile
    return [...list, { id: name, ...(subscription && { subscription }), ...unpaid }];
  };
  await editList(joined).catch(async (e) => {
    await write(`invites/${login}.json`, held.body); // the name was not theirs after all: the invitation is unspent
    throw e;
  });
  await write(`claims/${name}.json`, { claim: sha(secret) });
  await event(name, 'claim', 'finished');
  await dispatch().then(
    () => event(name, 'provision', 'started'),
    (e) => event(name, 'provision', 'failed', e.message),
  );
  return record(name);
}

/** A sign-up's own invitation: the account that signed in, by its id, with nothing paid yet. */
async function signUp(login, id) {
  await write(`invites/${login}.json`, {
    github: login,
    github_id: id,
    invited_at: new Date().toISOString(),
    by: 'signup',
  });
  await event(null, 'invite-signup', 'finished');
  return read(`invites/${login}.json`);
}

/** Their server starts once the GitHub account that signed up has paid on the page join.sh opens. */
export async function settle(id, secret) {
  await holder(id, secret);
  const c = ((await read('customers.json'))?.body ?? []).find((e) => e.id === id);
  if (!c?.unpaid) return { paid: true };
  const subscription = await payment(c.github);
  if (!subscription) throw Object.assign(fail(402, 'subscribe to start your server'), { github: c.github });
  await editList((list) => list.map((e) => (e.id === id ? { ...e, subscription, unpaid: undefined } : e)));
  await billing({ ...c, subscription }, (await instances())[id], new Date()); // starts it: paid, and stopped
  await event(id, 'billing', 'paid');
  return { paid: true };
}

/** The customer's own request (their Mac holds the claim secret, and so does their recovery file). */
async function holder(id, secret) {
  const c = await read(`claims/${id}.json`);
  if (!c || c.body.claim !== sha(secret)) throw fail(403, 'not your server');
}

/** They asked to leave: their payment ends and everything of theirs is deleted (infra/hosted/leave.sh), with no step
 * by the owner. */
export async function leave(id, secret) {
  await holder(id, secret);
  const sub = ((await read('customers.json'))?.body ?? []).find((e) => e.id === id)?.subscription;
  const cancelled = !sub || (await cancel(sub));
  await event(id, 'leave', cancelled ? 'started' : 'cancel failed');
  await dispatch({ action: 'leave', customer: id }).catch((e) => {
    throw fail(503, `could not start the deletion (${e.message}); the operator sees this and deletes it by hand`);
  });
  return {
    leaving: id,
    deleted: 'within the hour: server, disk, address, everything in the bucket; the key in 7 days',
    cancelled,
  };
}

/** They accepted the size their agent offered (offer.json): their price moves first, so they never get a size they are
 * not paying for, then their server (infra/hosted/resize.sh, which restarts it once their Mac answers). */
export async function accept(id, secret) {
  await holder(id, secret);
  const c = ((await read('customers.json'))?.body ?? []).find((e) => e.id === id);
  const o = (await read(noticeKey(id, 'offer.json')))?.body;
  if (!c || !o?.type_to || o.accepted) throw fail(409, 'no new size is offered');
  if (c.subscription) await reprice(c.subscription, o.type_to);
  await dispatch({ action: 'resize', customer: id, size: o.type_to });
  await write(noticeKey(id, 'offer.json'), { ...o, accepted: new Date().toISOString() });
  await event(id, 'resize', 'accepted');
  return { resizing: o.type_to, usd: o.usd_to };
}

/** The Mac's S3 keys, made now for whoever holds the claim secret; an earlier pair (a lost answer) is replaced. */
export async function keys(id, secret) {
  await holder(id, secret);
  const UserName = `dojo-${id}-mac`;
  let old;
  try {
    old = (await iam.send(new ListAccessKeysCommand({ UserName }))).AccessKeyMetadata;
  } catch (e) {
    if (missing(e)) return { waiting: 'your server is being made' };
    throw e;
  }
  for (const k of old) await iam.send(new DeleteAccessKeyCommand({ UserName, AccessKeyId: k.AccessKeyId }));
  const k = (await iam.send(new CreateAccessKeyCommand({ UserName }))).AccessKey;
  await event(id, 'keys', 'finished');
  // The product's Google sign-in app (a desktop client: Google treats its secret as public), for their Mac and server.
  const google = {
    id: await param('Google desktop OAuth client ID'),
    secret: await param('Google desktop OAuth client secret'),
  };
  return { ...record(id), key_id: k.AccessKeyId, key_secret: k.SecretAccessKey, google };
}

/** Invite a customer: their invitation in the bucket, which their GitHub sign-in claims a server with. The repo is public,
 * so nothing at GitHub changes; one who joined is left be. */
export async function invite(email, handle, by = 'owner', subscription) {
  const g = String(handle ?? '').toLowerCase();
  if (!HANDLE.test(g) || !/^[^@\s]+@[^@\s]+$/.test(email ?? ''))
    throw fail(400, 'an invitation needs an email and a GitHub handle');
  const had = await read(`invites/${g}.json`);
  if (had?.body.id) return { invited: 'already joined' };
  // An invitation from before ids were kept gets one now, keeping what it held.
  if (!had?.body.github_id)
    await write(`invites/${g}.json`, {
      ...had?.body,
      email,
      github: g,
      github_id: await githubId(g),
      invited_at: new Date().toISOString(),
      by,
      ...(subscription && { subscription }),
    });
  await event(null, `invite-${by}`, 'finished');
  return { invited: "they paste this repo's link into Claude Code on their Mac" };
}

/** Function URL: POST /claim {github_token, name, claim}, /keys, /paid, /resize and /leave {id, claim}. A claim's token is
 * an identity-only GitHub sign-in: GitHub says whose it is, and only the invited login's claims. A direct invoke (IAM, the
 * operator's own test) sends {trial: {github, name, claim}}: the same claim, for a fictional handle no token can prove;
 * the hosted workflow sends {invite: {email, github}}, {signups: true} and {dispatch: true}; EventBridge runs the watch every 5 minutes. */
export async function handler(e) {
  if (e.trial) return claim(e.trial.github, e.trial.name, e.trial.claim);
  if (e.invite) return invite(e.invite.email, e.invite.github).catch((err) => ({ error: err.message }));
  if (e.signups) return paid(invite, true); // the owner's read-only look at Stripe: what would be invited
  // The owner's check that this service can start the hosted workflow: it starts `list`, which only reads.
  if (e.dispatch)
    return dispatch({ action: 'list' }).then(
      () => ({ dispatched: 'list' }),
      (err) => ({ error: err.message }),
    );
  if (e.source === 'aws.events') return watch(invite);
  const route = e.requestContext?.http?.method === 'POST' ? e.rawPath : '';
  try {
    const b = wellFormed(route, e);
    if (route === '/claim') {
      const who = await githubLogin(b.github_token);
      return reply(200, await claim(who.login, b.name, b.claim, who.id));
    }
    if (route === '/keys') return reply(200, await keys(b.id, b.claim));
    if (route === '/paid') return reply(200, await settle(b.id, b.claim));
    if (route === '/resize') return reply(200, await accept(b.id, b.claim));
    return reply(200, await leave(b.id, b.claim));
  } catch (err) {
    // Only the function's own log holds a refusal or failure (its kind, never who): the public URL must not let anyone
    // make the service write to the bucket. The owner reads them with infra/hosted/telemetry.sh.
    console.error(err.status ? `refused ${route} http-${err.status}` : err);
    const error = err.status ? err.message : 'the join service failed; try again soon';
    return reply(err.status ?? 500, { error, ...(err.github && { pay: err.github }) });
  }
}

/** The request's body, when its route and fields have the shapes join.sh sends; anything else is refused before the
 * service asks GitHub, IAM or the bucket anything. */
function wellFormed(route, e) {
  if (!['/claim', '/keys', '/paid', '/resize', '/leave'].includes(route))
    throw fail(400, 'POST /claim, /keys, /paid, /resize or /leave');
  let b;
  try {
    b = JSON.parse((e.isBase64Encoded ? Buffer.from(e.body ?? '', 'base64').toString() : e.body) || '{}');
  } catch {
    throw fail(400, 'the body is not JSON');
  }
  const name = route === '/claim' ? b?.name : b?.id;
  if (!named(name)) throw fail(400, NAMING);
  if (!CLAIM.test(String(b.claim))) throw fail(400, 'a claim secret is 64 hex characters');
  if (route === '/claim' && !TOKEN.test(String(b.github_token)))
    throw fail(400, "that is not dojo's GitHub sign-in; run join.sh again");
  return b;
}

const reply = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
