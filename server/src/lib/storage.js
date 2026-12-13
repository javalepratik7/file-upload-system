// Object storage (MinIO locally, AWS S3 in production) via the AWS SDK v3.
// Because MinIO speaks the S3 API, switching to real S3 is a config change.
import {
  S3Client, HeadBucketCommand, CreateBucketCommand, HeadObjectCommand,
  DeleteObjectCommand, PutObjectCommand,
} from '@aws-sdk/client-s3';
import { config } from '../config/index.js';

const base = {
  region: config.s3.region,
  credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
  forcePathStyle: true, // http://host:9000/bucket/key (MinIO style), not bucket.host
};

// Used by the server/worker to talk to storage directly.
export const s3 = new S3Client({ ...base, endpoint: config.s3.endpoint });

// Used ONLY to sign URLs for the browser. A signature covers the host name,
// so it must be signed for the host the browser will actually call.
// requestChecksumCalculation: 'WHEN_REQUIRED' stops the SDK from baking a
// checksum of an EMPTY body into the URL, which real S3 would then reject.
export const s3Public = new S3Client({
  ...base,
  endpoint: config.s3.publicEndpoint,
  requestChecksumCalculation: 'WHEN_REQUIRED',
});

export const BUCKET = config.s3.bucket;

export async function ensureBucket() {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: BUCKET }));
  } catch (err) {
    if (err.$metadata?.httpStatusCode !== 404 && err.name !== 'NotFound') throw err;
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
    console.log(`[storage] Created bucket "${BUCKET}"`);
  }
}

export async function pingStorage() {
  await s3.send(new HeadBucketCommand({ Bucket: BUCKET }));
  return { bucket: BUCKET };
}

// Returns { size, contentType } or null if the object doesn't exist.
export async function headObject(key) {
  try {
    const r = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return { size: Number(r.ContentLength), contentType: r.ContentType };
  } catch (err) {
    if (err.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

export async function deleteObject(key) {
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

export async function putObject(key, body, contentType) {
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: contentType }));
}
