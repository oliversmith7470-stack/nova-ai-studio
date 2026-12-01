// NOVA AI Studio — VM job poller (pull model, design v1 §5).
//
// Long-polls the Worker's GET /internal/jobs/next, claims a job,
// runs the upload preflight, dispatches it through the EXISTING LTX
// Kaggle executor, hashes the rendered clip, mints a presigned PUT for
// that hash (POST result { state: 'upload-ready' }), uploads it to R2
// under the corrected contract, and posts the result to POST
// /internal/jobs/:id/result. One poller, one job, one GPU session —
// it never holds more than one job at a time.
//
// Authorisation boundary: the WORKER is the boundary (owner-token gate
// at enqueue). Before dispatch the poller enforces, in order:
//   1. claim sanity (canonical hash is 64-hex, audience personal,
//      checkpoint is the pinned CHECKPOINT_SHA256, mode single/plan,
//      at least one scene);
//   2. credential-pattern scan of the job + scene prompts
//      (data-guard scanCredentialPatterns — no credential-like text is
//      ever pushed to Kaggle);
//   3. the VM-side licence file (licenceSatisfiedFor — authoritative;
//      the Worker's mirror is fail-fast only);
//   4. dispatch authorisation: the live VM-side activation state
//      (strict-verified activation.conf, re-read per claim) OR the
//      commissioning permit (commissioningAuthorised on the CLAIMED
//      canonical hash — the operator issues a permit for the hash the
//      enqueue response returned). Activation authorises directly; a
//      live permit for the job is then adopted + consumed so the
//      ledger stays exact, but adoption never gates dispatch.
// The poller calls executor.submit() directly, NOT executor.start():
// start() requires a server-generated personal attestation that only
// the API's (now disabled) submit path could mint. The four checks
// above are the pull-model replacement for that boundary, and are
// documented here rather than silently bypassed.
//
// Requeue-after-crash is safe because the kernel slug is deterministic:
// the executor job id is derived from the Worker job id + scene index
// (executorJobId), so a re-claim after a crash resumes the SAME kernel
// (transport.exists) instead of pushing a second one. A permit is
// consumed exactly once per job, before the first scene's push, in the
// same serialised section as that push (the poller is single-threaded,
// so this is by construction).
//
// The API-side ~45-minute job timeout is NOT carried over — the claim
// lease (15 min) + 5-minute heartbeat replaces it. The 12-hour Kaggle
// backstop stays. A permit that is not issued yet is waited for (with
// heartbeats) for at most one lease from the claim; then the poller
// stops heartbeating and lets the watchdog requeue the job — it never
// fails a job for a missing permit, because a permit may be issued
// later.
//
// Multi-scene jobs render one kernel per scene; the scene MP4s are
// concatenated with ffmpeg (same codec/fps from the same pipeline, so
// -c copy is safe) into the single job clip, which is uploaded to the
// Worker-minted upload-identity key
// jobs/<job_id>/<upload_id>/clip.mp4. A single-scene job uploads its
// MP4 directly.
//
// Secrets: the poller secret pair (NOVA_POLLER_SECRET /
// NOVA_POLLER_SIGNING_SECRET) arrives from the environment (the systemd
// unit's EnvironmentFile) or from the .env file next to the config.
// They are never logged. The Kaggle credential is the host's own
// (~/.kaggle/kaggle.json for the nova-api user) — the poller refuses to
// start without it. The VM never holds R2 credentials: the clip upload
// uses the claim's presigned PUT URL only.
//
// Usage: node poller.mjs --config /home/hatch/nova-poller/config.json
//   [--secret-env /home/hatch/nova-poller/poller-secret.env]

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { signApiCall } from '../api-server/auth.js';
import { ApiStateStore } from '../api-server/state-store.js';
import { licenceSatisfiedFor } from '../api-server/licence.js';
import {
  ACTIVATION_CONFIG_PATH,
  readActivationConfigWithHash,
  verifyActivationConfigFile,
} from '../api-server/activation.js';
import {
  commissioningAuthorised,
  consumeCommissioningPermit,
} from '../api-server/commissioning.js';
import { CHECKPOINT_SHA256 } from '../phase6/config.js';
import { DEFAULT_JOB_BUDGET_HOURS } from '../api-server/per-origin-ledger.js';
import { LtxKaggleExecutor } from '../engines/ltx-executor.js';
import { kernelSlug } from '../kaggle-executor.js';
import {
  KaggleCliTransport,
  kaggleCredentialPresent,
} from '../kaggle-transport.js';
import { getStagingManifest, LTX_MODEL_ID } from '../staging.js';
import { scanCredentialPatterns } from '../data-guard.js';

const execFileAsync = promisify(execFile);

export const POLLER_KEY_ID = 'poller-v1';
export const POLLER_ID = 'poller-1';
export const MAX_CLIP_BYTES = 500 * 1024 * 1024; // Worker cap (design §3.3)
export const KAGGLE_POLL_INTERVAL_MS = 60_000; // CLI is rate-limited
export const KERNEL_BACKSTOP_MS = 12 * 3600 * 1000; // Kaggle GPU session limit

// Poll cadence vs the Worker's rate limit (tuned 1 Dec 2026). The
// Worker stamps poller_heartbeat.last_poll_at at the END of each
// /internal/jobs/next call and 429s (Retry-After: 60) any poll that
// arrives < 5 s after that stamp (PULL_POLLER_MIN_INTERVAL_MS). The
// old loop re-polled immediately after a 204, so every cycle earned
// the 60 s penalty: 30 s hold + 60 s backoff ≈ 91 s effective
// cadence, 23 poll-429s per 35 min. The fix is a minimum gap
// between a poll response and the next poll: 7 s (5 s limit + 2 s
// margin; server stamp -> client receipt -> next arrival only adds
// RTT, so 7 s client-side is always > 5 s server-side) plus up to
// 1 s jitter. Clean cadence ≈ 37 s (30 s hold + ~7 s gap) — faster
// pickup than the penalised 91 s, with zero routine 429s. A 429
// that still occurs honours Retry-After; without one it backs off
// exponentially from 60 s, capped at 5 min, reset on success.
export const POLL_MIN_GAP_MS = 7_000; // default; config pollMinGapMs overrides
export const POLL_GAP_JITTER_MS = 1_000; // uniform [0, 1000) added to the gap
export const POLL_429_BASE_MS = 60_000; // first 429 backoff without Retry-After
export const POLL_429_MAX_MS = 300_000; // 429 backoff cap (Retry-After honoured up to this)

// Parse a Retry-After header value (delta-seconds or HTTP-date) to
// milliseconds, capped at POLL_429_MAX_MS. Returns null when the
// header is absent or unparseable (caller falls back to exponential
// backoff). Pure + exported for tests.
export function parseRetryAfterMs(value, nowMs) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, POLL_429_MAX_MS);
  }
  const when = Date.parse(trimmed);
  if (Number.isFinite(when)) {
    return Math.min(Math.max(when - nowMs, 0), POLL_429_MAX_MS);
  }
  return null;
}
export const PERMIT_WAIT_MARGIN_MS = 60_000; // stop heartbeating this far before lease end

// Upload contract (correction-4 strengthened recovery, Claude verdict
// 30 Nov 2026) — the Worker and the poller agree on exactly one
// contract. The poller hashes the clip FIRST, asks the Worker for a
// presigned PUT minted for THAT hash (POST result { state:
// 'upload-ready' }), then PUTs with exactly the signed headers
// (Content-Type: video/mp4, x-amz-meta-sha256: <clip sha256>) plus
// Content-Length: <bytes>. Content-Length is NOT in SignedHeaders,
// so it cannot break the signature — but R2 requires it on PUT
// (30 Nov 2026: a stream body without it is sent chunked and R2
// answers 411 MissingContentLength). R2 rejects any x-amz-* header
// not in SignedHeaders, so the poller must never improvise headers
// after the URL is minted. A job is done only after the Worker
// verifies the stored object.
export const PULL_UPLOAD_CONTENT_TYPE = 'video/mp4'; // the one fixed Content-Type the contract signs
export const UPLOAD_MAX_PUT_ATTEMPTS = 3; // total PUT attempts per upload identity (first try + 2 bounded retries)
export const UPLOAD_MAX_MINTS = 2; // total upload-ready mints per uploadClipWithRetry call (first mint + 1 re-mint on an expired URL); the preflight proof mints once separately and is not counted here
export const UPLOAD_RETRY_DELAYS_MS = [1000, 2000]; // backoff between PUT retries (via sleepImpl, so tests run instantly)
export const DONE_VERIFY_MAX_ATTEMPTS = 3; // done POST attempts when the object is missing at verification
export const DONE_VERIFY_RETRY_DELAY_MS = 2000; // backoff between done re-verifications

