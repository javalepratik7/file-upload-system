# Packages & Third-Party Tools: What We Use and Why

This document lists every npm package, external service, Node built-in module and browser API
used in this project. For each one it explains **what it does**, **why we picked it**, **where it's
used**, and **what you could use instead**.

---

## Contents

1. [The big picture](#1-the-big-picture)
2. [Infrastructure services (Docker + local)](#2-infrastructure-services)
3. [Backend npm packages (`server/`)](#3-backend-npm-packages-server)
4. [Backend dev packages](#4-backend-dev-packages)
5. [Frontend npm packages (`client/`)](#5-frontend-npm-packages-client)
6. [Node.js built-in modules](#6-nodejs-built-in-modules-no-install-needed)
7. [Browser APIs](#7-browser-apis-used-by-the-frontend)
8. [Things we deliberately did NOT use](#8-things-we-deliberately-did-not-use)
9. [Quick reference table](#9-quick-reference-table)

---

## 1. The big picture

```
┌─────────────── Browser ───────────────┐
│ React + Vite                          │
│ XMLHttpRequest, File.slice, Drag&Drop │
└───────┬─────────────────────┬─────────┘
        │ JSON only           │ file bytes (presigned URLs)
        ▼                     ▼
┌──────────────────┐   ┌──────────────┐
│ Express API      │──▶│ MinIO (S3)   │◀──────┐
│ mysql2, jwt,     │   └──────────────┘       │ stream bytes
│ bcryptjs, AWS SDK│                          │
│ ioredis, bullmq  │   ┌──────────────┐  ┌────┴──────────────┐   ┌─────────┐
└───┬──────────┬───┘   │ Redis        │─▶│ Worker            │──▶│ ClamAV  │
    │          └──────▶│ (queue +     │  │ bullmq, file-type,│   │ (clamd) │
    ▼                  │  rate limit) │  │ sharp, net (TCP)  │   └─────────┘
┌──────────┐           └──────────────┘  └───────────────────┘
│ MySQL    │◀─────────────────────────────────────┘ (status updates)
└──────────┘
```

| Layer | Tools |
|---|---|
| Frontend | React, Vite |
| API | Express, cors, mysql2, jsonwebtoken, bcryptjs, AWS SDK, ioredis, pino |
| Background processing | BullMQ, file-type, sharp, ClamAV |
| Storage | MySQL (metadata), MinIO (file bytes), Redis (queue + counters) |
| Testing & tooling | node:test, supertest, pino-pretty, dotenv |

---

## 2. Infrastructure services

### MySQL 8 (your local install)
- **What:** a relational database.
- **Why:** stores **metadata**: users, files (name, size, owner, status, object key) and multipart upload info.
  Databases are good at small, structured, searchable rows ("all of user 1's READY files, newest
  first"). They're bad at storing large files, which is why the bytes live in MinIO.
- **Where:** `server/migrations/001_init.sql` (schema), `server/src/lib/mysql.js` (connection pool).
- **Key features used:** `ENUM` for the status state machine, `FOREIGN KEY ... ON DELETE CASCADE`
  (deleting a user deletes their file rows), indexes on `(user_id, created_at)` and `(status, created_at)`.
- **Alternatives:** PostgreSQL, MongoDB, DynamoDB.

### MinIO (Docker, `pgsty/minio`)
- **What:** **S3-compatible object storage** that runs locally.
- **Why:** this is where the **actual file bytes** live. It speaks exactly the same API as AWS S3, so
  the same code works on real S3 in production; only the `.env` changes. It supports everything the
  article relies on: presigned URLs, multipart upload, `HeadObject`, `ListParts`.
- **Why `pgsty/minio`:** MinIO Inc. stopped publishing the free `minio/minio` image in Oct 2025 and
  removed the web console from the community build. `pgsty/minio` is a community fork that keeps the console.
- **Where:** `docker-compose.yml`, used through the AWS SDK in `server/src/lib/storage.js`.
- **Ports:** `9000` = S3 API (browser uploads go here), `9001` = web console.
- **Alternatives:** AWS S3, Google Cloud Storage, Cloudflare R2, Backblaze B2, Azure Blob.

### Redis 7 (Docker, `redis:7-alpine`)
- **What:** an in-memory key-value store.
- **Why, two jobs:**
  1. **Job queue backend** for BullMQ: holds "file X needs scanning" jobs until a worker takes them.
     If no worker is running, jobs wait safely (you saw this happen with your MKV upload).
  2. **Rate limiting**: an atomic counter `ratelimit:uploads:{userId}:{hour}` with `INCR` + `EXPIRE`.
     It works correctly even with many API servers, which an in-memory JavaScript counter would not.
- **Where:** `server/src/lib/redis.js`, `server/src/services/limits.js`, `server/src/lib/queue.js`.
- **Config notes:** `--appendonly yes` writes data to disk so queued jobs survive a Redis restart. Port 6380 on
  the host avoids clashing with a local Redis on 6379.
- **Alternatives:** RabbitMQ, AWS SQS or Kafka for the queue; Memcached or an API gateway for rate limiting.

### ClamAV (Docker, custom image from `clamav/clamav:stable`)
- **What:** an open-source **antivirus engine**. `clamd` is its daemon, listening on TCP port 3310.
- **Why:** the article's "scan before you serve" rule. Every uploaded file is scanned before it can
  become READY.
- **Why a custom image:** the default `clamd.conf` only accepts **25 MB** per stream, but we allow 2 GB videos.
  `docker/clamav/clamd.conf` raises `StreamMaxLength`, `MaxFileSize` and `MaxScanSize`. We copy it into the image
  with a `Dockerfile`, because Docker Desktop couldn't bind-mount files from the home folder.
- **Where:** `docker/clamav/`, `server/src/services/clamav.js`.
- **Note:** on first start it downloads virus signatures, which takes 1–3 minutes before it accepts scans.
- **Alternatives:** commercial scanning APIs (VirusTotal, Cloudmersive, OPSWAT MetaDefender), AWS GuardDuty Malware
  Protection for S3.

### Docker / Docker Compose
- **What:** runs MinIO, Redis and ClamAV in containers with one command: `docker compose up -d --build`.
- **Why:** nothing to install manually, the same versions on every machine, and easy to reset.
- **Named volumes** (`minio_data`, `redis_data`, `clamav_data`) keep data when containers restart.

---

## 3. Backend npm packages (`server/`)

### `express` ^5: web framework
- **What:** the HTTP server and router for the API.
- **Why:** the most widely used Node web framework, simple and well documented. **Version 5** catches errors
  from `async` route handlers automatically, so we don't need try/catch or an `asyncHandler`
  wrapper in every route.
- **Where:** `server/src/app.js`, every file in `server/src/routes/`.
- **Used features:** `Router`, `router.param()` (validates `:id` is a UUID), `express.json({ limit: '100kb' })`
  (the API only ever receives small JSON, so a 100 KB limit blocks anyone trying to push big bodies at it).
- **Alternatives:** Fastify (faster), Koa, Hono, NestJS.

### `cors`: Cross-Origin Resource Sharing
- **What:** adds `Access-Control-Allow-Origin` headers.
- **Why:** lets the React app (`localhost:5173`) call the API (`localhost:4000`) if you ever bypass the
  Vite proxy. It's restricted to `CLIENT_ORIGIN`.
- **Where:** `server/src/app.js`.
- **Note:** CORS for the **direct uploads to MinIO** is handled by MinIO itself, not this package.

### `dotenv`: environment variables
- **What:** loads the root `.env` file into `process.env`.
- **Why:** keeps secrets and settings (passwords, limits, ports) out of the code. One `.env` is shared by
  docker-compose and Node.
- **Where:** only `server/src/config/index.js`, which validates everything once and exports a frozen `config`
  object. No other file reads `process.env` directly.
- **Alternatives:** Node's built-in `--env-file` flag (Node 20.6+), `envalid` or `zod` for validation.

### `mysql2`: MySQL driver
- **What:** connects Node to MySQL.
- **Why:** fast, supports **Promises** (`mysql2/promise`), **connection pools**, and **prepared statements**
  (`?` placeholders). The placeholders block SQL injection because user input is never pasted into SQL text.
- **Where:** `server/src/lib/mysql.js` (pool of 10 connections), `server/src/db/migrate.js`, services.
- **Alternatives:** an ORM such as Prisma, Sequelize, TypeORM or Drizzle, or a query builder like Knex.
  We used raw SQL so you can see exactly what runs.

### `@aws-sdk/client-s3`: the S3 client
- **What:** the official AWS SDK v3 client for S3 (it works with MinIO too).
- **Why:** it has every command the article needs:

  | Command | Used for |
  |---|---|
  | `PutObjectCommand` | presigned single-file upload, saving thumbnails |
  | `GetObjectCommand` | presigned download, worker streaming bytes to ClamAV/sharp, `Range` read for magic bytes |
  | `HeadObjectCommand` | `/complete`: "does the file really exist, and is it the right size?" |
  | `CreateMultipartUploadCommand` | start a chunked upload, get an `UploadId` |
  | `UploadPartCommand` | presigned URL for each 5 MB part |
  | `ListPartsCommand` | **resume**: which parts does S3 already have? |
  | `CompleteMultipartUploadCommand` | join the parts into one object |
  | `AbortMultipartUploadCommand` | cancel and delete orphaned parts |
  | `CopyObjectCommand` + `DeleteObjectCommand` | move bad files to `quarantine/` |
  | `HeadBucketCommand` / `CreateBucketCommand` | create the bucket on startup |
- **Why we replaced the `minio` npm package:** the `minio` package **can't presign individual multipart
  parts**, which resumable browser uploads need. The AWS SDK can, and it's what you'd use with real S3.
- **Important settings** (`server/src/lib/storage.js`):
  - `forcePathStyle: true` gives URLs like `host:9000/bucket/key`, which MinIO needs.
  - **Two clients:** `s3` (the server talks to `127.0.0.1:9000`) and `s3Public` (signs URLs for
    `localhost:9000`, the host the browser uses). A signature includes the host name, so it must match.
  - `requestChecksumCalculation: 'WHEN_REQUIRED'` on `s3Public` stops the SDK from putting an empty-body
    checksum into presigned URLs, which real S3 would reject.

### `@aws-sdk/s3-request-presigner`: presigned URLs
- **What:** `getSignedUrl(client, command, { expiresIn })` turns any S3 command into a **temporary signed URL**.
- **Why:** this is the main technique in the article. The browser gets a URL that can do **one action**
  on **one object** for **a few minutes**, without ever seeing our MinIO credentials.
- **Where:** `server/src/services/files.js`: upload URLs (5 min), part URLs, download URLs (15 min),
  thumbnail URLs.
- **How it works:** the URL carries `X-Amz-Signature`, an HMAC-SHA256 of the method, path, expiry
  and signed headers made with the secret key. MinIO recomputes it, so it can check the URL without
  calling our server.

### `bullmq`: job queue
- **What:** a Redis-based queue: producers `add()` jobs, workers process them.
- **Why:** gives us **async processing** (the upload returns immediately and scanning happens later) and
  scales separately (start more workers when there's more work). It also provides, built in:
  - **retries with exponential backoff:** `attempts: 4`, `backoff: exponential 5s` (5s → 10s → 20s)
  - **`UnrecoverableError`:** "don't retry this one" (for example a corrupt file)
  - **job IDs for idempotency:** `jobId: file-<uuid>` means calling `/complete` twice doesn't queue twice
  - **concurrency:** each worker handles 4 jobs at once
  - **job schedulers:** `upsertJobScheduler` runs the cleanup job every 5 minutes
  - **stats:** `getJobCounts()` and `getWorkers()` power the "Worker queue" panel in the UI
- **Where:** `server/src/lib/queue.js` (producer), `server/src/worker/index.js` (consumer).
- **Alternatives:** AWS SQS + Lambda, RabbitMQ, Kafka, `bee-queue`, `agenda` (MongoDB-based).

### `ioredis`: Redis client
- **What:** connects Node to Redis.
- **Why:** robust, auto-reconnects, and it's the client **BullMQ requires**.
- **Where:** `server/src/lib/redis.js`.
- **Detail:** BullMQ connections need `maxRetriesPerRequest: null`, because workers use blocking Redis commands
  that wait indefinitely for jobs. So `createQueueConnection()` makes separate connections for the queue.

### `jsonwebtoken`: JWT authentication
- **What:** creates and verifies **JSON Web Tokens**.
- **Why:** stateless login. After login the client gets a token signed with `JWT_SECRET`. Each request sends
  `Authorization: Bearer <token>`, and the server verifies the signature without needing a session store.
  Every file is tied to `req.user.id`, which is how we enforce "you can only see your own files".
- **Where:** `server/src/middleware/auth.js`, `server/src/routes/auth.js`.
- **Alternatives:** sessions with cookies (`express-session`), Passport.js, Auth0, Clerk, Firebase Auth.

### `bcryptjs`: password hashing
- **What:** hashes passwords with bcrypt, a deliberately **slow** hash.
- **Why:** we never store passwords, only hashes. Because bcrypt is slow and salted, a leaked database
  can't easily be cracked. The `js` version is pure JavaScript, so it needs no native build.
- **Where:** `server/src/routes/auth.js` (`hash` on register, `compare` on login).
- **Detail:** passwords are capped at 72 characters because bcrypt ignores anything beyond 72 bytes.
- **Alternatives:** `bcrypt` (native, faster), `argon2` (more modern).

### `file-type`: magic-byte detection
- **What:** detects a file's **real** type from its first bytes (its "magic bytes" or file signature).
- **Why:** the article's "never trust the file extension" rule. The browser's `Content-Type` and the `.png`
  extension can be faked. The bytes can't:

  | Type | Starts with |
  |---|---|
  | JPEG | `FF D8 FF` |
  | PNG | `89 50 4E 47` |
  | PDF | `25 50 44 46` (`%PDF`) |
  | MKV/WebM | `1A 45 DF A3` |
  | EXE | `4D 5A` (`MZ`) |
- **Where:** `server/src/worker/processFile.js` → `detectType()`. It downloads only the first 4 KB using an
  HTTP `Range` request, not the whole file.
- **Result:** an `.exe` renamed to `.png` is **QUARANTINED**.
- **Note:** it's ESM-only, which is one reason the project uses `"type": "module"`.

### `sharp`: image processing
- **What:** a very fast image library built on libvips, a native C library.
- **Why:** makes **thumbnails** (320 px WebP) in the worker. As a bonus, if sharp can't decode an image, the
  file is corrupt or fake, so we quarantine it.
- **Where:** `processFile.js` → `makeThumbnail()`. Also used in tests to generate a real PNG.
- **Safety settings:** `limitInputPixels: 100_000_000` blocks "pixel bombs" (tiny files that expand to
  billions of pixels), and `.rotate()` respects the phone camera's EXIF orientation.
- **Note:** it's a native module, so after changing Node versions run `npm rebuild`.
- **Alternatives:** `jimp` (pure JS, slower), ImageMagick, or a cloud service (Cloudinary, imgix, Lambda).

### `multer`: multipart/form-data parser (naive demo only)
- **What:** parses file uploads sent to Express.
- **Why it's here:** **only** for `server/src/routes/naive.js`, the "how NOT to do it" demo. It uses
  `memoryStorage()`, which holds the whole file in RAM, so you can watch memory grow in the load test.
- **The scalable flow never uses it**, because the API never receives file bytes.

### `pino`: logging
- **What:** a fast, **structured JSON** logger.
- **Why:** logs like `{"level":30,"fileId":"…","msg":"file ready"}` can be searched and filtered in production
  tools (Datadog, ELK, CloudWatch), unlike plain `console.log` text. It's also one of the fastest Node loggers.
- **Where:** `server/src/lib/logger.js`, the API, and the worker (`logger.child({ component: 'worker' })`).
- **Alternatives:** winston, bunyan.

### `pino-http`: request logging
- **What:** Express middleware that logs every request (method, URL, status, duration) through pino.
- **Why:** you can see each API call. It's configured to skip `/api/health` noise and to log 4xx as `warn`
  and 5xx as `error`.
- **Where:** `server/src/app.js`.
- **Alternatives:** morgan.

---

## 4. Backend dev packages

### `pino-pretty`
- **What:** turns pino's JSON lines into readable, coloured output.
- **Why:** development only. `npm run dev` pipes into it (`node --watch src/index.js | pino-pretty`). In
  production you keep raw JSON.

### `supertest`
- **What:** sends HTTP requests to an Express app **without opening a port**.
- **Why:** the integration tests (`server/test/upload.test.js`) call the real routes in-process, e.g.
  `request(app).post('/api/files/init')`.
- **Alternatives:** calling the running server with `fetch`, or `light-my-request` for Fastify.

---

## 5. Frontend npm packages (`client/`)

### `react` ^19 + `react-dom`
- **What:** the UI library.
- **Why:** component-based UI with state. The upload list, progress bars and live file statuses are all
  state that re-renders automatically.
- **Hooks used:** `useState` (upload items, files), `useEffect` (load data, 2-second polling while files are
  being scanned), `useCallback`, `useRef` (`AbortController`s for pause, the hidden file input).
- **Where:** `client/src/App.jsx`, `client/src/components/*`.

### `vite` ^8 (dev)
- **What:** the dev server and build tool.
- **Why:** starts instantly and updates the page as you save. Its **proxy** forwards `/api/*` from `:5173` to the
  API on `:4000`, so the browser sees one origin and needs no CORS for API calls.
- **Where:** `client/vite.config.js`. `API_URL` can override the proxy target.
- **Alternatives:** Next.js, Create React App (deprecated), Parcel.

### `@vitejs/plugin-react` (dev)
- **What:** the Vite plugin that compiles JSX and enables React Fast Refresh (hot reload that keeps state).

### Why no other frontend libraries?
- **No axios:** `fetch` for JSON and `XMLHttpRequest` for upload progress are enough (see §7).
- **No Uppy / react-dropzone:** we wrote the upload engine (`client/src/lib/uploader.js`) ourselves **so you
  can learn how multipart and resume work**. In a real product, **Uppy** with `@uppy/aws-s3` does the same job.
- **No router or state library:** the app is one page.

---

## 6. Node.js built-in modules (no install needed)

| Module | Used for | Where |
|---|---|---|
| `node:crypto` → `randomUUID()` | unguessable file IDs and object keys | `services/files.js`, `routes/naive.js` |
| `node:net` | raw **TCP socket** to ClamAV using its INSTREAM protocol | `services/clamav.js` |
| `node:path` | `basename`/`extname` for filename sanitizing; locating `.env` and migrations | `utils/sanitize.js`, `config/`, `db/migrate.js` |
| `node:fs/promises` | reading migration `.sql` files | `db/migrate.js` |
| `node:url` → `fileURLToPath` | `__dirname` in ES modules | `config/`, `db/migrate.js` |
| `node:stream` → `Readable` | feeding test data to the ClamAV scanner | `test/upload.test.js` |
| `node:test` + `node:assert/strict` | the test runner (`npm test`), no Jest needed | `test/upload.test.js` |
| `node:util` → `parseArgs` | `--concurrency 8 --sizeMB 20` flags in load tests | `scripts/loadtest-*.js` |
| global `fetch`, `FormData`, `Blob` | load tests and tests uploading to presigned URLs | `scripts/`, `test/` |
| `node --watch` | auto-restart on file changes (replaces nodemon) | `npm run dev`, `npm run worker:dev` |

### Why our own ClamAV client instead of the `clamscan` package?
The clamd **INSTREAM** protocol is short enough to read in about 40 lines (`services/clamav.js`):
1. send `zINSTREAM\0`
2. send chunks as `[4-byte length][bytes]`
3. send a zero-length chunk to say "done"
4. read the reply: `stream: OK` or `stream: Eicar-Signature FOUND`

We **stream** the file straight from MinIO to clamd with backpressure, so even a 2 GB video never sits in
RAM. Writing it ourselves avoids a dependency and shows how the scan works.

---

## 7. Browser APIs used by the frontend

| API | Why | Where |
|---|---|---|
| **`XMLHttpRequest`** | `fetch` **still can't report upload progress**. `xhr.upload.onprogress` gives bytes sent, which drives the progress bars. | `lib/uploader.js` → `putWithProgress` |
| **`File.slice(start, end)`** | cuts a 5 MB chunk out of a 2 GB file **without loading the whole file into memory** | `lib/uploader.js` |
| **`AbortController`** | **Pause** = abort the in-flight requests; Resume = start again, skipping finished parts | `UploadPanel.jsx`, `uploader.js` |
| **`localStorage`** | keeps the JWT and a `fingerprint → fileId` map, so an upload can resume **after a page refresh** | `lib/api.js`, `lib/uploader.js` |
| **Drag & Drop events** (`dragover`, `drop`, `DataTransfer`) | the drop zone | `UploadPanel.jsx` |
| **`fetch`** | all JSON calls to our API | `lib/api.js` |
| **`window.location.assign(url)`** | starts a download from the signed GET URL | `FileList.jsx` |

### What the browser does NOT have
- Our **MinIO credentials.** It only ever gets signed, expiring URLs.
- The ability to keep a `File` object across a refresh. That's why resume asks you to **choose the same file
  again**. We recognise it by `name + size + lastModified`.

---

## 8. Things we deliberately did NOT use

| Not used | Why not |
|---|---|
| An ORM (Prisma, Sequelize) | Raw SQL with `?` placeholders shows exactly what runs, which is better for learning. |
| `minio` npm client | Can't presign multipart parts. Replaced by the AWS SDK. |
| MinIO bucket event notifications | Setting them up locally takes extra admin config. Instead, `/complete` queues the job, and the cleanup job re-queues anything stuck. Production on S3 would use S3 → SQS events. |
| Jest | `node:test` is built in and enough here. |
| nodemon | `node --watch` is built into Node 20. |
| axios | `fetch` + `XMLHttpRequest` cover everything. |
| Uppy | We built the upload engine ourselves to learn it. Uppy is the production choice. |
| WebSockets / SSE | Polling every 2 s while files are processing is simpler and good enough. |
| ffmpeg | Video thumbnails and transcoding would need it. It's a natural next step in `processFile.js`. |
| CDN (CloudFront) | Mentioned in the article. Locally, downloads come straight from MinIO via signed URLs. |

---

## 9. Quick reference table

| Package / tool | Type | Main purpose |
|---|---|---|
| MySQL 8 | Service (local) | File + user metadata |
| MinIO | Service (Docker) | File bytes (S3-compatible) |
| Redis 7 | Service (Docker) | Job queue + rate limiting |
| ClamAV | Service (Docker) | Virus scanning |
| express | Server dep | API framework |
| cors | Server dep | Cross-origin headers |
| dotenv | Server dep | Load `.env` config |
| mysql2 | Server dep | MySQL driver (pool, prepared statements) |
| @aws-sdk/client-s3 | Server dep | All storage operations |
| @aws-sdk/s3-request-presigner | Server dep | Presigned upload/download URLs |
| bullmq | Server dep | Queue, retries, scheduled cleanup |
| ioredis | Server dep | Redis connection |
| jsonwebtoken | Server dep | Login tokens |
| bcryptjs | Server dep | Password hashing |
| file-type | Server dep | Magic-byte type detection |
| sharp | Server dep | Thumbnails |
| multer | Server dep | Naive demo only |
| pino / pino-http | Server dep | Structured logs |
| pino-pretty | Server dev | Readable dev logs |
| supertest | Server dev | HTTP tests |
| react / react-dom | Client dep | UI |
| vite / @vitejs/plugin-react | Client dev | Dev server, proxy, build |

---

*See the main [README](../README.md) for the architecture, setup steps and API reference.*
