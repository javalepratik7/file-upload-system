// Central config loader.
// Loads the project-root .env (shared with docker-compose), validates it once
// at startup, and exports a frozen, typed config object. Nothing else in the
// server or worker should read process.env directly.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootEnvPath = path.resolve(__dirname, '../../../.env');
// Real environment variables win over .env (handy for tests and deployment).
dotenv.config({ path: rootEnvPath, quiet: true });

const REQUIRED = [
  'MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_DATABASE', 'MYSQL_USER',
  'MINIO_ENDPOINT', 'MINIO_PORT', 'MINIO_ROOT_USER', 'MINIO_ROOT_PASSWORD', 'MINIO_BUCKET',
  'REDIS_HOST', 'REDIS_PORT', 'JWT_SECRET',
];

const missing = REQUIRED.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`[config] Missing required env vars: ${missing.join(', ')}`);
  console.error(`[config] Expected them in ${rootEnvPath} (copy .env.example to .env)`);
  process.exit(1);
}

const toNum = (key, fallback) => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (Number.isNaN(n)) {
    console.error(`[config] ${key} must be a number, got "${raw}"`);
    process.exit(1);
  }
  return n;
};

const toBool = (key, fallback = false) => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  return ['true', '1', 'yes'].includes(raw.toLowerCase());
};

const MB = 1024 * 1024;
const GB = 1024 * MB;
const env = process.env;
const useSSL = toBool('MINIO_USE_SSL');
const minioPort = toNum('MINIO_PORT');

export const config = Object.freeze({
  env: env.NODE_ENV ?? 'development',
  port: toNum('PORT', 4000),
  clientOrigin: env.CLIENT_ORIGIN ?? 'http://localhost:5173',
  logLevel: env.LOG_LEVEL ?? 'info',

  jwt: Object.freeze({
    secret: env.JWT_SECRET,
    expiresIn: env.JWT_EXPIRES_IN ?? '7d',
  }),

  mysql: Object.freeze({
    host: env.MYSQL_HOST,
    port: toNum('MYSQL_PORT'),
    database: env.MYSQL_DATABASE,
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD ?? '',
    // MySQL 8's default auth (caching_sha2_password) needs the server's RSA key
    // on a non-TLS connection. Fine locally; use TLS in production.
    allowPublicKeyRetrieval: toBool('MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL'),
  }),

  s3: Object.freeze({
    // Endpoint the server/worker use to talk to MinIO.
    endpoint: `${useSSL ? 'https' : 'http'}://${env.MINIO_ENDPOINT}:${minioPort}`,
    // Endpoint presigned URLs are signed for (what the browser can reach).
    publicEndpoint: env.MINIO_PUBLIC_URL ?? `http://localhost:${minioPort}`,
    accessKeyId: env.MINIO_ROOT_USER,
    secretAccessKey: env.MINIO_ROOT_PASSWORD,
    bucket: env.MINIO_BUCKET,
    region: 'us-east-1', // MinIO ignores it, but the AWS SDK requires one
  }),

  redis: Object.freeze({
    host: env.REDIS_HOST,
    port: toNum('REDIS_PORT'),
    password: env.REDIS_PASSWORD || undefined,
  }),

  clamav: Object.freeze({
    enabled: toBool('CLAMAV_ENABLED', true),
    host: env.CLAMAV_HOST ?? '127.0.0.1',
    port: toNum('CLAMAV_PORT', 3310),
  }),

  uploads: Object.freeze({
    multipartThreshold: toNum('MULTIPART_THRESHOLD_MB', 10) * MB,
    partSize: toNum('PART_SIZE_MB', 5) * MB, // S3 minimum is 5 MB (except the last part)
    uploadUrlExpiresSec: toNum('UPLOAD_URL_EXPIRES_SEC', 300),
    downloadUrlExpiresSec: toNum('DOWNLOAD_URL_EXPIRES_SEC', 900),
    maxBytes: Object.freeze({
      image: toNum('MAX_IMAGE_MB', 100) * MB,
      document: toNum('MAX_DOCUMENT_MB', 100) * MB,
      video: toNum('MAX_VIDEO_MB', 2048) * MB,
    }),
    quotaBytes: Object.freeze({
      free: toNum('QUOTA_FREE_GB', 5) * GB,
      premium: toNum('QUOTA_PREMIUM_GB', 50) * GB,
    }),
    uploadsPerHour: toNum('UPLOADS_PER_HOUR', 50),
    staleUploadMinutes: toNum('STALE_UPLOAD_MINUTES', 60),
  }),
});
