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
  loadConfig,
  loadSecrets,
  executorJobId,
  kernelIdFor,
  validateClip,
  POLLER_KEY_ID,
  POLLER_ID,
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
    upload_url: `https://r2.test/jobs/${id}/clip.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256`,
    upload_expires_at: Date.now() + 12 * 3600 * 1000,
  };
}

// Fake Worker: routes GET /internal/jobs/next + POST
// /internal/jobs/:id/result, records result bodies. `next` is the
// queue of poll responses ('none' | claim object | status number).
function makeFakeWorker({ next = [] } = {}) {
  const results = [];
  const calls = [];
  const queue = [...next];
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
      return { status: 200, json: async () => ({}), text: async () => '' };
    }
    return { status: 404, json: async () => ({}), text: async () => '' };
  };
  return { fetchImpl, results, calls };
}

// Fake transport + executor. `behaviour` controls the kernel lifecycle.
function makeFakeKaggle({ exists = false, statusSequence = ['complete'] } = {}) {
  const calls = [];
  let statusIdx = 0;
  const transport = {
    exists: async (kernelId) => { calls.push(['exists', kernelId]); return exists; },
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
      calls.push(['submit', job.id, job.prompt, manifest.modelId]);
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

function makePoller(t, { configOverrides = {}, apiStateSetup = {}, workerNext = [], kaggle = {}, validateClipImpl = null } = {}) {
  const dir = tempDir(t);
  const configPath = writeConfig(dir, configOverrides);
  const config = loadConfig(configPath);
  const { apiState, licenceRecord, permit } = makeApiState(dir, apiStateSetup);
  const worker = makeFakeWorker({ next: workerNext });
  const fake = makeFakeKaggle(kaggle);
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
  });
  return { dir, config, apiState, licenceRecord, permit, worker, fake, poller };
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
  assert.equal(worker.results.length, 0, 'no result posted — the watchdog requeues');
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
  // The upload PUT carried the sha of the clip bytes…
  const put = worker.calls.find((c) => c.method === 'PUT-recorded');
  assert.ok(put, 'R2 PUT happened');
  assert.equal(put.headers['x-amz-meta-sha256'], createHash('sha256').update(clipBytes).digest('hex'));
  assert.equal(put.headers['Content-Type'], 'video/mp4');
  assert.equal(put.bytes, clipBytes.length);
  // …and the done body matches it (a rendering heartbeat is also posted).
  const done = worker.results.find((r) => r.body.state === 'done').body;
  assert.equal(done.state, 'done');
  assert.equal(done.clip_sha256, put.sha256);
  assert.equal(done.clip_bytes, clipBytes.length);
  assert.ok(worker.results.some((r) => r.body.state === 'rendering'), 'heartbeat posted');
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
