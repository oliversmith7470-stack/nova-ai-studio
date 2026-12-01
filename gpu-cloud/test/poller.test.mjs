// NOVA pull model (M2) — poller tests.
//
// The poller is exercised with fakes for the Worker (fetch), the Kaggle
// transport + executor, and the clip validator, against a REAL
// ApiStateStore + the REAL commissioning/licence functions (the permit
// + licence files live in a temp dir). No network, no Kaggle, no R2.
// One real-clip test generates a tiny MP4 with ffmpeg and runs the real
// ffprobe validator on it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  Poller,
  PollerFatalError,
  UploadError,
  VerificationError,
  loadConfig,
  loadSecrets,
  executorJobId,
  kernelIdFor,
  validateClip,
  parseRetryAfterMs,
  POLL_MIN_GAP_MS,
  POLL_429_MAX_MS,
  createActivationReader,
  keyframeDatasetId,
  POLLER_KEY_ID,
  POLLER_ID,
  PULL_UPLOAD_CONTENT_TYPE,
  MAX_CLIP_BYTES,
} from '../src/poller/poller.mjs';
import { ApiStateStore } from '../src/api-server/state-store.js';
import { setLicenceDetermination } from '../src/api-server/licence.js';
import {
  createCommissioningPermit,
  commissioningAuthorised,
} from '../src/api-server/commissioning.js';
import { CHECKPOINT_SHA256 } from '../src/phase6/config.js';
import { canonicalJobId } from '../src/api-server/test/support.mjs';
import { kernelSlug } from '../src/kaggle-executor.js';

const TEST_FILE_ACCESS = {
  ownerUid: process.getuid(),
  groupGid: process.getgid(),
  mode: 0o440,
  parentUid: process.getuid(),
};
const HASH = 'c'.repeat(64);
const PROMPT = 'A dragon over a mountain lake at dawn';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-poller-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeConfig(dir, overrides = {}) {
  const cfg = {
    workerOrigin: 'https://worker.test',
    pollerId: 'poller-1',
    pollHoldMs: 0,
    pollRecheckMs: 2000,
    heartbeatIntervalMs: 300000,
    leaseMs: 900000,
    clientTimeoutMs: 5000,
    kaggleUsername: 'testuser',
    packageDir: path.join(dir, 'packages'),
    outputRoot: path.join(dir, 'kaggle-output'),
    statePath: path.join(dir, 'poller-state.json'),
    healthPath: path.join(dir, 'poller-health.json'),
    ...overrides,
  };
  const p = path.join(dir, 'config.json');
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  return p;
}

function makeApiState(dir, { licence = true, permitHash = null } = {}) {
  const apiState = new ApiStateStore(path.join(dir, 'poller-state.json'));
  apiState.fileAccess = { ...TEST_FILE_ACCESS };
  apiState.licenceDeterminationPath = path.join(dir, 'licence-determination.json');
  apiState.commissioningPermitPath = path.join(dir, 'commissioning-permit.json');
  let licenceRecord = null;
  if (licence) {
    licenceRecord = setLicenceDetermination(apiState, {
      kind: 'owner-determination',
      licenceTextSha256: 'a'.repeat(64),
      checkpointSha256: CHECKPOINT_SHA256,
      evidenceRef: 'test-evidence',
      determinedBy: 'test-operator',
    });
  }
  let permit = null;
  if (permitHash) {
    permit = createCommissioningPermit(apiState, {
      jobCanonicalHash: permitHash,
      maxHours: 0.5,
      licenceDeterminationRef: licenceRecord.determination_id,
      authorisationRef: 'test-authorisation',
      authorisedBy: 'test-operator',
    });
    assert.equal(permit.ok, true, JSON.stringify(permit));
  }
  return { apiState, licenceRecord, permit: permit?.permit ?? null };
}

function makeClaim({ jobId, hash = HASH, scenes = null, prompt = PROMPT } = {}) {
  const id = jobId ?? canonicalJobId('poller-claim');
  return {
    job: {
      job_id: id,
      canonical_hash: hash,
      audience: 'personal',
      mode: 'single',
      prompt,
      scenes: scenes ?? [{ index: 0, prompt, attempt: 1 }],
      frames: 121,
      resolution: '1024x576',
      fps: 24,
      checkpoint_sha256: CHECKPOINT_SHA256,
    },
    lease_until: Date.now() + 900000,
    heartbeat_interval_ms: 300000,
  };
}

