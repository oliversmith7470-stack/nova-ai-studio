// Workers AI image endpoint (Phase 1, 28 Nov 2026) through the ACTUAL
// Worker boundary (Miniflare + a real D1 from d1/schema.sql + a real
// in-memory R2 bucket bound as CLIPS). No API server is booted: the
// image endpoints never call the API.
//
// What is proven here:
//   - the gate: missing / wrong owner token is 401, no licence mirror
//     is 403 licence-undetermined, and neither writes anything to R2;
//   - prompt validation: too short / too long / missing is 400
//     invalid_prompt; malformed JSON is 400 bad_request; an oversized
//     body is 413 request_too_large;
//   - the daily cap: a seeded usage counter at the cap is 429
//     daily_cap_reached;
//   - AI failure is 503 inference_unavailable, both when the AI
//     binding is absent and when the bound AI run throws (Miniflare's
//     AI binding without a remote proxy throws on run — the live happy
//     path is the post-deploy live test, not a unit test, exactly as
//     the pull-model T-P5 clip-verification happy path is an M5 proof
//     test against the real bucket);
//   - retrieval: no token is 401, a key outside ai-images/* is 400
//     invalid_key, a well-formed key is a 302 to a presigned R2 GET
//     URL (15-minute expiry), and unconfigured R2 is 503.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describe, before, after } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const requireA2 = createRequire(new URL('../../a2-impl/package.json', import.meta.url));
const { Miniflare } = requireA2('miniflare');

import { CHECKPOINT_SHA256 } from '../src/phase6/resource-profiles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = 'http://test.invalid';

process.chdir(ROOT);
const TEST_SECRET = 'ai-image-test-secret';
const TEST_SIGNING_SECRET = 'ai-image-test-signing-secret';
const TEST_OWNER_TOKEN = 'ai-image-test-owner-token-value';
const TEST_OWNER_TOKEN_ID = 'owner-token-v1';
const TEST_SALT = 'ai-image-test-salt';
const TEST_R2_ACCOUNT_ID = 'aiimagetestaccountid';
const TEST_R2_ACCESS_KEY_ID = 'aiimagetestaccesskeyid';
const TEST_R2_SECRET_ACCESS_KEY = 'aiimagetestsecretaccesskey';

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

async function bootAiImage({ licenceMirror = true, ai = true, r2 = true } = {}) {
  const mf = new Miniflare({
    root: ROOT,
    modules: true,
    modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
    scriptPath: path.join(ROOT, '_worker.js'),
    d1Databases: { NOVA_DB: `nova-ai-image-${Date.now()}-${randomUUID().slice(0, 8)}` },
    d1Persist: false,
    r2Buckets: { CLIPS: 'nova-clips' },
    r2Persist: false,
    ...(ai ? { ai: { binding: 'AI' } } : {}),
    compatibilityDate: '2025-01-01',
    bindings: {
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
    },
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

async function countImages(clips) {
  const listed = await clips.list({ prefix: 'ai-images/' });
  return (listed.objects || []).length;
}

describe('POST /api/ai/image — gate', () => {
  let ctx;
  before(async () => { ctx = await bootAiImage({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('missing owner token: 401 forbidden, nothing stored', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'A dragon over a misty valley at dawn' },
      headers: ownerHeaders(null),
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
    assert.equal(await countImages(ctx.clips), 0);
  });

  test('wrong owner token: 401 forbidden, nothing stored', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'A dragon over a misty valley at dawn' },
      headers: ownerHeaders('not-the-owner-token'),
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
    assert.equal(await countImages(ctx.clips), 0);
  });

  test('public request (no token at all, no audience field): 401 — the endpoint is owner-only', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'A dragon over a misty valley at dawn' },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
  });
});

describe('POST /api/ai/image — no licence mirror', () => {
  let ctx;
  before(async () => { ctx = await bootAiImage({ licenceMirror: false }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('valid token + no mirror: 403 licence-undetermined, nothing stored', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'A dragon over a misty valley at dawn' },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'licence-undetermined');
    assert.equal(await countImages(ctx.clips), 0);
  });
});

describe('POST /api/ai/image — validation', () => {
  let ctx;
  before(async () => { ctx = await bootAiImage({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('prompt too short: 400 invalid_prompt', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'ab' },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_prompt');
  });

  test('prompt missing: 400 invalid_prompt', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: {},
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_prompt');
  });

  test('prompt too long (501 chars): 400 invalid_prompt', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'x'.repeat(501) },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_prompt');
  });

  test('malformed JSON: 400 bad_request', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      rawBody: '{not json',
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'bad_request');
  });

  test('oversized body (> 2048 bytes): 413 request_too_large', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      rawBody: JSON.stringify({ prompt: 'x'.repeat(2100) }),
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 413);
    assert.equal(res.json.error, 'request_too_large');
  });

  test('OPTIONS: 204', async () => {
    const res = await callWorker(ctx.mf, 'OPTIONS', '/api/ai/image', {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 204);
  });
});

