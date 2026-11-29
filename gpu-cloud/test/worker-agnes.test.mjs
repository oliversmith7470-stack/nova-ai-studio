// Agnes provider routes (29 Nov 2026) through the ACTUAL Worker
// boundary (Miniflare + a real D1 from d1/schema.sql + a real
// in-memory R2 bucket bound as CLIPS). No API server is booted: the
// Agnes routes never call the API.
//
// What is proven here:
//   - the two-layer authorization: owner gate (401/403) runs before
//     the master flag (503 agnes_disabled when off or absent) and
//     before the grant (404/403/409); a grant is issued only through
//     the owner-token route, its HMAC verifies against the signing
//     secret, and tampered/expired/over-claimed grants are refused;
//   - the grant is decremented BEFORE dispatch, and a refused submit
//     still spends its unit (fake-key upstream 401 -> 502, remaining
//     down by one; a second submit on a 1-job grant is 409
//     grant_exhausted);
//   - validation: prompt, size tier, ratio (9:16 rejected), seconds,
//     aspect ratio (9:16 rejected);
//   - job records are written to R2 before the submit (intent), and a
//     failed/unknown submit leaves a readable record;
//   - status reads need the owner gate only: terminal / stale /
//     poll-capped / too-soon reads come from the stored record with
//     polled: false; a live poll against a bogus video id returns
//     polled: true with attempts incremented;
//   - retrieval: the Agnes images prefix 302s to a presigned R2 GET
//     URL; keys outside it are 400 invalid_key;
//   - the R2 conditional-put primitives the Worker relies on
//     (onlyIf etagDoesNotExist / etagMatches) are only PARTIALLY
//     emulated by Miniflare 4.20260730.0, and the last describe block
//     pins the observed behaviour rather than the real-R2 contract:
//     a wrong-etag put is refused server-side (the stored value does
//     not change) but the client swallows the failure and resolves;
//     etagDoesNotExist is not implemented at all (the second put
//     overwrites). On real Cloudflare R2 a failed onlyIf THROWS, which
//     is what the Worker's 409 paths (job_conflict / grant_conflict)
//     catch. The CAS guarantees therefore rest on the documented
//     real-R2 semantics, not on this suite; the live test is the real
//     proof. Do not "fix" these two tests by asserting throws — they
//     would fail against this Miniflare, and the code is correct for
//     production.
// Live upstream calls use a fake key (AGNES_API_KEY =
// 'agnes-test-key-not-real'): the real API answers 401, so no job is
// created upstream and nothing is spent. The happy path (a real key,
// a real grant, a real image/video) is the post-deploy live test, not
// a unit test — exactly as the Phase 1 image happy path was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describe, before, after } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const requireA2 = createRequire(new URL('../../a2-impl/package.json', import.meta.url));
const { Miniflare } = requireA2('miniflare');

import { CHECKPOINT_SHA256 } from '../src/phase6/resource-profiles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = 'http://test.invalid';

process.chdir(ROOT);
const TEST_SECRET = 'test-nova-api-secret-value';
const TEST_SIGNING_SECRET = 'test-nova-signing-secret-value';
const TEST_OWNER_TOKEN = 'test-owner-token-value';
const TEST_OWNER_TOKEN_ID = 'owner-token-v1';
const TEST_SALT = 'agnes-test-salt';
const TEST_R2_ACCOUNT_ID = 'agnestestaccountid';
const TEST_R2_ACCESS_KEY_ID = 'agnestestaccesskeyid';
const TEST_R2_SECRET_ACCESS_KEY = 'agnestestsecretaccesskey';
const TEST_AGNES_KEY = 'agnes-test-key-not-real';
const PROMPT = 'A majestic dark-scaled dragon soaring over a misty mountain valley at dawn';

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

function todayDay() {
  return new Date().toISOString().slice(0, 10);
}