// Fake Worker: routes GET /internal/jobs/next + POST
// /internal/jobs/:id/result, records result bodies. `next` is the
// queue of poll responses ('none' | claim object | status number).
// Correction-4 options: `preflight` ('pass' | 'fail', + `failedCheck`)
// answers the preflight state; `doneQueue` stages [{ status, detail }]
// responses for done posts; `putResults` stages [{ status, body }]
// responses for R2 PUTs.
function makeFakeWorker({ next = [], preflight, failedCheck, doneQueue: doneQueueOpt, putResults: putResultsOpt, keyframes: kfMap = null } = {}) {
  const results = [];
  const calls = [];
  const mints = [];
  const queue = [...next];
  const doneQueue = doneQueueOpt ? [...doneQueueOpt] : [];
  const putResults = putResultsOpt ? [...putResultsOpt] : [];
  let mintCounter = 0;
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method });
    const u = new URL(url);
    if (u.pathname === '/internal/jobs/next' && method === 'GET') {
      const item = queue.shift();
      if (item === undefined || item === 'none') {
        return { status: 204, json: async () => null, text: async () => '' };
      }
      if (typeof item === 'number') {
        return { status: item, json: async () => ({}), text: async () => '' };
      }
      return { status: 200, json: async () => item, text: async () => JSON.stringify(item) };
    }
    const m = u.pathname.match(/^\/internal\/jobs\/([^/]+)\/result$/);
    if (m && method === 'POST') {
      const body = JSON.parse(init.body);
      results.push({ jobId: m[1], body });
      // Correction-4 flow: the poller mints AFTER hashing, then PUTs,
      // then verifies. The fake answers the upload-ready mint (a fresh
      // upload identity each time) and the preflight the same way the
      // Worker does, so the poller's state machine is exercised end to
      // end. `doneQueue` lets a test stage 409s before a 200.
      if (body.state === 'upload-ready') {
        mintCounter += 1;
        const uploadId = mintCounter.toString(16).padStart(32, '0');
        const r2Key = `jobs/${m[1]}/${uploadId}/clip.mp4`;
        const mint = {
          job_id: m[1],
          state: 'upload-ready',
          upload_id: uploadId,
          r2_key: r2Key,
          upload_url: `https://r2.test/${r2Key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=${'a'.repeat(64)}`,
          upload_expires_at: Date.now() + 900000,
          content_type: PULL_UPLOAD_CONTENT_TYPE,
          clip_sha256: body.clip_sha256,
          clip_bytes: body.clip_bytes,
        };
        mints.push(mint);
        return { status: 200, json: async () => mint, text: async () => JSON.stringify(mint) };
      }
      if (body.state === 'preflight') {
        const outcome = preflight ?? 'pass';
        const payload = {
          job_id: m[1],
          state: 'preflight',
          preflight: outcome,
          checks: { credentials: true, bucket: outcome === 'pass', mint: outcome === 'pass', put: outcome === 'pass', verify: outcome === 'pass', cleanup: outcome === 'pass' },
          failed_check: outcome === 'pass' ? null : (failedCheck ?? 'put'),
          flags: { personal: true, public: false },
        };
        return { status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      }
      if (body.state === 'done' && doneQueue.length > 0) {
        const next = doneQueue.shift();
        const payload = next.status === 200 ? { ok: true } : { error: 'clip-mismatch', detail: next.detail };
        const text = JSON.stringify(payload);
        return { status: next.status, json: async () => payload, text: async () => text };
      }
      return { status: 200, json: async () => ({ job_id: m[1], state: body.state }), text: async () => '' };
    }
    // R2 presigned PUT: record the headers + stream the body to a hash.
    if (method === 'PUT' && url.startsWith('https://r2.test/')) {
      const chunks = [];
      const stream = init.body;
      await new Promise((resolve, reject) => {
        stream.on('data', (c) => chunks.push(c));
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      const bytes = Buffer.concat(chunks);
      const sha = createHash('sha256').update(bytes).digest('hex');
      calls.push({ url, method: 'PUT-recorded', headers: init.headers, bytes: bytes.length, sha256: sha });
      if (putResults.length > 0) {
        const next = putResults.shift();
        return { status: next.status, json: async () => ({}), text: async () => next.body ?? '' };
      }
      return { status: 200, json: async () => ({}), text: async () => '' };
    }
    // Keyframe presigned GET: serve the staged bytes for a known URL.
    if (method === 'GET' && kfMap && kfMap.has(url)) {
      const buf = kfMap.get(url);
      return {
        status: 200,
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        json: async () => ({}),
        text: async () => '',
      };
    }
    return { status: 404, json: async () => ({}), text: async () => '' };
  };
  return { fetchImpl, results, calls, mints };
}

// Fake transport + executor. `behaviour` controls the kernel lifecycle.
function makeFakeKaggle({ exists = false, statusSequence = ['complete'], datasetExists = false, datasetStatusSequence = ['ready'] } = {}) {
  const calls = [];
  let statusIdx = 0;
  let datasetStatusIdx = 0;
  const transport = {
    exists: async (kernelId) => { calls.push(['exists', kernelId]); return exists; },
    datasetExists: async (datasetId) => { calls.push(['datasetExists', datasetId]); return datasetExists; },
    datasetCreate: async (dir) => { calls.push(['datasetCreate', dir]); return { ok: true }; },
    datasetStatus: async (datasetId) => {
      calls.push(['datasetStatus', datasetId]);
      const state = datasetStatusSequence[Math.min(datasetStatusIdx++, datasetStatusSequence.length - 1)];
      return { state };
    },
    status: async (kernelId) => {
      calls.push(['status', kernelId]);
      const state = statusSequence[Math.min(statusIdx++, statusSequence.length - 1)];
      return state === 'error'
        ? { state: 'error', error: 'kernel failed' }
        : { state };
    },
    output: async (kernelId) => {
      calls.push(['output', kernelId]);
      return { jobId: kernelId, status: 'complete' };
    },
  };
  const executor = {
    submit: async (job, manifest) => {
      calls.push(['submit', job.id, job.prompt, manifest.modelId, job.params]);
      return { kernelId: kernelIdFor('testuser', job.params.jobId, job.params.sceneIndex), packageDir: '/tmp/fake-package' };
    },
  };
  return { transport, executor, calls };
}

// Write a fake scene MP4 into the transport's output dir for a kernel,
// so dispatchScene finds it. Returns the clip path.
function writeSceneClip(config, kernelId, bytes = Buffer.from('fake-mp4-bytes')) {
  const dir = path.join(config.outputRoot, kernelId.replace(/[^A-Za-z0-9_.-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'clip.mp4');
  fs.writeFileSync(p, bytes);
  return p;
}

// Fake ffmpeg/ffprobe for keyframe preparation: ffmpeg writes the
// output file (last arg), ffprobe reports the render dimensions.
function makeFakeExec() {
  const calls = [];
  const execImpl = async (bin, args) => {
    calls.push([bin, args]);
    if (String(bin).includes('ffprobe')) {
      return { stdout: JSON.stringify({ streams: [{ width: 1024, height: 576 }] }), stderr: '' };
    }
    fs.writeFileSync(args[args.length - 1], Buffer.from('fake-png-bytes'));
    return { stdout: '', stderr: '' };
  };
  return { execImpl, calls };
}

function makePoller(t, { configOverrides = {}, apiStateSetup = {}, workerNext = [], workerOptions = {}, kaggle = {}, validateClipImpl = null, activation = null, keyframeBytes = null } = {}) {
  const dir = tempDir(t);
  const configPath = writeConfig(dir, configOverrides);
  const config = loadConfig(configPath);
  const { apiState, licenceRecord, permit } = makeApiState(dir, apiStateSetup);
  const worker = makeFakeWorker({ next: workerNext, keyframes: keyframeBytes, ...workerOptions });
  const fake = makeFakeKaggle(kaggle);
  const execFake = makeFakeExec();
  // Default activation: not activated, valid — the permit path governs
  // (the pre-1-Dec behaviour every existing test was written against).
  const activationState = activation ?? { personalActivated: false, activationValid: true, reason: null };
  const poller = new Poller({
    config,
    secrets: { transportSecret: 'test-poller-secret', signingSecret: 'test-poller-signing-secret' },
    apiState,
    executor: fake.executor,
    transport: fake.transport,
    fetchImpl: worker.fetchImpl,
    sleepImpl: async () => {},
    log: () => {},
    validateClipImpl: validateClipImpl ?? (async () => ({ ok: true, pixFmt: 'yuv420p', duration: 5, codec: 'h264' })),
    activationImpl: { read: () => (typeof activationState === 'function' ? activationState() : activationState) },
    execImpl: execFake.execImpl,
  });
  return { dir, config, apiState, licenceRecord, permit, worker, fake, poller, execFake };
}

// -- config + secrets -------------------------------------------------------

test('poller config: valid config loads with the design fields', async (t) => {
  const dir = tempDir(t);
  const config = loadConfig(writeConfig(dir));
  assert.equal(config.workerOrigin, 'https://worker.test');
  assert.equal(config.pollerId, 'poller-1');
  assert.equal(config.pollHoldMs, 0);
  assert.equal(config.kaggleUsername, 'testuser');
  assert.equal(config.dir, dir);
});

test('poller config: malformed configs refuse to start', async (t) => {
  const dir = tempDir(t);
  assert.throws(() => loadConfig(writeConfig(dir, { workerOrigin: 'http://worker.test' })), /must be https/);
  assert.throws(() => loadConfig(writeConfig(dir, { workerOrigin: 'https://127.0.0.1' })), /not an IP/);
  assert.throws(() => loadConfig(writeConfig(dir, { pollerId: 'poller-2' })), /poller-1/);
  assert.throws(() => loadConfig(writeConfig(dir, { pollHoldMs: 30001 })), /pollHoldMs/);
  assert.throws(() => loadConfig(writeConfig(dir, { clientTimeoutMs: 0 })), /clientTimeoutMs/);
  assert.throws(() => loadConfig(writeConfig(dir, { kaggleUsername: '' })), /kaggleUsername/);
});

test('poller secrets: env first, then the .env file, missing throws', async (t) => {
  const dir = tempDir(t);
  const envPath = path.join(dir, 'poller-secret.env');
  fs.writeFileSync(envPath, 'NOVA_POLLER_SECRET=file-transport\nNOVA_POLLER_SIGNING_SECRET=file-signing\n');
  assert.deepEqual(
    loadSecrets({ env: {}, secretEnvPath: envPath }),
    { transportSecret: 'file-transport', signingSecret: 'file-signing' },
  );
  assert.deepEqual(
    loadSecrets({ env: { NOVA_POLLER_SECRET: 'env-t', NOVA_POLLER_SIGNING_SECRET: 'env-s' }, secretEnvPath: envPath }),
    { transportSecret: 'env-t', signingSecret: 'env-s' },
  );
  assert.throws(() => loadSecrets({ env: {}, secretEnvPath: path.join(dir, 'missing.env') }), /poller secret missing/);
});

// -- deterministic ids + signing -------------------------------------------

test('executorJobId is deterministic per (job, scene) and unique across scenes', async () => {
  const jobId = canonicalJobId('poller-id-test');
  const a0 = executorJobId(jobId, 0);
  assert.equal(a0, executorJobId(jobId, 0), 'same input, same id');
  assert.notEqual(a0, executorJobId(jobId, 1), 'different scene, different id');
  assert.notEqual(a0, executorJobId(canonicalJobId('poller-id-other'), 0), 'different job, different id');
  const slug0 = kernelSlug(a0);
  const slug1 = kernelSlug(executorJobId(jobId, 1));
  assert.notEqual(slug0, slug1, 'kernel slugs differ per scene');
  assert.match(slug0, /^job-[0-9a-f]{8}-[0-9a-f]{4}$/);
  assert.equal(kernelIdFor('testuser', jobId, 0), `testuser/nova-gpu-cloud-${slug0}`);
});

test('signedHeaders: the HMAC verifies against the Worker canonical form', async (t) => {
  const { poller } = makePoller(t);
  const bodyText = JSON.stringify({ state: 'rendering' });
  const path = '/internal/jobs/nova-job-00000000-0000-4000-8000-000000000000/result';
  const headers = poller.signedHeaders('POST', path, bodyText);
  assert.equal(headers['X-NOVA-POLLER-KEY-ID'], POLLER_KEY_ID);
  assert.equal(headers['X-NOVA-POLLER-ID'], POLLER_ID);
  assert.equal(headers['X-NOVA-API-SECRET'], 'test-poller-secret');
  // Recompute the signature the way verifyTwoSecretRequest does.
  const bodyHash = createHash('sha256').update(bodyText).digest('hex');
  const canonical = ['POST', path, headers['X-NOVA-TIMESTAMP'], headers['X-NOVA-NONCE'], bodyHash].join('\n');
  const expected = createHmac('sha256', 'test-poller-signing-secret').update(canonical).digest('hex');
  assert.equal(headers['X-NOVA-SIGNATURE'], expected);
});

// -- pollOnce ---------------------------------------------------------------

test('pollOnce: 204 none, 200 job, 429 backoff 60s, 503 backoff, 401 x3 fatal', async (t) => {
  const claim = makeClaim();
  const { poller } = makePoller(t);
  const { fetchImpl } = makeFakeWorker({ next: ['none', claim, 429, 503] });
  poller.fetchImpl = fetchImpl;
  assert.deepEqual(await poller.pollOnce(), { status: 'none' });
  const got = await poller.pollOnce();
  assert.equal(got.status, 'job');
  assert.equal(got.claim.job.job_id, claim.job.job_id);
  assert.deepEqual(await poller.pollOnce(), { status: 'backoff', ms: 60_000 });
  const b = await poller.pollOnce();
  assert.equal(b.status, 'backoff');
  assert.ok(b.ms >= 5000 && b.ms <= 60000);

  const { poller: p2 } = makePoller(t);
  const { fetchImpl: f2 } = makeFakeWorker({ next: [401, 401, 401] });
  p2.fetchImpl = f2;
  assert.deepEqual(await p2.pollOnce(), { status: 'backoff', ms: 60_000 });
  assert.deepEqual(await p2.pollOnce(), { status: 'backoff', ms: 60_000 });
  await assert.rejects(p2.pollOnce(), PollerFatalError);
});

// -- poll cadence: min gap + 429 backoff (1 Dec 2026 tuning) -----------------

test('parseRetryAfterMs: delta-seconds, HTTP-date, cap, garbage', async () => {
  const now = Date.parse('2026-12-01T21:00:00Z');
  assert.equal(parseRetryAfterMs('60', now), 60_000);
  assert.equal(parseRetryAfterMs(' 5 ', now), 5_000);
  assert.equal(parseRetryAfterMs('0', now), 0);
  assert.equal(parseRetryAfterMs('99999', now), POLL_429_MAX_MS);
  assert.equal(parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now), 90_000);
  assert.equal(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now), 0);
  assert.equal(parseRetryAfterMs('soon', now), null);
  assert.equal(parseRetryAfterMs('', now), null);
  assert.equal(parseRetryAfterMs(null, now), null);
  assert.equal(parseRetryAfterMs(undefined, now), null);
});

test('pollOnce 429: Retry-After honoured, else exponential, reset on success', async (t) => {
  const { poller } = makePoller(t);
  const queue = [
    { status: 429, headers: { get: () => '12' } }, // Retry-After: 12 -> 12 s
    { status: 429, headers: { get: () => null } }, // no header -> exponential #2 = 120 s
    { status: 429 }, // no headers object at all -> exponential #3 = 240 s
    { status: 429, headers: { get: () => null } }, // #4 = 480 s -> capped 300 s
    { status: 204 }, // success resets the 429 counter
    { status: 429, headers: { get: () => null } }, // #1 again = 60 s
    { status: 429, headers: { get: () => '1' } }, // Retry-After 1 s, floored at the min gap
  ];
  poller.fetchImpl = async () => {
    const item = queue.shift();
    return { json: async () => ({}), text: async () => '', ...item };
  };
  assert.deepEqual(await poller.pollOnce(), { status: 'backoff', ms: 12_000 });
  assert.deepEqual(await poller.pollOnce(), { status: 'backoff', ms: 120_000 });
  assert.deepEqual(await poller.pollOnce(), { status: 'backoff', ms: 240_000 });
  assert.deepEqual(await poller.pollOnce(), { status: 'backoff', ms: POLL_429_MAX_MS });
  assert.deepEqual(await poller.pollOnce(), { status: 'none' });
  assert.deepEqual(await poller.pollOnce(), { status: 'backoff', ms: 60_000 });
  assert.deepEqual(await poller.pollOnce(), { status: 'backoff', ms: POLL_MIN_GAP_MS });
});

test('run: idle cadence holds the min gap after each 204 (no routine 429)', async (t) => {
  const { poller } = makePoller(t);
  // Fake clock: each poll simulates the Worker's 30 s hold, sleeps
  // advance time. Jitter pinned to 0 for exact assertions.
  let now = 1_000_000;
  const pollStarts = [];
  const sleeps = [];
  poller.now = () => now;
  poller.randomImpl = () => 0;
  poller.sleepImpl = async (ms) => { sleeps.push(ms); now += ms; };
  poller.fetchImpl = async () => {
    pollStarts.push(now);
    now += 30_000; // the long-poll hold elapses server-side
    if (pollStarts.length >= 3) poller.stop();
    return { status: 204, json: async () => null, text: async () => '' };
  };
  await poller.run();
  // First poll immediate; each later poll starts exactly
  // hold (30 s) + min gap (7 s) after the previous start — always
  // > 5 s after the previous response stamp, so no 429 is earned.
  assert.deepEqual(pollStarts, [1_000_000, 1_037_000, 1_074_000]);
  assert.deepEqual(sleeps, [POLL_MIN_GAP_MS, POLL_MIN_GAP_MS]);
});

test('run: jitter stays within [gap, gap + 1s)', async (t) => {
  const { poller } = makePoller(t);
  let now = 5_000_000;
  const sleeps = [];
  poller.now = () => now;
  poller.randomImpl = () => 0.999;
  poller.sleepImpl = async (ms) => { sleeps.push(ms); now += ms; };
  let polls = 0;
  poller.fetchImpl = async () => {
    polls += 1;
    if (polls >= 2) poller.stop();
    return { status: 204, json: async () => null, text: async () => '' };
  };
  await poller.run();
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= POLL_MIN_GAP_MS && sleeps[0] < POLL_MIN_GAP_MS + 1000);
});

