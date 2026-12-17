import {
  GetObjectCommand,
  HeadObjectCommand,
  paginateListObjectsV2,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createWriteStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { userConfig } from '../config.ts';
import { secret } from '../secrets.ts';
import type { Offsite } from './offsite.ts';
import { sealedOffsite, sealKey } from './seal.ts';

let cached: Offsite | undefined;

/** The S3 archive bucket, written with upload-only keys. Undefined when not configured. */
export function s3Offsite(): Offsite | undefined {
  return (cached ??= makeS3());
}

/** S3 with the archive writer's keys; with none (the cloud server), the instance role's credentials via the default chain. */
export function s3Client(region = 'us-east-1'): S3Client {
  const accessKeyId = secret('DOJO_AWS_ACCESS_KEY_ID', 'Dojo archive writer AWS access key ID');
  const secretAccessKey = secret('DOJO_AWS_SECRET_ACCESS_KEY', 'Dojo archive writer AWS secret access key');
  return new S3Client({
    region,
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
    requestHandler: { requestTimeout: 120_000 }, // a socket idle this long fails: a stalled network never hangs a job
  });
}

/** One object written with this machine's own role (the server's), not the archive writer's keys: a published list. */
export const putObject = (Bucket: string, Key: string, Body: string, ContentType: string) =>
  new S3Client({ region: process.env.AWS_REGION ?? 'us-east-1' }).send(
    new PutObjectCommand({ Bucket, Key, Body, ContentType }),
  );

/** One object's bytes. */
export const getBytes = async (s3: S3Client, Bucket: string, Key: string) =>
  Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket, Key }))).Body!.transformToByteArray());

/** Every key under the prefix, page by page. */
export async function listKeys(client: S3Client, Bucket: string, Prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const r of paginateListObjectsV2({ client }, { Bucket, Prefix }))
    keys.push(...(r.Contents ?? []).map((o) => o.Key!));
  return keys;
}

function makeS3(): Offsite | undefined {
  const cfg = userConfig().s3;
  if (!cfg?.bucket) return undefined;
  const s3 = s3Client(cfg.region);
  const Bucket = cfg.bucket;
  const plain: Offsite = {
    async put(Key, Body, sha256) {
      try {
        await s3.send(
          new PutObjectCommand({
            Bucket,
            Key,
            Body,
            ChecksumSHA256: sha256,
            IfNoneMatch: '*',
            ContentType: 'application/gzip',
          }),
        );
        return 'created';
      } catch (e) {
        if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412) return 'exists';
        throw e;
      }
    },
    list: (Prefix) => listKeys(s3, Bucket, Prefix),
    async download(Key, dest) {
      const r = await s3.send(new GetObjectCommand({ Bucket, Key }));
      await pipeline(r.Body as Readable, createWriteStream(dest));
    },
    async checksum(Key) {
      const h = await s3.send(new HeadObjectCommand({ Bucket, Key, ChecksumMode: 'ENABLED' }));
      return h.ChecksumSHA256?.split('-')[0] ?? null;
    },
  };
  if (!cfg.prefix) return plain;
  const share = secret('DOJO_SHARE_B', 'Dojo share B');
  if (!share) throw new Error('a hosted install needs its share (DOJO_SHARE_B) to seal its offsite copy');
  return sealedOffsite(plain, sealKey(share), cfg.prefix);
}
