-- NOVA AI Studio — Phase 3 D1 schema (Rev 2 §8, Rev 3 §C-1.1/§C-1.6, Rev 3.2 §B-3.2.5/§B-3.2.6,
-- Rev 3.4 §C-3.4.1).
--
-- ADDITIVE ONLY: the existing `jobs` table is unchanged in shape
-- (id TEXT PRIMARY KEY, data TEXT NOT NULL). Apply with `wrangler d1 execute`
-- against the LOCAL preview/test database first; never against the production
-- database (nova-motion-jobs) without the separate deployment authorisation.
-- The Worker creates no tables at runtime; this file is the schema record.
--
-- VERIFIED PRODUCTION STATE (proofs workstream, 25 Nov 2026, read-only via
-- cf_api.py): production nova-motion-jobs currently has ONLY the `jobs`
-- table (CREATE TABLE jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL)) plus
-- Cloudflare-internal _cf_KV — NO `scenes` table, NO `rate_limits` table.
-- This file therefore creates them (CREATE TABLE IF NOT EXISTS) so they
-- exist before any Phase 3 path touching them can run. FIRST DEPLOYMENT
-- MUST run this schema against production; until then every Phase 3 path
-- that reads/writes `scenes` or `rate_limits` fails closed (500, no partial
-- state). Nothing in this file has been applied to production.

-- jobs: unchanged shape. The `data` JSON carries the Phase 3 fields:
--   status, mode ("single"|"plan"), prompt | scenes [{index, prompt}],
--   model, frames, resolution, fps, engine, accessTokenHash,
--   requestIdentityHash, requestIdentityVersion ("canonical-request-v1"),
--   dispatchState ("intent-recorded"|"submitted"), creationToken
--   (fresh crypto.randomUUID() per creation attempt, never returned),
--   mode ("controlled-test" when created in controlled-test mode),
--   createdAt / updatedAt (ISO), createdAtMs (unix ms), expiresAt.
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

-- scenes: one row per scene execution (attempt). Rev 2 §8.2.
-- Primary key (job_id, scene_index, attempt). execution_id is UNIQUE.
-- No foreign key from scenes to jobs (Rev 3.5 §C-3.5.3.2): an orphan scene
-- row is insertable in test setup only; the design prevents partial creation.
CREATE TABLE IF NOT EXISTS scenes (
  job_id TEXT NOT NULL,
  scene_index INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  execution_id TEXT NOT NULL UNIQUE,
  provider_job_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  output_ref TEXT,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, scene_index, attempt)
);
CREATE INDEX IF NOT EXISTS idx_scenes_job ON scenes (job_id);

-- rate_limits: atomic counters, Rev 3 §C-1.6 (single-statement upsert).
-- key is `ip-<scope>:<hmac-sha256(ip, salt)>` (raw IP never stored).
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- hmac_nonces: replay store for Worker-verified HMAC callbacks
-- (POST /internal/d1-apply, GET /internal/d1-read). Rev 3 §C-1.10:
-- a nonce is recorded ONLY after the signature verifies. Rows expire
-- (validity window + 5 minutes) and are pruned best-effort on verify.
CREATE TABLE IF NOT EXISTS hmac_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

-- d1_apply_requests: response replay for POST /internal/d1-apply
-- (Rev 3 §C-1.1). A repeated requestId returns the stored outcome without
-- re-applying. Mutations are idempotent by construction as well, so a
-- double apply could not double-apply state even if the record were lost.
CREATE TABLE IF NOT EXISTS d1_apply_requests (
  request_id TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- pull_queue: Worker-pull model (design v1, 28 Nov 2026). One row per job
-- that the Worker has enqueued for the VM poller. The job payload stays
-- in `jobs.data`; this table holds only coordination state. The claim is
-- a single atomic UPDATE...RETURNING (oldest queued job). States:
-- queued | claimed | rendering | done | failed | dead. Terminal states
-- (done/failed/dead) have no transition out, except the deliberate
-- /api/retry requeue (failed -> queued, a user action, not a poller or
-- watchdog transition). The watchdog (handleScheduled + claim-time sweep)
-- requeues stale claims (heartbeat > 15 min, attempts < 3), dead-letters
-- at attempts >= 3, and expires queued jobs older than 24 h as failed
-- 'permit-never-issued'.
CREATE TABLE IF NOT EXISTS pull_queue (
  job_id         TEXT PRIMARY KEY,
  state          TEXT NOT NULL,
  canonical_hash TEXT NOT NULL,
  audience       TEXT NOT NULL,
  claimed_by     TEXT,
  claimed_at     INTEGER,
  lease_until    INTEGER,
  heartbeat_at   INTEGER,
  attempts       INTEGER NOT NULL DEFAULT 0,
  r2_key         TEXT,
  clip_sha256    TEXT,
  clip_bytes     INTEGER,
  error          TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pull_queue_state_created
  ON pull_queue (state, created_at);
CREATE INDEX IF NOT EXISTS idx_pull_queue_lease
  ON pull_queue (state, lease_until);

-- licence_mirror: Worker-side mirror of the licence determination
-- (pull-model design v1 §7.2). The authoritative record stays the
-- VM-side file /etc/nova-api/licence-determination.json; the mirror
-- exists only so the Worker can fail fast at enqueue (403
-- licence-undetermined) instead of letting the job wait forever. One
-- row per determination_id; the operator endpoint
-- POST /internal/licence-record refuses to overwrite without
-- force: true + a new audit entry. If the mirror and the VM file
-- disagree, the dispatch-time VM-file check governs.
CREATE TABLE IF NOT EXISTS licence_mirror (
  determination_id   TEXT PRIMARY KEY,
  kind               TEXT NOT NULL,
  licence_text_sha256 TEXT NOT NULL,
  checkpoint_sha256  TEXT NOT NULL,
  determined_at      TEXT NOT NULL,
  evidence_ref       TEXT,
  recorded_at        INTEGER NOT NULL,
  recorded_by        TEXT NOT NULL
);

-- poller_heartbeat: last-poll stamp per poller id, written by the Worker
-- on every GET /internal/jobs/next call (including 204s). The public
-- capacity endpoint reads it for poller liveness (last poll < 5 min).
-- One row per poller; the design authorises exactly one poller
-- ("poller-1").
CREATE TABLE IF NOT EXISTS poller_heartbeat (
  poller_id    TEXT PRIMARY KEY,
  last_poll_at INTEGER NOT NULL,
  last_job_id  TEXT
);

-- keyframes: per-job keyframe images staged via POST /api/keyframe
-- (1 Dec 2026). One row per staged image, keyed by the SHA-256 of its
-- bytes; the bytes live content-addressed in R2 (keyframes/<sha256>).
-- owner_token_id binds the digest to the verified owner identity that
-- staged it — /api/generate refuses a digest staged by any other
-- identity. Rows are never auto-deleted: a digest may be referenced by
-- several jobs, so retention is an operator decision, not a sweep.
CREATE TABLE IF NOT EXISTS keyframes (
  sha256         TEXT PRIMARY KEY,
  owner_token_id TEXT NOT NULL,
  content_type   TEXT NOT NULL,
  bytes          INTEGER NOT NULL,
  width          INTEGER NOT NULL,
  height         INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);