test('poller config: pollMinGapMs defaults, overrides, and validates', async (t) => {
  const dir = tempDir(t);
  assert.equal(loadConfig(writeConfig(dir)).pollMinGapMs, POLL_MIN_GAP_MS);
  assert.equal(loadConfig(writeConfig(dir, { pollMinGapMs: 9000 })).pollMinGapMs, 9000);
  assert.throws(() => loadConfig(writeConfig(dir, { pollMinGapMs: 10 })), /pollMinGapMs/);
  assert.throws(() => loadConfig(writeConfig(dir, { pollMinGapMs: 999999 })), /pollMinGapMs/);
});

// -- processClaim: rejections ----------------------------------------------

test('processClaim: malformed hash fails the job, nothing dispatched', async (t) => {
  const { poller, worker, fake } = makePoller(t, { apiStateSetup: { licence: true, permitHash: HASH } });
  await poller.processClaim(makeClaim({ hash: 'not-a-hash' }));
  assert.equal(worker.results.length, 1);
  assert.equal(worker.results[0].body.state, 'failed');
  assert.equal(worker.results[0].body.error, 'hash-mismatch');
  assert.equal(fake.calls.length, 0, 'no Kaggle call');
});

test('processClaim: credential-like prompt fails the job, nothing dispatched', async (t) => {
  const { poller, worker, fake } = makePoller(t, { apiStateSetup: { licence: true, permitHash: HASH } });
  await poller.processClaim(makeClaim({ prompt: 'render this sk-abcdefgh12345678 key now' }));
  assert.equal(worker.results.length, 1);
  assert.equal(worker.results[0].body.error, 'credential-pattern');
  assert.equal(fake.calls.length, 0);
});