async function bootAgnes({ licenceMirror = true, agnesFlag = 'true', agnesKey = true, r2 = true } = {}) {
  const bindings = {
    NOVA_API_SECRET: TEST_SECRET,
    NOVA_SIGNING_SECRET: TEST_SIGNING_SECRET,
    NOVA_API_MODE: 'production',
    NOVA_OWNER_TOKEN: TEST_OWNER_TOKEN,
    NOVA_OWNER_TOKEN_ID: TEST_OWNER_TOKEN_ID,
    NOVA_IP_HASH_SALT: TEST_SALT,
    NOVA_PERSONAL_PRODUCTION_ACTIVATED: 'true',
    NOVA_PUBLIC_PRODUCTION_ACTIVATED: 'false',
    NOVA_R2_ACCOUNT_ID: r2 ? TEST_R2_ACCOUNT_ID : '',
    NOVA_R2_ACCESS_KEY_ID: r2 ? TEST_R2_ACCESS_KEY_ID : '',
    NOVA_R2_SECRET_ACCESS_KEY: r2 ? TEST_R2_SECRET_ACCESS_KEY : '',
    AGNES_API_KEY: agnesKey ? TEST_AGNES_KEY : '',
  };
  if (agnesFlag !== null) bindings.NOVA_AGNES_ENABLED = agnesFlag;
  const mf = new Miniflare({
    root: ROOT,
    modules: true,
    modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
    scriptPath: path.join(ROOT, '_worker.js'),
    d1Databases: { NOVA_DB: `nova-agnes-${Date.now()}-${randomUUID().slice(0, 8)}` },
    d1Persist: false,
    r2Buckets: { CLIPS: 'nova-clips' },
    r2Persist: false,
    compatibilityDate: '2025-01-01',
    bindings,
  });
  const db = await mf.getD1Database('NOVA_DB');
  await applySchema(db);
  if (licenceMirror) await seedLicenceMirror(db);
  const clips = await mf.getR2Bucket('CLIPS');
  return {
    mf, db, clips,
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

function ownerHeaders(ownerToken = TEST_OWNER_TOKEN) {
  return ownerToken === null ? {} : { 'X-NOVA-OWNER-TOKEN': ownerToken };
}

function signGrant(secret, grant) {
  const canonical = [
    'agnes-grant-v1',
    grant.grantId,
    'agnes',
    grant.operation,
    String(grant.maxJobs),
    grant.expiresAt,
    grant.issuedAt,
  ].join('\n');
  return createHmac('sha256', secret).update(canonical).digest('hex');
}

function mintGrant({ operation = 'both', maxJobs = 5, expiresInSec = 3600, remaining, overrides = {} } = {}) {
  const now = Date.now();
  const grant = {
    version: 1,
    provider: 'agnes',
    grantId: randomUUID(),
    operation,
    maxJobs,
    remaining: remaining === undefined ? maxJobs : remaining,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiresInSec * 1000).toISOString(),
    signature: '',
    ...overrides,
  };
  grant.signature = signGrant(TEST_SIGNING_SECRET, grant);
  return grant;
}

async function issueGrant(ctx, body = {}) {
  return callWorker(ctx.mf, 'POST', '/api/p/agnes/grant', {
    body,
    headers: ownerHeaders(),
  });
}

async function getGrantRecord(clips, grantId) {
  const obj = await clips.get(`providers/agnes/grants/${grantId}.json`);
  if (!obj) return null;
  return obj.json();
}

async function getJobRecord(clips, jobId) {
  const obj = await clips.get(`providers/agnes/jobs/${jobId}.json`);
  if (!obj) return null;
  return obj.json();
}

async function countJobs(clips) {
  const listed = await clips.list({ prefix: 'providers/agnes/jobs/' });
  return (listed.objects || []).length;
}

describe('POST /api/p/agnes/grant — gate', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('missing owner token: 401 forbidden', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/grant', {
      body: {},
      headers: ownerHeaders(null),
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
  });

  test('wrong owner token: 401 forbidden', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/grant', {
      body: {},
      headers: ownerHeaders('not-the-owner-token'),
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
  });
});

