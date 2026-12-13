# Scalable File Upload System

A learning project that implements a production-style file upload architecture:
**React** (Vite) · **Node + Express** · **MySQL** (your local install) · **MinIO** (S3-compatible storage) ·
**Redis + BullMQ** (job queue) · **ClamAV** (virus scanning).

> **Core rule: the API never touches file bytes.** It handles auth, validation and metadata.
> Bytes go straight from the browser to object storage through short-lived presigned URLs.

## Architecture

```
                 1. POST /api/files/init (name, size, type)
 ┌──────────┐ ─────────────────────────────────────────────▶ ┌──────────────┐  INSERT PENDING  ┌───────┐
 │  React   │ ◀──── 2. presigned PUT URL (5 min) ─────────── │ Express API  │ ───────────────▶ │ MySQL │
 │  client  │                                                │ (no bytes!)  │                  └───────┘
 │          │ 3. PUT bytes directly (multipart, resumable)   └──────────────┘                      ▲
 │          │ ───────────────────────────▶ ┌────────┐               │ 4. /complete:              │
 │          │                              │ MinIO  │ ◀── HeadObject ┘    verify size,           │ 6. READY /
 │          │                              │  (S3)  │                     enqueue job            │ QUARANTINED
 │          │                              └────────┘                          │                  │
 │          │                                  ▲  ▲                            ▼                  │
 │          │                                  │  │ 5. stream bytes  ┌──────────────┐  ┌──────────┴──┐
 │          │                                  │  └──────────────────│ Redis/BullMQ │─▶│   Worker    │
 │          │ 8. GET signed URL (15 min)       │                     └──────────────┘  │ magic bytes │
 │          │ ─────────────────────────────────┘                                       │ ClamAV scan │
 └──────────┘   7. GET /download -> checks owner + READY -> signed URL                 │ thumbnails  │
                                                                                       └─────────────┘
```

### The file lifecycle (state machine)

```
PENDING ──complete──▶ UPLOADED ──worker──▶ SCANNING ──▶ READY          (downloadable)
   │                                          ├──────▶ QUARANTINED    (fake type / virus / corrupt)
   └── stale > 60 min ──▶ FAILED              └──────▶ FAILED         (out of retries)
```

Only `READY` files can be downloaded. Quarantined files are moved under `quarantine/` in the bucket.

## How each idea from the article maps to code

| Concept | Where |
|---|---|
| Naive upload (the anti-pattern) | `server/src/routes/naive.js`, `server/scripts/loadtest-naive.js` |
| Presigned PUT / GET URLs | `server/src/services/files.js` → `initUpload`, `signGet` |
| Validate type, size, quota, rate limit *before* issuing a URL | `server/src/services/limits.js`, `routes/files.js` → `/init` |
| Never trust the client's "done" (HeadObject size check) | `services/files.js` → `completeUpload` |
| Chunked + resumable multipart upload | server: `signParts`, `listUploadedParts`; client: `client/src/lib/uploader.js` |
| Event-driven async processing | `server/src/lib/queue.js`, `server/src/worker/index.js` |
| Magic-byte validation | `server/src/worker/processFile.js` → `detectType` |
| Virus scanning (streamed, no RAM blowup) | `server/src/services/clamav.js` |
| Thumbnails | `processFile.js` → `makeThumbnail` (sharp) |
| Idempotent jobs + retries with backoff | `jobId: file-<id>`, `attempts: 4`, status guards in `processFile` |
| Cleanup of abandoned uploads + re-queue of lost jobs | `server/src/worker/cleanup.js` (every 5 min) |
| Filename sanitization, UUID keys | `server/src/utils/sanitize.js`, `buildObjectKey` |

## Folder structure

```
file-upload-system/
├── docker-compose.yml          MinIO, Redis, ClamAV  (MySQL is your local install)
├── docker/clamav/              clamd.conf with 2 GB stream limit + Dockerfile
├── .env.example                copy to .env: read by docker-compose AND server/worker
├── server/
│   ├── migrations/001_init.sql users, files, multipart_uploads
│   ├── scripts/                loadtest-naive.js, loadtest-presigned.js
│   ├── test/upload.test.js     13 integration tests (real services)
│   └── src/
│       ├── index.js            API entry
│       ├── app.js              Express app: middleware + routes
│       ├── config/             validated config from .env
│       ├── db/migrate.js       creates DB + runs migrations
│       ├── lib/                mysql, redis, storage (S3 SDK), queue, logger
│       ├── middleware/         auth (JWT), error handler
│       ├── routes/             auth, files, naive, admin, health
│       ├── services/           files (upload logic), limits, fileRules, clamav
│       ├── utils/              HttpError, sanitize
│       └── worker/             index (entry), processFile, cleanup
└── client/src/
    ├── lib/api.js              fetch wrapper (JWT)
    ├── lib/uploader.js         single + multipart upload engine, pause/resume
    └── components/             AuthForm, UploadPanel, FileList, StatsBar
```

