import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

// Incoming user media (voice notes) lives in the same R2 bucket as the
// public catalog (R2_BUCKET, scripts/seed-media.ts), under the
// incoming-media/ prefix with sha256 content-hash keys. The DB stores only
// the hash — no URL is ever stored or logged; playback goes through
// the signed /media/:id proxy route. Reuses the existing R2_* credentials.
interface IncomingBucket {
  client: S3Client;
  bucket: string;
}

let cached: IncomingBucket | null = null;

function getIncomingBucket(): IncomingBucket | null {
  if (cached) return cached;
  const bucket = process.env.R2_BUCKET || "";
  const accountId = process.env.R2_ACCOUNT_ID || "";
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || "";
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || "";
  if (!bucket || !accessKeyId || !secretAccessKey) return null;
  const endpoint =
    process.env.R2_ENDPOINT ||
    (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : "");
  if (!endpoint) return null;
  cached = {
    client: new S3Client({
      region: "auto",
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
    }),
    bucket,
  };
  return cached;
}

export function isIncomingStorageEnabled(): boolean {
  return getIncomingBucket() !== null;
}

export async function incomingObjectExists(key: string): Promise<boolean> {
  const b = getIncomingBucket();
  if (!b) return false;
  try {
    await b.client.send(new HeadObjectCommand({ Bucket: b.bucket, Key: key }));
    return true;
  } catch (err: any) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === "NotFound") return false;
    throw err;
  }
}

export async function putIncomingObject(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string,
): Promise<void> {
  const b = getIncomingBucket();
  if (!b) throw new Error("incoming media storage is not configured");
  await b.client.send(
    new PutObjectCommand({
      Bucket: b.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

export async function getIncomingObject(
  key: string,
): Promise<{ body: ReadableStream | null; contentType: string | null } | null> {
  const b = getIncomingBucket();
  if (!b) return null;
  try {
    const res = await b.client.send(
      new GetObjectCommand({ Bucket: b.bucket, Key: key }),
    );
    return {
      body: (res.Body as any) ?? null,
      contentType: res.ContentType ?? null,
    };
  } catch (err: any) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === "NoSuchKey" || err?.name === "NotFound")
      return null;
    throw err;
  }
}

/**
 * Whole-object bytes for upload-onward (e.g. Telegram sendPhoto). Returns
 * null when storage is not configured or the object does not exist.
 * The AWS SDK body exposes transformToByteArray() on both Node and
 * Workers; fall back to stream readers for runtimes that only hand us a
 * web ReadableStream or an async-iterable Node stream.
 */
export async function getIncomingObjectBytes(
  key: string,
): Promise<Uint8Array | null> {
  const obj = await getIncomingObject(key);
  if (!obj?.body) return null;
  const body: any = obj.body;
  if (typeof body.transformToByteArray === "function") {
    return (await body.transformToByteArray()) as Uint8Array;
  }
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.length;
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    chunks.push(buf);
    total += buf.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function deleteIncomingObject(key: string): Promise<void> {
  const b = getIncomingBucket();
  if (!b) return;
  await b.client.send(
    new DeleteObjectCommand({ Bucket: b.bucket, Key: key }),
  ).catch(() => {});
}
