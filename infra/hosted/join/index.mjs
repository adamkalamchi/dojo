// The join service: a hosted customer's Mac claims a server with what they paid for, with no step by the owner.
// A customer pays first, on the operator's payment page; the page Stripe sends them to afterwards shows their checkout
// session's id, which only the payer sees. Their agent clones this public repo and runs infra/hosted/join.sh with a
// name and that id: this asks Stripe that the checkout is complete and its subscription live, and the paid checkout,
// with the email they paid with, is who they are. The owner's test users pay nothing: they get an invite code instead
// (invite). Either is spent once, on the first claim, and kept only as its hash. The claim joins the customer list, and
// the hosted workflow is dispatched to make their server. Their Mac then asks for its S3 keys with the claim secret it
// chose, and gets them straight from IAM: neither the owner nor any store holds them.
// Each step leaves a content-free event the owner reads (src/hosted/telemetry.ts has the format).
import { CreateAccessKeyCommand, DeleteAccessKeyCommand, ListAccessKeysCommand } from '@aws-sdk/client-iam';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import { noticeKey } from './rules.mjs';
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
  tellOwner,
  write,
  writeIf,
} from './store.mjs';
import { bought, cancel, reprice } from './billing.mjs';
import { newestRelease, watch } from './watch.mjs';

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
const named = (n) => typeof n === 'string' && NAME.test(n) && !RESERVED.has(n); // String(undefined) would pass
const taken = (n) => `${n} is taken; choose another name`;
const naming = (n) => (typeof n === 'string' && NAME.test(n) ? taken(n) : NAMING); // why named() refused it
const CLAIM = /^[0-9a-f]{64}$/; // the claim secret join.sh makes: 32 random bytes, hex
const CHECKOUT = /^cs_(live|test)_[A-Za-z0-9]{10,250}$/; // a Stripe Checkout session's id, as the after-payment page shows it
const CODE = /^dojo_[0-9a-f]{32}$/; // an owner's invite code (invite)

/** The name is free: well formed, not reserved, never used (the bucket keeps every old customer's shares), and no
 * address in the zone yet. */
async function free(name, list) {
  if (!named(name)) throw fail(400, naming(name));
  const used = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `customers/${name}/`, MaxKeys: 1 }));
  const inDns = await lookup(address(name)).then(Boolean, () => false); // an address the operator already uses
  if (list.some((c) => c.id === name) || used.KeyCount || inDns) throw fail(409, taken(name));
}

const record = (id) => ({ id, bucket: BUCKET, url: `https://${address(id)}` });

/** A paid checkout or an invite code claims its name, once; asking again with the same claim secret answers the same.
 * The pass is spent first, written only over the copy read, so of two claims at once only one gets a server. */