## Run it

**1. Configure.** Copy the example env and set your **local MySQL** user and password:

```bash
cp .env.example .env      # then edit MYSQL_USER / MYSQL_PASSWORD (and set a random JWT_SECRET)
```

**2. Start MinIO, Redis and ClamAV** (ClamAV needs 1–3 minutes on first start to load signatures):

```bash
docker compose up -d --build
```

**3. Create the database and tables** in your local MySQL:

```bash
cd server && npm install && npm run migrate
```

**4. Start the three processes**, each in its own terminal:

```bash
cd server && npm run dev          # API     -> http://localhost:4000
cd server && npm run worker:dev   # worker  (scans + processes files)
cd client && npm install && npm run dev   # UI -> http://localhost:5173
```

Open http://localhost:5173, sign up, and drop some files. MinIO console: http://localhost:9001 (`minioadmin` / `minioadmin123`).

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | Returns a JWT |
| GET | `/api/auth/me` | Current user + storage used / quota |
| POST | `/api/files/init` | Validate → `{mode:'single', uploadUrl}` or `{mode:'multipart', partSize, totalParts}` |
| POST | `/api/files/:id/parts/sign` | `{partNumbers:[1,2]}` → presigned URL per part |
| GET | `/api/files/:id/parts` | Parts S3 already has (for resume) |
| POST | `/api/files/:id/complete` | Verify bytes, mark UPLOADED, queue for worker (idempotent) |
| POST | `/api/files/:id/abort` | Cancel an in-progress upload |
| GET | `/api/files` · `/api/files/:id` | List / poll status |
| GET | `/api/files/:id/download` | 15-min signed URL (only if READY and yours) |
| DELETE | `/api/files/:id` | Delete row + bytes + thumbnail |
| GET | `/api/admin/stats` | Queue counts, files by status |
| GET | `/api/health` | MySQL / MinIO / Redis / ClamAV status |

## Tests and load tests

```bash
cd server
npm test                          # needs the worker running (npm run worker)
npm run loadtest:naive -- --concurrency 8 --sizeMB 20
npm run loadtest:presigned -- --concurrency 8 --sizeMB 20
```

Restart the API between the two load tests, because Node doesn't hand freed memory back to the OS right away.
Example result: the naive server's memory went from **80 MB → 350 MB** for 8 × 20 MB uploads. At 20 × 50 MB it used
so much RAM that the machine started killing apps. With presigned uploads the API's memory doesn't move.
**Keep load-test numbers small on a laptop.**

## Limits (all in `.env`)

| Limit | Default |
|---|---|
| Images / PDFs / videos | 100 MB / 100 MB / 2 GB |
| Storage quota free / premium | 5 GB / 50 GB (in-progress uploads count) |
| Upload starts per user per hour | 50 (Redis counter) |
| Multipart threshold / part size | 10 MB / 5 MB |
| Upload URL / download URL lifetime | 5 min / 15 min |
| Stale PENDING cleanup | 60 min |

## Design notes and trade-offs

- **Why `/complete` enqueues the job instead of MinIO bucket events:** simpler to run locally and we already
  verify the object there. In production, S3 → SQS/EventBridge events are more robust (they fire even if the
  client never calls `/complete`). The cleanup job's "re-queue stuck UPLOADED files" covers lost jobs either way.
- **S3 is the source of truth for multipart parts** (`ListParts`), not MySQL, so a part that reached storage
  is never lost even if the browser crashed before reporting it.
- **Presigned PUT can't enforce a max size by itself**, so we verify the size on `/complete` and delete mismatches.
  A presigned **POST** with a `content-length-range` policy can enforce it at upload time.
- **Polling** every 2 s while files are processing is simple. SSE or WebSockets would push updates instead.
- **Production next steps:** real S3 + CloudFront CDN for downloads, S3 lifecycle rule to abort incomplete
  multipart uploads, S3 event notifications, separate admin role, multi-region replication only if needed.
