import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

const s3 = new S3Client({});

/** Writes `body` as a JSON object to S3. */
export async function putJson(bucket: string, key: string, body: unknown): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: JSON.stringify(body),
      ContentType: 'application/json',
    })
  );
}

/** Whether the object exists (HEAD returns 404 / NotFound when it does not). */
export async function objectExists(bucket: string, key: string): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error) {
    const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) {
      return false;
    }
    throw error;
  }
}

/** Reads the whole object into memory. */
export async function getBytes(bucket: string, key: string): Promise<Uint8Array> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!res.Body) {
    throw new Error(`Empty body: s3://${bucket}/${key}`);
  }
  return res.Body.transformToByteArray();
}

/** S3 key of a collector's raw output: raw/YYYY-MM/<source>.json. */
export function rawKey(month: string, source: string): string {
  return `raw/${month}/${source}.json`;
}

export { s3 };
