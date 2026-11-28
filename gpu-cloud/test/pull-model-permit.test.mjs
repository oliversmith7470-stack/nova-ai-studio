// NOVA pull model (M2) — permit-consumption fix + /internal/submit 503.
//
// (1) Design open question 6: a live permit for the EXACT job is
// consumed even when the personal flag is ON. Before the fix the
// consumption branch required `commissioningPermit`, which was only set
// when the flag refused — a flag-on submit left the permit live
// forever. The test mirrors T-V12 (flag-off commissioning) but with
// the personal flag ON: the submit must still consume the permit.
// (2) The Worker branch of POST /internal/submit returns 503
// `pull-model` by default (the Worker enqueues in D1 now); the M7
// rollback flag NOVA_ENABLE_INTERNAL_SUBMIT=true re-enables it. The
// NEXORA branch is NOT disabled by the flag (different origin).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  makeApi,
  submitBody,
  seedJobForSubmit,
} from '../src/api-server/test/support.mjs';
import { createStorage } from '../src/storage/index.js';
import {
  canonicaliseJson,
  canonicalRequestHash,
} from '../src/api-server/nexora-auth.js';
import {
  commissioningAuthorised,
} from '../src/api-server/commissioning.js';
import { CHECKPOINT_SHA256 } from '../src/phase6/config.js';
import { signApiCall, processStartMs } from '../src/api-server/auth.js';

// Clearly-fake test secrets only — never real ones.
const TEST_SIGNING_SECRET = 'test-signing-secret';
const TEST_OWNER_TOKEN_ID = 'owner-token-v1';
const NEXORA_API_SECRET = 'test-nexora-api-secret';
const NEXORA_SIGNING_SECRET = 'test-nexora-signing-secret';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pull-permit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeActivationConf(dir, text) {
  const p = path.join(dir, 'activation.conf');
  fs.writeFileSync(p, text, 'utf8');
  fs.chmodSync(p, 0o440);
  return p;
}

// Production API, personal flag ON, NEXORA wiring (ledger) present,
// licence determination recorded — the flag-on personal-submit setup.
async function flagOnApi(t) {
  const dir = tempDir(t);
  const confPath = writeActivationConf(dir,
    'NOVA_PUBLIC_PRODUCTION_ACTIVATED=false\nNOVA_PERSONAL_PRODUCTION_ACTIVATED=true\n');
  const storeRoot = path.join(dir, 'store');
  fs.mkdirSync(storeRoot, { recursive: true });
  const storage = createStorage({
    rootDir: storeRoot,
    capacityProbe: async () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 50 * 1024 ** 3 }),
  });
  const ctx = await makeApi({
    mode: 'production',
    executor: false,
    activationConfigPath: confPath,
    fileAccess: {
      ownerUid: process.getuid(),
      groupGid: process.getgid(),
      mode: 0o440,
      parentUid: process.getuid(),
    },
    signingSecret: TEST_SIGNING_SECRET,
    ownerTokenId: TEST_OWNER_TOKEN_ID,
    kaggleCredentialPresent: true,
    personalExecutor: 'kaggle-t4',
    seedHeartbeat: true,
    storage,
    apiEventLogPath: path.join(dir, 'api-events.log'),
    novaApiSecretNexora: NEXORA_API_SECRET,
    novaSigningSecretNexora: NEXORA_SIGNING_SECRET,
    stagingDir: path.join(dir, 'staging'),
    commissioningPermitPath: path.join(dir, 'commissioning-permit.json'),
    licenceDeterminationPath: path.join(dir, 'licence-determination.json'),
  });
  ctx.api.reconcileQuota({ kaggleRemainingHours: 30 });
  const licence = ctx.api.setLicenceDetermination({
    kind: 'owner-determination',
    licenceTextSha256: 'a'.repeat(64),
    checkpointSha256: CHECKPOINT_SHA256,
    evidenceRef: 'test-evidence',
    determinedBy: 'test-operator',
  });
  return { ...ctx, licence };
}

function workerPersonalBody(label, overrides = {}) {
  const body = submitBody(label);
  return {
    ...body,
    deploymentMode: 'production',
    audience: 'personal',
    nonCommercialPurpose: 'proof',
    ownerTokenId: TEST_OWNER_TOKEN_ID,
    ...overrides,
  };
}

test('M2 permit fix: a flag-on personal submit consumes the live permit for its exact hash', async (t) => {
  const { api, d1, licence, cleanup } = await flagOnApi(t);
  try {
    const body = workerPersonalBody('pull-permit-flag-on');
    seedJobForSubmit(d1, body);
    const hash = canonicalRequestHash(canonicaliseJson(body));
    const permit = api.createCommissioningPermit({
      jobCanonicalHash: hash,
      maxHours: 0.5,
      licenceDeterminationRef: licence.determination_id,
      authorisationRef: 'test-authorisation',
      authorisedBy: 'test-operator',
    });
    assert.equal(permit.ok, true, JSON.stringify(permit));
    // The flag is ON, so the submit authorises through the flag — and
    // (the fix) the live permit for this exact job is still consumed.
    const out = await api.dispatch.submitExecutions(body);
    assert.equal(out.status, 202, JSON.stringify(out.body));
    const entry = api.dispatch.journalEntry(`${body.jobId}:scene-0:attempt-1`);
    assert.ok(entry, 'journal entry exists');
    assert.equal(entry.commissioningPermitId, permit.permit.permit_id);
    assert.equal(entry.commissioningReason, 'm2p-commissioning');
    assert.equal(commissioningAuthorised(api.apiState, {
      jobCanonicalHash: hash, origin: 'nova', keyId: 'worker',
      personalActivated: true, activationValid: true,
      checkpointSha256: CHECKPOINT_SHA256, nowMs: Date.now(),
    }).ok, false, 'the permit is consumed, not live');
    const snap = api.nexoraLedger.snapshot();
    assert.equal(snap.commissioning.reserved, 0.5);
  } finally {
    await cleanup();
  }
});