describe('POST /api/ai/image — AI failure is 503, never a fallback', () => {
  let ctx;
  before(async () => { ctx = await bootAiImage({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('AI binding present but run throws: 503 inference_unavailable, nothing stored', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'A dragon over a misty valley at dawn' },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'inference_unavailable');
    assert.equal(await countImages(ctx.clips), 0);
  });
});

describe('POST /api/ai/image — no AI binding', () => {
  let ctx;
  before(async () => { ctx = await bootAiImage({ ai: false }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('AI binding absent: 503 inference_unavailable, nothing stored', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'A dragon over a misty valley at dawn' },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'inference_unavailable');
    assert.equal(await countImages(ctx.clips), 0);
  });
});

describe('POST /api/ai/image — daily cap', () => {
  let ctx;
  before(async () => {
    ctx = await bootAiImage({});
    await ctx.clips.put(
      `usage/ai-nova-${todayDay()}.json`,
      JSON.stringify({ neurons: 6000 }),
      { httpMetadata: { contentType: 'application/json' } }
    );
  });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('counter at the cap: 429 daily_cap_reached, nothing stored', async () => {
    const res = await callWorker(ctx.mf, 'POST', '/api/ai/image', {
      body: { prompt: 'A dragon over a misty valley at dawn' },
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 429);
    assert.equal(res.json.error, 'daily_cap_reached');
    assert.equal(await countImages(ctx.clips), 0);
  });
});

describe('GET /api/ai/image — retrieval', () => {
  let ctx;
  before(async () => { ctx = await bootAiImage({}); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  const goodKey = `ai-images/${todayDay()}/${randomUUID()}.png`;

  test('missing owner token: 401 forbidden', async () => {
    const res = await callWorker(ctx.mf, 'GET', `/api/ai/image?key=${encodeURIComponent(goodKey)}`, {
      redirect: 'manual',
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'forbidden');
  });

  test('key outside ai-images/: 400 invalid_key', async () => {
    const res = await callWorker(ctx.mf, 'GET', '/api/ai/image?key=jobs%2Fabc%2Fclip.mp4', {
      headers: ownerHeaders(),
      redirect: 'manual',
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_key');
  });

  test('key with traversal: 400 invalid_key', async () => {
    const res = await callWorker(ctx.mf, 'GET', '/api/ai/image?key=ai-images%2F..%2F..%2Fsecret', {
      headers: ownerHeaders(),
      redirect: 'manual',
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_key');
  });

  test('well-formed key: 302 to a presigned R2 GET URL', async () => {
    const res = await callWorker(ctx.mf, 'GET', `/api/ai/image?key=${encodeURIComponent(goodKey)}`, {
      headers: ownerHeaders(),
      redirect: 'manual',
    });
    assert.equal(res.status, 302, `GET image: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    const location = res.headers.get('location');
    assert.ok(location, '302 carries a Location');
    assert.ok(location.startsWith(`https://${TEST_R2_ACCOUNT_ID}.r2.cloudflarestorage.com/nova-clips/ai-images/`),
      `Location host/bucket/key: ${location}`);
    assert.match(location, /X-Amz-Signature=[0-9a-f]{64}/);
    assert.match(location, /X-Amz-Expires=900/);
  });

  test('OPTIONS: 204', async () => {
    const res = await callWorker(ctx.mf, 'OPTIONS', `/api/ai/image?key=${encodeURIComponent(goodKey)}`, {
      headers: ownerHeaders(),
    });
    assert.equal(res.status, 204);
  });
});

describe('GET /api/ai/image — R2 unconfigured', () => {
  let ctx;
  before(async () => { ctx = await bootAiImage({ r2: false }); });
  after(async () => { if (ctx) await ctx.cleanup(); });

  test('well-formed key + no R2 credentials: 503 storage_unavailable', async () => {
    const key = `ai-images/${todayDay()}/${randomUUID()}.jpg`;
    const res = await callWorker(ctx.mf, 'GET', `/api/ai/image?key=${encodeURIComponent(key)}`, {
      headers: ownerHeaders(),
      redirect: 'manual',
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'storage_unavailable');
  });
});