// Classified upload failure (Correction E). The kind decides the
// response — a signature defect is NEVER retried; a transient failure
// is retried with bounded backoff; an expired URL is re-minted once.
export class UploadError extends Error {
  // kind: 'signature' | 'expired' | 'transient' | 'http' | 'mint'
  constructor(kind, message) {
    super(message);
    this.name = 'UploadError';
    this.kind = kind;
  }
}

// Verification failure at `done` (Correction C): the stored object did
// not verify — the clip is rejected, never marked done.
export class VerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VerificationError';
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// -- deterministic executor job id ---------------------------------------
//
// executorJobId(jobId, sceneIndex) is `job_` + the SHA-256 of
// "<jobId>:<sceneIndex>" laid out as a uuid (8-4-4-4-12). kernelSlug()
// keeps the first two groups, so the kernel slug is
// `job-<hash8>-<hash4>` — deterministic per (job, scene), unique across
// scenes of one job and across jobs. A re-claim after a crash recomputes
// the same id and resumes the same kernel. The derivation is documented
// here so the operator can find a job's kernel on Kaggle from the job id.
export function executorJobId(jobId, sceneIndex) {
  const hex = createHash('sha256').update(`${jobId}:${sceneIndex}`).digest('hex');
  return `job_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function kernelIdFor(kaggleUsername, jobId, sceneIndex) {
  return `${kaggleUsername}/nova-gpu-cloud-${kernelSlug(executorJobId(jobId, sceneIndex))}`;
}

// -- config ---------------------------------------------------------------

export function defaultConfigDir() {
  return path.join(os.homedir(), 'nova-poller');
}

// The design's exact config fields (§5.2), plus the optional paths the
// poller needs (all defaulting into the config's directory, so the home
// dir stays self-contained). workerOrigin must be an https URL with a
// hostname — a literal IP is rejected (Rev 3 §C-1.7, same rule as the
// D1 client). A malformed config refuses to start (fail closed).
export function loadConfig(configPath) {
  const raw = fs.readFileSync(configPath, 'utf8');
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch {
    throw new Error(`poller config is not valid JSON: ${configPath}`);
  }
  const fail = (msg) => { throw new Error(`poller config: ${msg}`); };
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) fail('must be a JSON object');
  let origin;
  try {
    origin = new URL(cfg.workerOrigin);
  } catch {
    fail('workerOrigin must be a URL');
  }
  if (origin.protocol !== 'https:') fail('workerOrigin must be https');
  if (!origin.hostname || /^\d+\.\d+\.\d+\.\d+$/.test(origin.hostname)) {
    fail('workerOrigin must be a hostname, not an IP');
  }
  if (cfg.pollerId !== POLLER_ID) fail(`pollerId must be ${POLLER_ID}`);
  const num = (name, min, max) => {
    const v = cfg[name];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || (max !== undefined && v > max)) {
      fail(`${name} must be a number in [${min}, ${max ?? '∞'})`);
    }
    return v;
  };
  const config = {
    workerOrigin: origin.origin,
    pollerId: cfg.pollerId,
    pollHoldMs: num('pollHoldMs', 0, 30000),
    // Optional (older configs predate it): minimum gap between a poll
    // response and the next poll, so the loop never earns the
    // Worker's 5 s-minimum-interval 429. Defaults to POLL_MIN_GAP_MS.
    pollMinGapMs: cfg.pollMinGapMs === undefined
      ? POLL_MIN_GAP_MS
      : num('pollMinGapMs', 1000, 120000),
    pollRecheckMs: num('pollRecheckMs', 100),
    heartbeatIntervalMs: num('heartbeatIntervalMs', 1000),
    leaseMs: num('leaseMs', 1000),
    clientTimeoutMs: num('clientTimeoutMs', 1000),
    kaggleUsername: typeof cfg.kaggleUsername === 'string' && cfg.kaggleUsername.length > 0
      ? cfg.kaggleUsername
      : fail('kaggleUsername must be a non-empty string'),
    kaggleBin: typeof cfg.kaggleBin === 'string' && cfg.kaggleBin.length > 0 ? cfg.kaggleBin : 'kaggle',
    ffprobeBin: typeof cfg.ffprobeBin === 'string' && cfg.ffprobeBin.length > 0 ? cfg.ffprobeBin : 'ffprobe',
    ffmpegBin: typeof cfg.ffmpegBin === 'string' && cfg.ffmpegBin.length > 0 ? cfg.ffmpegBin : 'ffmpeg',
  };
  if (config.clientTimeoutMs <= config.pollHoldMs) {
    fail('clientTimeoutMs must exceed pollHoldMs (a normal hold must return, not time out)');
  }
  const dir = path.dirname(path.resolve(configPath));
  config.dir = dir;
  config.packageDir = typeof cfg.packageDir === 'string' && cfg.packageDir.length > 0
    ? cfg.packageDir : path.join(dir, 'packages');
  config.outputRoot = typeof cfg.outputRoot === 'string' && cfg.outputRoot.length > 0
    ? cfg.outputRoot : path.join(dir, 'kaggle-output');
  config.statePath = typeof cfg.statePath === 'string' && cfg.statePath.length > 0
    ? cfg.statePath : path.join(dir, 'poller-state.json');
  config.healthPath = typeof cfg.healthPath === 'string' && cfg.healthPath.length > 0
    ? cfg.healthPath : path.join(dir, 'poller-health.json');
  if (typeof cfg.licenceDeterminationPath === 'string' && cfg.licenceDeterminationPath.length > 0) {
    config.licenceDeterminationPath = cfg.licenceDeterminationPath;
  }
  if (typeof cfg.commissioningPermitPath === 'string' && cfg.commissioningPermitPath.length > 0) {
    config.commissioningPermitPath = cfg.commissioningPermitPath;
  }
  config.activationConfigPath =
    typeof cfg.activationConfigPath === 'string' && cfg.activationConfigPath.length > 0
      ? cfg.activationConfigPath
      : ACTIVATION_CONFIG_PATH;
  return config;
}

// The poller secret pair: environment first (the systemd unit's
// EnvironmentFile), else the .env file next to the config (operator /
// manual runs). Returns { transportSecret, signingSecret }. Never logs
// a value. Throws when either is missing (fail closed).
export function loadSecrets({ env = process.env, secretEnvPath = null } = {}) {
  let transportSecret = env.NOVA_POLLER_SECRET;
  let signingSecret = env.NOVA_POLLER_SIGNING_SECRET;
  if ((!transportSecret || !signingSecret) && secretEnvPath) {
    try {
      const text = fs.readFileSync(secretEnvPath, 'utf8');
      for (const line of text.split('\n')) {
        const m = line.match(/^\s*(NOVA_POLLER_SECRET|NOVA_POLLER_SIGNING_SECRET)\s*=\s*(.+?)\s*$/);
        if (!m) continue;
        if (m[1] === 'NOVA_POLLER_SECRET' && !transportSecret) transportSecret = m[2];
        if (m[1] === 'NOVA_POLLER_SIGNING_SECRET' && !signingSecret) signingSecret = m[2];
      }
    } catch {
      // No file (or unreadable): fall through to the missing-secret error.
    }
  }
  if (typeof transportSecret !== 'string' || transportSecret.length === 0
    || typeof signingSecret !== 'string' || signingSecret.length === 0) {
    throw new Error('poller secret missing: NOVA_POLLER_SECRET and NOVA_POLLER_SIGNING_SECRET are required (environment or poller-secret.env)');
  }
  return { transportSecret, signingSecret };
}

// -- activation reader ------------------------------------------------------
//
// Live VM-side activation state for dispatch authorisation (1 Dec
// 2026). Mirrors the API side's §3.3 discipline: the activation file
// is strict-verified at startup (baseline) and re-verified at every
// read; ANY verification failure latches — activation stays invalid
// until the poller restarts (a controlled restart re-baselines). A
// missing file with no baseline reads as both flags false (the permit
// path governs). read() returns { personalActivated, activationValid,
// reason }: personalActivated is true only on a verified file whose
// personal flag is on; activationValid is false exactly when
// verification failed (the commissioning predicate then refuses with
// 'activation-invalid' — a broken activation file blocks even permit
// dispatch: fail closed).
export function createActivationReader({
  configPath = ACTIVATION_CONFIG_PATH,
  readBaselineImpl = readActivationConfigWithHash,
  verifyImpl = verifyActivationConfigFile,
  log = () => {},
} = {}) {
  let baseline = null;
  let latchedFailure = null;
  try {
    const loaded = readBaselineImpl(configPath);
    baseline = loaded.sha256 === null ? null : loaded.flags;
  } catch (err) {
    latchedFailure = 'startup-strict-failure';
    log('error', 'activation-startup-failed', String(err?.message ?? err));
  }
  return {
    read() {
      if (latchedFailure) {
        return { personalActivated: false, activationValid: false, reason: latchedFailure };
      }
      const v = verifyImpl(configPath, { expectedFlags: baseline });
      if (!v.ok) {
        latchedFailure = v.reason;
        log('error', 'activation-verify-failed', `reason=${v.reason} (latched until restart)`);
        return { personalActivated: false, activationValid: false, reason: v.reason };
      }
      return {
        personalActivated: v.flags.personalProductionActivated === true,
        activationValid: true,
        reason: null,
      };
    },
  };
}

// -- per-job keyframes ------------------------------------------------------
//
// A claimed scene may carry keyframes { first: {sha256, url}, last? }
// (minted by the Worker at claim time). The poller downloads each
// frame, re-verifies its SHA-256 against the claim, decodes +
// centre-crops/resizes it to the 1024x576 render size, and rides the
// frames to Kaggle in a per-job private dataset (deterministic slug,
// so a re-claim reuses it). Any failure — download, digest mismatch,
// undecodable bytes, dataset not ready — fails the scene loudly; the
// poller NEVER falls back to the proof keyframes for a keyframe job
// (that would silently render the wrong film).
export const KEYFRAME_MAX_BYTES = 8 * 1024 * 1024; // mirrors the Worker staging cap
export const KEYFRAME_DATASET_WAIT_MS = 5 * 60 * 1000;
export const KEYFRAME_DATASET_POLL_MS = 10_000;

export function keyframeDatasetSlug(jobId, sceneIndex) {
  const hex = createHash('sha256').update(`${jobId}:${sceneIndex}`).digest('hex');
  return `nova-kf-${hex.slice(0, 12)}-s${sceneIndex}`;
}

export function keyframeDatasetId(kaggleUsername, jobId, sceneIndex) {
  return `${kaggleUsername}/${keyframeDatasetSlug(jobId, sceneIndex)}`;
}

// -- clip validation -------------------------------------------------------

// Validate a rendered clip with ffprobe (phone-playback law: the probe
// must quote pix_fmt explicitly). Returns { ok: true, pixFmt, duration,
// codec } or { ok: false, reason }. Throws only on an ffprobe spawn
// failure (missing binary — a configuration error, not a bad clip).
export async function validateClip(clipPath, { ffprobeBin = 'ffprobe', execImpl = execFileAsync } = {}) {
  let out;
  try {
    out = await execImpl(ffprobeBin, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,pix_fmt,width,height',
      '-show_entries', 'format=duration',
      '-of', 'json',
      clipPath,
    ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  } catch (err) {
    return { ok: false, reason: `ffprobe failed: ${err?.message ?? err}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(out.stdout ?? ''));
  } catch {
    return { ok: false, reason: 'ffprobe output unparseable' };
  }
  const stream = (parsed.streams || [])[0];
  if (!stream) return { ok: false, reason: 'no video stream' };
  if (stream.pix_fmt !== 'yuv420p') {
    return { ok: false, reason: `pix_fmt is ${stream.pix_fmt ?? 'unknown'}, not yuv420p` };
  }
  const duration = Number(parsed.format?.duration ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) {
    return { ok: false, reason: 'duration missing or zero' };
  }
  return { ok: true, pixFmt: stream.pix_fmt, duration, codec: stream.codec_name ?? null };
}