test('processClaim: no licence determination fails the job', async (t) => {
  const { poller, worker, fake } = makePoller(t, { apiStateSetup: { licence: false } });
  await poller.processClaim(makeClaim());
  assert.equal(worker.results.length, 1);
  assert.equal(worker.results[0].body.error, 'licence-undetermined');
  assert.equal(fake.calls.length, 0);
});

test('processClaim: no permit leaves the job claimed (no result, no dispatch)', async (t) => {
  const { poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true },
    configOverrides: { leaseMs: 2000, heartbeatIntervalMs: 1000 },
  });
  await poller.processClaim(makeClaim());
  // The preflight runs (and passes) before the permit wait, so its
  // result + the proof mint are posted — but nothing else is: no
  // failure, no dispatch, and the watchdog requeues the
  // still-claimed job.
  assert.deepEqual(worker.results.map((r) => r.body.state), ['preflight', 'upload-ready'], 'no result posted except the preflight + the proof mint — the watchdog requeues');
  assert.equal(fake.calls.length, 0, 'nothing dispatched without a permit');
});

// -- processClaim: happy path + resume + failure ---------------------------

test('processClaim: happy path consumes the permit, renders, uploads, posts done', async (t) => {
  const { dir, config, apiState, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
  });
  const claim = makeClaim();
  const kernelId = kernelIdFor('testuser', claim.job.job_id, 0);
  const clipBytes = Buffer.from('fake-clip-bytes-0123456789');
  writeSceneClip(config, kernelId, clipBytes);
  await poller.processClaim(claim);
  // Permit consumed (single-use): a second authorisation for the hash fails.
  const again = commissioningAuthorised(apiState, {
    jobCanonicalHash: HASH, origin: 'nova', keyId: 'worker',
    checkpointSha256: CHECKPOINT_SHA256, nowMs: Date.now(),
  });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'permit-consumed');
  // Executor submitted once, with the deterministic id + scene prompt.
  const submits = fake.calls.filter((c) => c[0] === 'submit');
  assert.equal(submits.length, 1);
  assert.equal(submits[0][1], executorJobId(claim.job.job_id, 0));
  assert.equal(submits[0][2], PROMPT);
  // The upload PUT carried the sha of the clip bytes… (the preflight
  // proof PUTs a 18-byte test object first, so find the PUT by hash,
  // not by order).
  const clipSha = createHash('sha256').update(clipBytes).digest('hex');
  const put = worker.calls.find((c) => c.method === 'PUT-recorded' && c.sha256 === clipSha);
  assert.ok(put, 'R2 PUT happened');
  assert.equal(put.headers['x-amz-meta-sha256'], clipSha);
  assert.equal(put.headers['Content-Type'], 'video/mp4');
  assert.equal(put.headers['Content-Length'], String(clipBytes.length), 'the streamed PUT carries Content-Length (30 Nov 2026 411)');
  assert.equal(put.bytes, clipBytes.length);
  // The preflight proof PUT the 18-byte test object first, through
  // the same streaming path, with Content-Length set.
  const proofPut = worker.calls.find((c) => c.method === 'PUT-recorded' && c.sha256 === createHash('sha256').update('nova-r2-preflight\n').digest('hex'));
  assert.ok(proofPut, 'the preflight proof PUT ran before the GPU dispatch');
  assert.equal(proofPut.headers['Content-Length'], '18');
  assert.equal(proofPut.bytes, 18);
  // …and the done body matches it (a rendering heartbeat is also posted).
  const done = worker.results.find((r) => r.body.state === 'done').body;
  assert.equal(done.state, 'done');
  assert.equal(done.clip_sha256, put.sha256);
  assert.equal(done.clip_bytes, clipBytes.length);
  assert.ok(worker.results.some((r) => r.body.state === 'rendering'), 'heartbeat posted');
  // Correction-4 flow: the preflight ran before the GPU dispatch, the
  // mint was requested AFTER the clip was hashed, and done carries the
  // upload-identity key the PUT actually used. The preflight proof
  // mints first, so the clip mint is the LAST upload-ready (the proof
  // mint carries the 18-byte test object).
  assert.ok(worker.results.some((r) => r.body.state === 'preflight'), 'preflight posted before dispatch');
  const realMint = worker.mints[worker.mints.length - 1];
  const mint = worker.results.filter((r) => r.body.state === 'upload-ready').pop().body;
  assert.equal(mint.clip_sha256, done.clip_sha256);
  assert.equal(mint.clip_bytes, clipBytes.length);
  assert.match(realMint.r2_key, new RegExp(`^jobs/${claim.job.job_id}/[0-9a-f]{32}/clip\\.mp4$`));
  assert.equal(done.r2_key, realMint.r2_key);
  assert.ok(put.url.startsWith(`https://r2.test/${realMint.r2_key}?`), 'PUT used the minted URL, not a claim-time URL');
  void dir;
});