describe('POST /api/p/agnes/grant — validation', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('bad operation: 400 invalid_operation', async () => {
    const res = await issueGrant(ctx, { operation: 'higgsfield' });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_operation');
  });

  test('maxJobs 0: 400 invalid_max_jobs', async () => {
    const res = await issueGrant(ctx, { maxJobs: 0 });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_max_jobs');
  });

  test('maxJobs 51: 400 invalid_max_jobs', async () => {
    const res = await issueGrant(ctx, { maxJobs: 51 });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_max_jobs');
  });

  test('expiresInSec 60: 400 invalid_expiry', async () => {
    const res = await issueGrant(ctx, { expiresInSec: 60 });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_expiry');
  });
});

describe('POST /api/p/agnes/grant — issue', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('valid grant: 200, stored in R2, HMAC verifies', async () => {
    const res = await issueGrant(ctx, { operation: 'both', maxJobs: 5, expiresInSec: 3600 });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.operation, 'both');
    assert.equal(res.json.remaining, 5);
    assert.match(res.json.grant_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const record = await getGrantRecord(ctx.clips, res.json.grant_id);
    assert.ok(record, 'grant record stored in R2');
    assert.equal(record.remaining, 5);
    assert.equal(record.maxJobs, 5);
    assert.equal(signGrant(TEST_SIGNING_SECRET, record), record.signature);
  });

  test('defaults: operation both, maxJobs 5', async () => {
    const res = await issueGrant(ctx, {});
    assert.equal(res.status, 200);
    assert.equal(res.json.operation, 'both');
    assert.equal(res.json.remaining, 5);
  });
});

describe('POST /api/p/agnes/grant — flag off', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({ agnesFlag: 'false' }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('issuance is allowed while the flag is off: the grant is inert, not refused', async () => {
    const res = await issueGrant(ctx, { operation: 'image', maxJobs: 2 });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
  });
});

describe('Agnes grants — tamper', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('forged signature: submit is 403 grant_invalid', async () => {
    const grant = mintGrant({ operation: 'both', maxJobs: 5 });
    grant.signature = '0'.repeat(64);
    await ctx.clips.put(`providers/agnes/grants/${grant.grantId}.json`, JSON.stringify(grant), {
      httpMetadata: { contentType: 'application/json' },
    });
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, grant_id: grant.grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'grant_invalid');
    assert.equal(await countJobs(ctx.clips), 0);
  });

  test('expired grant (valid signature, past expiry): 403 grant_expired', async () => {
    const grant = mintGrant({ operation: 'both', maxJobs: 5, expiresInSec: -60 });
    await ctx.clips.put(`providers/agnes/grants/${grant.grantId}.json`, JSON.stringify(grant), {
      httpMetadata: { contentType: 'application/json' },
    });
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, grant_id: grant.grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'grant_expired');
  });

  test('remaining above maxJobs: 403 grant_invalid', async () => {
    const grant = mintGrant({ operation: 'both', maxJobs: 5, remaining: 6 });
    await ctx.clips.put(`providers/agnes/grants/${grant.grantId}.json`, JSON.stringify(grant), {
      httpMetadata: { contentType: 'application/json' },
    });
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, grant_id: grant.grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'grant_invalid');
  });
});

describe('POST /api/p/agnes/image/submit — gate', () => {
  let ctx;
  let grantId;
  before(async () => {
    ctx = await bootAgnes({});
    const res = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
    assert.equal(res.status, 200);
    grantId = res.json.grant_id;
  });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('missing owner token: 401 forbidden, nothing spent', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, grant_id: grantId },
      headers: ownerHeaders(null),
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
    assert.equal((await getGrantRecord(ctx.clips, grantId)).remaining, 5);
  });

  test('wrong owner token: 401 forbidden', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, grant_id: grantId },
      headers: ownerHeaders('not-the-owner-token'),
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
  });

  test('no licence mirror: 403 licence-undetermined', async () => {
    const noLicCtx = await bootAgnes({ licenceMirror: false });
    try {
      const res = await callWorker(noLicCtx.mf, 'POST', '/api/p/agnes/image/submit', {
        body: { prompt: PROMPT, grant_id: grantId },
        headers: ownerHeaders(),
      });
      assert.equal(res.status, 403);
      assert.equal(res.json.error, 'licence-undetermined');
    } finally {
      await noLicCtx.cleanup();
    }
  });
});

