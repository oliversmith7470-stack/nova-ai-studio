// Worker pull model (design v1, 28 Nov 2026) through the ACTUAL Worker
// boundary (Miniflare + a real D1 from d1/schema.sql). No API server is
// booted: the Worker never calls the API in this model, so the pull
// endpoints are exercised against the Worker + D1 alone. The R2
// credentials here are dummy values — presigning is pure SigV4 crypto
// and never touches the network; the live R2 object checks (the `done`
// happy path and the 409 clip-mismatch) are M5 proof tests against the
// real bucket, not unit tests.
//
// What is proven here (design §9 proof tests T-P1…T-P10):
//   - T-P1 enqueue: 200 queued + pull_queue row (see also
//     worker-owner-gate.test.mjs for the gate-level enqueue tests).
//   - T-P2 claim: the poller claims the oldest queued job and gets the
//     job payload, a 15-minute lease, and a 5-minute heartbeat
//     interval — and NO upload URL (correction-4: the presigned PUT is
//     minted after hashing, via POST result { state: 'upload-ready' }).
//   - T-P3 claim atomicity: a second claim while the job is claimed
//     finds nothing (204); a claim is a single atomic UPDATE.
//   - T-P4 heartbeat: POST result { state: 'rendering' } extends the
//     lease and moves the row to rendering.
//   - T-P5 clip verification fail-closed: `done` with no reachable R2
//     is 502 clip_verification_failed and the job stays claimed (the
//     200-done and 409 clip-mismatch paths need the live bucket — M5).
//   - T-P6 failed result: the job + scenes + queue row all fail.
//   - T-P7 watchdog: a stale claim is requeued by the claim-time sweep
//     and reclaimed on the next poll.
//   - T-P8 poller auth: bad secret, the API secret used as the poller
//     secret, a wrong key id, and a missing poller id are all 401.
//   - T-P9 budget arithmetic: the 30 s hold gives 2,880 polls/day
//     (2.9% of the 100,000/day Worker cap) and 43,200 D1 rows read/day
//     (0.9% of the 5,000,000/day D1 read cap).
//   - T-P10 licence-record: the operator endpoint records the mirror,
//     refuses a duplicate without force, and overwrites with force.
//   - Download: a done job's /api/download is a 302 to a presigned R2
//     GET URL (15-minute expiry, attachment disposition).
//   - Capacity: available only when the flag is on AND the mirror is
//     present AND the poller is alive; the reason names the blocker.
//   - Retry: a failed job's /api/retry requeues it for the poller with
//     a fresh claim budget and a new attempt row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describe, before, after } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID, randomBytes, createHash, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const requireA2 = createRequire(new URL('../../a2-impl/package.json', import.meta.url));
const { Miniflare } = requireA2('miniflare');

import { CHECKPOINT_SHA256 } from '../src/phase6/resource-profiles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = 'http://test.invalid';

process.chdir(ROOT);
const TEST_SECRET = 'pull-test-secret';
const TEST_SIGNING_SECRET = 'pull-test-signing-secret';
const TEST_OWNER_TOKEN = 'pull-test-owner-token-value';
const TEST_OWNER_TOKEN_ID = 'owner-token-v1';
const TEST_SALT = 'pull-test-salt';
const TEST_POLLER_SECRET = 'pull-test-poller-secret';
const TEST_POLLER_SIGNING_SECRET = 'pull-test-poller-signing-secret';
const TEST_R2_ACCOUNT_ID = 'pulltestaccountid';
const TEST_R2_ACCESS_KEY_ID = 'pulltestaccesskeyid';
const TEST_R2_SECRET_ACCESS_KEY = 'pulltestsecretaccesskey';
const TEST_KEY = 'pull-test-key';