test('processClaim: existing kernel is resumed, never pushed twice', async (t) => {
  const { config, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    kaggle: { exists: true },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  assert.equal(fake.calls.filter((c) => c[0] === 'submit').length, 0, 'no push when the kernel exists');
  assert.ok(fake.calls.some((c) => c[0] === 'exists'), 'existence checked first');
  assert.equal(worker.results.find((r) => r.body.state === 'done').body.state, 'done');
});

test('processClaim: kernel error fails the job with the kernel reason', async (t) => {
  const { poller, worker } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    kaggle: { statusSequence: ['error'] },
  });
  await poller.processClaim(makeClaim());
  const failed = worker.results.find((r) => r.body.state === 'failed');
  assert.ok(failed, 'a failed result was posted');
  assert.match(failed.body.error, /kaggle-kernel-error/);
});

test('processClaim: two scenes render two kernels and concatenate into one clip', async (t) => {
  const { config, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    validateClipImpl: async () => ({ ok: true, pixFmt: 'yuv420p', duration: 5, codec: 'h264' }),
  });
  const claim = makeClaim({
    scenes: [
      { index: 0, prompt: 'scene zero', attempt: 1 },
      { index: 1, prompt: 'scene one', attempt: 1 },
    ],
  });
  claim.job.mode = 'plan';
  claim.job.prompt = undefined;
  const clip0 = writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0), Buffer.from('scene-zero-bytes'));
  const clip1 = writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 1), Buffer.from('scene-one-bytes'));
  let concatenated = null;
  poller.concatenateClipsImpl = async (paths, out) => {
    concatenated = { paths, out };
    fs.writeFileSync(out, Buffer.concat(paths.map((p) => fs.readFileSync(p))));
    return out;
  };
  await poller.processClaim(claim);
  assert.equal(fake.calls.filter((c) => c[0] === 'submit').length, 2, 'one kernel per scene');
  assert.ok(concatenated, 'scenes concatenated');
  assert.deepEqual(concatenated.paths, [clip0, clip1]);
  const done = worker.results.find((r) => r.body.state === 'done').body;
  assert.equal(done.state, 'done');
  const expectedBytes = Buffer.concat([fs.readFileSync(clip0), fs.readFileSync(clip1)]);
  assert.equal(done.clip_bytes, expectedBytes.length);
  assert.equal(done.clip_sha256, createHash('sha256').update(expectedBytes).digest('hex'));
});

// -- processClaim: correction-4 upload paths -------------------------------

test('processClaim: preflight failure leaves the job claimed, nothing dispatched', async (t) => {
  const { apiState, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    workerOptions: { preflight: 'fail', failedCheck: 'put' },
  });
  await poller.processClaim(makeClaim());
  assert.equal(worker.results.length, 1, 'only the preflight result is posted');
  assert.equal(worker.results[0].body.state, 'preflight');
  assert.equal(fake.calls.length, 0, 'no GPU work starts after a failed preflight');
  // The permit is NOT consumed — the watchdog can requeue the job and
  // the next attempt retries the preflight, not the GPU.
  const stillOk = commissioningAuthorised(apiState, {
    jobCanonicalHash: HASH, origin: 'nova', keyId: 'worker',
    checkpointSha256: CHECKPOINT_SHA256, nowMs: Date.now(),
  });
  assert.equal(stillOk.ok, true);
});

test('processClaim: preflight proof PUT failure (411) leaves the job claimed, nothing dispatched', async (t) => {
  const { apiState, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    // The Worker-side preflight passes; the poller-side proof PUT is
    // answered 411 MissingContentLength — the exact 30 Nov 2026
    // fresh-proof failure, caught before any GPU work.
    workerOptions: { putResults: [{ status: 411, body: 'MissingContentLength' }] },
  });
  await poller.processClaim(makeClaim());
  // Only the preflight result + the proof mint are posted — the job
  // stays claimed for the watchdog and no GPU work starts (no failed
  // result is posted for a failed preflight).
  assert.deepEqual(worker.results.map((r) => r.body.state), ['preflight', 'upload-ready'], 'only the preflight + the proof mint are posted');
  assert.equal(worker.results.some((r) => r.body.state === 'failed'), false, 'a failed preflight never fails the job');
  assert.equal(fake.calls.length, 0, 'no GPU work starts after a failed poller-proof preflight');
  // The permit is NOT consumed — the watchdog can requeue the job and
  // the next attempt retries the preflight, not the GPU.
  const stillOk = commissioningAuthorised(apiState, {
    jobCanonicalHash: HASH, origin: 'nova', keyId: 'worker',
    checkpointSha256: CHECKPOINT_SHA256, nowMs: Date.now(),
  });
  assert.equal(stillOk.ok, true);
});

