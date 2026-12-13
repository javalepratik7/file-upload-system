-- 001_init.sql: users, files, and multipart upload tracking.
-- Run with:  npm run migrate   (creates the database too if it's missing)

CREATE TABLE IF NOT EXISTS users (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  email         VARCHAR(255) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,             -- bcrypt hash, never the password
  plan          ENUM('free', 'premium') NOT NULL DEFAULT 'free',  -- decides storage quota
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per file. The BYTES live in MinIO/S3; this row is the METADATA.
CREATE TABLE IF NOT EXISTS files (
  id             CHAR(36)        NOT NULL PRIMARY KEY, -- UUID: not guessable, safe to expose
  user_id        BIGINT UNSIGNED NOT NULL,             -- owner
  object_key     VARCHAR(512)    NOT NULL,             -- where the bytes are in the bucket
  original_name  VARCHAR(255)    NOT NULL,             -- sanitized name, for display/download only
  mime_type      VARCHAR(127)    NOT NULL,             -- what the client CLAIMED
  detected_mime  VARCHAR(127)    NULL,                 -- what the magic bytes PROVED (set by worker)
  size_bytes     BIGINT UNSIGNED NOT NULL,
  upload_type    ENUM('single', 'multipart') NOT NULL,
  -- The lifecycle (state machine):
  --   PENDING     -> URL issued, bytes not confirmed yet
  --   UPLOADED    -> bytes confirmed in storage, queued for the worker
  --   SCANNING    -> worker is validating / virus scanning / processing
  --   READY       -> safe, downloadable
  --   QUARANTINED -> failed a security check, never downloadable
  --   FAILED      -> upload expired or processing crashed
  status         ENUM('PENDING','UPLOADED','SCANNING','READY','QUARANTINED','FAILED')
                   NOT NULL DEFAULT 'PENDING',
  status_reason  VARCHAR(255)    NULL,                 -- why QUARANTINED / FAILED
  thumbnail_key  VARCHAR(512)    NULL,                 -- set by worker for images
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_files_object_key (object_key),
  KEY idx_files_user_created (user_id, created_at),   -- "my files, newest first"
  KEY idx_files_status_created (status, created_at),  -- cleanup job: "old PENDING files"
  CONSTRAINT fk_files_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Extra info for files uploaded in chunks. The list of uploaded parts is NOT
-- stored here: S3 itself is the source of truth (ListParts), so a part that
-- reached S3 is never "lost" even if the client crashed before telling us.
CREATE TABLE IF NOT EXISTS multipart_uploads (
  file_id     CHAR(36)     NOT NULL PRIMARY KEY,
  upload_id   VARCHAR(255) NOT NULL,                 -- S3's id for this multipart upload
  part_size   INT UNSIGNED NOT NULL,
  total_parts INT UNSIGNED NOT NULL,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_mpu_file FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