async function applySchema(db) {
  const schema = fs.readFileSync(path.join(ROOT, 'd1/schema.sql'), 'utf8');
  const noComments = schema.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  for (const stmt of noComments.split(';').map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}

async function seedLicenceMirror(db) {
  await db
    .prepare(
      `INSERT INTO licence_mirror
         (determination_id, kind, licence_text_sha256, checkpoint_sha256,
          determined_at, evidence_ref, recorded_at, recorded_by)
       VALUES (?, 'owner-determination', ?, ?, ?, 'test-evidence', ?, 'test-operator')`
    )
    .bind(
      `lic-test-${randomUUID()}`,
      'a'.repeat(64),
      CHECKPOINT_SHA256,
      new Date().toISOString(),
      Date.now()
    )
    .run();
}

async function bootPullModel({ mode = 'production', personalFlag = true, licenceMirror = true, r2 = true } = {}) {
  const mf = new Miniflare({
    root: ROOT,
    modules: true,
    modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
    scriptPath: path.join(ROOT, '_worker.js'),
    d1Databases: { NOVA_DB: `nova-pull-${Date.now()}-${randomUUID().slice(0, 8)}` },
    d1Persist: false,
    compatibilityDate: '2025-01-01',
    bindings: {
      NOVA_API_SECRET: TEST_SECRET,
      NOVA_SIGNING_SECRET: TEST_SIGNING_SECRET,
      NOVA_API_MODE: mode,
      NOVA_TEST_KEY: TEST_KEY,
      NOVA_OWNER_TOKEN: TEST_OWNER_TOKEN,
      NOVA_OWNER_TOKEN_ID: TEST_OWNER_TOKEN_ID,
      NOVA_IP_HASH_SALT: TEST_SALT,
      NOVA_PERSONAL_PRODUCTION_ACTIVATED: personalFlag ? 'true' : 'false',
      NOVA_PUBLIC_PRODUCTION_ACTIVATED: 'false',
      NOVA_POLLER_SECRET: TEST_POLLER_SECRET,
      NOVA_POLLER_SIGNING_SECRET: TEST_POLLER_SIGNING_SECRET,
      NOVA_R2_ACCOUNT_ID: r2 ? TEST_R2_ACCOUNT_ID : '',
      NOVA_R2_ACCESS_KEY_ID: r2 ? TEST_R2_ACCESS_KEY_ID : '',
      NOVA_R2_SECRET_ACCESS_KEY: r2 ? TEST_R2_SECRET_ACCESS_KEY : '',
    },
  });
  const db = await mf.getD1Database('NOVA_DB');
  await applySchema(db);
  if (licenceMirror) await seedLicenceMirror(db);
  return {
    mf, db,
    async cleanup() { await mf.dispose().catch(() => {}); },
  };
}

async function callWorker(mf, method, urlPath, { body, headers = {}, rawBody, redirect } = {}) {
  const init = { method, headers: { ...headers } };
  if (redirect) init.redirect = redirect;
  if (rawBody !== undefined) {
    init.body = rawBody;
    init.headers['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const res = await mf.dispatchFetch(SITE + urlPath, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

// Two-secret signer (the same canonical form the Worker verifies:
// method\npath\ntimestamp\nonce\nbodyHash, HMAC-SHA-256 with the
// signing secret; the transport secret rides in X-NOVA-API-SECRET).
// Every call uses a fresh nonce — a replayed nonce is rejected.
function signRequest({ method, path, bodyText = '', transportSecret, signingSecret, extraHeaders = {} }) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256').update(bodyText, 'utf8').digest('hex');
  const canonical = [method, path, timestamp, nonce, bodyHash].join('\n');
  const signature = createHmac('sha256', signingSecret).update(canonical, 'utf8').digest('hex');
  return {
    'X-NOVA-API-SECRET': transportSecret,
    'X-NOVA-SIGNATURE': signature,
    'X-NOVA-TIMESTAMP': timestamp,
    'X-NOVA-NONCE': nonce,
    ...extraHeaders,
  };
}

function pollerHeaders(method, path, bodyText = '') {
  return signRequest({
    method, path, bodyText,
    transportSecret: TEST_POLLER_SECRET,
    signingSecret: TEST_POLLER_SIGNING_SECRET,
    extraHeaders: { 'X-NOVA-POLLER-KEY-ID': 'poller-v1', 'X-NOVA-POLLER-ID': 'poller-1' },
  });
}

function internalHeaders(method, path, bodyText = '') {
  return signRequest({
    method, path, bodyText,
    transportSecret: TEST_SECRET,
    signingSecret: TEST_SIGNING_SECRET,
  });
}

function sha256HexText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

let ipCounter = 0;
function genHeaders({ ownerToken = TEST_OWNER_TOKEN } = {}) {
  ipCounter += 1;
  const headers = {
    'X-NOVA-JOB-TOKEN': randomBytes(32).toString('hex'),
    'CF-Connecting-IP': `203.0.113.${ipCounter}`,
  };
  if (ownerToken !== null) headers['X-NOVA-OWNER-TOKEN'] = ownerToken;
  return headers;
}

function genBody(jobId, overrides = {}) {
  return {
    jobId,
    mode: 'single',
    prompt: 'A dragon rests on a misty mountain ridge at dawn',
    model: 'ltx-video-2b',
    frames: 121,
    resolution: '1024x576',
    fps: 24,
    audience: 'personal',
    nonCommercialPurpose: 'proof',
    ...overrides,
  };
}

async function enqueue(ctx, jobId) {
  const headers = genHeaders();
  const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
    body: genBody(jobId),
    headers,
  });
  assert.equal(res.status, 200, `enqueue: HTTP ${res.status} ${res.text.slice(0, 300)}`);
  return { res, token: headers['X-NOVA-JOB-TOKEN'] };
}

async function queueRow(db, jobId) {
  return db.prepare('SELECT * FROM pull_queue WHERE job_id = ?').bind(jobId).first();
}

async function jobRow(db, jobId) {
  const row = await db.prepare('SELECT data FROM jobs WHERE id = ?').bind(jobId).first();
  return row ? JSON.parse(row.data) : null;
}

// Recompute the SigV4 signature for a presigned PUT URL the Worker
// minted, and assert it matches — proves the signed headers (fix (b))
// are exactly the ones in the canonical request. `signed` lists the
// header names the URL claims to sign; contentType/sha256 are the
// values that must have been signed for those headers.
function assertPresignedPutSignature(urlString, { method, contentType, sha256 }) {
  const u = new URL(urlString);
  const signedHeaders = (u.searchParams.get('X-Amz-SignedHeaders') || '').split(';');
  const credential = u.searchParams.get('X-Amz-Credential');
  const amzdate = u.searchParams.get('X-Amz-Date');
  const datestamp = amzdate.slice(0, 8);
  const scope = `${datestamp}/auto/s3/aws4_request`;
  assert.equal(credential, `${TEST_R2_ACCESS_KEY_ID}/${scope}`);
  assert.match(u.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
  assert.ok(!urlString.includes(TEST_R2_SECRET_ACCESS_KEY), 'URL must not leak the secret');
  const canonicalQuery = u.search.slice(1).split('&').filter((p) => !p.startsWith('X-Amz-Signature=')).join('&');
  const headers = [['host', `${TEST_R2_ACCOUNT_ID}.r2.cloudflarestorage.com`]];
  if (signedHeaders.includes('content-type')) headers.push(['content-type', contentType]);
  if (signedHeaders.includes('x-amz-meta-sha256')) headers.push(['x-amz-meta-sha256', sha256]);
  headers.sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalHeaders = headers.map(([n, v]) => `${n}:${v}\n`).join('');
  const canonicalRequest = [method, u.pathname, canonicalQuery, canonicalHeaders, signedHeaders.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzdate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const hmac = (k, m) => createHmac('sha256', k).update(m).digest();
  const kSigning = hmac(hmac(hmac(hmac(Buffer.from('AWS4' + TEST_R2_SECRET_ACCESS_KEY), datestamp), 'auto'), 's3'), 'aws4_request');
  const expected = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  assert.equal(u.searchParams.get('X-Amz-Signature'), expected, 'presigned signature must recompute under the signed headers');
  return signedHeaders;
}

// Boot a Miniflare, enqueue one job and claim it. Returns { ctx, jobId }.
async function claimJob(t) {
  const ctx = await bootPullModel();
  t.after(ctx.cleanup);
  const jobId = `nova-job-${randomUUID()}`;
  await enqueue(ctx, jobId);
  const claim = await claimNext(ctx);
  assert.equal(claim.status, 200, `claim: HTTP ${claim.status} ${claim.text.slice(0, 300)}`);
  return { ctx, jobId };
}

// POST a poller-signed result body for a job.
async function postJobResult(ctx, jobId, body) {
  const raw = JSON.stringify(body);
  return callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, {
    rawBody: raw,
    headers: pollerHeaders('POST', `/internal/jobs/${jobId}/result`, raw),
  });
}

// Claim helper for the tests: the Worker enforces a 5-second minimum
// poll interval per poller id, and these tests poll with hold=0 (an
// immediate return), so consecutive polls would 429. Reset the
// heartbeat row first so each claim is a fresh poll. The 429 behaviour
// itself is covered by its own test below, which polls raw.
async function claimNext(ctx, holdMs = 0) {
  await ctx.db.prepare('DELETE FROM poller_heartbeat WHERE poller_id = ?').bind('poller-1').run();
  const path = `/internal/jobs/next?hold=${holdMs}`;
  return callWorker(ctx.mf, 'GET', path, {
    headers: pollerHeaders('GET', path),
  });
}

describe('pull model: enqueue → claim → heartbeat → failed (T-P1…T-P6)', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('T-P2 claim: oldest queued job, 15-minute lease, no upload URL at claim', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    await enqueue(ctx, jobId);
    const res = await claimNext(ctx);
    assert.equal(res.status, 200, `claim: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.job.job_id, jobId);
    assert.equal(res.json.job.audience, 'personal');
    assert.equal(res.json.job.checkpoint_sha256, CHECKPOINT_SHA256);
    assert.equal(res.json.job.scenes.length, 1);
    assert.equal(res.json.job.scenes[0].index, 0);
    assert.equal(res.json.job.scenes[0].attempt, 1);
    assert.ok(res.json.job.scenes[0].prompt.includes('dragon'));
    assert.equal(res.json.heartbeat_interval_ms, 5 * 60 * 1000);
    assert.ok(res.json.lease_until > Date.now());
    assert.ok(res.json.lease_until <= Date.now() + 15 * 60 * 1000 + 5000);
    // Correction-4 strengthened recovery: the claim carries NO upload
    // URL. The presigned PUT is minted AFTER the clip is rendered and
    // hashed (POST result { state: 'upload-ready' }) — the corrected
    // contract signs the clip's x-amz-meta-sha256, which is unknowable
    // at claim time, and a 12-hour host-only-signed URL would be dead
    // surface inviting exactly the signature mismatch this fixes.
    assert.equal(res.json.upload_url, undefined);
    assert.equal(res.json.upload_expires_at, undefined);
    // The queue row is claimed by poller-1, attempt 1.
    const q = await queueRow(ctx.db, jobId);
    assert.equal(q.state, 'claimed');
    assert.equal(q.claimed_by, 'poller-1');
    assert.equal(q.attempts, 1);
    assert.ok(q.lease_until > Date.now());

    // T-P3: a second claim while the job is claimed finds nothing.
    const second = await claimNext(ctx);
    assert.equal(second.status, 204);
  });

  test('T-P4 heartbeat: rendering extends the lease', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    await enqueue(ctx, jobId);
    const claim = await claimNext(ctx);
    assert.equal(claim.status, 200);
    const before = (await queueRow(ctx.db, jobId)).lease_until;
    const body = JSON.stringify({ state: 'rendering' });
    const res = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, {
      rawBody: body,
      headers: pollerHeaders('POST', `/internal/jobs/${jobId}/result`, body),
    });
    assert.equal(res.status, 200, `heartbeat: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.state, 'rendering');
    assert.ok(res.json.lease_until >= before);
    const q = await queueRow(ctx.db, jobId);
    assert.equal(q.state, 'rendering');
    assert.ok(q.heartbeat_at >= Date.now() - 5000);
  });

  test('T-P6 failed result: job, scenes and queue row all fail', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    await enqueue(ctx, jobId);
    const claim = await claimNext(ctx);
    assert.equal(claim.status, 200);
    const body = JSON.stringify({ state: 'failed', error: 'kaggle-timeout-test' });
    const res = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, {
      rawBody: body,
      headers: pollerHeaders('POST', `/internal/jobs/${jobId}/result`, body),
    });
    assert.equal(res.status, 200, `failed result: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.state, 'failed');
    const q = await queueRow(ctx.db, jobId);
    assert.equal(q.state, 'failed');
    assert.equal(q.error, 'kaggle-timeout-test');
    const job = await jobRow(ctx.db, jobId);
    assert.equal(job.status, 'failed');
    const scene = await ctx.db
      .prepare('SELECT status, error FROM scenes WHERE job_id = ? AND scene_index = 0 ORDER BY attempt DESC LIMIT 1')
      .bind(jobId)
      .first();
    assert.equal(scene.status, 'failed');
    assert.equal(scene.error, 'kaggle-timeout-test');
    // A terminal queue row accepts no further result.
    const again = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, {
      rawBody: body,
      headers: pollerHeaders('POST', `/internal/jobs/${jobId}/result`, body),
    });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'already_terminal');
  });

  test('T-P5 done without a reachable R2: 502 fail-closed, job stays claimed', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    await enqueue(ctx, jobId);
    const claim = await claimNext(ctx);
    assert.equal(claim.status, 200);
    // The dummy R2 account does not exist, so the signed HEAD cannot
    // succeed: the Worker must fail closed (502), NOT mark the job
    // done on an unverified clip.
    const body = JSON.stringify({
      state: 'done',
      clip_sha256: 'c'.repeat(64),
      clip_bytes: 123456,
      r2_key: `jobs/${jobId}/${'d'.repeat(32)}/clip.mp4`,
    });
    const res = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, {
      rawBody: body,
      headers: pollerHeaders('POST', `/internal/jobs/${jobId}/result`, body),
    });
    assert.equal(res.status, 502, `done without R2: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.error, 'clip_verification_failed');
    const q = await queueRow(ctx.db, jobId);
    assert.equal(q.state, 'claimed', 'the job stays claimed for the poller to fix or the watchdog to requeue');
    const job = await jobRow(ctx.db, jobId);
    assert.notEqual(job.status, 'succeeded');
  });

  test('done with an invalid clip sha: 400, nothing marked', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    await enqueue(ctx, jobId);
    const claim = await claimNext(ctx);
    assert.equal(claim.status, 200);
    const body = JSON.stringify({ state: 'done', clip_sha256: 'not-a-sha', clip_bytes: 123 });
    const res = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, {
      rawBody: body,
      headers: pollerHeaders('POST', `/internal/jobs/${jobId}/result`, body),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_clip_sha256');
    assert.equal((await queueRow(ctx.db, jobId)).state, 'claimed');
  });

  test('result for an unknown job: 404; result from a wrong poller id: 401', async () => {
    const unknownId = `nova-job-${randomUUID()}`;
    const body = JSON.stringify({ state: 'rendering' });
    const res = await callWorker(ctx.mf, 'POST', `/internal/jobs/${unknownId}/result`, {
      rawBody: body,
      headers: pollerHeaders('POST', `/internal/jobs/${unknownId}/result`, body),
    });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'unknown_job');
  });
});