test('processClaim: signature mismatch stops without retry', async (t) => {
  const { config, poller, worker } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    workerOptions: {
      // The first staged result is consumed by the preflight proof
      // PUT; the signature defect is on the real clip PUT.
      putResults: [{ status: 200 }, { status: 403, body: '<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match the signature you provided.</Message></Error>' }],
    },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const puts = worker.calls.filter((c) => c.method === 'PUT-recorded');
  assert.equal(puts.length, 2, 'the proof PUT succeeds, then the clip PUT hits the signature defect once and is never retried');
  const failed = worker.results.find((r) => r.body.state === 'failed');
  assert.ok(failed, 'the job reports the diagnostic failure');
  assert.match(failed.body.error, /upload-signature-failed/, 'the failure names the signature defect');
  assert.equal(worker.results.some((r) => r.body.state === 'done'), false);
});

test('processClaim: transient 500 retries the PUT and succeeds', async (t) => {
  const { config, poller, worker } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    workerOptions: { putResults: [{ status: 200 }, { status: 500, body: 'Internal Server Error' }, { status: 200 }] },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const puts = worker.calls.filter((c) => c.method === 'PUT-recorded');
  assert.equal(puts.length, 3, 'the proof PUT succeeds, then the transient clip PUT is retried once on the same URL');
  assert.equal(puts[1].url, puts[2].url, 'a transient retry reuses the same signed URL');
  assert.ok(worker.results.some((r) => r.body.state === 'done'), 'the job completes');
});

test('processClaim: expired URL re-mints and succeeds', async (t) => {
  const { config, poller, worker } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    workerOptions: { putResults: [{ status: 200 }, { status: 403, body: 'Request has expired' }] },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const mints = worker.results.filter((r) => r.body.state === 'upload-ready');
  assert.equal(mints.length, 3, 'the proof mint + the clip mint + one re-mint on expiry');
  assert.notEqual(worker.mints[1].r2_key, worker.mints[2].r2_key, 'the retry mints a fresh upload identity');
  const puts = worker.calls.filter((c) => c.method === 'PUT-recorded');
  assert.equal(puts.length, 3);
  assert.notEqual(puts[1].url, puts[2].url, 'the retry uses the fresh URL');
  const done = worker.results.find((r) => r.body.state === 'done').body;
  assert.equal(done.r2_key, worker.mints[2].r2_key, 'done carries the key that was actually uploaded');
});

test('processClaim: repeated transient failures fail safely after the bound', async (t) => {
  const { config, poller, worker } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    workerOptions: { putResults: [{ status: 200 }, { status: 500, body: 'boom' }, { status: 500, body: 'boom' }, { status: 500, body: 'boom' }] },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const puts = worker.calls.filter((c) => c.method === 'PUT-recorded');
  assert.equal(puts.length, 4, 'the proof PUT succeeds, then the clip PUT attempts are bounded (3), never an unlimited loop');
  const failed = worker.results.find((r) => r.body.state === 'failed');
  assert.ok(failed, 'a failed result was posted');
  assert.match(failed.body.error, /R2 upload failed: 500/, 'the failure preserves the R2 status');
  assert.equal(worker.results.some((r) => r.body.state === 'done'), false);
});

test('processClaim: done 409 not-found retries, then succeeds', async (t) => {
  const { config, poller, worker } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    workerOptions: { doneQueue: [{ status: 409, detail: 'clip not found in R2' }, { status: 409, detail: 'clip not found in R2' }, { status: 200 }] },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const dones = worker.results.filter((r) => r.body.state === 'done');
  assert.equal(dones.length, 3, 'verification is retried within the bounded window');
  assert.equal(worker.results.some((r) => r.body.state === 'failed'), false);
});

test('processClaim: done 409 mismatch fails without retry', async (t) => {
  const { config, poller, worker } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    workerOptions: { doneQueue: [{ status: 409, detail: 'stored sha256 does not match the expected clip hash' }] },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const dones = worker.results.filter((r) => r.body.state === 'done');
  assert.equal(dones.length, 1, 'a verification mismatch is never retried');
  const failed = worker.results.find((r) => r.body.state === 'failed');
  assert.ok(failed, 'the job reports the verification failure');
  assert.match(failed.body.error, /clip-verification-failed/);
});

// -- hashClip + uploadClip classification (unit) ---------------------------

test('hashClip: returns the sha256 + byte count of a clip file', async (t) => {
  const { dir, poller } = makePoller(t, { apiStateSetup: { licence: true } });
  const p = path.join(dir, 'clip.mp4');
  const bytes = Buffer.from('some-clip-bytes');
  fs.writeFileSync(p, bytes);
  const { sha256, bytes: n } = await poller.hashClip(p);
  assert.equal(sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(n, bytes.length);
});

test('uploadClip: classifies signature, expired, transient and http failures', async (t) => {
  const { dir, poller } = makePoller(t, { apiStateSetup: { licence: true } });
  const p = path.join(dir, 'clip.mp4');
  fs.writeFileSync(p, Buffer.from('clip'));
  const sha = createHash('sha256').update('clip').digest('hex');
  // Drain the clip read-stream the way a real PUT would: uploadClip
  // hands fetchImpl an fs stream, and a stub that never consumes it
  // leaves the open pending until the test's temp dir is gone (ENOENT
  // after the test ends).
  const drain = async (init) => {
    const stream = init?.body;
    if (stream && typeof stream.on === 'function') {
      await new Promise((resolve) => { stream.on('data', () => {}); stream.on('end', resolve); stream.on('error', resolve); });
    }
  };
  const stub = (status, body = '') => async (url, init) => { await drain(init); return { status, text: async () => body }; };
  const throwing = async (url, init) => { await drain(init); throw new Error('socket hang up'); };
  // uploadClip(clipPath, uploadUrl, sha256, bytes) uses this.fetchImpl, so
  // swap the instance's fetchImpl per case. assert.rejects resolves
  // to undefined here, so capture the error with a try/catch helper.
  async function expectUploadError(fetch) {
    poller.fetchImpl = fetch;
    try {
      await poller.uploadClip(p, 'https://r2.test/x', sha, 4);
      assert.fail('expected an UploadError');
    } catch (err) {
      assert.ok(err instanceof UploadError, `expected UploadError, got ${err}`);
      return err;
    }
  }
  assert.equal((await expectUploadError(stub(403, '<Error><Code>SignatureDoesNotMatch</Code></Error>'))).kind, 'signature');
  assert.equal((await expectUploadError(stub(403, 'Request has expired'))).kind, 'expired');
  assert.equal((await expectUploadError(stub(403, 'AccessDenied'))).kind, 'signature');
  assert.equal((await expectUploadError(stub(500, 'boom'))).kind, 'transient');
  assert.equal((await expectUploadError(stub(429, 'Slow Down'))).kind, 'transient');
  assert.equal((await expectUploadError(stub(400, 'Bad Request'))).kind, 'http');
  assert.equal((await expectUploadError(throwing)).kind, 'transient');
  poller.fetchImpl = stub(200);
  assert.equal(await poller.uploadClip(p, 'https://r2.test/x', sha, 4), undefined, 'a 200 resolves with no error');
});

test('uploadClip: sends Content-Length with the streamed PUT body', async (t) => {
  const { dir, poller } = makePoller(t, { apiStateSetup: { licence: true } });
  const p = path.join(dir, 'clip.mp4');
  const bytes = Buffer.from('clip-bytes-0123456789');
  fs.writeFileSync(p, bytes);
  const sha = createHash('sha256').update(bytes).digest('hex');
  let seen = null;
  poller.fetchImpl = async (url, init) => {
    seen = init;
    // Drain the stream the way a real PUT would.
    const stream = init?.body;
    if (stream && typeof stream.on === 'function') {
      await new Promise((resolve) => { stream.on('data', () => {}); stream.on('end', resolve); stream.on('error', resolve); });
    }
    return { status: 200, text: async () => '' };
  };
  assert.equal(await poller.uploadClip(p, 'https://r2.test/x', sha, bytes.length), undefined);
  assert.equal(seen.headers['Content-Length'], String(bytes.length), 'R2 requires Content-Length on PUT (30 Nov 2026 411)');
  assert.equal(seen.headers['Content-Type'], 'video/mp4');
  assert.equal(seen.headers['x-amz-meta-sha256'], sha);
  // And without the byte length the call refuses rather than sending
  // a chunked body R2 would 411.
  await assert.rejects(() => poller.uploadClip(p, 'https://r2.test/x', sha), /exact clip byte length/);
});

// -- real clip validation ----------------------------------------------------

test('validateClip: real yuv420p MP4 passes, yuv444p fails', async (t) => {
  const dir = tempDir(t);
  const good = path.join(dir, 'good.mp4');
  const bad = path.join(dir, 'bad.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x36:rate=24', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-y', good]);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x36:rate=24', '-pix_fmt', 'yuv444p', '-c:v', 'libx264', '-y', bad]);
  const okRes = await validateClip(good);
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.equal(okRes.pixFmt, 'yuv420p');
  assert.ok(okRes.duration > 0);
  const badRes = await validateClip(bad);
  assert.equal(badRes.ok, false);
  assert.match(badRes.reason, /yuv444p/);
  const missing = await validateClip(path.join(dir, 'nope.mp4'));
  assert.equal(missing.ok, false);
});