// Concatenate per-scene MP4s (same codec/fps from the same pipeline) into
// one job clip with ffmpeg -c copy. Throws on failure.
export async function concatenateClips(clipPaths, outPath, { ffmpegBin = 'ffmpeg', execImpl = execFileAsync } = {}) {
  const listPath = `${outPath}.concat.txt`;
  const list = clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n';
  fs.writeFileSync(listPath, list);
  try {
    await execImpl(ffmpegBin, [
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', outPath,
    ], { timeout: 600_000, maxBuffer: 1024 * 1024 });
  } finally {
    try { fs.rmSync(listPath, { force: true }); } catch { /* best-effort */ }
  }
  return outPath;
}

// -- the poller ------------------------------------------------------------

export class PollerFatalError extends Error {}

export class Poller {
  constructor({
    config,
    secrets,
    apiState,
    executor,
    transport,
    fetchImpl = fetch,
    sleepImpl = sleep,
    nowImpl = () => Date.now(),
    randomImpl = Math.random,
    log = (level, event, detail) => {
      const ts = new Date().toISOString();
      console.log(`${ts} ${level} ${event}${detail ? ' ' + detail : ''}`);
    },
    validateClipImpl = validateClip,
    concatenateClipsImpl = concatenateClips,
    activationImpl = null,
    execImpl = execFileAsync,
  } = {}) {
    if (!config) throw new Error('Poller requires config');
    if (!secrets || !secrets.transportSecret || !secrets.signingSecret) {
      throw new Error('Poller requires the poller secret pair');
    }
    if (!apiState) throw new Error('Poller requires apiState');
    if (!executor) throw new Error('Poller requires executor');
    if (!transport) throw new Error('Poller requires transport');
    this.config = config;
    this.secrets = secrets;
    this.apiState = apiState;
    this.executor = executor;
    this.transport = transport;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.now = nowImpl;
    this.randomImpl = randomImpl;
    this.log = log;
    this.validateClipImpl = validateClipImpl;
    this.concatenateClipsImpl = concatenateClipsImpl;
    this.execImpl = execImpl;
    this.activationImpl = activationImpl ?? createActivationReader({
      configPath: config.activationConfigPath ?? ACTIVATION_CONFIG_PATH,
      log: this.log,
    });
    this.stopped = false;
    this.consecutive401s = 0;
    this.consecutive429s = 0;
    this.backoffMs = 5000;
    this.lastJobId = null;
    this.lastPollEndedAt = null; // now() when the last poll response landed (min-gap clock)
  }

  stop() {
    this.stopped = true;
  }

  // Signed headers for a Worker call. The transport secret goes in
  // X-NOVA-API-SECRET (the Worker's verifyTwoSecretRequest reads that
  // header for both the API and poller secret sets); the poller key id
  // + poller id distinguish the secret set. `path` must include the
  // query string — the Worker signs over pathname + search.
  signedHeaders(method, path, bodyText) {
    const headers = signApiCall(
      this.secrets.transportSecret,
      this.secrets.signingSecret,
      method,
      path,
      bodyText,
    );
    headers['X-NOVA-POLLER-KEY-ID'] = POLLER_KEY_ID;
    headers['X-NOVA-POLLER-ID'] = this.config.pollerId;
    return headers;
  }

  async workerCall(method, path, bodyObj) {
    const bodyText = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
    const res = await this.fetchImpl(this.config.workerOrigin + path, {
      method,
      headers: this.signedHeaders(method, path, bodyText),
      body: method === 'GET' ? undefined : bodyText,
      signal: AbortSignal.timeout(this.config.clientTimeoutMs),
    });
    return res;
  }