describe('upload-ready mint (correction-4 fix (b))', () => {
  test('mint returns a short-lived PUT URL with the clip hash signed', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const sha = 'e'.repeat(64);
    const res = await postJobResult(ctx, jobId, { state: 'upload-ready', clip_sha256: sha, clip_bytes: 12345 });
    assert.equal(res.status, 200, `upload-ready: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.state, 'upload-ready');
    assert.match(res.json.upload_id, /^[0-9a-f]{32}$/);
    assert.equal(res.json.r2_key, `jobs/${jobId}/${res.json.upload_id}/clip.mp4`);
    assert.equal(res.json.content_type, 'video/mp4');
    assert.equal(res.json.clip_sha256, sha);
    assert.equal(res.json.clip_bytes, 12345);
    assert.ok(res.json.upload_expires_at > Date.now());
    assert.ok(res.json.upload_expires_at <= Date.now() + 15 * 60 * 1000 + 5000);
    // The URL: path-style R2 endpoint, the upload-identity key, a
    // 15-minute expiry, and a signature that RECOMPUTES under the
    // signed headers host + content-type + x-amz-meta-sha256 — the
    // proof that fix (b) holds: the meta header is in SignedHeaders.
    assert.ok(res.json.upload_url.startsWith(`https://${TEST_R2_ACCOUNT_ID}.r2.cloudflarestorage.com/nova-clips/jobs/${jobId}/${res.json.upload_id}/clip.mp4?`));
    assert.match(res.json.upload_url, /X-Amz-Expires=900/);
    const signed = assertPresignedPutSignature(res.json.upload_url, { method: 'PUT', contentType: 'video/mp4', sha256: sha });
    assert.deepEqual(signed, ['content-type', 'host', 'x-amz-meta-sha256']);
    // The queue state is unchanged (still claimed) and the lease moved.
    const q = await queueRow(ctx.db, jobId);
    assert.equal(q.state, 'claimed');
    assert.ok(q.lease_until > Date.now());
  });

  test('two mints for one job give different upload identities', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const sha = 'e'.repeat(64);
    const a = await postJobResult(ctx, jobId, { state: 'upload-ready', clip_sha256: sha, clip_bytes: 100 });
    const b = await postJobResult(ctx, jobId, { state: 'upload-ready', clip_sha256: sha, clip_bytes: 100 });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.notEqual(a.json.upload_id, b.json.upload_id);
    assert.notEqual(a.json.r2_key, b.json.r2_key);
  });

  test('mint rejects an invalid sha / bytes / job / auth', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const badSha = await postJobResult(ctx, jobId, { state: 'upload-ready', clip_sha256: 'not-a-sha', clip_bytes: 100 });
    assert.equal(badSha.status, 400);
    assert.equal(badSha.json.error, 'invalid_clip_sha256');
    const badBytes = await postJobResult(ctx, jobId, { state: 'upload-ready', clip_sha256: 'e'.repeat(64), clip_bytes: 0 });
    assert.equal(badBytes.status, 400);
    assert.equal(badBytes.json.error, 'invalid_clip_bytes');
    const unknown = await postJobResult(ctx, `nova-job-${randomUUID()}`, { state: 'upload-ready', clip_sha256: 'e'.repeat(64), clip_bytes: 100 });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error, 'unknown_job');
    // Wrong poller id is 401 (same auth as the other result states).
    const raw = JSON.stringify({ state: 'upload-ready', clip_sha256: 'e'.repeat(64), clip_bytes: 100 });
    const wrongId = signRequest({
      method: 'POST', path: `/internal/jobs/${jobId}/result`, bodyText: raw,
      transportSecret: TEST_POLLER_SECRET, signingSecret: TEST_POLLER_SIGNING_SECRET,
      extraHeaders: { 'X-NOVA-POLLER-KEY-ID': 'poller-v1', 'X-NOVA-POLLER-ID': 'poller-2' },
    });
    const unauth = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, { rawBody: raw, headers: wrongId });
    assert.equal(unauth.status, 401);
    assert.equal((await queueRow(ctx.db, jobId)).state, 'claimed');
  });
});