describe('POST /api/p/agnes/image/submit — flag and key', () => {
  test('flag off: 503 agnes_disabled, grant untouched', async () => {
    const ctx = await bootAgnes({ agnesFlag: 'false' });
    try {
      const issued = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
      assert.equal(issued.status, 200);
      const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
        body: { prompt: PROMPT, grant_id: issued.json.grant_id },
        headers: ownerHeaders(),
      });
      assert.equal(res.status, 503);
      assert.equal(res.json.error, 'agnes_disabled');
      assert.equal((await getGrantRecord(ctx.clips, issued.json.grant_id)).remaining, 5);
      assert.equal(await countJobs(ctx.clips), 0);
    } finally {
      await ctx.cleanup();
    }
  });

  test('flag absent: 503 agnes_disabled (off by default)', async () => {
    const ctx = await bootAgnes({ agnesFlag: null });
    try {
      const issued = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
      assert.equal(issued.status, 200);
      const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
        body: { prompt: PROMPT, grant_id: issued.json.grant_id },
        headers: ownerHeaders(),
      });
      assert.equal(res.status, 503);
      assert.equal(res.json.error, 'agnes_disabled');
    } finally {
      await ctx.cleanup();
    }
  });

  test('no AGNES_API_KEY: 500 agnes_not_configured, grant untouched', async () => {
    const ctx = await bootAgnes({ agnesKey: false });
    try {
      const issued = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
      assert.equal(issued.status, 200);
      const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
        body: { prompt: PROMPT, grant_id: issued.json.grant_id },
        headers: ownerHeaders(),
      });
      assert.equal(res.status, 500);
      assert.equal(res.json.error, 'agnes_not_configured');
      assert.equal((await getGrantRecord(ctx.clips, issued.json.grant_id)).remaining, 5);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('POST /api/p/agnes/image/submit — validation', () => {
  let ctx;
  let grantId;
  before(async () => {
    ctx = await bootAgnes({});
    const res = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
    assert.equal(res.status, 200);
    grantId = res.json.grant_id;
  });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('prompt too short: 400 invalid_prompt', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: 'ab', grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_prompt');
  });

  test('size 5K: 400 invalid_size', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, size: '5K', grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_size');
  });

  test('ratio 9:16: 400 invalid_ratio (upstream rotation defect)', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, ratio: '9:16', grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_ratio');
  });

  test('missing grant_id: 400 invalid_grant_id', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_grant_id');
  });

  test('unknown grant id: 404 grant_not_found', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, grant_id: randomUUID() },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'grant_not_found');
  });
});

describe('POST /api/p/agnes/image/submit — live upstream, fake key', () => {
  let ctx;
  let grantId;
  before(async () => {
    ctx = await bootAgnes({});
    const res = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
    assert.equal(res.status, 200);
    grantId = res.json.grant_id;
  });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('fake key: 502 agnes_unavailable, job recorded, one unit spent', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
      body: { prompt: PROMPT, grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 502);
    assert.equal(res.json.error, 'agnes_unavailable');
    assert.equal(await countJobs(ctx.clips), 1);
    const listed = await ctx.clips.list({ prefix: 'providers/agnes/jobs/' });
    const job = await getJobRecord(ctx.clips, listed.objects[0].key.split('/').pop().replace('.json', ''));
    assert.ok(job, 'job record written before the submit');
    assert.ok(['failed', 'unknown'].includes(job.status), `job status: ${job.status}`);
    assert.equal(job.operation, 'image');
    assert.equal(job.grantId, grantId);
    assert.equal((await getGrantRecord(ctx.clips, grantId)).remaining, 4);
  });
});

