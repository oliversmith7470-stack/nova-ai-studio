// Keyframe UX regression tests (2 Dec 2026, ChatGPT review TONIGHT
// item 7). The keyframe UX submits PLAN-mode jobs with per-scene
// keyframes; these tests pin the contract the UX relies on:
//   - scene association is exact (scene 2's keyframes never land on
//     scene 1, first/last roles preserved per scene),
//   - last-without-first is refused,
//   - an unstaged digest on any scene is refused naming the scene,
//   - 1-scene and multi-scene plans both work,
//   - the /api/retry contract the Retry button uses (unknown job
//     404, bad scene 400, wrong token 401),
//   - the config-error response when the DB binding is missing.
// Harness mirrors test_worker_keyframes.mjs (Miniflare + fake R2 +
// local D1; no network, no real tokens).
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";

import { CHECKPOINT_SHA256 } from "../gpu-cloud/src/phase6/resource-profiles.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "http://test.invalid";
const OWNER_TOKEN = "test-owner-token-0123456789abcdef";
const JOB_TOKEN = "a".repeat(64);
const PROMPT = "A dragon mother guards her hatchlings in a stone shelter";

let pass = 0;
let fail = 0;
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log("  PASS " + name);
  } else {
    fail++;
    console.log("  FAIL " + name + (detail ? " — " + detail : ""));
  }
}
function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function makePng(width, height, seed = 0) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height, seed);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeFakeR2() {
  const objects = new Map();
  const handler = async (request) => {
    const url = new URL(request.url);
    const key = decodeURIComponent(url.pathname.replace(/^\/nova-clips\//, ""));
    if (request.method === "PUT") {
      objects.set(key, Buffer.from(await request.arrayBuffer()));
      return new Response(null, { status: 200 });
    }
    if (request.method === "HEAD") {
      return new Response(null, { status: objects.has(key) ? 200 : 404 });
    }
    if (request.method === "GET") {
      const buf = objects.get(key);
      if (!buf) return new Response("not found", { status: 404 });
      return new Response(buf, { status: 200 });
    }
    return new Response("method", { status: 405 });
  };
  return { objects, handler };
}

async function applySchema(db) {
  const schema = readFileSync(path.join(ROOT, "d1/schema.sql"), "utf8");
  const noComments = schema.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  for (const stmt of noComments.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}

let bootCount = 0;
async function boot({ withDb = true } = {}) {
  bootCount++;
  const r2 = makeFakeR2();
  const mf = new Miniflare({
    modules: [
      { type: "ESModule", path: path.join(ROOT, "_worker.js") },
      { type: "ESModule", path: path.join(ROOT, "gpu-cloud/src/api-server/non-commercial-purposes.js") },
      { type: "ESModule", path: path.join(ROOT, "gpu-cloud/src/phase6/resource-profiles.js") },
    ],
    ...(withDb ? { d1Databases: { NOVA_DB: `nova-kfux-test-${bootCount}` }, d1Persist: false } : {}),
    compatibilityDate: "2025-01-01",
    outboundService: r2.handler,
    bindings: {
      NOVA_API_SECRET: "test-api-secret",
      NOVA_API_MODE: "production",
      NOVA_IP_HASH_SALT: "test-salt",
      NOVA_PERSONAL_PRODUCTION_ACTIVATED: "true",
      NOVA_PUBLIC_PRODUCTION_ACTIVATED: "true",
      NOVA_OWNER_TOKEN: OWNER_TOKEN,
      NOVA_OWNER_TOKEN_ID: "test-owner-1",
      NOVA_POLLER_SECRET: "test-poller-secret",
      NOVA_POLLER_SIGNING_SECRET: "test-poller-signing-secret",
      NOVA_R2_ACCESS_KEY_ID: "test-r2-key",
      NOVA_R2_SECRET_ACCESS_KEY: "test-r2-secret",
      NOVA_R2_ACCOUNT_ID: "testaccount",
    },
  });
  let db = null;
  if (withDb) {
    db = await mf.getD1Database("NOVA_DB");
    await applySchema(db);
    await db
      .prepare(
        `INSERT INTO licence_mirror
           (determination_id, kind, licence_text_sha256, checkpoint_sha256, determined_at, evidence_ref, recorded_at, recorded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind("test-det-1", "non-commercial", "b".repeat(64), CHECKPOINT_SHA256, "2026-11-28T00:00:00Z", "test", Date.now(), "test")
      .run();
  }
  return { mf, db, r2 };
}

async function call(mf, method, p, { json, bytes, headers = {} } = {}) {
  const init = { method, headers: { "CF-Connecting-IP": "203.0.113.7", ...headers } };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["Content-Type"] = "application/json";
  } else if (bytes !== undefined) {
    init.body = bytes;
  }
  const res = await mf.dispatchFetch(SITE + p, init);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: res.status, body, text };
}

const stage = (mf, bytes) =>
  call(mf, "POST", "/api/keyframe", {
    bytes,
    headers: { "Content-Type": "image/png", "X-NOVA-OWNER-TOKEN": OWNER_TOKEN },
  });

const generate = (mf, body) =>
  call(mf, "POST", "/api/generate", {
    json: body,
    headers: { "X-NOVA-JOB-TOKEN": JOB_TOKEN, "X-NOVA-OWNER-TOKEN": OWNER_TOKEN },
  });

const newJobId = () => "nova-job-" + randomUUID();
const planBody = (jobId, scenes) => ({
  jobId,
  mode: "plan",
  scenes,
  model: "ltx-video-2b",
  frames: 121,
  resolution: "1024x576",
  fps: 24,
  audience: "personal",
  nonCommercialPurpose: "test",
});

async function jobRow(db, jobId) {
  const row = await db.prepare("SELECT data FROM jobs WHERE id = ?").bind(jobId).first();
  return row ? JSON.parse(row.data) : null;
}

async function testPlanSceneAssociation() {
  console.log("[plan mode: per-scene keyframe association]");
  const { mf, db } = await boot();
  const pngA = makePng(1024, 576, 1);
  const pngB = makePng(1024, 576, 2);
  const pngC = makePng(1024, 576, 3);
  const shaA = sha256Hex(pngA);
  const shaB = sha256Hex(pngB);
  const shaC = sha256Hex(pngC);
  await stage(mf, pngA);
  await stage(mf, pngB);
  await stage(mf, pngC);

  const jobId = newJobId();
  const r = await generate(mf, planBody(jobId, [
    { index: 0, prompt: PROMPT + " scene one", keyframes: { first: shaA } },
    { index: 1, prompt: PROMPT + " scene two", keyframes: { first: shaB, last: shaC } },
    { index: 2, prompt: PROMPT + " scene three" },
  ]));
  check("3-scene plan with keyframes → 200 queued", r.status === 200 && r.body?.status === "queued", `got ${r.status} ${r.text}`);
  const job = await jobRow(db, jobId);
  const scenes = job?.plan?.scenes || job?.scenes || [];
  const byIndex = new Map(scenes.map((s) => [s.index, s]));
  check("scene 1 carries first=A only", byIndex.get(0)?.keyframes?.first === shaA && !byIndex.get(0)?.keyframes?.last, JSON.stringify(byIndex.get(0)));
  check("scene 2 carries first=B last=C", byIndex.get(1)?.keyframes?.first === shaB && byIndex.get(1)?.keyframes?.last === shaC, JSON.stringify(byIndex.get(1)));
  check("scene 3 carries no keyframes", !byIndex.get(2)?.keyframes, JSON.stringify(byIndex.get(2)));
  check("scene 2 keyframes did not leak to scene 1", byIndex.get(0)?.keyframes?.first !== shaB);
  await mf.dispose();
}

async function testPlanValidation() {
  console.log("[plan mode: keyframe validation]");
  const { mf } = await boot();
  const png = makePng(800, 450, 4);
  const sha = sha256Hex(png);
  await stage(mf, png);

  let r = await generate(mf, planBody(newJobId(), [
    { index: 0, prompt: PROMPT, keyframes: { last: sha } },
  ]));
  check("last without first → 400", r.status === 400, `got ${r.status} ${r.text}`);

  r = await generate(mf, planBody(newJobId(), [
    { index: 0, prompt: PROMPT },
    { index: 1, prompt: PROMPT, keyframes: { first: "d".repeat(64) } },
  ]));
  check("unstaged digest on scene 2 → 400 keyframe-not-found", r.status === 400 && r.body?.error === "keyframe-not-found", `got ${r.status} ${r.text}`);
  check("refusal names the scene", /Scene 2/.test(r.body?.message || ""), r.body?.message);

  r = await generate(mf, planBody(newJobId(), [
    { index: 0, prompt: PROMPT, keyframes: { first: sha } },
  ]));
  check("1-scene plan with keyframe → 200", r.status === 200, `got ${r.status} ${r.text}`);

  r = await generate(mf, planBody(newJobId(), [
    { index: 0, prompt: PROMPT, keyframes: { first: sha, bogus: sha } },
  ]));
  check("unknown keyframes member → 400", r.status === 400, `got ${r.status} ${r.text}`);
  await mf.dispose();
}

async function testRetryContract() {
  console.log("[retry contract used by the Retry button]");
  const { mf, db } = await boot();
  const jobId = newJobId();
  const gen = await generate(mf, planBody(jobId, [{ index: 0, prompt: PROMPT }]));
  check("seed job queued", gen.status === 200, `got ${gen.status} ${gen.text}`);
  // Retry is capacity-gated on poller liveness: mark the poller alive.
  await db
    .prepare("INSERT INTO poller_heartbeat (poller_id, last_poll_at, last_job_id) VALUES (?, ?, NULL)")
    .bind("poller-1", Date.now())
    .run();

  const retry = (body, token = JOB_TOKEN) =>
    call(mf, "POST", "/api/retry", { json: body, headers: { "X-NOVA-JOB-TOKEN": token } });

  let r = await retry({ jobId: newJobId(), sceneIndex: 0 });
  check("unknown job → 404", r.status === 404, `got ${r.status} ${r.text}`);
  r = await retry({ jobId, sceneIndex: 99 });
  check("sceneIndex out of range → 400", r.status === 400, `got ${r.status} ${r.text}`);
  r = await retry({ jobId, sceneIndex: 0 }, "b".repeat(64));
  check("wrong job token → 401", r.status === 401, `got ${r.status} ${r.text}`);
  r = await retry({ jobId, sceneIndex: 5 });
  check("scene not in plan → 404", r.status === 404, `got ${r.status} ${r.text}`);

  // Fail the scene, then retry succeeds and requeues.
  await db.prepare("UPDATE scenes SET status = 'failed', error = 'test failure' WHERE job_id = ? AND scene_index = 0").bind(jobId).run();
  r = await retry({ jobId, sceneIndex: 0 });
  check("failed scene retry → 200", r.status === 200, `got ${r.status} ${r.text}`);
  const rows = await db.prepare("SELECT attempt, status FROM scenes WHERE job_id = ? AND scene_index = 0 ORDER BY attempt ASC").bind(jobId).all();
  const attempts = rows?.results || [];
  check("retry created a fresh attempt", attempts.length >= 2 && attempts[attempts.length - 1].status === "queued", JSON.stringify(attempts));
  await mf.dispose();
}

async function testConfigError() {
  console.log("[config validation: missing DB binding fails closed]");
  const { mf } = await boot({ withDb: false });
  let r = await call(mf, "GET", "/api/capacity", {});
  check("no DB binding → 500 config error", r.status === 500 && r.body?.error === "config", `got ${r.status} ${r.text}`);
  r = await call(mf, "POST", "/api/generate", { json: {}, headers: { "X-NOVA-JOB-TOKEN": JOB_TOKEN } });
  check("generate without DB → 500 config error (not a handler crash)", r.status === 500 && r.body?.error === "config", `got ${r.status} ${r.text}`);
  await mf.dispose();
}

async function main() {
  await testPlanSceneAssociation();
  await testPlanValidation();
  await testRetryContract();
  await testConfigError();
  console.log(`\nkeyframe UX worker tests: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