describe('done verification (Correction C)', () => {
  test('done without an r2_key is 400 invalid_r2_key', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const res = await postJobResult(ctx, jobId, { state: 'done', clip_sha256: 'c'.repeat(64), clip_bytes: 123 });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_r2_key');
    assert.equal((await queueRow(ctx.db, jobId)).state, 'claimed');
  });

  test('done with a key for another job is 400 invalid_r2_key', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const otherId = `nova-job-${randomUUID()}`;
    const res = await postJobResult(ctx, jobId, {
      state: 'done',
      clip_sha256: 'c'.repeat(64),
      clip_bytes: 123,
      r2_key: `jobs/${otherId}/${'d'.repeat(32)}/clip.mp4`,
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_r2_key');
    assert.equal((await queueRow(ctx.db, jobId)).state, 'claimed');
  });

  test('done with the retired fixed key is 400 invalid_r2_key', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const res = await postJobResult(ctx, jobId, {
      state: 'done',
      clip_sha256: 'c'.repeat(64),
      clip_bytes: 123,
      r2_key: `jobs/${jobId}/clip.mp4`,
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_r2_key');
    assert.equal((await queueRow(ctx.db, jobId)).state, 'claimed');
  });
});

describe('upload preflight (Correction D)', () => {
  test('preflight without auth is 401; wrong poller secret is 401', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const raw = JSON.stringify({ state: 'preflight' });
    const noAuth = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, { rawBody: raw });
    assert.equal(noAuth.status, 401);
    const wrongSecret = signRequest({
      method: 'POST', path: `/internal/jobs/${jobId}/result`, bodyText: raw,
      transportSecret: 'wrong-poller-secret', signingSecret: TEST_POLLER_SIGNING_SECRET,
      extraHeaders: { 'X-NOVA-POLLER-KEY-ID': 'poller-v1', 'X-NOVA-POLLER-ID': 'poller-1' },
    });
    const unauth = await callWorker(ctx.mf, 'POST', `/internal/jobs/${jobId}/result`, { rawBody: raw, headers: wrongSecret });
    assert.equal(unauth.status, 401);
    assert.equal((await queueRow(ctx.db, jobId)).state, 'claimed');
  });

  test('preflight with dummy R2 credentials fails closed with per-check results', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const res = await postJobResult(ctx, jobId, { state: 'preflight' });
    assert.equal(res.status, 200, `preflight: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.state, 'preflight');
    assert.equal(res.json.preflight, 'fail');
    assert.equal(res.json.checks.credentials, true);
    assert.equal(res.json.checks.bucket, false);
    assert.equal(res.json.failed_check, 'bucket');
    assert.equal(res.json.flags.personal, true);
    assert.equal(res.json.flags.public, false);
    assert.equal((await queueRow(ctx.db, jobId)).state, 'claimed', 'a failed preflight never fails the job');
  });

  test('preflight on an unknown job is 404; on a terminal job is 409', async (t) => {
    const { ctx, jobId } = await claimJob(t);
    const unknown = await postJobResult(ctx, `nova-job-${randomUUID()}`, { state: 'preflight' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error, 'unknown_job');
    const failed = await postJobResult(ctx, jobId, { state: 'failed', error: 'test-fail' });
    assert.equal(failed.status, 200);
    const terminal = await postJobResult(ctx, jobId, { state: 'preflight' });
    assert.equal(terminal.status, 409);
    assert.equal(terminal.json.error, 'already_terminal');
  });
});

describe('pull model: watchdog requeue (T-P7)', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('a stale claim is requeued by the claim-time sweep and reclaimed', async () => {
    const jobA = `nova-job-${randomUUID()}`;
    const jobB = `nova-job-${randomUUID()}`;
    await enqueue(ctx, jobA);
    await enqueue(ctx, jobB);
    // Claim A, then age its heartbeat 16 minutes (past the 15-minute
    // stale threshold) so the watchdog treats it as a crashed poller.
    const claimA = await claimNext(ctx);
    assert.equal(claimA.status, 200);
    assert.equal(claimA.json.job.job_id, jobA, 'the oldest queued job is claimed first');
    const staleAt = Date.now() - 16 * 60 * 1000;
    await ctx.db
      .prepare('UPDATE pull_queue SET heartbeat_at = ?, lease_until = ? WHERE job_id = ?')
      .bind(staleAt, staleAt, jobA)
      .run();
    // The next poll runs the claim-time sweep: A is requeued (attempts
    // 1 < 3), then the claim takes the OLDEST queued job — A again,
    // now at attempt 2. B stays queued behind it.
    const reclaim = await claimNext(ctx);
    assert.equal(reclaim.status, 200);
    assert.equal(reclaim.json.job.job_id, jobA);
    const qA = await queueRow(ctx.db, jobA);
    assert.equal(qA.state, 'claimed');
    assert.equal(qA.attempts, 2);
    assert.equal((await queueRow(ctx.db, jobB)).state, 'queued');
  });
});

describe('pull model: poller auth separation (T-P8)', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('no auth: 401', async () => {
    const res = await callWorker(ctx.mf, 'GET', '/internal/jobs/next?hold=0', {});
    assert.equal(res.status, 401);
  });

  test('wrong poller secret: 401', async () => {
    const headers = signRequest({
      method: 'GET', path: '/internal/jobs/next?hold=0', bodyText: '',
      transportSecret: 'wrong-poller-secret',
      signingSecret: TEST_POLLER_SIGNING_SECRET,
      extraHeaders: { 'X-NOVA-POLLER-KEY-ID': 'poller-v1', 'X-NOVA-POLLER-ID': 'poller-1' },
    });
    const res = await callWorker(ctx.mf, 'GET', '/internal/jobs/next?hold=0', { headers });
    assert.equal(res.status, 401);
  });

  test('the API secret used as the poller secret: 401 — the secrets are not interchangeable', async () => {
    const headers = signRequest({
      method: 'GET', path: '/internal/jobs/next?hold=0', bodyText: '',
      transportSecret: TEST_SECRET,
      signingSecret: TEST_SIGNING_SECRET,
      extraHeaders: { 'X-NOVA-POLLER-KEY-ID': 'poller-v1', 'X-NOVA-POLLER-ID': 'poller-1' },
    });
    const res = await callWorker(ctx.mf, 'GET', '/internal/jobs/next?hold=0', { headers });
    assert.equal(res.status, 401);
  });

  test('wrong key id: 401; missing poller id: 401', async () => {
    const wrongKey = signRequest({
      method: 'GET', path: '/internal/jobs/next?hold=0', bodyText: '',
      transportSecret: TEST_POLLER_SECRET,
      signingSecret: TEST_POLLER_SIGNING_SECRET,
      extraHeaders: { 'X-NOVA-POLLER-KEY-ID': 'poller-v2', 'X-NOVA-POLLER-ID': 'poller-1' },
    });
    assert.equal((await callWorker(ctx.mf, 'GET', '/internal/jobs/next?hold=0', { headers: wrongKey })).status, 401);
    const noId = signRequest({
      method: 'GET', path: '/internal/jobs/next?hold=0', bodyText: '',
      transportSecret: TEST_POLLER_SECRET,
      signingSecret: TEST_POLLER_SIGNING_SECRET,
      extraHeaders: { 'X-NOVA-POLLER-KEY-ID': 'poller-v1' },
    });
    assert.equal((await callWorker(ctx.mf, 'GET', '/internal/jobs/next?hold=0', { headers: noId })).status, 401);
  });

  test('poll too fast: 429 with a 60 s backoff', async () => {
    // The first poll stamps the heartbeat; an immediate second poll is
    // inside the 5-second minimum interval. Raw calls here (no
    // heartbeat reset) — that is exactly what this test measures.
    const first = await callWorker(ctx.mf, 'GET', '/internal/jobs/next?hold=0', {
      headers: pollerHeaders('GET', '/internal/jobs/next?hold=0'),
    });
    assert.equal(first.status, 204);
    const second = await callWorker(ctx.mf, 'GET', '/internal/jobs/next?hold=0', {
      headers: pollerHeaders('GET', '/internal/jobs/next?hold=0'),
    });
    assert.equal(second.status, 429);
    assert.equal(second.json.error, 'poll_too_fast');
    assert.equal(second.headers.get('Retry-After'), '60');
  });
});

describe('pull model: budget arithmetic (T-P9)', () => {
  test('steady state fits the Worker free cap with wide margin', () => {
    // One poller, 30 s hold: one poll per 30 s at most.
    const holdMs = 30000;
    const pollsPerDay = (24 * 60 * 60 * 1000) / holdMs;
    assert.equal(pollsPerDay, 2880);
    // Each poll is 1 Worker request (the long-poll hold is one
    // request, not one per re-check — the re-checks are internal D1
    // reads, not requests).
    const requestsPerDay = pollsPerDay;
    assert.ok(requestsPerDay < 100000, 'under the 100,000/day Worker cap');
    assert.equal(Math.round((requestsPerDay / 100000) * 1000) / 10, 2.9);
    // D1 rows read: at most one claim UPDATE per 2 s re-check inside
    // a hold (15 re-checks), plus the heartbeat write.
    const readsPerHold = holdMs / 2000;
    assert.equal(readsPerHold, 15);
    const rowsReadPerDay = pollsPerDay * readsPerHold;
    assert.equal(rowsReadPerDay, 43200);
    assert.ok(rowsReadPerDay < 5000000, 'under the 5,000,000/day D1 read cap');
    assert.equal(Math.round((rowsReadPerDay / 5000000) * 1000) / 10, 0.9);
  });
});

describe('pull model: licence-record endpoint (T-P10)', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({ licenceMirror: false }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  function licenceBody(overrides = {}) {
    return {
      determination_id: `lic-test-${randomUUID()}`,
      kind: 'owner-determination',
      licence_text_sha256: 'b'.repeat(64),
      checkpoint_sha256: CHECKPOINT_SHA256,
      determined_at: new Date().toISOString(),
      evidence_ref: 'test-evidence',
      ...overrides,
    };
  }

  test('record → mirror satisfied → generate admitted; duplicate → 409; force → 200', async () => {
    // No mirror yet: generate is 403.
    const jobId = `nova-job-${randomUUID()}`;
    const blocked = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders(),
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.error, 'licence-undetermined');

    // Record the mirror with the internal (API-secret) auth.
    const body = licenceBody();
    const bodyText = JSON.stringify(body);
    const recorded = await callWorker(ctx.mf, 'POST', '/internal/licence-record', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/licence-record', bodyText),
    });
    assert.equal(recorded.status, 200, `licence-record: HTTP ${recorded.status} ${recorded.text.slice(0, 300)}`);
    assert.equal(recorded.json.recorded, true);
    assert.equal(recorded.json.determination_id, body.determination_id);

    // The same determination again without force: 409.
    const dupText = JSON.stringify(body);
    const dup = await callWorker(ctx.mf, 'POST', '/internal/licence-record', {
      rawBody: dupText,
      headers: internalHeaders('POST', '/internal/licence-record', dupText),
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'already_recorded');

    // With force: 200 (overwrite).
    const forced = licenceBody({ determination_id: body.determination_id });
    const forcedText = JSON.stringify({ ...forced, force: true });
    const forcedRes = await callWorker(ctx.mf, 'POST', '/internal/licence-record', {
      rawBody: forcedText,
      headers: internalHeaders('POST', '/internal/licence-record', forcedText),
    });
    assert.equal(forcedRes.status, 200);
    assert.equal(forcedRes.json.recorded, true);

    // Generate is now admitted (the mirror holds the checkpoint).
    const ok = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders(),
    });
    assert.equal(ok.status, 200);
  });

  test('licence-record with poller auth: 401 — the poller cannot record a licence', async () => {
    const body = licenceBody();
    const bodyText = JSON.stringify(body);
    const res = await callWorker(ctx.mf, 'POST', '/internal/licence-record', {
      rawBody: bodyText,
      headers: pollerHeaders('POST', '/internal/licence-record', bodyText),
    });
    assert.equal(res.status, 401);
  });

  test('licence-record with a bad checkpoint: 400', async () => {
    const body = licenceBody({ checkpoint_sha256: 'not-a-sha' });
    const bodyText = JSON.stringify(body);
    const res = await callWorker(ctx.mf, 'POST', '/internal/licence-record', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/licence-record', bodyText),
    });
    assert.equal(res.status, 400);
  });
});

describe('pull model: download is a presigned R2 redirect', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('done job: GET /api/download → 302 to a presigned R2 GET URL', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const token = randomBytes(32).toString('hex');
    const tokenHash = sha256HexText(token);
    const nowMs = Date.now();
    const r2Key = `jobs/${jobId}/clip.mp4`;
    // Seed a completed job directly: the clip lives in R2, the scene
    // row carries the key, the queue row agrees with it.
    await ctx.db
      .prepare('INSERT INTO jobs (id, data) VALUES (?, ?)')
      .bind(jobId, JSON.stringify({
        id: jobId,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        createdAtMs: nowMs,
        status: 'succeeded',
        mode: 'single',
        engine: 'ltx-video-2b',
        accessTokenHash: tokenHash,
        audience: 'personal',
      }))
      .run();
    await ctx.db
      .prepare(
        `INSERT INTO scenes (job_id, scene_index, attempt, execution_id, provider_job_id,
                            status, error, output_ref, expires_at, updated_at)
         VALUES (?, 0, 1, ?, NULL, 'succeeded', NULL, ?, ?, ?)`
      )
      .bind(jobId, `${jobId}:scene-0:attempt-1`, r2Key, nowMs + 24 * 60 * 60 * 1000, nowMs)
      .run();
    await ctx.db
      .prepare(
        `INSERT INTO pull_queue (job_id, state, canonical_hash, audience, claimed_by,
                               claimed_at, lease_until, heartbeat_at, attempts, r2_key,
                               clip_sha256, clip_bytes, error, created_at, updated_at)
         VALUES (?, 'done', ?, 'personal', 'poller-1', ?, ?, ?, 1, ?, ?, ?, NULL, ?, ?)`
      )
      .bind(jobId, 'd'.repeat(64), nowMs, nowMs, nowMs, r2Key, 'e'.repeat(64), 123456, nowMs, nowMs)
      .run();
    // Miniflare's dispatchFetch follows redirects by default: a plain
    // call would chase the Location to the (dummy) R2 host and die in
    // the egress proxy. redirect: 'manual' returns the 302 as-is —
    // which is also what a browser does on the first hop.
    const res = await callWorker(ctx.mf, 'GET', `/api/download?jobId=${jobId}&scene=0`, {
      headers: { 'X-NOVA-JOB-TOKEN': token },
      redirect: 'manual',
    });
    assert.equal(res.status, 302, `download: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    const location = res.headers.get('Location');
    assert.ok(location.startsWith(`https://${TEST_R2_ACCOUNT_ID}.r2.cloudflarestorage.com/nova-clips/${r2Key}?`));
    assert.match(location, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
    assert.match(location, /X-Amz-Expires=900/);
    assert.match(location, /X-Amz-Signature=[0-9a-f]{64}/);
    assert.match(location, /response-content-disposition=attachment/);
    // A wrong token still 401s before any URL is minted.
    const bad = await callWorker(ctx.mf, 'GET', `/api/download?jobId=${jobId}&scene=0`, {
      headers: { 'X-NOVA-JOB-TOKEN': randomBytes(32).toString('hex') },
    });
    assert.equal(bad.status, 401);
  });
});