describe('POST /api/p/agnes/video/submit — gate and validation', () => {
  let ctx;
  let grantId;
  before(async () => {
    ctx = await bootAgnes({});
    const res = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
    assert.equal(res.status, 200);
    grantId = res.json.grant_id;
  });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('flag off: 503 agnes_disabled', async () => {
    const offCtx = await bootAgnes({ agnesFlag: 'false' });
    try {
      const issued = await issueGrant(offCtx, { operation: 'both', maxJobs: 5 });
      assert.equal(issued.status, 200);
      const res = await callWorker(offCtx.mf, 'POST', '/api/p/agnes/video/submit', {
        body: { prompt: PROMPT, grant_id: issued.json.grant_id },
        headers: ownerHeaders(),
      });
      assert.equal(res.status, 503);
      assert.equal(res.json.error, 'agnes_disabled');
    } finally {
      await offCtx.cleanup();
    }
  });

  test('seconds 13: 400 invalid_seconds', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/video/submit', {
      body: { prompt: PROMPT, seconds: 13, grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_seconds');
  });

  test('aspect_ratio 9:16: 400 invalid_aspect_ratio (upstream rotation defect)', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/video/submit', {
      body: { prompt: PROMPT, aspect_ratio: '9:16', grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_aspect_ratio');
  });

  test('aspect_ratio 4:3: 400 invalid_aspect_ratio (only 16:9 and 3:4 are safe)', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/video/submit', {
      body: { prompt: PROMPT, aspect_ratio: '4:3', grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_aspect_ratio');
  });
});

describe('POST /api/p/agnes/video/submit — live upstream, fake key', () => {
  let ctx;
  let grantId;
  before(async () => {
    ctx = await bootAgnes({});
    const res = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
    assert.equal(res.status, 200);
    grantId = res.json.grant_id;
  });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('fake key: 502 agnes_unavailable, job recorded, no upstream video id', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/video/submit', {
      body: { prompt: PROMPT, grant_id: grantId },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 502);
    assert.equal(res.json.error, 'agnes_unavailable');
    assert.equal(await countJobs(ctx.clips), 1);
    const listed = await ctx.clips.list({ prefix: 'providers/agnes/jobs/' });
    const job = await getJobRecord(ctx.clips, listed.objects[0].key.split('/').pop().replace('.json', ''));
    assert.ok(job, 'job record written before the submit');
    assert.ok(['failed', 'unknown'].includes(job.status), `job status: ${job.status}`);
    assert.equal(job.operation, 'video');
    assert.equal(job.upstreamVideoId, null);
    assert.equal((await getGrantRecord(ctx.clips, grantId)).remaining, 4);
  });
});

describe('Agnes grants — exhaustion and scope', () => {
  test('maxJobs 1: a refused submit spends the unit, the next is 409 grant_exhausted', async () => {
    const ctx = await bootAgnes({});
    try {
      const issued = await issueGrant(ctx, { operation: 'both', maxJobs: 1 });
      assert.equal(issued.status, 200);
      const first = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
        body: { prompt: PROMPT, grant_id: issued.json.grant_id },
        headers: ownerHeaders(),
      });
      assert.equal(first.status, 502);
      assert.equal(first.json.error, 'agnes_unavailable');
      assert.equal((await getGrantRecord(ctx.clips, issued.json.grant_id)).remaining, 0);
      const second = await callWorker(ctx.mf, 'POST', '/api/p/agnes/image/submit', {
        body: { prompt: PROMPT, grant_id: issued.json.grant_id },
        headers: ownerHeaders(),
      });
      assert.equal(second.status, 409);
      assert.equal(second.json.error, 'grant_exhausted');
    } finally {
      await ctx.cleanup();
    }
  });

  test('image-only grant: video submit is 403 grant_operation_mismatch', async () => {
    const ctx = await bootAgnes({});
    try {
      const issued = await issueGrant(ctx, { operation: 'image', maxJobs: 5 });
      assert.equal(issued.status, 200);
      const res = await callWorker(ctx.mf, 'POST', '/api/p/agnes/video/submit', {
        body: { prompt: PROMPT, grant_id: issued.json.grant_id },
        headers: ownerHeaders(),
      });
      assert.equal(res.status, 403);
      assert.equal(res.json.error, 'grant_operation_mismatch');
      assert.equal((await getGrantRecord(ctx.clips, issued.json.grant_id)).remaining, 5);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('Agnes status — not found', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('image status, unknown id: 404 job_not_found', async () => {
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/image/status?id=${randomUUID()}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'job_not_found');
  });

  test('video status, unknown id: 404 job_not_found', async () => {
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/video/status?id=${randomUUID()}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'job_not_found');
  });

  test('image status with a video job id: 404 job_not_found', async () => {
    const issued = await issueGrant(ctx, { operation: 'both', maxJobs: 5 });
    assert.equal(issued.status, 200);
    const submitted = await callWorker(ctx.mf, 'POST', '/api/p/agnes/video/submit', {
      body: { prompt: PROMPT, grant_id: issued.json.grant_id },
      headers: ownerHeaders(),
    });
    assert.equal(submitted.status, 502);
    const listed = await ctx.clips.list({ prefix: 'providers/agnes/jobs/' });
    const jobId = listed.objects[0].key.split('/').pop().replace('.json', '');
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/image/status?id=${jobId}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'job_not_found');
  });
});