// -- activation-or-permit dispatch (1 Dec 2026) -------------------------------

test('processClaim: activation authorises dispatch without a permit', async (t) => {
  const { config, apiState, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true },
    activation: { personalActivated: true, activationValid: true, reason: null },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const submits = fake.calls.filter((c) => c[0] === 'submit');
  assert.equal(submits.length, 1, 'dispatched on activation alone');
  assert.ok(worker.results.some((r) => r.body.state === 'done'), 'job done');
  // Nothing was consumed: the predicate still reports no permit.
  const again = commissioningAuthorised(apiState, {
    jobCanonicalHash: HASH, origin: 'nova', keyId: 'worker',
    checkpointSha256: CHECKPOINT_SHA256, nowMs: Date.now(),
  });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'no-permit');
});

test('processClaim: activation adopts and consumes a live permit', async (t) => {
  const { config, apiState, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    activation: { personalActivated: true, activationValid: true, reason: null },
  });
  const claim = makeClaim();
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  assert.equal(fake.calls.filter((c) => c[0] === 'submit').length, 1, 'dispatched');
  assert.ok(worker.results.some((r) => r.body.state === 'done'), 'job done');
  const again = commissioningAuthorised(apiState, {
    jobCanonicalHash: HASH, origin: 'nova', keyId: 'worker',
    checkpointSha256: CHECKPOINT_SHA256, nowMs: Date.now(),
  });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'permit-consumed', 'the live permit was adopted + consumed');
});

test('processClaim: invalid activation blocks dispatch even with a permit', async (t) => {
  const { apiState, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true, permitHash: HASH },
    activation: { personalActivated: false, activationValid: false, reason: 'wrong-mode' },
    configOverrides: { leaseMs: 2000, heartbeatIntervalMs: 1000 },
  });
  await poller.processClaim(makeClaim());
  assert.equal(fake.calls.length, 0, 'nothing dispatched on an invalid activation file');
  assert.ok(!worker.results.some((r) => r.body.state === 'done'), 'no done posted');
  // The permit was NOT consumed (the predicate refused on
  // activation-invalid before reaching it).
  const stillOk = commissioningAuthorised(apiState, {
    jobCanonicalHash: HASH, origin: 'nova', keyId: 'worker',
    checkpointSha256: CHECKPOINT_SHA256, nowMs: Date.now(),
  });
  assert.equal(stillOk.ok, true, 'permit untouched');
});

test('createActivationReader: verified activated file reads activated', () => {
  const reader = createActivationReader({
    configPath: '/x/activation.conf',
    readBaselineImpl: () => ({ flags: { publicProductionActivated: true, personalProductionActivated: true }, sha256: 'a'.repeat(64) }),
    verifyImpl: () => ({ ok: true, flags: { publicProductionActivated: true, personalProductionActivated: true }, sha256: 'a'.repeat(64) }),
  });
  assert.deepEqual(reader.read(), { personalActivated: true, activationValid: true, reason: null });
});

test('createActivationReader: a verification failure latches until restart', () => {
  let verifyOk = false;
  const reader = createActivationReader({
    configPath: '/x/activation.conf',
    readBaselineImpl: () => ({ flags: { publicProductionActivated: false, personalProductionActivated: true }, sha256: 'a'.repeat(64) }),
    verifyImpl: () => (verifyOk
      ? { ok: true, flags: { publicProductionActivated: false, personalProductionActivated: true }, sha256: 'a'.repeat(64) }
      : { ok: false, reason: 'wrong-mode' }),
  });
  assert.deepEqual(reader.read(), { personalActivated: false, activationValid: false, reason: 'wrong-mode' });
  verifyOk = true;
  assert.deepEqual(
    reader.read(),
    { personalActivated: false, activationValid: false, reason: 'wrong-mode' },
    'latched: a later good verify does not re-authorise',
  );
});

test('createActivationReader: missing file at startup reads not-activated but valid', () => {
  const reader = createActivationReader({
    configPath: '/x/activation.conf',
    readBaselineImpl: () => ({ flags: { publicProductionActivated: false, personalProductionActivated: false }, sha256: null }),
    verifyImpl: () => ({ ok: true, flags: { publicProductionActivated: false, personalProductionActivated: false }, sha256: null }),
  });
  assert.deepEqual(reader.read(), { personalActivated: false, activationValid: true, reason: null });
});

test('createActivationReader: startup strict failure fails closed', () => {
  const reader = createActivationReader({
    configPath: '/x/activation.conf',
    readBaselineImpl: () => { throw new Error('strict verification failed'); },
    verifyImpl: () => ({ ok: true, flags: { publicProductionActivated: true, personalProductionActivated: true }, sha256: 'a'.repeat(64) }),
  });
  assert.deepEqual(reader.read(), { personalActivated: false, activationValid: false, reason: 'startup-strict-failure' });
});

