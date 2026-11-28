// Worker-side owner-token gate + audience + activation, through the
// ACTUAL Worker boundary (Miniflare + a real production API server).
// Pull model (design v1, 28 Nov 2026): the Worker never calls the API —
// a personal job is enqueued in D1 (pull_queue) for the VM poller, and
// the API server booted here is harness scaffolding only (it proves the
// repo's API still boots; no Worker request reaches it).
//
// What is proven here:
//   - a personal job is queued in pull_queue (200, needs_permit false,
//     queue_position 1) and the D1 job carries the Worker-asserted
//     ownerTokenId and the explicitly selected purpose;
//   - missing / wrong / revoked owner tokens are 401 and create NO job;
//   - a personal request without an explicitly selected purpose is 400
//     (no default purpose) and creates NO job;
//   - a public request cannot become personal (a valid owner token does
//     not upgrade it; an ownerTokenId field is rejected as unknown) —
//     public is 503, no job;
//   - an unknown audience fails closed (400);
//   - with no licence mirror, a personal request is 403
//     licence-undetermined and creates NO job;
//   - with the personal flag off, a personal request is admitted as
//     queued with needs_permit: true (it waits for a permit — the
//     poller only dispatches it when the VM-side
//     commissioningAuthorised() predicate passes).
import test from 'node:test';
import assert from 'node:assert/strict';
import { describe, before, after } from 'node:test';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Miniflare lives in a2-impl/node_modules (the workerd install); resolve
// it the same way api-worker.test.mjs does.
const requireA2 = createRequire(new URL('../../a2-impl/package.json', import.meta.url));
const { Miniflare } = requireA2('miniflare');

import { createApiServer } from '../src/api-server.js';
import { stubKaggleTransport } from '../src/api-server/test/support.mjs';
import { HttpD1Client } from '../src/api-server/d1-client.js';
import { createStorage } from '../src/storage/index.js';
import { CHECKPOINT_SHA256 } from '../src/phase6/resource-profiles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = 'http://test.invalid';

// workerd refuses any module path containing ".." relative to its
// starting directory (the process cwd). The suite runs from gpu-cloud,
// one level below the repo root where _worker.js lives, so the boot
// must start from the repo root. (Same root cause as the pre-existing
// api-worker.test.mjs workerd startup failure.)
process.chdir(ROOT);
const TEST_SECRET = 'worker-gate-secret';
const TEST_SIGNING_SECRET = 'worker-gate-signing-secret';
const TEST_OWNER_TOKEN = 'worker-gate-owner-token-value';
const TEST_OWNER_TOKEN_REVOKED = 'worker-gate-owner-token-old-value';
const TEST_OWNER_TOKEN_ID = 'owner-token-v1';
const TEST_SALT = 'worker-gate-salt';