test('M2 permit fix: a flag-on submit with NO permit still succeeds (the flag authorises)', async (t) => {
  const { api, d1, cleanup } = await flagOnApi(t);
  try {
    const body = workerPersonalBody('pull-permit-flag-on-no-permit');
    seedJobForSubmit(d1, body);
    const out = await api.dispatch.submitExecutions(body);
    assert.equal(out.status, 202, JSON.stringify(out.body));
    const entry = api.dispatch.journalEntry(`${body.jobId}:scene-0:attempt-1`);
    assert.ok(entry, 'journal entry exists');
    assert.equal(entry.commissioningPermitId, undefined, 'no permit was adopted');
  } finally {
    await cleanup();
  }
});

// The millisecond process-start rule rejects a timestamp from the
// process-start second itself — sign in the next second (T-V15).
async function waitPastProcessStartSecond() {
  const waitMs = (Math.floor(processStartMs() / 1000) + 1) * 1000 - Date.now();
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs + 5));
}

test('M2 submit 503: the Worker branch of /internal/submit returns 503 pull-model by default', async (t) => {
  // The harness binds the default port 8788 (the live API holds it) —
  // bind an ephemeral port instead (the suite's known EADDRINUSE trap).
  const prevPort = process.env.NOVA_API_PORT;
  process.env.NOVA_API_PORT = '0';
  t.after(() => { if (prevPort === undefined) delete process.env.NOVA_API_PORT; else process.env.NOVA_API_PORT = prevPort; });
  const { api, cleanup } = await flagOnApi(t);
  try {
    const { port } = await api.start();
    t.after(() => api.stop());
    await waitPastProcessStartSecond();
    const bodyText = JSON.stringify({ jobId: 'nova-job-00000000-0000-4000-8000-000000000000' });
    const headers = signApiCall('test-secret', TEST_SIGNING_SECRET, 'POST', '/internal/submit', bodyText);
    const res = await fetch(`http://127.0.0.1:${port}/internal/submit`, {
      method: 'POST', headers, body: bodyText,
    });
    assert.equal(res.status, 503);
    const parsed = await res.json();
    assert.equal(parsed.error, 'pull-model');
  } finally {
    await cleanup();
  }
});

test('M2 submit 503: the M7 rollback flag re-enables /internal/submit', async (t) => {
  const prevPort = process.env.NOVA_API_PORT;
  process.env.NOVA_API_PORT = '0';
  const prevFlag = process.env.NOVA_ENABLE_INTERNAL_SUBMIT;
  process.env.NOVA_ENABLE_INTERNAL_SUBMIT = 'true';
  t.after(() => {
    if (prevPort === undefined) delete process.env.NOVA_API_PORT; else process.env.NOVA_API_PORT = prevPort;
    if (prevFlag === undefined) delete process.env.NOVA_ENABLE_INTERNAL_SUBMIT; else process.env.NOVA_ENABLE_INTERNAL_SUBMIT = prevFlag;
  });
  const dir = tempDir(t);
  const confPath = writeActivationConf(dir,
    'NOVA_PUBLIC_PRODUCTION_ACTIVATED=false\nNOVA_PERSONAL_PRODUCTION_ACTIVATED=true\n');
  const storeRoot = path.join(dir, 'store');
  fs.mkdirSync(storeRoot, { recursive: true });
  const storage = createStorage({
    rootDir: storeRoot,
    capacityProbe: async () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 50 * 1024 ** 3 }),
  });
  const ctx = await makeApi({
    mode: 'production',
    executor: false,
    activationConfigPath: confPath,
    fileAccess: {
      ownerUid: process.getuid(),
      groupGid: process.getgid(),
      mode: 0o440,
      parentUid: process.getuid(),
    },
    signingSecret: TEST_SIGNING_SECRET,
    ownerTokenId: TEST_OWNER_TOKEN_ID,
    kaggleCredentialPresent: true,
    personalExecutor: 'kaggle-t4',
    seedHeartbeat: true,
    storage,
  });
  try {
    const { port } = await ctx.api.start();
    t.after(() => ctx.api.stop());
    await waitPastProcessStartSecond();
    // A garbage body reaches the submit path (not the 503) — the
    // rollback flag is what changed, so any non-503 status proves it.
    const bodyText = JSON.stringify({});
    const headers = signApiCall('test-secret', TEST_SIGNING_SECRET, 'POST', '/internal/submit', bodyText);
    const res = await fetch(`http://127.0.0.1:${port}/internal/submit`, {
      method: 'POST', headers, body: bodyText,
    });
    assert.notEqual(res.status, 503, 'the rollback flag re-enabled the endpoint');
  } finally {
    await ctx.cleanup();
  }
});