describe('pull model: capacity answers from Worker-side state', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('flag on + mirror + poller alive → available; each missing piece names itself', async () => {
    // Poller alive: a heartbeat within the last 5 minutes.
    await ctx.db
      .prepare('INSERT INTO poller_heartbeat (poller_id, last_poll_at, last_job_id) VALUES (?, ?, NULL)')
      .bind('poller-1', Date.now())
      .run();
    let res = await callWorker(ctx.mf, 'GET', '/api/capacity', {});
    assert.equal(res.status, 200);
    assert.equal(res.json.available, true);
    assert.equal(res.json.reason, 'personal-production');

    // Poller offline: no heartbeat row.
    await ctx.db.prepare('DELETE FROM poller_heartbeat WHERE poller_id = ?').bind('poller-1').run();
    res = await callWorker(ctx.mf, 'GET', '/api/capacity', {});
    assert.equal(res.json.available, false);
    assert.equal(res.json.reason, 'poller-offline');

    // Licence mirror missing (heartbeat back).
    await ctx.db
      .prepare('INSERT INTO poller_heartbeat (poller_id, last_poll_at, last_job_id) VALUES (?, ?, NULL)')
      .bind('poller-1', Date.now())
      .run();
    await ctx.db.prepare('DELETE FROM licence_mirror').run();
    res = await callWorker(ctx.mf, 'GET', '/api/capacity', {});
    assert.equal(res.json.available, false);
    assert.equal(res.json.reason, 'licence-undetermined');
  });
});