describe('GET /api/p/agnes/video/status — stored-record reads', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  async function seedVideoJob(overrides = {}) {
    const now = new Date().toISOString();
    const job = {
      version: 1,
      provider: 'agnes',
      operation: 'video',
      jobId: randomUUID(),
      grantId: randomUUID(),
      prompt: PROMPT,
      seconds: 5,
      aspectRatio: '16:9',
      status: 'queued',
      upstreamTaskId: 'task_seed',
      upstreamVideoId: 'video_seed',
      resultUrl: null,
      r2Key: null,
      saved: false,
      progress: 30,
      error: null,
      upstreamStatus: 200,
      attempts: 0,
      polledAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
    await ctx.clips.put(`providers/agnes/jobs/${job.jobId}.json`, JSON.stringify(job), {
      httpMetadata: { contentType: 'application/json' },
    });
    return job;
  }

  test('terminal failed job: served from the record, polled false', async () => {
    const job = await seedVideoJob({ status: 'failed', error: 'agnes_failed' });
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/video/status?id=${job.jobId}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.polled, false);
    assert.equal(res.json.job.status, 'failed');
    assert.equal(res.json.job.attempts, 0);
  });

  test('polled seconds ago: polled false (10 s minimum interval)', async () => {
    const job = await seedVideoJob({ polledAt: new Date().toISOString() });
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/video/status?id=${job.jobId}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.polled, false);
    assert.equal(res.json.job.attempts, 0);
  });

  test('attempts at the cap: polled false, poll_limit_reached', async () => {
    const job = await seedVideoJob({ attempts: 120 });
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/video/status?id=${job.jobId}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.polled, false);
    assert.equal(res.json.poll_limit_reached, true);
  });

  test('job older than 24 h: polled false, stale', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const job = await seedVideoJob({ createdAt: old, updatedAt: old });
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/video/status?id=${job.jobId}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.polled, false);
    assert.equal(res.json.stale, true);
  });
});

describe('GET /api/p/agnes/video/status — live poll', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('bogus video id: polled true, attempts incremented, record updated', async () => {
    const now = new Date().toISOString();
    const job = {
      version: 1,
      provider: 'agnes',
      operation: 'video',
      jobId: randomUUID(),
      grantId: randomUUID(),
      prompt: PROMPT,
      seconds: 5,
      aspectRatio: '16:9',
      status: 'queued',
      upstreamTaskId: 'task_bogus',
      upstreamVideoId: 'video_does_not_exist_123',
      resultUrl: null,
      r2Key: null,
      saved: false,
      progress: null,
      error: null,
      upstreamStatus: null,
      attempts: 0,
      polledAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await ctx.clips.put(`providers/agnes/jobs/${job.jobId}.json`, JSON.stringify(job), {
      httpMetadata: { contentType: 'application/json' },
    });
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/video/status?id=${job.jobId}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.polled, true);
    assert.equal(res.json.job.attempts, 1);
    assert.ok(res.json.job.polledAt, 'polledAt recorded');
    const stored = await getJobRecord(ctx.clips, job.jobId);
    assert.equal(stored.attempts, 1);
  });
});

