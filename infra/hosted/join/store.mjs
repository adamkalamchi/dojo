// What the join service's parts share: the hosted bucket, the owner's values in Parameter Store, content-free events,
// and dispatching the hosted workflow.
import { EC2Client } from '@aws-sdk/client-ec2';
import { IAMClient } from '@aws-sdk/client-iam';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { createHash, randomUUID } from 'node:crypto';

export const { BUCKET, ZONE, REPO } = process.env;
/** A customer's server address: their name directly under the operator's zone. */
export const address = (id) => `${id}.${ZONE}`;
export const s3 = new S3Client({});
export const ec2 = new EC2Client({});
export const iam = new IAMClient({});
const ssm = new SSMClient({});

export const fail = (status, error) => Object.assign(new Error(error), { status });
export const missing = (e) => /^(NoSuchKey|NoSuchEntity|ParameterNotFound)/.test(e.name); // SDK v3 names (IAM's ends in Exception)

/** A JSON object in the bucket with its ETag, or null when there is none. */
export async function read(Key) {
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key }));
    return { body: JSON.parse(await r.Body.transformToString()), etag: r.ETag, at: r.LastModified };
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

export const write = (Key, body, cond = {}) =>
  s3.send(
    new PutObjectCommand({ Bucket: BUCKET, Key, Body: JSON.stringify(body), ContentType: 'application/json', ...cond }),
  );

/** A write that wins only over what was read (its ETag), or only where nothing is yet; false when another came first. */
export const writeIf = (Key, body, was) =>
  write(Key, body, was ? { IfMatch: was.etag } : { IfNoneMatch: '*' }).then(
    () => true,
    (e) => {
      if ([409, 412].includes(e.$metadata?.httpStatusCode)) return false;
      throw e;
    },
  );

/** Change the customer list as `change` says, read fresh and written only over what was read, tried again when another
 * writer (a claim, the watch, the hosted workflow) came first. */
export async function editList(change) {
  for (let i = 0; i < 8; i++) {
    const was = await read('customers.json');
    const next = await change(was?.body ?? []);
    if (await writeIf('customers.json', next, was)) return next;
  }
  throw fail(409, 'busy; try again');
}

/** Keys under a prefix, at most `pages` thousand: one place flooded with objects cannot stall the rest. */
export async function keysUnder(Prefix, pages = 10, StartAfter) {
  const keys = [];
  let ContinuationToken;
  for (let i = 0; i < pages; i++) {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix, StartAfter, ContinuationToken }));
    keys.push(...(r.Contents ?? []).map((o) => ({ key: o.Key, size: o.Size, modified: o.LastModified })));
    if (!(ContinuationToken = r.NextContinuationToken)) return { keys, whole: true };
  }
  return { keys, whole: false };
}

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

/** One content-free event for the owner: the step, how it went, the kind of error; never a name or a handle. */
export const event = (id, step, status, error) => {
  const at = new Date().toISOString();
  const key = id ? `customers/${id}/telemetry/${at}-join.json` : `telemetry/join/${at}.json`;
  return write(key, { at, from: 'join', step, status, ...(error && { error }) });
};

/** A value the owner keeps in Parameter Store under a vault title (src/secrets.ts ssmName), or null. */
export async function param(title) {
  const Name = '/dojo/secret/' + title.replace(/[^A-Za-z0-9_.-]+/g, '_');
  try {
    return (await ssm.send(new GetParameterCommand({ Name, WithDecryption: true }))).Parameter.Value.trim();
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

/** GitHub's API on the repo whose workflows make the servers (REPO), with the owner's token: Actions read and write. */
export async function github(path, method, body) {
  const token = await param('GitHub collaborator token');
  if (!token) throw fail(503, 'no-token');
  return fetch(`https://api.github.com/repos/${REPO}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'dojo-join' },
    body: JSON.stringify(body),
  });
}

/** The hosted workflow, run on main: apply makes every listed customer's server, leave deletes one, resize sizes one.
 * Each run is a job kept in the bucket, which the run marks started and finished and the watch follows (jobs.mjs), so
 * a run GitHub dropped is dispatched again. Its lane is its concurrency group, which customers can read: apply and leave
 * share Terraform's, so a leave never deletes a disk an apply is attaching; a resize waits in its customer's, named by
 * a hash. */
export async function dispatch(inputs = { action: 'apply' }, tries = 1) {
  const job = randomUUID();
  const lane = inputs.action === 'resize' ? sha(inputs.customer).slice(0, 12) : '';
  await write(`jobs/${job}.json`, { inputs, tries, at: new Date().toISOString() });
  const r = await github('/actions/workflows/hosted.yml/dispatches', 'POST', {
    ref: 'main',
    inputs: { ...inputs, job, lane },
  });
  if (!r.ok) throw new Error(`dispatch-${r.status}`);
}

/** Text cut to n characters, never inside one (an emoji split in half is text Telegram refuses). */
export const clip = (text, n) => [...String(text)].slice(0, n).join('');

/** A message to the owner on Telegram (the bot the owner's own dojo uses); nothing when it is not set up. */
export async function tellOwner(text) {
  const [token, chat] = [await param('Telegram bot token'), await param('Telegram chat ID')];
  if (!token || !chat) return;
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: clip(text, 4000) }), // Telegram's limit is 4096
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw Object.assign(new Error(`telegram-${r.status}`), { again: r.status === 429 || r.status >= 500 });
}