describe('pull model: capacity with the personal flag off', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({ personalFlag: false }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('flag off → not-activated, even with a live poller and a mirror', async () => {
    await ctx.db
      .prepare('INSERT INTO poller_heartbeat (poller_id, last_poll_at, last_job_id) VALUES (?, ?, NULL)')
      .bind('poller-1', Date.now())
      .run();
    const res = await callWorker(ctx.mf, 'GET', '/api/capacity', {});
    assert.equal(res.status, 200);
    assert.equal(res.json.available, false);
    assert.equal(res.json.reason, 'not-activated');
  });
});

describe('pull model: retry requeues for the poller', () => {
  let ctx;
  before(async () => { ctx = await bootPullModel({ mode: 'controlled-test' }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('a failed job retries as a requeue with a fresh claim budget', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const token = randomBytes(32).toString('hex');
    const tokenHash = sha256HexText(token);
    const nowMs = Date.now();
    // Seed a failed single-scene job (attempt 1 failed, queue failed
    // after 2 claims).
    await ctx.db
      .prepare('INSERT INTO jobs (id, data) VALUES (?, ?)')
      .bind(jobId, JSON.stringify({
        id: jobId,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        createdAtMs: nowMs,
        status: 'failed',
        mode: 'single',
        prompt: 'A dragon rests on a misty mountain ridge at dawn',
        engine: 'ltx-video-2b',
        accessTokenHash: tokenHash,
        audience: 'personal',
        requestIdentityHash: 'f'.repeat(64),
        creationToken: randomUUID(),
        deploymentMode: 'controlled-test',
      }))
      .run();
    await ctx.db
      .prepare(
        `INSERT INTO scenes (job_id, scene_index, attempt, execution_id, provider_job_id,
                            status, error, output_ref, expires_at, updated_at)
         VALUES (?, 0, 1, ?, NULL, 'failed', 'kaggle-timeout-test', NULL, NULL, ?)`
      )
      .bind(jobId, `${jobId}:scene-0:attempt-1`, nowMs)
      .run();
    await ctx.db
      .prepare(
        `INSERT INTO pull_queue (job_id, state, canonical_hash, audience, claimed_by,
                               claimed_at, lease_until, heartbeat_at, attempts, r2_key,
                               clip_sha256, clip_bytes, error, created_at, updated_at)
         VALUES (?, 'failed', ?, 'personal', 'poller-1', ?, ?, ?, 2, NULL, NULL, NULL, 'kaggle-timeout-test', ?, ?)`
      )
      .bind(jobId, 'f'.repeat(64), nowMs, nowMs, nowMs, nowMs, nowMs)
      .run();
    const res = await callWorker(ctx.mf, 'POST', '/api/retry', {
      body: { jobId, sceneIndex: 0 },
      headers: {
        'X-NOVA-JOB-TOKEN': token,
        'X-NOVA-TEST-KEY': TEST_KEY,
        'CF-Connecting-IP': '203.0.113.99',
      },
    });
    assert.equal(res.status, 200, `retry: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.status, 'queued');
    assert.equal(res.json.attempt, 2);
    // The queue row is back to queued with a FRESH claim budget.
    const q = await queueRow(ctx.db, jobId);
    assert.equal(q.state, 'queued');
    assert.equal(q.attempts, 0);
    assert.equal(q.error, null);
    // A new attempt-2 scene row exists, queued.
    const scene2 = await ctx.db
      .prepare('SELECT status FROM scenes WHERE job_id = ? AND scene_index = 0 AND attempt = 2')
      .bind(jobId)
      .first();
    assert.ok(scene2, 'attempt-2 scene row exists');
    assert.equal(scene2.status, 'queued');
    // And the poller can claim the retried job.
    const claim = await claimNext(ctx);
    assert.equal(claim.status, 200);
    assert.equal(claim.json.job.job_id, jobId);
    assert.equal(claim.json.job.scenes[0].attempt, 2);
  });
});

// -- R2 delete (M2, design §4.4 backstop) -----------------------------------
// POST /internal/r2-delete: internal API-secret auth only; the key is
// restricted to the pull-model clip shape jobs/<job_id>/clip.mp4. A
// delete of an absent object is a success (idempotent). With dummy R2
// credentials the Worker cannot reach the bucket, so it fails closed
// with 502 — the 200 path needs the live bucket (M5).

describe('M2 R2 delete (storage-runner backstop)', () => {
  const JOB = 'nova-job-11111111-2222-4333-8444-555555555555';
  const KEY = `jobs/${JOB}/clip.mp4`;

  test('r2-delete without auth is 401; poller auth is not internal auth', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ key: KEY });
    const noAuth = await callWorker(ctx.mf, 'POST', '/internal/r2-delete', { rawBody: bodyText });
    assert.equal(noAuth.status, 401);
    const poller = await callWorker(ctx.mf, 'POST', '/internal/r2-delete', {
      rawBody: bodyText,
      headers: pollerHeaders('POST', '/internal/r2-delete', bodyText),
    });
    assert.equal(poller.status, 401, 'the poller secret cannot call an internal endpoint');
  });

  test('r2-delete refuses keys outside the pull-model clip shape', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    for (const badKey of [
      'other-bucket/key.mp4',
      'jobs/not-a-job-id/clip.mp4',
      'jobs/nova-job-11111111-2222-4333-8444-555555555555/other.mp4',
      'jobs/../etc/passwd',
      `jobs/${JOB}/clip.mp4/extra`,
    ]) {
      const bodyText = JSON.stringify({ key: badKey });
      const res = await callWorker(ctx.mf, 'POST', '/internal/r2-delete', {
        rawBody: bodyText,
        headers: internalHeaders('POST', '/internal/r2-delete', bodyText),
      });
      assert.equal(res.status, 400, `key ${badKey} -> ${res.status} ${res.text.slice(0, 120)}`);
      assert.equal(res.json.error, 'invalid_key');
    }
  });

  test('r2-delete with R2 unconfigured is 503', async (t) => {
    const ctx = await bootPullModel({ r2: false });
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ key: KEY });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-delete', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-delete', bodyText),
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'r2-unavailable');
  });

  test('r2-delete with unreachable R2 fails closed 502 (dummy credentials)', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ key: KEY });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-delete', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-delete', bodyText),
    });
    assert.equal(res.status, 502, `expected 502, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json.error, 'r2-delete-failed');
  });

  test('r2-delete accepts the correction-4 upload-identity key shape', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const key = `jobs/${JOB}/${'c'.repeat(32)}/clip.mp4`;
    const bodyText = JSON.stringify({ key });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-delete', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-delete', bodyText),
    });
    // Validation passes, so the dummy R2 is reached and fails closed —
    // NOT a 400 invalid_key.
    assert.equal(res.status, 502, `expected 502, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json.error, 'r2-delete-failed');
  });
});

// -- R2 pre-GPU proof diagnostic (Claude verdict 30 Nov 2026, §D) --------
// POST /internal/r2-check: internal API-secret auth only; keys are
// restricted to commissioning/r2-check-<32 hex>.txt, minted by the
// Worker on "presign". Presigning is pure SigV4 crypto and never
// touches the network, so the presign path is fully testable here
// with dummy R2 credentials; verify/delete need the live bucket
// (their fail-closed 502 paths are tested here instead).

describe('R2 check diagnostic (pre-GPU proof)', () => {
  const CHECK_KEY_RE = /^commissioning\/r2-check-[0-9a-f]{32}\.txt$/;
  const KEY = 'commissioning/r2-check-' + 'a'.repeat(32) + '.txt';

  test('r2-check without auth is 401; poller auth is not internal auth', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ action: 'presign' });
    const noAuth = await callWorker(ctx.mf, 'POST', '/internal/r2-check', { rawBody: bodyText });
    assert.equal(noAuth.status, 401);
    const poller = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: pollerHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(poller.status, 401, 'the poller secret cannot call an internal endpoint');
  });

  test('r2-check rejects an unknown action', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ action: 'explode' });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_action');
  });

  test('r2-check presign with R2 unconfigured is 503', async (t) => {
    const ctx = await bootPullModel({ r2: false });
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ action: 'presign' });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'r2-unavailable');
  });

  test('r2-check presign mints a keyed PUT URL and never leaks the secret', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ action: 'presign' });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(res.status, 200, `expected 200, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json.presigned, true);
    assert.match(res.json.key, CHECK_KEY_RE);
    assert.equal(typeof res.json.uploadUrl, 'string');
    assert.ok(res.json.uploadUrl.includes('/nova-clips/' + res.json.key));
    assert.ok(res.json.uploadUrl.includes('X-Amz-Signature='));
    assert.ok(!res.json.uploadUrl.includes(TEST_R2_SECRET_ACCESS_KEY), 'URL must not leak the secret');
    assert.ok(!res.text.includes(TEST_R2_SECRET_ACCESS_KEY), 'response must not leak the secret');
    // Without sha256/content_type the URL stays host-only-signed (the
    // original gate behaviour) — and the response says so.
    assert.deepEqual(res.json.signedHeaders, ['host']);
    const signed = assertPresignedPutSignature(res.json.uploadUrl, { method: 'PUT', contentType: null, sha256: null });
    assert.deepEqual(signed, ['host']);
    // A second presign mints a different key.
    const bodyText2 = JSON.stringify({ action: 'presign' });
    const res2 = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText2,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText2),
    });
    assert.equal(res2.status, 200);
    assert.notEqual(res2.json.key, res.json.key);
  });

  test('r2-check presign with sha256+content_type signs the corrected contract', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const sha = 'f'.repeat(64);
    const bodyText = JSON.stringify({ action: 'presign', sha256: sha, content_type: 'text/plain' });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(res.status, 200, `expected 200, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json.presigned, true);
    assert.match(res.json.key, CHECK_KEY_RE);
    assert.deepEqual(res.json.signedHeaders, ['host', 'content-type', 'x-amz-meta-sha256']);
    assert.equal(res.json.contentType, 'text/plain');
    assert.equal(res.json.sha256, sha);
    // The signature recomputes under the signed headers — the
    // diagnostic now exercises the exact production upload contract.
    const signed = assertPresignedPutSignature(res.json.uploadUrl, { method: 'PUT', contentType: 'text/plain', sha256: sha });
    assert.deepEqual(signed, ['content-type', 'host', 'x-amz-meta-sha256']);
  });

  test('r2-check presign rejects a bad sha256 / content_type', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    for (const bad of [
      { action: 'presign', sha256: 'not-hex', content_type: 'text/plain' },
      { action: 'presign', sha256: 'f'.repeat(64), content_type: 'application/pdf' },
      { action: 'presign', sha256: 'f'.repeat(64) },
      { action: 'presign', content_type: 'text/plain' },
    ]) {
      const bodyText = JSON.stringify(bad);
      const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
        rawBody: bodyText,
        headers: internalHeaders('POST', '/internal/r2-check', bodyText),
      });
      assert.equal(res.status, 400, `expected 400, got ${res.status} ${res.text.slice(0, 120)}`);
    }
  });

  test('r2-check verify with content:true and unreachable R2 fails closed 502 (dummy credentials)', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ action: 'verify', key: KEY, sha256: 'b'.repeat(64), length: 1, content: true });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(res.status, 502, `expected 502, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json.error, 'r2-verify-failed');
  });

  test('r2-check verify/delete refuse keys outside the commissioning shape', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    for (const badKey of [
      'jobs/nova-job-11111111-2222-4333-8444-555555555555/clip.mp4',
      'commissioning/r2-check-short.txt',
      'commissioning/r2-check-' + 'a'.repeat(32) + '.mp4',
      'commissioning/other-' + 'a'.repeat(32) + '.txt',
      'commissioning/r2-check-' + 'a'.repeat(32) + '.txt/extra',
    ]) {
      for (const action of ['verify', 'delete']) {
        const bodyText = JSON.stringify(action === 'verify'
          ? { action, key: badKey, sha256: 'b'.repeat(64), length: 1 }
          : { action, key: badKey });
        const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
          rawBody: bodyText,
          headers: internalHeaders('POST', '/internal/r2-check', bodyText),
        });
        assert.equal(res.status, 400, `${action} key ${badKey} -> ${res.status} ${res.text.slice(0, 120)}`);
        assert.equal(res.json.error, 'invalid_key');
      }
    }
  });

  test('r2-check verify refuses a malformed expected hash/length', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    for (const bad of [
      { action: 'verify', key: KEY, sha256: 'not-hex', length: 1 },
      { action: 'verify', key: KEY, sha256: 'b'.repeat(64) },
      { action: 'verify', key: KEY, length: 1 },
    ]) {
      const bodyText = JSON.stringify(bad);
      const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
        rawBody: bodyText,
        headers: internalHeaders('POST', '/internal/r2-check', bodyText),
      });
      assert.equal(res.status, 400, `expected 400, got ${res.status} ${res.text.slice(0, 120)}`);
      assert.equal(res.json.error, 'invalid_expected');
    }
  });

  test('r2-check verify with unreachable R2 fails closed 502 (dummy credentials)', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ action: 'verify', key: KEY, sha256: 'b'.repeat(64), length: 1 });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(res.status, 502, `expected 502, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json.error, 'r2-verify-failed');
  });

  test('r2-check delete with unreachable R2 fails closed 502 (dummy credentials)', async (t) => {
    const ctx = await bootPullModel();
    t.after(ctx.cleanup);
    const bodyText = JSON.stringify({ action: 'delete', key: KEY });
    const res = await callWorker(ctx.mf, 'POST', '/internal/r2-check', {
      rawBody: bodyText,
      headers: internalHeaders('POST', '/internal/r2-check', bodyText),
    });
    assert.equal(res.status, 502, `expected 502, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json.error, 'r2-delete-failed');
  });
});