async function applySchema(db) {
  const schema = fs.readFileSync(path.join(ROOT, 'd1/schema.sql'), 'utf8');
  const noComments = schema.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  for (const stmt of noComments.split(';').map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}

async function callWorker(mf, method, urlPath, { body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const res = await mf.dispatchFetch(SITE + urlPath, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

function writeActivationConf(dir, personalFlag) {
  const p = path.join(dir, 'activation.conf');
  fs.writeFileSync(p, `NOVA_PUBLIC_PRODUCTION_ACTIVATED=false\nNOVA_PERSONAL_PRODUCTION_ACTIVATED=${personalFlag}\n`, 'utf8');
  // Kaggle design v13 §3.3: the strict re-verification requires mode
  // 0440 and the expected owner/group — a temp conf left at the 0644
  // default would latch activation invalid on the first capacity read.
  fs.chmodSync(p, 0o440);
  return p;
}

function seedHeartbeat(dir) {
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'runner-health.json'), JSON.stringify({
    lastSuccessfulSweepAt: now,
    lastAttemptAt: now,
    status: 'ok',
    objectsDeleted: 0,
    error: null,
  }));
}

// Pull model: the Worker-side licence mirror (design v1 §7.2). The
// Worker refuses to enqueue without a mirrored determination for the
// pinned checkpoint, so every boot that expects generation to be
// admitted seeds one. The licence_text_sha256 here is a test value —
// the mirror only gates on the checkpoint match, not on the text hash.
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

// Boot a real production API server + a real Miniflare Worker, sharing
// one D1 (the API's HttpD1Client routes through mf.dispatchFetch).
// Pull model: the Worker never calls the API — the API server is
// harness scaffolding only. licenceMirror: false boots a Worker whose
// licence mirror is empty (the 403 licence-undetermined test).
async function bootProduction({ personalFlag = true, licenceMirror = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nova-worker-gate-'));
  const confPath = writeActivationConf(dir, personalFlag);
  const storeRoot = path.join(dir, 'store');
  fs.mkdirSync(storeRoot, { recursive: true });
  const storage = createStorage({
    rootDir: storeRoot,
    capacityProbe: async () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 50 * 1024 ** 3 }),
  });
  seedHeartbeat(dir);
  let workerFetch = null;
  const fetchImpl = async (url, init) => {
    if (!workerFetch) throw new Error('miniflare not booted yet');
    const u = new URL(url);
    return workerFetch(SITE + u.pathname + u.search, init);
  };
  const api = createApiServer({
    mode: 'production',
    secret: TEST_SECRET,
    signingSecret: TEST_SIGNING_SECRET,
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    executor: null,
    ownerTokenId: TEST_OWNER_TOKEN_ID,
    kaggleCredentialPresent: true,
    // The boot simulates a credential-present host, so it also
    // simulates the transport (the stub never shells out and its
    // status stays 'running', so pushed jobs stay pending exactly as
    // on the old null channel). Without it the factory would try to
    // build the real KaggleCliTransport and refuse without a real
    // credential.
    kaggleTransport: stubKaggleTransport(),
    personalExecutor: 'kaggle-t4',
    activationConfigPath: confPath,
    // Kaggle design v13 §3.3: the strict re-verification expects the
    // conf 0440, owned by the test process's uid/gid, in a parent dir
    // owned by the test process — the temp conf is written that way.
    fileAccess: {
      ownerUid: process.getuid(),
      groupGid: process.getgid(),
      mode: 0o440,
      parentUid: process.getuid(),
    },
    storage,
    // Kaggle design v13 §3.4: EVERY personal job needs a licence
    // determination for the run-10 checkpoint — the helper writes one
    // into a temp file so personal submits are not licence-refused.
    licenceDeterminationPath: path.join(dir, 'licence-determination.json'),
    d1Client: new HttpD1Client({
      workerOrigin: 'http://127.0.0.1:1',
      secret: TEST_SECRET,
      signingSecret: TEST_SIGNING_SECRET,
      fetchImpl,
    }),
    usageSource: async () => ({ readable: true, usageFraction: 0.1 }),
  });
  const { port: apiPort } = await api.start();
  // Kaggle design v13 §3.4: the licence record for the run-10
  // checkpoint, so the personal-path tests are not licence-refused.
  api.setLicenceDetermination({
    kind: 'owner-determination',
    licenceTextSha256: 'a'.repeat(64),
    checkpointSha256: CHECKPOINT_SHA256,
    evidenceRef: 'test-evidence',
    determinedBy: 'test-operator',
  });
  let mf;
  let db;
  try {
    mf = new Miniflare({
      root: ROOT,
      modules: true,
      modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
      scriptPath: path.join(ROOT, '_worker.js'),
      d1Databases: { NOVA_DB: `nova-worker-gate-${Date.now()}-${randomUUID().slice(0, 8)}` },
      d1Persist: false,
      compatibilityDate: '2025-01-01',
      bindings: {
        NOVA_API_SECRET: TEST_SECRET,
        NOVA_SIGNING_SECRET: TEST_SIGNING_SECRET,
        NOVA_API_MODE: 'production',
        NOVA_OWNER_TOKEN: TEST_OWNER_TOKEN,
        NOVA_OWNER_TOKEN_ID: TEST_OWNER_TOKEN_ID,
        NOVA_IP_HASH_SALT: TEST_SALT,
        // Pull model: Worker-side activation flags (set at deploy, M4,
        // to match the API host's activation.conf at cutover).
        NOVA_PERSONAL_PRODUCTION_ACTIVATED: personalFlag ? 'true' : 'false',
        NOVA_PUBLIC_PRODUCTION_ACTIVATED: 'false',
      },
    });
    const d1 = await mf.getD1Database('NOVA_DB');
    await applySchema(d1);
    if (licenceMirror) await seedLicenceMirror(d1);
    db = d1;
  } catch (err) {
    // A failed boot must not leak the listening API server or the temp
    // dir — otherwise a later boot (or the runner's exit) hangs on it.
    if (mf) await mf.dispose().catch(() => {});
    await api.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  workerFetch = (url, init) => mf.dispatchFetch(url, init);
  return {
    api, mf, db, dir, apiPort,
    async cleanup() {
      await mf.dispose().catch(() => {});
      await api.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function jobRow(db, jobId) {
  const row = await db.prepare('SELECT data FROM jobs WHERE id = ?').bind(jobId).first();
  return row ? JSON.parse(row.data) : null;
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
    // Round 2: the purpose is EXPLICITLY selected (the owner's
    // deliberate non-commercial confirmation) — the Worker no longer
    // defaults it to "proof", and the API generates its own signed
    // attestation server-side; no nonCommercialAttested boolean is sent.
    nonCommercialPurpose: 'proof',
    ...overrides,
  };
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

describe('worker owner-token gate + personal path (production, flag on)', () => {
  let ctx;
  before(async () => { ctx = await bootProduction({ personalFlag: true }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('personal + valid owner token: 200, job is queued in pull_queue', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders(),
    });
    assert.equal(res.status, 200, `generate: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.status, 'queued');
    assert.equal(res.json.needs_permit, false);
    assert.equal(res.json.queue_position, 1);
    assert.equal(res.json.poll_url, `/api/status?jobId=${jobId}`);
    // The D1 job record carries the Worker-asserted identity — never a
    // request field (the request carried no ownerTokenId at all) — and
    // the owner's explicitly selected purpose (no default). The audit
    // field is ownerDeliberateActVerified (round 3 rename from
    // nonCommercialAttested): it records the Worker's verification of
    // the deliberate act, not an assertion; the old name is written
    // nowhere on the record.
    const job = await jobRow(ctx.db, jobId);
    assert.ok(job, 'D1 job record exists');
    assert.equal(job.audience, 'personal');
    assert.equal(job.ownerTokenId, TEST_OWNER_TOKEN_ID);
    assert.equal(job.ownerDeliberateActVerified, true);
    assert.equal(job.nonCommercialAttested, undefined);
    assert.equal(job.nonCommercialPurpose, 'proof');
    assert.equal(job.needsPermit, false);
    // The pull_queue row IS the dispatch: queued, personal, carrying
    // the job's canonical hash. The API never sees this job — no
    // journal entry, no manager job, no LTX package is built here;
    // the VM poller claims the row and renders it.
    const queueRow = await ctx.db
      .prepare('SELECT state, canonical_hash, audience, attempts FROM pull_queue WHERE job_id = ?')
      .bind(jobId)
      .first();
    assert.ok(queueRow, 'pull_queue row exists');
    assert.equal(queueRow.state, 'queued');
    assert.equal(queueRow.audience, 'personal');
    assert.equal(queueRow.canonical_hash, job.requestIdentityHash);
    assert.equal(queueRow.attempts, 0);
    assert.equal(ctx.api.dispatch.journalEntry(`${jobId}:scene-0:attempt-1`), null);
  });

  test('personal + missing owner token: 401, no job record', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders({ ownerToken: null }),
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.message, 'A valid owner token is required.');
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

  test('personal + wrong owner token: 401, no job record', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders({ ownerToken: 'not-the-owner-token' }),
    });
    assert.equal(res.status, 401);
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

  test('personal + revoked (previous-generation) owner token: 401, no job record', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders({ ownerToken: TEST_OWNER_TOKEN_REVOKED }),
    });
    assert.equal(res.status, 401);
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

  test('public + valid owner token: 503 — a token never upgrades a public request', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      // A public request carries no purpose (a purpose is only valid
      // for a personal audience).
      body: genBody(jobId, { audience: 'public', nonCommercialPurpose: undefined }),
      headers: genHeaders(),
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'capacity_unavailable');
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

  test('personal + a forged ownerTokenId field: 400 — identifiers are not authentication', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId, { ownerTokenId: 'owner-token-v999' }),
      headers: genHeaders(),
    });
    assert.equal(res.status, 400);
    assert.match(res.json.message, /Unexpected field: ownerTokenId/);
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

  test('unknown audience fails closed (400)', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId, { audience: 'owner' }),
      headers: genHeaders(),
    });
    assert.equal(res.status, 400);
    assert.match(res.json.message, /audience must be public or personal/);
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

  test('personal + a non-commercial purpose outside the five: 400', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId, { nonCommercialPurpose: 'monetised-film' }),
      headers: genHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

  test('personal + missing nonCommercialPurpose: 400, no job record (no default purpose)', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const body = genBody(jobId);
    delete body.nonCommercialPurpose;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body,
      headers: genHeaders(),
    });
    assert.equal(res.status, 400);
    assert.match(res.json.message, /nonCommercialPurpose is required/);
    assert.equal(await jobRow(ctx.db, jobId), null);
  });

});

// Pull model (design v1 §7.2): without a mirrored licence determination
// for the pinned checkpoint, the Worker refuses to enqueue — the job
// would wait forever for a dispatch the VM-side licence check would
// refuse. 403 licence-undetermined, NO job record, NO queue row.
describe('personal path with no licence mirror', () => {
  let ctx;
  before(async () => { ctx = await bootProduction({ personalFlag: true, licenceMirror: false }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('personal + valid token + no mirror: 403 licence-undetermined, no job record', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders(),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'licence-undetermined');
    assert.equal(await jobRow(ctx.db, jobId), null);
    const queueRow = await ctx.db
      .prepare('SELECT state FROM pull_queue WHERE job_id = ?')
      .bind(jobId)
      .first();
    assert.equal(queueRow, null);
  });
});

// Worker job-ID uniqueness (M2-P round 3, reviewer re-review verdict
// §1): the signed attestation binds the Worker jobId, and that binding
// is meaningful only because one job exists per id. This describe gets
// its own boot: the main describe's first job still occupies the
// personal executor (it waits for a fileReport that never comes), so a
// second dispatch in the same context would 503 on capacity instead of
// exercising the 409 path.
describe('Worker jobId uniqueness: same jobId, different request is 409', () => {
  let ctx;
  before(async () => { ctx = await bootProduction({ personalFlag: true }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('same jobId, different request: 409 — a Worker jobId cannot be reused for another job', async () => {
    // The client supplies only the id's form; the server verifies
    // uniqueness (D1 PRIMARY KEY + conditional creation + this 409). A
    // second, different request under an already-used id is refused,
    // so the first job's attestation can never ride on a different job.
    // The same token header is reused for both calls: the duplicate
    // path checks ownership first, so a different token would 401
    // instead of 409.
    const jobId = `nova-job-${randomUUID()}`;
    const headers = genHeaders();
    const first = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers,
    });
    assert.equal(first.status, 200, `first generate: HTTP ${first.status} ${first.text.slice(0, 300)}`);
    const second = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId, { prompt: 'A completely different dragon prompt' }),
      headers,
    });
    assert.equal(second.status, 409);
    assert.equal(second.json.error, 'conflict');
    assert.match(second.json.message, /jobId already used with a different request/);
    // The D1 record is still the FIRST job — the second request changed
    // nothing, and no second queue row exists for it.
    const job = await jobRow(ctx.db, jobId);
    assert.ok(job, 'D1 job record exists');
    assert.equal(job.prompt, 'A dragon rests on a misty mountain ridge at dawn');
    const queueRows = await ctx.db
      .prepare('SELECT state FROM pull_queue WHERE job_id = ?')
      .bind(jobId)
      .all();
    assert.equal((queueRows.results || []).length, 1, 'exactly one pull_queue row exists for the jobId');
    assert.equal(queueRows.results[0].state, 'queued');
  });
});

describe('personal path with the personal flag off', () => {
  let ctx;
  before(async () => { ctx = await bootProduction({ personalFlag: false }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  // Pull model (design v1 §3.1 step 6): a flag-off personal request is
  // admitted as queued with needs_permit: true — it waits for a permit
  // (the poller only dispatches it when the VM-side
  // commissioningAuthorised() predicate passes). It is NOT refused:
  // the flag gates dispatch, not admission.
  test('personal + valid token + flag off: 200, job queued with needs_permit: true', async () => {
    const jobId = `nova-job-${randomUUID()}`;
    const res = await callWorker(ctx.mf, 'POST', '/api/generate', {
      body: genBody(jobId),
      headers: genHeaders(),
    });
    assert.equal(res.status, 200, `generate: HTTP ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.status, 'queued');
    assert.equal(res.json.needs_permit, true);
    const job = await jobRow(ctx.db, jobId);
    assert.ok(job, 'D1 job record exists');
    assert.equal(job.needsPermit, true);
    const queueRow = await ctx.db
      .prepare('SELECT state, audience FROM pull_queue WHERE job_id = ?')
      .bind(jobId)
      .first();
    assert.ok(queueRow, 'pull_queue row exists');
    assert.equal(queueRow.state, 'queued');
    assert.equal(queueRow.audience, 'personal');
  });
});