  writeHealth(status) {
    const record = {
      status,
      lastPollAt: new Date(this.now()).toISOString(),
      lastJobId: this.lastJobId,
    };
    try {
      const tmp = `${this.config.healthPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n');
      fs.renameSync(tmp, this.config.healthPath);
    } catch (err) {
      this.log('warn', 'health-write-failed', String(err?.message ?? err));
    }
  }

  // One poll. Returns { status: 'none' } (204), { status: 'job', claim }
  // (200), or { status: 'backoff', ms } (429/503/network — the caller
  // sleeps). A 401 is counted; three consecutive 401s throw
  // PollerFatalError (credential error — systemd bounds the restart).
  async pollOnce() {
    const path = `/internal/jobs/next?hold=${this.config.pollHoldMs}`;
    let res;
    try {
      res = await this.workerCall('GET', path);
    } catch (err) {
      this.log('warn', 'poll-network-error', String(err?.message ?? err));
      return { status: 'backoff', ms: this.backoffMs };
    }
    this.writeHealth('polling');
    if (res.status === 204) {
      this.consecutive401s = 0;
      this.consecutive429s = 0;
      this.backoffMs = 5000;
      return { status: 'none' };
    }
    if (res.status === 200) {
      this.consecutive401s = 0;
      this.consecutive429s = 0;
      this.backoffMs = 5000;
      const claim = await res.json();
      return { status: 'job', claim };
    }
    if (res.status === 401) {
      this.consecutive401s += 1;
      this.log('error', 'poll-401', `consecutive=${this.consecutive401s}`);
      if (this.consecutive401s >= 3) {
        throw new PollerFatalError('poller auth failed 3 times consecutively (credential error)');
      }
      return { status: 'backoff', ms: 60_000 };
    }
    if (res.status === 429) {
      // Honour Retry-After when the Worker sends one (it sends 60);
      // otherwise exponential backoff 60 s -> 120 s -> ... capped at
      // 5 min. Never below the min gap, so the retry itself cannot
      // re-earn a 429. With the min-gap cadence this branch should
      // never fire routinely — it is the safety net, not the rhythm.
      this.consecutive429s += 1;
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), this.now());
      const exponentialMs = Math.min(
        POLL_429_BASE_MS * 2 ** (this.consecutive429s - 1),
        POLL_429_MAX_MS,
      );
      const ms = Math.max(retryAfterMs ?? exponentialMs, this.config.pollMinGapMs);
      this.log(
        'warn',
        'poll-429',
        `polling too fast, backing off ${Math.round(ms / 1000)}s`
          + `${retryAfterMs !== null ? ' (Retry-After)' : ''} consecutive=${this.consecutive429s}`,
      );
      return { status: 'backoff', ms };
    }
    if (res.status === 503) {
      this.log('warn', 'poll-503', 'Worker unavailable, backing off');
      return { status: 'backoff', ms: this.backoffMs };
    }
    this.log('warn', 'poll-unexpected-status', `status=${res.status}`);
    return { status: 'backoff', ms: this.backoffMs };
  }

  // The poll loop. Runs until stop() is called or a fatal error throws.
  async run() {
    this.log('info', 'poller-started', `worker=${this.config.workerOrigin} poller=${this.config.pollerId}`);
    while (!this.stopped) {
      // Minimum inter-poll gap: the Worker 429s a poll arriving
      // < 5 s after the previous call's end stamp, so never start a
      // poll until pollMinGapMs (+ jitter) has passed since the last
      // response landed. Job processing and backoff sleeps already
      // exceed the gap, so this only paces the idle 204 rhythm.
      if (this.lastPollEndedAt !== null) {
        const waitMs = this.config.pollMinGapMs - (this.now() - this.lastPollEndedAt);
        if (waitMs > 0) {
          await this.sleepImpl(waitMs + Math.floor(this.randomImpl() * POLL_GAP_JITTER_MS));
        }
        if (this.stopped) break;
      }
      let out;
      try {
        out = await this.pollOnce();
      } catch (err) {
        if (err instanceof PollerFatalError) throw err;
        this.log('warn', 'poll-threw', String(err?.message ?? err));
        out = { status: 'backoff', ms: this.backoffMs };
      }
      this.lastPollEndedAt = this.now();
      if (out.status === 'backoff') {
        await this.sleepImpl(out.ms);
        this.backoffMs = Math.min(this.backoffMs * 3, 60_000);
        continue;
      }
      if (out.status === 'none') continue;
      // A claimed job: process it to a terminal state before polling
      // again (one poller, one job, one GPU session).
      try {
        await this.processClaim(out.claim);
      } catch (err) {
        this.log('error', 'process-claim-threw', String(err?.message ?? err));
      }
    }
    this.log('info', 'poller-stopped', '');
    this.writeHealth('stopped');
  }

  async postResult(jobId, body) {
    const res = await this.workerCall('POST', `/internal/jobs/${jobId}/result`, body);
    if (res.status !== 200) {
      const text = await res.text().catch(() => '');
      throw new Error(`POST result ${body.state} for ${jobId} returned ${res.status}: ${text.slice(0, 200)}`);
    }
    return res.json();
  }

  async heartbeat(jobId, kaggleKernel = null) {
    const body = { state: 'rendering' };
    if (kaggleKernel) body.kaggle_kernel = kaggleKernel;
    try {
      const res = await this.postResult(jobId, body);
      return res.lease_until ?? null;
    } catch (err) {
      this.log('warn', 'heartbeat-failed', `job=${jobId} ${err?.message ?? err}`);
      return null;
    }
  }

  // Verify a claim before any dispatch. Returns { ok: true } or
  // { ok: false, reason }. The canonical hash cannot be recomputed
  // from the claim (the original submit body is not in it) — the check
  // is that it is a well-formed hash AND that a live permit binds
  // exactly this hash (the permit check below). A malformed hash is a
  // fail (the job's record is corrupt).
  verifyClaim(claim) {
    const job = claim?.job;
    if (!job || typeof job !== 'object') return { ok: false, reason: 'invalid-claim' };
    if (typeof job.job_id !== 'string' || job.job_id.length === 0) {
      return { ok: false, reason: 'invalid-claim' };
    }
    if (typeof job.canonical_hash !== 'string' || !SHA256_RE.test(job.canonical_hash)) {
      return { ok: false, reason: 'hash-mismatch' };
    }
    if (job.audience !== 'personal') return { ok: false, reason: 'invalid-claim' };
    if (job.checkpoint_sha256 !== CHECKPOINT_SHA256) {
      return { ok: false, reason: 'licence-undetermined' };
    }
    if (job.mode !== 'single' && job.mode !== 'plan') {
      return { ok: false, reason: 'invalid-claim' };
    }
    if (!Array.isArray(job.scenes) || job.scenes.length === 0) {
      return { ok: false, reason: 'invalid-claim' };
    }
    for (const scene of job.scenes) {
      if (typeof scene?.prompt !== 'string' || scene.prompt.length === 0) {
        return { ok: false, reason: 'invalid-claim' };
      }
      if (scene.keyframes !== undefined) {
        const kf = scene.keyframes;
        const frameOk = (f) =>
          f && typeof f === 'object' && !Array.isArray(f) &&
          typeof f.sha256 === 'string' && SHA256_RE.test(f.sha256) &&
          typeof f.url === 'string' && f.url.startsWith('https://');
        if (!kf || typeof kf !== 'object' || Array.isArray(kf) ||
            !frameOk(kf.first) ||
            (kf.last !== undefined && !frameOk(kf.last))) {
          return { ok: false, reason: 'invalid-claim' };
        }
      }
    }
    return { ok: true };
  }

  // Credential-pattern scan of the job + scene prompts. Returns the
  // matching pattern NAME (never the matched text) or null.
  scanClaim(claim) {
    const job = claim.job;
    const texts = [];
    if (typeof job.prompt === 'string') texts.push(job.prompt);
    for (const scene of job.scenes) texts.push(scene.prompt);
    for (const text of texts) {
      const hit = scanCredentialPatterns(text);
      if (hit) return hit;
    }
    return null;
  }

  // Wait for dispatch authorisation for this job: live activation OR
  // a commissioning permit (1 Dec 2026). Activation is re-read from
  // the strict activation file on every iteration; when personal
  // production is activated, dispatch is authorised directly (the
  // permit predicate's own contract: "the caller only invokes this
  // predicate when the flag is off; a flag already on authorises
  // through the ordinary path instead"). When activation is off, the
  // permit path is unchanged: wait (heartbeating) for a live permit
  // bound to this job's hash. Returns { ok: true, via: 'activation',
  // activation } | { ok: true, via: 'permit', permit, activation } |
  // { ok: false, reason, activation } when the wait runs out (the
  // caller stops heartbeating and lets the watchdog requeue — a
  // permit may be issued later, so the job is never failed for this).
  // The wait is bounded to one lease from the claim.
  async waitForPermit(claim, claimedAtMs) {
    const job = claim.job;
    const deadline = claimedAtMs + this.config.leaseMs - PERMIT_WAIT_MARGIN_MS;
    for (;;) {
      const activation = this.activationImpl.read();
      if (activation.personalActivated && activation.activationValid) {
        return { ok: true, via: 'activation', activation };
      }
      const auth = commissioningAuthorised(this.apiState, {
        jobCanonicalHash: job.canonical_hash,
        origin: 'nova',
        keyId: 'worker',
        personalActivated: activation.personalActivated,
        activationValid: activation.activationValid,
        checkpointSha256: CHECKPOINT_SHA256,
        jobHours: DEFAULT_JOB_BUDGET_HOURS,
        nowMs: this.now(),
      });
      if (auth.ok) return { ok: true, via: 'permit', permit: auth.permit, activation };
      if (this.now() >= deadline || this.stopped) {
        return { ok: false, reason: auth.reason, activation };
      }
      this.log('info', 'permit-wait', `job=${job.job_id} reason=${auth.reason}`);
      await this.heartbeat(job.job_id);
      const remaining = deadline - this.now();
      await this.sleepImpl(Math.min(this.config.heartbeatIntervalMs, Math.max(0, remaining)));
    }
  }

  // Process one claimed job to a terminal Worker state (done/failed),
  // or leave it claimed (permit not yet issued) for the watchdog.
  async processClaim(claim) {
    const job = claim.job;
    const jobId = job?.job_id ?? 'unknown';
    this.lastJobId = jobId;
    this.writeHealth('processing');
    const claimedAtMs = this.now();
    this.log('info', 'claim', `job=${jobId} scenes=${Array.isArray(job?.scenes) ? job.scenes.length : 0}`);

    // 1. Claim sanity.
    const verified = this.verifyClaim(claim);
    if (!verified.ok) {
      this.log('error', 'claim-rejected', `job=${jobId} reason=${verified.reason}`);
      await this.postResult(jobId, { state: 'failed', error: verified.reason });
      return;
    }
    // 2. Credential-pattern scan (no credential-like text to Kaggle).
    const patternHit = this.scanClaim(claim);
    if (patternHit) {
      this.log('error', 'claim-rejected', `job=${jobId} reason=credential-pattern:${patternHit}`);
      await this.postResult(jobId, { state: 'failed', error: 'credential-pattern' });
      return;
    }
    // 3. VM-side licence file (authoritative; the Worker's mirror is
    // fail-fast only).
    if (!licenceSatisfiedFor(this.apiState, CHECKPOINT_SHA256)) {
      this.log('error', 'claim-rejected', `job=${jobId} reason=licence-undetermined`);
      await this.postResult(jobId, { state: 'failed', error: 'licence-undetermined' });
      return;
    }
    // 4. Upload preflight (Correction D): verify the COMPLETE upload
    // pipeline before any GPU work is spent. Runs BEFORE the permit
    // wait on purpose — a preflight failure burns nothing, so the job
    // is left claimed for the watchdog to requeue and a later re-claim
    // re-runs the preflight. (A preflight run minutes before the
    // upload is a fail-fast gate, not a guarantee — the upload itself
    // still fails loudly, with failure-specific handling, if R2 breaks
    // in between.)
    const preflight = await this.runUploadPreflight(jobId);
    if (!preflight.ok) {
      this.log('error', 'upload-preflight-failed', `job=${jobId} reason=${preflight.reason} (leaving claimed for the watchdog)`);
      return;
    }
    this.log('info', 'upload-preflight-pass', `job=${jobId}`);
    // 5. Dispatch authorisation: live activation OR a commissioning
    // permit (binds the claimed canonical hash). Activation authorises
    // directly; a live permit for this exact job is then adopted +
    // consumed so the ledger stays exact (the API side's flag-on
    // adoption), but adoption never gates dispatch. On the permit
    // path, a missing permit is waited for, never a failure, and the
    // permit is consumed exactly once per job, before the first push.
    const authRes = await this.waitForPermit(claim, claimedAtMs);
    if (!authRes.ok) {
      this.log('warn', 'permit-wait-expired', `job=${jobId} reason=${authRes.reason} (leaving claimed for the watchdog)`);
      return;
    }
    if (authRes.via === 'activation') {
      this.log('info', 'activation-authorised', `job=${jobId}`);
      const adopt = commissioningAuthorised(this.apiState, {
        jobCanonicalHash: job.canonical_hash,
        origin: 'nova',
        keyId: 'worker',
        personalActivated: authRes.activation.personalActivated,
        activationValid: authRes.activation.activationValid,
        checkpointSha256: CHECKPOINT_SHA256,
        jobHours: DEFAULT_JOB_BUDGET_HOURS,
        nowMs: this.now(),
      });
      if (adopt.ok) {
        const consumed = consumeCommissioningPermit(this.apiState, adopt.permit.permit_id, {
          jobId,
          nowMs: this.now(),
        });
        if (consumed.ok) {
          this.log('info', 'permit-adopted', `job=${jobId} permit=${adopt.permit.permit_id}`);
        } else {
          this.log('warn', 'permit-adopt-failed', `job=${jobId} reason=${consumed.reason} (activation authorises regardless)`);
        }
      }
    } else {
      const permit = authRes.permit;
      const consumed = consumeCommissioningPermit(this.apiState, permit.permit_id, {
        jobId,
        nowMs: this.now(),
      });
      if (!consumed.ok) {
        this.log('error', 'permit-consume-failed', `job=${jobId} reason=${consumed.reason}`);
        await this.postResult(jobId, { state: 'failed', error: 'permit-consume-failed' });
        return;
      }
      this.log('info', 'permit-consumed', `job=${jobId} permit=${permit.permit_id}`);
    }

    // 6. Render each scene (resume-or-push per scene), then assemble
    // the job clip and upload it.
    const manifest = getStagingManifest(LTX_MODEL_ID, 'official');
    const sceneClips = [];
    try {
      for (const scene of job.scenes) {
        const clipPath = await this.dispatchScene(claim, scene, manifest);
        sceneClips.push(clipPath);
        if (this.stopped) {
          this.log('warn', 'stop-requested-mid-job', `job=${jobId} (leaving claimed for the watchdog)`);
          return;
        }
      }
    } catch (err) {
      this.log('error', 'scene-failed', `job=${jobId} ${err?.message ?? err}`);
      await this.postResult(jobId, { state: 'failed', error: String(err?.message ?? err).slice(0, 200) });
      return;
    }
    // Assemble (multi-scene) + validate + upload state machine + done.
    // Upload states (Correction B, §2): hashing -> upload-ready
    // (mint) -> uploading -> uploaded -> verifying -> done | failed.
    // DONE is terminal only after the Worker verifies the stored
    // object; an unverified upload is never a completed clip, and a
    // verification failure is never silently converted into success.
    try {
      fs.mkdirSync(this.config.outputRoot, { recursive: true });
      const jobClip = sceneClips.length === 1
        ? sceneClips[0]
        : await this.concatenateClipsImpl(sceneClips, path.join(this.config.outputRoot, `${jobId}.clip.mp4`), {
          ffmpegBin: this.config.ffmpegBin,
        });
      const check = await this.validateClipImpl(jobClip, { ffprobeBin: this.config.ffprobeBin });
      if (!check.ok) {
        this.log('error', 'clip-validation-failed', `job=${jobId} reason=${check.reason}`);
        await this.postResult(jobId, { state: 'failed', error: 'clip-validation-failed' });
        return;
      }
      const stat = fs.statSync(jobClip);
      if (stat.size > MAX_CLIP_BYTES) {
        this.log('error', 'clip-too-large', `job=${jobId} bytes=${stat.size}`);
        await this.postResult(jobId, { state: 'failed', error: 'clip-too-large' });
        return;
      }
      this.log('info', 'upload-state', `job=${jobId} state=hashing`);
      const { sha256, bytes } = await this.hashClip(jobClip);
      const uploaded = await this.uploadClipWithRetry(jobId, jobClip, sha256, bytes);
      this.log('info', 'clip-uploaded', `job=${jobId} bytes=${bytes} sha256=${sha256.slice(0, 12)}… key=${uploaded.r2Key}`);
      this.log('info', 'upload-state', `job=${jobId} state=verifying`);
      await this.postDoneWithRetry(jobId, { clip_sha256: sha256, clip_bytes: bytes, r2_key: uploaded.r2Key });
      this.log('info', 'upload-state', `job=${jobId} state=done`);
      this.log('info', 'job-done', `job=${jobId}`);
    } catch (err) {
      if (err instanceof UploadError && err.kind === 'signature') {
        // A signature mismatch is a diagnostic failure, never a retry:
        // the upload contract is wrong — retrying the same PUT would
        // 403 forever. Preserve the evidence in the job's error.
        this.log('error', 'upload-signature-failed', `job=${jobId} ${err.message}`);
        await this.postResult(jobId, { state: 'failed', error: `upload-signature-failed: ${err.message}`.slice(0, 200) });
        return;
      }
      if (err instanceof VerificationError) {
        this.log('error', 'clip-verification-failed', `job=${jobId} ${err.message}`);
        await this.postResult(jobId, { state: 'failed', error: `clip-verification-failed: ${err.message}`.slice(0, 200) });
        return;
      }
      this.log('error', 'upload-or-done-failed', `job=${jobId} ${err?.message ?? err}`);
      await this.postResult(jobId, { state: 'failed', error: String(err?.message ?? err).slice(0, 200) });
    }
  }

  // Prepare a scene's job keyframes: download each frame from its
  // claim-minted presigned URL, re-verify the SHA-256 against the
  // claim, decode + centre-crop/resize to 1024x576, and ride the
  // frames to Kaggle in a per-job private dataset (created if absent,
  // then waited on until ready). Returns { datasetId, hasLast,
  // firstSha256, lastSha256 }. Throws on any failure — the caller
  // fails the job; there is no fallback to the proof keyframes.
  async prepareSceneKeyframes(claim, scene) {
    const jobId = claim.job.job_id;
    const kf = scene.keyframes;
    const slug = keyframeDatasetSlug(jobId, scene.index);
    const datasetId = keyframeDatasetId(this.config.kaggleUsername, jobId, scene.index);
    const dir = path.join(this.config.packageDir, slug);
    fs.mkdirSync(dir, { recursive: true });

    const stageFrame = async (frame, name) => {
      const res = await this.fetchImpl(frame.url, {
        method: 'GET',
        signal: AbortSignal.timeout(this.config.clientTimeoutMs),
      });
      if (res.status !== 200) {
        throw new Error(`keyframe download failed for scene ${scene.index} ${name}: HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > KEYFRAME_MAX_BYTES) {
        throw new Error(`keyframe ${name} size out of range: ${buf.length} bytes`);
      }
      const sha = createHash('sha256').update(buf).digest('hex');
      if (sha !== frame.sha256.toLowerCase()) {
        throw new Error(
          `keyframe-hash-mismatch: scene ${scene.index} ${name} downloaded ${sha.slice(0, 12)}… != claimed ${frame.sha256.slice(0, 12)}…`,
        );
      }
      const srcPath = path.join(dir, `${name}_source`);
      const outPath = path.join(dir, `${name}_frame.png`);
      fs.writeFileSync(srcPath, buf);
      try {
        // Decode + centre-crop/resize to the render size. ffmpeg fails
        // loudly on undecodable bytes — a structurally-plausible image
        // that does not decode dies here, never inside the kernel.
        await this.execImpl(this.config.ffmpegBin, [
          '-y', '-i', srcPath,
          '-vf', 'scale=1024:576:force_original_aspect_ratio=increase,crop=1024:576',
          '-frames:v', '1', outPath,
        ], { timeout: 120_000, maxBuffer: 1024 * 1024 });
        const probe = await this.execImpl(this.config.ffprobeBin, [
          '-v', 'error', '-select_streams', 'v:0',
          '-show_entries', 'stream=width,height', '-of', 'json', outPath,
        ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
        const stream = (JSON.parse(String(probe.stdout ?? '')).streams || [])[0];
        if (!stream || stream.width !== 1024 || stream.height !== 576) {
          throw new Error(`keyframe ${name} resize failed: ${stream?.width}x${stream?.height}`);
        }
      } finally {
        try { fs.rmSync(srcPath, { force: true }); } catch { /* best-effort */ }
      }
      return outPath;
    };

    await stageFrame(kf.first, 'first');
    if (kf.last) await stageFrame(kf.last, 'last');

    // The dataset slug is deterministic per (job, scene) and its
    // content is bound by the verified digests, so an existing dataset
    // already holds these frames (a prior attempt created it from the
    // same verified bytes). Create only when absent.
    const exists = await this.transport.datasetExists(datasetId);
    if (!exists) {
      fs.writeFileSync(path.join(dir, 'dataset-metadata.json'), JSON.stringify({
        title: `NOVA keyframes ${slug}`,
        id: datasetId,
        licenses: [{ name: 'CC0-1.0' }],
      }, null, 2) + '\n');
      await this.transport.datasetCreate(dir);
      this.log('info', 'keyframe-dataset-created', `job=${jobId} scene=${scene.index} dataset=${datasetId}`);
    }
    const deadline = this.now() + KEYFRAME_DATASET_WAIT_MS;
    for (;;) {
      const st = await this.transport.datasetStatus(datasetId);
      if (st.state === 'ready') break;
      if (this.now() >= deadline || this.stopped) {
        throw new Error(`keyframe dataset ${datasetId} not ready within ${KEYFRAME_DATASET_WAIT_MS}ms (state=${st.state})`);
      }
      await this.heartbeat(jobId);
      await this.sleepImpl(KEYFRAME_DATASET_POLL_MS);
    }
    this.log('info', 'keyframe-dataset-ready', `job=${jobId} scene=${scene.index} dataset=${datasetId}`);
    return {
      datasetId,
      hasLast: !!kf.last,
      firstSha256: kf.first.sha256.toLowerCase(),
      lastSha256: kf.last ? kf.last.sha256.toLowerCase() : null,
    };
  }

  // Dispatch one scene: resume the existing kernel when it is already
  // on Kaggle, else push a new one; then poll to a terminal state and
  // retrieve the clip. Returns the local clip path. Throws on failure
  // (the caller fails the job).
  async dispatchScene(claim, scene, manifest) {
    const job = claim.job;
    const jobId = job.job_id;
    const execId = executorJobId(jobId, scene.index);
    const kernelId = kernelIdFor(this.config.kaggleUsername, jobId, scene.index);
    let pushed = false;
    // Resume-before-push: an existing kernel is resumed, never pushed
    // twice. exists() throws on a transient failure — the poller does
    // NOT push then (a second kernel is the failure to avoid); the
    // scene fails and the watchdog requeues the job.
    let exists;
    try {
      exists = await this.transport.exists(kernelId);
    } catch (err) {
      throw new Error(`kernel existence check failed for ${kernelId}: ${err?.message ?? err}`);
    }
    if (!exists) {
      // Per-job keyframes ride a job-specific dataset (prepared +
      // digest-verified here); the executor attaches it INSTEAD of
      // the fixed proof dataset. A resume skips preparation — the
      // kernel already carries its mounts.
      let keyframePrep = null;
      if (scene.keyframes) {
        keyframePrep = await this.prepareSceneKeyframes(claim, scene);
      }
      const execJob = {
        id: execId,
        modelId: LTX_MODEL_ID,
        prompt: scene.prompt,
        params: {
          audience: 'personal',
          jobId,
          sceneIndex: scene.index,
          attempt: scene.attempt ?? 1,
          ...(keyframePrep
            ? {
                keyframeDataset: keyframePrep.datasetId,
                keyframeHasLast: keyframePrep.hasLast,
                keyframeFirstSha256: keyframePrep.firstSha256,
                ...(keyframePrep.lastSha256
                  ? { keyframeLastSha256: keyframePrep.lastSha256 }
                  : {}),
              }
            : {}),
        },
      };
      const submission = await this.executor.submit(execJob, manifest);
      pushed = true;
      this.log('info', 'kernel-pushed', `job=${jobId} scene=${scene.index} kernel=${submission.kernelId ?? kernelId}`);
    } else {
      this.log('info', 'kernel-resumed', `job=${jobId} scene=${scene.index} kernel=${kernelId}`);
    }
    void pushed;
    // Heartbeat once the kernel is known (pushed or resumed) so the
    // lease extends past the queue wait.
    await this.heartbeat(jobId, kernelId);
    // Poll to a terminal state (60 s interval, 12 h backstop).
    const startedAt = this.now();
    let lastHeartbeatAt = this.now();
    for (;;) {
      if (this.stopped) throw new Error('stop-requested');
      if (this.now() - startedAt > KERNEL_BACKSTOP_MS) {
        throw new Error('poll-timeout: no terminal status after 12h');
      }
      const st = await this.transport.status(kernelId);
      if (st.state === 'complete') break;
      if (st.state === 'error') {
        throw new Error(`kaggle-kernel-error: ${st.error ?? 'kernel failed'}`);
      }
      // Heartbeat every 5 min while the kernel queues/renders.
      if (this.now() - lastHeartbeatAt >= this.config.heartbeatIntervalMs) {
        await this.heartbeat(jobId, kernelId);
        lastHeartbeatAt = this.now();
      }
      await this.sleepImpl(KAGGLE_POLL_INTERVAL_MS);
    }
    // Retrieve the clip: the transport downloads the kernel output and
    // returns the report; the MP4 sits in the same output dir.
    const report = await this.transport.output(kernelId);
    void report;
    const outDir = path.join(
      this.config.outputRoot,
      kernelId.replace(/[^A-Za-z0-9_.-]/g, '_'),
    );
    const mp4s = fs.existsSync(outDir)
      ? fs.readdirSync(outDir).filter((f) => f.toLowerCase().endsWith('.mp4')).sort()
      : [];
    if (mp4s.length === 0) {
      throw new Error(`kaggle kernels output for ${kernelId} contains no MP4`);
    }
    const clipPath = path.join(outDir, mp4s[0]);
    const check = await this.validateClipImpl(clipPath, { ffprobeBin: this.config.ffprobeBin });
    if (!check.ok) {
      throw new Error(`scene clip validation failed: ${check.reason}`);
    }
    this.log('info', 'scene-complete', `job=${jobId} scene=${scene.index} clip=${clipPath} pix_fmt=${check.pixFmt} duration=${check.duration}s`);
    return clipPath;
  }

  // Run the upload preflight (Correction D) for a claimed job.
  // Returns { ok: true, checks } when the Worker reports preflight
  // 'pass' AND the poller-side streaming-PUT proof passes, or
  // { ok: false, reason, checks? } otherwise. Never throws for a
  // failed preflight — only a transport error is reported as a
  // failure. Either way the job is left claimed (the preflight is a
  // fail-fast gate, and a failed gate must never fail the job).
  async runUploadPreflight(jobId) {
    let res;
    try {
      res = await this.postResult(jobId, { state: 'preflight' });
    } catch (err) {
      return { ok: false, reason: `preflight-call-failed: ${err?.message ?? err}` };
    }
    if (res.preflight !== 'pass') {
      return {
        ok: false,
        reason: `preflight-failed: ${res.failed_check ?? 'unknown'}`,
        checks: res.checks ?? null
      };
    }
    // Poller-side streaming-PUT proof (Correction D extension,
    // 30 Nov 2026): the Worker-side preflight PUTs a string body, so
    // its fetch sets Content-Length automatically — a poller-side
    // streaming defect (a chunked stream body with no Content-Length)
    // passes it silently, which is exactly the 30 Nov 2026 411
    // failure. Prove the poller's own uploadClip path with a small
    // test object before any GPU work is spent.
    const proof = await this.runPollerUploadProof(jobId);
    if (!proof.ok) {
      return { ok: false, reason: proof.reason, checks: res.checks ?? null };
    }
    return { ok: true, checks: res.checks ?? null };
  }

  // Prove the poller's own streaming PUT path with a small test
  // object (Correction D extension, 30 Nov 2026). Mints an
  // upload-ready for a 18-byte test file (the same payload the
  // Worker-side preflight uses) and PUTs it through uploadClip —
  // the exact code path the real clip takes, streaming from disk
  // with Content-Length set. Returns { ok: true, r2Key } or
  // { ok: false, reason }. A failure fails the preflight (the job
  // stays claimed, no GPU is spent). The test object lands at a
  // fresh upload identity (jobs/<jobId>/<uploadId>/clip.mp4) that
  // can never satisfy `done` — a different upload_id, and done
  // verifies the exact key + sha256 + length of the real clip —
  // and the bucket's 1-day lifecycle rule cleans it up.
  async runPollerUploadProof(jobId) {
    const payload = Buffer.from('nova-r2-preflight\n');
    const testPath = path.join(os.tmpdir(), `nova-preflight-${jobId}-${this.now()}.bin`);
    try {
      fs.writeFileSync(testPath, payload);
      const { sha256, bytes } = await this.hashClip(testPath);
      let ready;
      try {
        ready = await this.requestUploadReady(jobId, sha256, bytes);
      } catch (err) {
        return { ok: false, reason: `poller-proof-mint-failed: ${err?.message ?? err}` };
      }
      try {
        await this.uploadClip(testPath, ready.uploadUrl, sha256, bytes);
      } catch (err) {
        return { ok: false, reason: `poller-proof-put-failed: ${err?.message ?? err}` };
      }
      this.log('info', 'upload-preflight-poller-proof', `job=${jobId} key=${ready.r2Key}`);
      return { ok: true, r2Key: ready.r2Key };
    } catch (err) {
      return { ok: false, reason: `poller-proof-failed: ${err?.message ?? err}` };
    } finally {
      try { fs.unlinkSync(testPath); } catch { /* best-effort cleanup */ }
    }
  }

  // Ask the Worker to mint a presigned PUT for a hashed clip
  // (Correction A + fix (b)). The Worker mints a fresh upload identity
  // and a short-lived URL with host + content-type + x-amz-meta-sha256
  // signed. Returns the mint { uploadId, r2Key, uploadUrl,
  // uploadExpiresAt }. Throws UploadError('mint', ...) on a bad
  // response or a non-200 — a mint failure is a contract failure, not
  // something a PUT retry can fix.
  async requestUploadReady(jobId, sha256, bytes) {
    let res;
    try {
      res = await this.postResult(jobId, { state: 'upload-ready', clip_sha256: sha256, clip_bytes: bytes });
    } catch (err) {
      throw new UploadError('mint', `upload-ready failed: ${err?.message ?? err}`);
    }
    const fail = (why) => {
      throw new UploadError('mint', `upload-ready mint invalid: ${why}`);
    };
    if (typeof res.upload_url !== 'string' || !res.upload_url.startsWith('https://')) fail('no upload_url');
    if (typeof res.r2_key !== 'string' || !/^jobs\/[^/]+\/[0-9a-f]{32}\/clip\.mp4$/.test(res.r2_key)) fail('bad r2_key');
    if (typeof res.upload_id !== 'string' || !/^[0-9a-f]{32}$/.test(res.upload_id)) fail('bad upload_id');
    if (res.content_type !== PULL_UPLOAD_CONTENT_TYPE) fail('bad content_type');
    if (typeof res.clip_sha256 !== 'string' || res.clip_sha256.toLowerCase() !== sha256.toLowerCase()) fail('sha256 mismatch');
    if (res.clip_bytes !== bytes) fail('bytes mismatch');
    return {
      uploadId: res.upload_id,
      r2Key: res.r2_key,
      uploadUrl: res.upload_url,
      uploadExpiresAt: res.upload_expires_at ?? null
    };
  }

  // Hash a clip file (streamed, never loaded whole) and return
  // { sha256, bytes }. The hash is computed BEFORE upload so the
  // presigned PUT can be minted for exactly this hash.
  async hashClip(clipPath) {
    const hash = createHash('sha256');
    const bytes = await new Promise((resolve, reject) => {
      let n = 0;
      const stream = fs.createReadStream(clipPath);
      stream.on('data', (chunk) => { hash.update(chunk); n += chunk.length; });
      stream.on('end', () => resolve(n));
      stream.on('error', reject);
    });
    return { sha256: hash.digest('hex'), bytes };
  }

  // Upload the job clip to a presigned PUT URL (ONE attempt). Streams
  // the file (never loads a 500 MB clip into RAM) with EXACTLY the
  // signed headers — Content-Type: video/mp4 and x-amz-meta-sha256:
  // <sha256> — plus Content-Length: <bytes>. Content-Length is NOT in
  // SignedHeaders, so it cannot break R2's signature check — but R2
  // REQUIRES it on PUT: without it undici sends the stream body
  // chunked and R2 answers 411 MissingContentLength (30 Nov 2026
  // fresh-proof failure). The x-amz-meta-sha256 header is what the
  // Worker verifies at `done` — it must match the uploaded bytes
  // exactly. `bytes` must be the exact byte length of the file
  // (from hashClip) — both callers always have it.
  // Throws a classified UploadError (Correction E):
  //  - 'signature': 403 SignatureDoesNotMatch (or any other 403) —
  //    the contract is wrong; NEVER retry the same PUT.
  //  - 'expired': 403 with an expiry message — the URL expired; the
  //    caller re-mints (bounded).
  //  - 'transient': network error, 429, or 5xx — bounded backoff retry.
  //  - 'http': any other 4xx — a client error a retry cannot fix.
  async uploadClip(clipPath, uploadUrl, sha256, bytes) {
    if (!Number.isInteger(bytes) || bytes <= 0) {
      throw new Error('uploadClip requires the exact clip byte length');
    }
    let res;
    try {
      res = await this.fetchImpl(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': PULL_UPLOAD_CONTENT_TYPE,
          'x-amz-meta-sha256': sha256,
          'Content-Length': String(bytes),
        },
        body: fs.createReadStream(clipPath),
        duplex: 'half',
        signal: AbortSignal.timeout(this.config.clientTimeoutMs * 4),
      });
    } catch (err) {
      throw new UploadError('transient', `R2 upload failed: network error: ${err?.message ?? err}`);
    }
    if (res.status === 200 || res.status === 204) return;
    const text = await res.text().catch(() => '');
    const body = text.slice(0, 200);
    if (res.status === 403) {
      if (/expired/i.test(body)) {
        throw new UploadError('expired', `R2 upload failed: 403 ${body}`);
      }
      throw new UploadError('signature', `R2 upload failed: 403 ${body}`);
    }
    if (res.status === 429 || res.status >= 500) {
      throw new UploadError('transient', `R2 upload failed: ${res.status} ${body}`);
    }
    throw new UploadError('http', `R2 upload failed: ${res.status} ${body}`);
  }

  // Upload with the bounded, failure-specific retry policy
  // (Corrections B + E). State machine: upload-ready (mint) ->
  // uploading -> uploaded. The SAME upload identity (key + sha256) is
  // retried only for transient failures; an expired URL is re-minted
  // once (a NEW upload identity — the clip bytes + hash are unchanged,
  // so `done` verifies the new key); a signature failure aborts
  // immediately. Returns { r2Key } — the key the PUT actually landed
  // on, which `done` must verify.
  async uploadClipWithRetry(jobId, jobClip, sha256, bytes) {
    let mints = 0;
    let ready = null;
    const mint = async () => {
      if (mints >= UPLOAD_MAX_MINTS) {
        throw new UploadError('mint', `upload-ready mint budget exhausted (${UPLOAD_MAX_MINTS})`);
      }
      this.log('info', 'upload-state', `job=${jobId} state=upload-ready mint=${mints + 1}`);
      ready = await this.requestUploadReady(jobId, sha256, bytes);
      mints += 1;
      return ready;
    };
    await mint();
    for (let attempt = 1; attempt <= UPLOAD_MAX_PUT_ATTEMPTS; attempt++) {
      this.log('info', 'upload-state', `job=${jobId} state=uploading attempt=${attempt}/${UPLOAD_MAX_PUT_ATTEMPTS} key=${ready.r2Key}`);
      try {
        await this.uploadClip(jobClip, ready.uploadUrl, sha256, bytes);
        this.log('info', 'upload-state', `job=${jobId} state=uploaded key=${ready.r2Key}`);
        return { r2Key: ready.r2Key };
      } catch (err) {
        if (!(err instanceof UploadError)) throw err;
        if (err.kind === 'signature' || err.kind === 'http' || err.kind === 'mint') throw err;
        if (err.kind === 'expired') {
          if (attempt >= UPLOAD_MAX_PUT_ATTEMPTS) throw err;
          this.log('warn', 'upload-url-expired', `job=${jobId} error=${err.message} re-minting (attempt ${attempt})`);
          await mint();
          continue;
        }
        // transient: bounded backoff, same URL (same identity —
        // same bytes + same meta to the same key is idempotent).
        // Log the underlying error, not just the kind — the 30 Nov
        // 2026 fresh-proof run's first transient attempt went
        // unlogged, leaving only the final 411 to diagnose from.
        if (attempt >= UPLOAD_MAX_PUT_ATTEMPTS) throw err;
        const delay = UPLOAD_RETRY_DELAYS_MS[attempt - 1] ?? UPLOAD_RETRY_DELAYS_MS[UPLOAD_RETRY_DELAYS_MS.length - 1];
        this.log('warn', 'upload-retry', `job=${jobId} kind=transient attempt=${attempt} error=${err.message} retrying in ${delay}ms`);
        await this.sleepImpl(delay);
      }
    }
    throw new UploadError('transient', `R2 upload failed: PUT attempts exhausted (${UPLOAD_MAX_PUT_ATTEMPTS})`);
  }

  // Post `done`, with bounded re-verification when the object is
  // missing at verification time (Correction E). A 'clip not found'
  // 409 is retried (the PUT may still be settling); a sha256 / length
  // / key mismatch is a verification failure and is NEVER retried —
  // the clip is rejected. Throws VerificationError on a mismatch, or
  // a plain Error on any other failure.
  async postDoneWithRetry(jobId, body) {
    for (let attempt = 1; attempt <= DONE_VERIFY_MAX_ATTEMPTS; attempt++) {
      let res;
      try {
        res = await this.workerCall('POST', `/internal/jobs/${jobId}/result`, { state: 'done', ...body });
      } catch (err) {
        throw new Error(`POST result done for ${jobId} failed: ${err?.message ?? err}`);
      }
      if (res.status === 200) return res.json();
      const text = await res.text().catch(() => '');
      let detail = '';
      try {
        detail = JSON.parse(text).detail ?? '';
      } catch {
        // non-JSON body — detail stays empty
      }
      if (res.status === 409 && /clip not found/i.test(detail)) {
        if (attempt >= DONE_VERIFY_MAX_ATTEMPTS) {
          throw new VerificationError(`clip not found in R2 after ${DONE_VERIFY_MAX_ATTEMPTS} verifications`);
        }
        this.log('warn', 'done-verify-retry', `job=${jobId} attempt=${attempt} detail=${detail} retrying in ${DONE_VERIFY_RETRY_DELAY_MS}ms`);
        await this.sleepImpl(DONE_VERIFY_RETRY_DELAY_MS);
        continue;
      }
      if (res.status === 409) {
        throw new VerificationError(`clip verification failed: ${detail || text.slice(0, 200)}`);
      }
      throw new Error(`POST result done for ${jobId} returned ${res.status}: ${text.slice(0, 200)}`);
    }
    throw new VerificationError(`clip not found in R2 after ${DONE_VERIFY_MAX_ATTEMPTS} verifications`);
  }
}