describe('GET /api/p/agnes/image/download — retrieval', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  const goodKey = `providers/agnes/images/${todayDay()}/${randomUUID()}.png`;

  test('missing owner token: 401 forbidden', async () => {
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/image/download?key=${encodeURIComponent(goodKey)}`, {
      redirect: 'manual',
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
  });

  test('key outside providers/agnes/images/: 400 invalid_key', async () => {
    const res = await callWorker(ctx.mf, 'GET', '/api/p/agnes/image/download?key=ai-images%2F2026-11-29%2Fabc.png', {
      headers: ownerHeaders(),
      redirect: 'manual',
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_key');
  });

  test('key with traversal: 400 invalid_key', async () => {
    const res = await callWorker(ctx.mf, 'GET', '/api/p/agnes/image/download?key=providers%2Fagnes%2Fimages%2F..%2F..%2Fsecret', {
      headers: ownerHeaders(),
      redirect: 'manual',
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_key');
  });

  test('well-formed key: 302 to a presigned R2 GET URL', async () => {
    const res = await callWorker(ctx.mf, 'GET', `/api/p/agnes/image/download?key=${encodeURIComponent(goodKey)}`, {
      headers: ownerHeaders(),
      redirect: 'manual',
    });
    assert.equal(res.status, 302, `GET image download: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    const location = res.headers.get('location');
    assert.ok(location, '302 carries a Location');
    assert.ok(location.startsWith(`https://${TEST_R2_ACCOUNT_ID}.r2.cloudflarestorage.com/nova-clips/providers/agnes/images/`),
      `Location host/bucket/key: ${location}`);
    assert.match(location, /X-Amz-Signature=[0-9a-f]{64}/);
    assert.match(location, /X-Amz-Expires=900/);
  });

  test('R2 unconfigured: 503 storage_unavailable', async () => {
    const noR2Ctx = await bootAgnes({ r2: false });
    try {
      const res = await callWorker(noR2Ctx.mf, 'GET', `/api/p/agnes/image/download?key=${encodeURIComponent(goodKey)}`, {
        headers: ownerHeaders(),
        redirect: 'manual',
      });
      assert.equal(res.status, 503);
      assert.equal(res.json.error, 'storage_unavailable');
    } finally {
      await noR2Ctx.cleanup();
    }
  });
});

describe('R2 conditional-put primitives (Miniflare emulation gap — pinned, see header)', () => {
  let ctx;
  before(async () => { ctx = await bootAgnes({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('etagMatches: wrong etag is refused server-side, but the client swallows the failure', async () => {
    const key = `providers/agnes/jobs/${randomUUID()}.json`;
    await ctx.clips.put(key, JSON.stringify({ v: 1 }), {
      httpMetadata: { contentType: 'application/json' },
    });
    const obj = await ctx.clips.get(key);
    assert.ok(obj.etag, 'GET returns an etag');
    await ctx.clips.put(key, JSON.stringify({ v: 2 }), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagMatches: obj.etag },
    });
    const after = await ctx.clips.get(key);
    assert.equal((await after.json()).v, 2);
    // Wrong etag: real R2 throws; Miniflare resolves but does NOT write.
    await ctx.clips.put(key, JSON.stringify({ v: 3 }), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagMatches: '00000000000000000000000000000000' },
    });
    const still = await ctx.clips.get(key);
    assert.equal((await still.json()).v, 2, 'wrong-etag put must not change the stored value');
  });

  test('etagDoesNotExist: NOT implemented by this Miniflare — second put overwrites', async () => {
    const key = `providers/agnes/jobs/${randomUUID()}.json`;
    await ctx.clips.put(key, JSON.stringify({ v: 1 }), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagDoesNotExist: true },
    });
    await ctx.clips.put(key, JSON.stringify({ v: 2 }), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagDoesNotExist: true },
    });
    const after = await ctx.clips.get(key);
    assert.equal((await after.json()).v, 2,
      'this Miniflare overwrites on a second etagDoesNotExist put; real R2 throws');
  });
});