export async function claim(pass, name, secret) {
  const key = `invites/${sha(pass)}.json`;
  const held = (await read(key)) ?? (await paidFor(pass, key));
  if (held.body.id) {
    if (held.body.claim !== sha(secret)) throw fail(409, 'already joined; on a new Mac, use your recovery file');
    return record(held.body.id);
  }
  await free(name, (await read('customers.json'))?.body ?? []);
  const spent = { ...held.body, id: name, claim: sha(secret), at: new Date().toISOString() };
  if (!(await writeIf(key, spent, held))) throw fail(409, 'busy; run join.sh again');
  const { subscription } = held.body; // a paid checkout's, which the watch follows (billing.mjs); none for an invite code
  // Pinned to the release it starts on, so a later apply moves it only when the watch finds it away. GitHub not answering:
  // unpinned, which starts on the newest too, and the watch pins it on its next pass.
  const release = (await newestRelease().catch(() => null))?.newest.version;
  const joined = async (list) => {
    await free(name, list); // checked again on the list as written: another may have taken the name meanwhile
    return [...list, { id: name, ...(release && { release }), ...(subscription && { subscription }) }];
  };
  await editList(joined).catch(async (e) => {
    await write(key, held.body); // the name was not theirs after all: the pass is unspent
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

/** A checkout's invitation, made on its first claim once Stripe says it bought a live subscription; an invite code the
 * owner never made has none. Two first claims at once write one: the second reads the first's. */
async function paidFor(pass, key) {
  if (!CHECKOUT.test(pass)) throw fail(403, 'that invite code is not valid; ask the operator for a new one');
  const p = await bought(pass);
  await writeIf(key, { ...p, invited_at: new Date().toISOString(), by: 'stripe' });
  await event(null, 'invite-stripe', 'finished');
  return read(key);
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

/** The owner's invitation for a test user who pays nothing: a code that claims a server once, as a paid checkout does.
 * It goes back to the owner alone (infra/hosted/invite.sh); the bucket keeps only its hash. */
export async function invite(email) {
  if (!/^[^@\s]+@[^@\s]+$/.test(email ?? '')) throw fail(400, 'an invitation needs an email');
  const code = `dojo_${randomBytes(16).toString('hex')}`;
  await write(`invites/${sha(code)}.json`, { email, invited_at: new Date().toISOString(), by: 'owner' });
  await event(null, 'invite-owner', 'finished');
  return { code };
}

/** Function URL: POST /claim {checkout, name, claim}, where checkout is a paid checkout's id or an invite code, and
 * /keys, /resize and /leave {id, claim}. A direct invoke (IAM: the owner's invite.sh, the hosted workflow) sends
 * {invite: {email}} or {dispatch: true}; EventBridge runs the watch every 5 minutes. */
export async function handler(e) {
  if (e.invite) return invite(e.invite.email).catch((err) => ({ error: err.message }));
  // The owner's check that this service can start the hosted workflow: it starts `list`, which only reads.
  if (e.dispatch)
    return dispatch({ action: 'list' }).then(
      () => ({ dispatched: 'list' }),
      (err) => ({ error: err.message }),
    );
  if (e.source === 'aws.events') return watch();
  const route = e.requestContext?.http?.method === 'POST' ? e.rawPath : '';
  try {
    const b = wellFormed(route, e);
    if (route === '/claim') return reply(200, await claim(b.checkout, b.name, b.claim));
    if (route === '/keys') return reply(200, await keys(b.id, b.claim));
    if (route === '/resize') return reply(200, await accept(b.id, b.claim));
    return reply(200, await leave(b.id, b.claim));
  } catch (err) {
    // Only the function's own log holds a refusal or failure (its kind, never who): the public URL must not let anyone
    // make the service write to the bucket. The owner reads them with infra/hosted/telemetry.sh.
    console.error(err.status ? `refused ${route} http-${err.status}` : err);
    if (!e.headers?.['x-dojo-trial']) await warn(route, err); // a trial's refusals are its own checks
    const error = err.status ? err.message : 'the join service failed; try again soon';
    return reply(err.status ?? 500, { error });
  }
}

const told = new Map(); // this instance's alerts by kind: a flood of refusals is one message each 10 minutes

/** A request that was well formed but refused or failed reaches the owner (a malformed one is the internet's noise). */
async function warn(route, err) {
  const kind = `${route} ${err.status ?? 500}`;
  if (err.malformed || Date.now() - (told.get(kind) ?? 0) < 600_000) return;
  told.set(kind, Date.now());
  const what = err.status ? `refused (HTTP ${err.status}): ${err.message}` : `failed: ${err.message}`;
  await tellOwner(`Hosted sign-up ${route} ${what}.`).catch(
    () => {}, // Telegram down: the refusal is in the log
  );
}

const malformed = (error) => Object.assign(fail(400, error), { malformed: true });

/** The request's body, when its route and fields have the shapes join.sh sends; anything else is refused before the
 * service asks Stripe, IAM or the bucket anything. */
function wellFormed(route, e) {
  if (!['/claim', '/keys', '/resize', '/leave'].includes(route))
    throw malformed('POST /claim, /keys, /resize or /leave');
  let b;
  try {
    b = JSON.parse((e.isBase64Encoded ? Buffer.from(e.body ?? '', 'base64').toString() : e.body) || '{}');
  } catch {
    throw malformed('the body is not JSON');
  }
  const name = route === '/claim' ? b?.name : b?.id;
  if (!named(name)) throw malformed(naming(name));
  if (!CLAIM.test(String(b.claim))) throw malformed('a claim secret is 64 hex characters');
  if (route === '/claim' && !CHECKOUT.test(String(b.checkout)) && !CODE.test(String(b.checkout)))
    throw malformed('that is not a checkout id or an invite code; copy it again from the page after payment');
  return b;
}

const reply = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
