import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

/** Files (sheet images, admit cards, photos) live here, never in a database. */
export interface ObjectStore {
  put(key: string, body: Uint8Array, contentType?: string): Promise<void>;
  get(key: string): Promise<Uint8Array | undefined>;
  head(key: string): Promise<{ size: number } | undefined>;
  /** Keys that start with `prefix`, in key order, at most `limit` of them. */
  list(prefix: string, limit: number): Promise<string[]>;
}

export function memoryObjectStore(): ObjectStore & { keys(): string[]; remove(key: string): void } {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, body) {
      objects.set(key, Uint8Array.from(body));
    },
    async get(key) {
      return objects.get(key);
    },
    async head(key) {
      const body = objects.get(key);
      return body ? { size: body.byteLength } : undefined;
    },
    async list(prefix, limit) {
      return [...objects.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
    },
    keys: () => [...objects.keys()],
    remove: (key) => void objects.delete(key),
  };
}

export interface S3Options {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region?: string;
}

/** Any S3-compatible server (the Compose stack runs SeaweedFS). */
export async function s3ObjectStore(options: S3Options): Promise<ObjectStore> {
  const client = new S3Client({
    endpoint: options.endpoint,
    region: options.region ?? 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: options.accessKey, secretAccessKey: options.secretKey },
  });
  const Bucket = options.bucket;
  try {
    await client.send(new HeadBucketCommand({ Bucket }));
  } catch {
    try {
      await client.send(new CreateBucketCommand({ Bucket }));
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw error;
    }
  }
  const missing = (error: unknown) => {
    const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    return e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404;
  };
  return {
    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
    },
    async get(key) {
      try {
        const result = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        return await result.Body!.transformToByteArray();
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
    },
    async head(key) {
      try {
        const result = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return { size: result.ContentLength ?? 0 };
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
    },
    async list(prefix, limit) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: Math.min(1000, limit - keys.length) }));
        for (const item of page.Contents ?? []) if (item.Key) keys.push(item.Key);
        token = page.IsTruncated && keys.length < limit ? page.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },
  };
}