// -- per-job keyframes (1 Dec 2026) -------------------------------------------

function keyframeSetup({ bytes = Buffer.from('fake-keyframe-image-bytes'), lastBytes = null, shaOverride = null } = {}) {
  const sha = shaOverride ?? createHash('sha256').update(bytes).digest('hex');
  const url = `https://r2.test/keyframes/${sha}?sig=test`;
  const keyframes = { first: { sha256: sha, url } };
  const map = new Map([[url, bytes]]);
  let lastSha = null;
  if (lastBytes) {
    lastSha = createHash('sha256').update(lastBytes).digest('hex');
    const lurl = `https://r2.test/keyframes/${lastSha}?sig=test`;
    keyframes.last = { sha256: lastSha, url: lurl };
    map.set(lurl, lastBytes);
  }
  const claim = makeClaim({ scenes: [{ index: 0, prompt: PROMPT, attempt: 1, keyframes }] });
  return { claim, map, sha, lastSha };
}

test('processClaim: keyframe job downloads, verifies, creates the dataset, dispatches with keyframe params', async (t) => {
  const { claim, map, sha } = keyframeSetup();
  const { config, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true },
    activation: { personalActivated: true, activationValid: true, reason: null },
    keyframeBytes: map,
  });
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const expectedDataset = keyframeDatasetId('testuser', claim.job.job_id, 0);
  assert.ok(fake.calls.some((c) => c[0] === 'datasetExists' && c[1] === expectedDataset), 'dataset existence checked');
  const create = fake.calls.find((c) => c[0] === 'datasetCreate');
  assert.ok(create, 'dataset created');
  assert.ok(fs.existsSync(path.join(create[1], 'first_frame.png')), 'resized first frame staged');
  assert.ok(fs.existsSync(path.join(create[1], 'dataset-metadata.json')), 'dataset metadata staged');
  assert.ok(!fs.existsSync(path.join(create[1], 'first_source')), 'source bytes removed after resize');
  const submits = fake.calls.filter((c) => c[0] === 'submit');
  assert.equal(submits.length, 1, 'dispatched once');
  assert.equal(submits[0][4].keyframeDataset, expectedDataset, 'executor job carries the job dataset');
  assert.equal(submits[0][4].keyframeHasLast, false);
  assert.equal(submits[0][4].keyframeFirstSha256, sha);
  assert.ok(worker.results.some((r) => r.body.state === 'done'), 'job done');
});

test('processClaim: keyframe pair carries hasLast and both digests', async (t) => {
  const { claim, map, sha, lastSha } = keyframeSetup({ lastBytes: Buffer.from('fake-last-frame-bytes') });
  const { config, poller, fake } = makePoller(t, {
    apiStateSetup: { licence: true },
    activation: { personalActivated: true, activationValid: true, reason: null },
    keyframeBytes: map,
  });
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  const create = fake.calls.find((c) => c[0] === 'datasetCreate');
  assert.ok(fs.existsSync(path.join(create[1], 'last_frame.png')), 'resized last frame staged');
  const submits = fake.calls.filter((c) => c[0] === 'submit');
  assert.equal(submits[0][4].keyframeHasLast, true);
  assert.equal(submits[0][4].keyframeFirstSha256, sha);
  assert.equal(submits[0][4].keyframeLastSha256, lastSha);
});

test('processClaim: keyframe hash mismatch fails the job, nothing dispatched', async (t) => {
  const { claim, map } = keyframeSetup({ shaOverride: 'b'.repeat(64) });
  const { poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true },
    activation: { personalActivated: true, activationValid: true, reason: null },
    keyframeBytes: map,
  });
  await poller.processClaim(claim);
  const failed = worker.results.find((r) => r.body.state === 'failed');
  assert.ok(failed, 'job failed');
  assert.match(failed.body.error, /keyframe-hash-mismatch/);
  assert.equal(fake.calls.filter((c) => c[0] === 'submit').length, 0, 'no kernel pushed');
  assert.equal(fake.calls.filter((c) => c[0] === 'datasetCreate').length, 0, 'no dataset created');
});

test('processClaim: an existing keyframe dataset is reused, not recreated', async (t) => {
  const { claim, map } = keyframeSetup();
  const { config, poller, fake } = makePoller(t, {
    apiStateSetup: { licence: true },
    activation: { personalActivated: true, activationValid: true, reason: null },
    keyframeBytes: map,
    kaggle: { datasetExists: true },
  });
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  assert.equal(fake.calls.filter((c) => c[0] === 'datasetCreate').length, 0, 'no recreate');
  assert.equal(fake.calls.filter((c) => c[0] === 'submit').length, 1, 'still dispatched');
});

test('processClaim: a resumed kernel skips keyframe preparation', async (t) => {
  const { claim, map } = keyframeSetup();
  const { config, poller, worker, fake } = makePoller(t, {
    apiStateSetup: { licence: true },
    activation: { personalActivated: true, activationValid: true, reason: null },
    keyframeBytes: map,
    kaggle: { exists: true },
  });
  writeSceneClip(config, kernelIdFor('testuser', claim.job.job_id, 0));
  await poller.processClaim(claim);
  assert.equal(fake.calls.filter((c) => c[0] === 'datasetExists').length, 0, 'no dataset work on resume');
  assert.ok(!worker.calls.some((c) => c.url.includes('/keyframes/')), 'no keyframe download on resume');
  assert.ok(worker.results.some((r) => r.body.state === 'done'), 'job done via resume');
});

test('verifyClaim: malformed keyframes are rejected, well-formed pass', async (t) => {
  const { poller } = makePoller(t, { apiStateSetup: { licence: true } });
  const good = makeClaim({
    scenes: [{ index: 0, prompt: PROMPT, attempt: 1, keyframes: { first: { sha256: 'a'.repeat(64), url: 'https://r2.test/keyframes/x' } } }],
  });
  assert.equal(poller.verifyClaim(good).ok, true);
  const badSha = makeClaim({
    scenes: [{ index: 0, prompt: PROMPT, attempt: 1, keyframes: { first: { sha256: 'nope', url: 'https://r2.test/keyframes/x' } } }],
  });
  assert.equal(poller.verifyClaim(badSha).ok, false);
  const badUrl = makeClaim({
    scenes: [{ index: 0, prompt: PROMPT, attempt: 1, keyframes: { first: { sha256: 'a'.repeat(64), url: 'http://r2.test/keyframes/x' } } }],
  });
  assert.equal(poller.verifyClaim(badUrl).ok, false, 'non-https keyframe URL rejected');
  const badLast = makeClaim({
    scenes: [{ index: 0, prompt: PROMPT, attempt: 1, keyframes: { first: { sha256: 'a'.repeat(64), url: 'https://r2.test/keyframes/x' }, last: { sha256: 'a'.repeat(64) } } }],
  });
  assert.equal(poller.verifyClaim(badLast).ok, false, 'last frame without URL rejected');
});