// -- entry point -----------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) out.config = argv[++i];
    else if (argv[i] === '--secret-env' && argv[i + 1]) out.secretEnv = argv[++i];
  }
  return out;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv);
  const configPath = args.config ?? path.join(defaultConfigDir(), 'config.json');
  const config = loadConfig(configPath);
  const secretEnvPath = args.secretEnv ?? path.join(config.dir, 'poller-secret.env');
  const secrets = loadSecrets({ secretEnvPath });
  // The poller owns its ApiStateStore (commissioning-permit consumed
  // markers live here — the API no longer consumes permits for Worker
  // jobs, so this store is the sole marker writer). The licence +
  // permit FILES are shared with the API (same /etc paths by default).
  const apiState = new ApiStateStore(config.statePath);
  if (config.licenceDeterminationPath) {
    apiState.licenceDeterminationPath = config.licenceDeterminationPath;
  }
  if (config.commissioningPermitPath) {
    apiState.commissioningPermitPath = config.commissioningPermitPath;
  }
  // Fail closed without the Kaggle credential (the operator places it
  // by hand; the unit stays failed until then and the alert fires).
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  if (!kaggleCredentialPresent({ env, home })) {
    console.error('[poller] FATAL: Kaggle credential not present on this host (KAGGLE_USERNAME + KAGGLE_KEY, or ~/.kaggle/kaggle.json) — refusing to start');
    process.exitCode = 1;
    return;
  }
  const transport = deps.transport ?? new KaggleCliTransport({
    kaggleBin: config.kaggleBin,
    env,
    home,
    outputRoot: config.outputRoot,
  });
  const executor = deps.executor ?? new LtxKaggleExecutor({
    packageDir: config.packageDir,
    transport,
    kaggleUsername: config.kaggleUsername,
  });
  const poller = new Poller({
    config, secrets, apiState, executor, transport,
    fetchImpl: deps.fetchImpl,
    sleepImpl: deps.sleepImpl,
    nowImpl: deps.nowImpl,
    log: deps.log,
  });
  const stop = () => poller.stop();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await poller.run();
  } catch (err) {
    console.error(`[poller] FATAL: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`[poller] FATAL: ${err?.message ?? err}`);
    process.exitCode = 1;
  });
}
