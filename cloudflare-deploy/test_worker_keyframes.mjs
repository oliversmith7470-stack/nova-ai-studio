// Per-job keyframes (1 Dec 2026) — Worker tests.
//
// Covers POST /api/keyframe (owner-gated staging: gate fires before
// the body is inspected; structural PNG/JPEG validation; content-
// addressed R2 storage; D1 digest record) and the keyframe wiring in
// POST /api/generate (shape validation, post-gate existence check,
// canonical identity v3, duplicate semantics) plus the pull claim
// carrying presigned keyframe URLs. Runs under Miniflare with a fake
// R2 (outboundService) and a local D1 — no network, no real R2, no
// real owner token (a test token is bound in the harness).
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";

import { CHECKPOINT_SHA256 } from "../gpu-cloud/src/phase6/resource-profiles.js";
import { signApiCall } from "../gpu-cloud/src/api-server/auth.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "http://test.invalid";
const OWNER_TOKEN = "test-owner-token-never-real";
const POLLER_SECRET = "test-poller-secret";
const POLLER_SIGNING = "test-poller-signing-secret";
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

// ------------------------------------------------------------ image builders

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
function makePng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
function makeJpeg(width, height) {
  const seg = (marker, data) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(data.length + 2, 0);
    return Buffer.concat([Buffer.from([0xff, marker]), len, data]);
  };
  const app0 = seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 3;
  sof[6] = 1; sof[7] = 0x22; sof[8] = 0;
  sof[9] = 2; sof[10] = 0x11; sof[11] = 1;
  sof[12] = 3; sof[13] = 0x11; sof[14] = 1;
  const sos = seg(0xda, Buffer.from([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]));
  const entropy = Buffer.from([0x00, 0x11, 0x22, 0x33]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app0,
    seg(0xc0, sof),
    sos,
    entropy,
    Buffer.from([0xff, 0xd9]),
  ]);
}

// ------------------------------------------------------------ fake R2 + boot

function makeFakeR2() {
  const objects = new Map();
  const calls = [];
  const handler = async (request) => {
    const url = new URL(request.url);
    const key = decodeURIComponent(url.pathname.replace(/^\/nova-clips\//, ""));
    calls.push({ method: request.method, key });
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
  return { objects, calls, handler };
}

async function applySchema(db) {
  const schema = readFileSync(path.join(ROOT, "d1/schema.sql"), "utf8");
  const noComments = schema.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  for (const stmt of noComments.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}

let bootCount = 0;
async function boot() {
  bootCount++;
  const r2 = makeFakeR2();
  const mf = new Miniflare({
    // Explicit module list (the Worker's full import graph): the
    // `root` + scriptPath form breaks under miniflare 4.20260730 when
    // root != cwd (workerd "can't use .. to break out of starting
    // directory"), so the three modules are named directly.
    modules: [
      { type: "ESModule", path: path.join(ROOT, "_worker.js") },
      { type: "ESModule", path: path.join(ROOT, "gpu-cloud/src/api-server/non-commercial-purposes.js") },
      { type: "ESModule", path: path.join(ROOT, "gpu-cloud/src/phase6/resource-profiles.js") },
    ],
    d1Databases: { NOVA_DB: `nova-keyframes-test-${bootCount}` },
    d1Persist: false,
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
      NOVA_POLLER_SECRET: POLLER_SECRET,
      NOVA_POLLER_SIGNING_SECRET: POLLER_SIGNING,
      NOVA_R2_ACCESS_KEY_ID: "test-r2-key",
      NOVA_R2_SECRET_ACCESS_KEY: "test-r2-secret",
      NOVA_R2_ACCOUNT_ID: "testaccount",
    },
  });
  const db = await mf.getD1Database("NOVA_DB");
  await applySchema(db);
  await db
    .prepare(
      `INSERT INTO licence_mirror
         (determination_id, kind, licence_text_sha256, checkpoint_sha256, determined_at, evidence_ref, recorded_at, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind("test-det-1", "non-commercial", "b".repeat(64), CHECKPOINT_SHA256, "2026-11-28T00:00:00Z", "test", Date.now(), "test")
    .run();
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

const stage = (mf, bytes, contentType, token = OWNER_TOKEN) =>
  call(mf, "POST", "/api/keyframe", {
    bytes,
    headers: {
      "Content-Type": contentType,
      ...(token ? { "X-NOVA-OWNER-TOKEN": token } : {}),
    },
  });

const generate = (mf, body, { token = OWNER_TOKEN } = {}) =>
  call(mf, "POST", "/api/generate", {
    json: body,
    headers: {
      "X-NOVA-JOB-TOKEN": JOB_TOKEN,
      ...(token ? { "X-NOVA-OWNER-TOKEN": token } : {}),
    },
  });

const newJobId = () => "nova-job-" + randomUUID();
const singleBody = (jobId, extra = {}) => ({
  jobId,
  mode: "single",
  prompt: PROMPT,
  model: "ltx-video-2b",
  frames: 121,
  resolution: "1024x576",
  fps: 24,
  audience: "personal",
  nonCommercialPurpose: "test",
  ...extra,
});

// Reference canonical bytes (mirrors buildCanonicalRequest field order).
function canonicalSingle({ keyframes } = {}) {
  const obj = {
    mode: "single",
    prompt: PROMPT,
    model: "ltx-video-2b",
    frames: 121,
    resolution: "1024x576",
    fps: 24,
    audience: "personal",
  };
  if (keyframes) {
    obj.keyframes = keyframes.last
      ? { first: keyframes.first, last: keyframes.last }
      : { first: keyframes.first };
  }
  obj.nonCommercialPurpose = "test";
  return JSON.stringify(obj);
}

async function jobRow(db, jobId) {
  const row = await db.prepare("SELECT data FROM jobs WHERE id = ?").bind(jobId).first();
  return row ? JSON.parse(row.data) : null;
}

// ------------------------------------------------------------ tests

async function testGateFiresFirst() {
  console.log("[keyframe gate fires before validation]");
  const { mf } = await boot();
  const png = makePng(640, 360);
  let r = await stage(mf, Buffer.from("not an image at all"), "image/png", null);
  check("no token + garbage → 401 (gate first)", r.status === 401, `got ${r.status}`);
  r = await stage(mf, png, "image/png", null);
  check("no token + valid PNG → 401", r.status === 401, `got ${r.status}`);
  r = await stage(mf, png, "image/png", "wrong-token");
  check("wrong token + valid PNG → 401", r.status === 401, `got ${r.status}`);
  await mf.dispose();
}

async function testStageValid() {
  console.log("[stage valid images]");
  const { mf, db, r2 } = await boot();
  const png = makePng(2048, 1152);
  const sha = sha256Hex(png);
  let r = await stage(mf, png, "image/png");
  check("PNG staged → 200", r.status === 200, `got ${r.status} ${r.text}`);
  check("sha256 matches bytes", r.body?.keyframe?.sha256 === sha);
  check("dimensions reported", r.body?.keyframe?.width === 2048 && r.body?.keyframe?.height === 1152);
  check("R2 PUT at keyframes/<sha>", r2.calls.some((c) => c.method === "PUT" && c.key === "keyframes/" + sha));
  check("R2 HEAD verified the PUT", r2.calls.some((c) => c.method === "HEAD" && c.key === "keyframes/" + sha));
  const row = await db.prepare("SELECT * FROM keyframes WHERE sha256 = ?").bind(sha).first();
  check("D1 keyframes row recorded", !!row && row.owner_token_id === "test-owner-1" && row.bytes === png.length);

  const putsBefore = r2.calls.filter((c) => c.method === "PUT").length;
  r = await stage(mf, png, "image/png");
  check("re-stage same image → 200 idempotent", r.status === 200 && r.body?.keyframe?.sha256 === sha);
  check("re-stage does not re-PUT", r2.calls.filter((c) => c.method === "PUT").length === putsBefore);

  const jpg = makeJpeg(640, 360);
  r = await stage(mf, jpg, "image/jpeg");
  check("JPEG staged → 200", r.status === 200 && r.body?.keyframe?.contentType === "image/jpeg", `got ${r.status} ${r.text}`);
  await mf.dispose();
}

async function testStageInvalid() {
  console.log("[invalid images rejected]");
  const { mf } = await boot();
  let r = await stage(mf, Buffer.from("garbage bytes, definitely not an image"), "image/png");
  check("garbage → 400", r.status === 400, `got ${r.status}`);
  const png = makePng(640, 360);
  r = await stage(mf, png.subarray(0, png.length - 12), "image/png"); // drop IEND
  check("truncated PNG (no IEND) → 400", r.status === 400, `got ${r.status}`);
  r = await stage(mf, png, "image/jpeg");
  check("PNG bytes declared JPEG → 400", r.status === 400, `got ${r.status}`);
  r = await stage(mf, makePng(32, 32), "image/png");
  check("32x32 below minimum → 400", r.status === 400, `got ${r.status}`);
  r = await stage(mf, Buffer.alloc(8 * 1024 * 1024 + 1), "image/png");
  check("oversize → 413", r.status === 413, `got ${r.status}`);
  await mf.dispose();
}

async function testGenerateWithKeyframes() {
  console.log("[generate with keyframes: identity + storage]");
  const { mf, db } = await boot();
  const png = makePng(2048, 1152);
  const sha = sha256Hex(png);
  await stage(mf, png, "image/png");

  const jobId = newJobId();
  let r = await generate(mf, singleBody(jobId, { keyframes: { first: sha } }));
  check("generate + keyframe → 200 queued", r.status === 200 && r.body?.status === "queued", `got ${r.status} ${r.text}`);
  check("needs_permit false (activated)", r.body?.needs_permit === false);
  const job = await jobRow(db, jobId);
  check("job record stores keyframes", job?.keyframes?.first === sha);
  check("identity version v3", job?.requestIdentityVersion === "canonical-request-v3");
  const expected = sha256Hex(Buffer.from(canonicalSingle({ keyframes: { first: sha } }), "utf8"));
  check("canonical hash includes the keyframe", job?.requestIdentityHash === expected, `got ${job?.requestIdentityHash}`);
  const pq = await db.prepare("SELECT canonical_hash FROM pull_queue WHERE job_id = ?").bind(jobId).first();
  check("pull_queue hash matches", pq?.canonical_hash === expected);

  // Duplicate semantics: same identity → 200; different keyframe → 409.
  r = await generate(mf, singleBody(jobId, { keyframes: { first: sha } }));
  check("duplicate same keyframe → 200", r.status === 200, `got ${r.status}`);
  const png2 = makePng(1024, 576);
  const sha2 = sha256Hex(png2);
  await stage(mf, png2, "image/png");
  r = await generate(mf, singleBody(jobId, { keyframes: { first: sha2 } }));
  check("duplicate different keyframe → 409", r.status === 409, `got ${r.status}`);
  r = await generate(mf, singleBody(jobId));
  check("duplicate without keyframe → 409", r.status === 409, `got ${r.status}`);
  await mf.dispose();
}

async function testGenerateKeyframeValidation() {
  console.log("[generate keyframe validation]");
  const { mf } = await boot();
  const unstaged = "c".repeat(64);
  let r = await generate(mf, singleBody(newJobId(), { keyframes: { first: unstaged } }));
  check("unstaged digest with token → 400 keyframe-not-found", r.status === 400 && r.body?.error === "keyframe-not-found", `got ${r.status} ${r.text}`);
  r = await generate(mf, singleBody(newJobId(), { keyframes: { first: unstaged } }), { token: null });
  check("unstaged digest without token → 401 (gate first)", r.status === 401, `got ${r.status}`);
  r = await generate(mf, singleBody(newJobId(), { keyframes: { first: "not-a-digest" } }));
  check("malformed digest → 400", r.status === 400, `got ${r.status}`);
  r = await generate(mf, singleBody(newJobId(), { keyframes: {} }));
  check("keyframes without first → 400", r.status === 400, `got ${r.status}`);
  r = await generate(mf, {
    jobId: newJobId(), mode: "single", prompt: PROMPT, model: "ltx-video-2b",
    frames: 121, resolution: "1024x576", fps: 24, audience: "public",
    keyframes: { first: unstaged },
  });
  check("public + keyframes → 400", r.status === 400, `got ${r.status}`);

  // Uppercase digest normalizes and is accepted once staged.
  const png = makePng(800, 450);
  const sha = sha256Hex(png);
  await stage(mf, png, "image/png");
  r = await generate(mf, singleBody(newJobId(), { keyframes: { first: sha.toUpperCase() } }));
  check("uppercase digest normalized → 200", r.status === 200, `got ${r.status} ${r.text}`);
  await mf.dispose();
}

async function testNoKeyframeCanonicalRegression() {
  console.log("[no-keyframe canonical bytes unchanged]");
  const { mf, db } = await boot();
  const jobId = newJobId();
  const r = await generate(mf, singleBody(jobId));
  check("prompt-only generate → 200", r.status === 200, `got ${r.status} ${r.text}`);
  const job = await jobRow(db, jobId);
  const expected = sha256Hex(Buffer.from(canonicalSingle(), "utf8"));
  check("hash equals the pre-keyframe canonical bytes", job?.requestIdentityHash === expected);
  check("no keyframes member stored", job && !("keyframes" in job));
  await mf.dispose();
}

async function testClaimCarriesKeyframes() {
  console.log("[pull claim carries presigned keyframe URLs]");
  const { mf } = await boot();
  const png = makePng(2048, 1152);
  const sha = sha256Hex(png);
  await stage(mf, png, "image/png");
  const jobId = newJobId();
  await generate(mf, singleBody(jobId, { keyframes: { first: sha } }));

  const signed = signApiCall(POLLER_SECRET, POLLER_SIGNING, "GET", "/internal/jobs/next", "");
  const r = await call(mf, "GET", "/internal/jobs/next", {
    headers: { ...signed, "X-NOVA-POLLER-KEY-ID": "poller-v1", "X-NOVA-POLLER-ID": "poller-1" },
  });
  check("claim → 200", r.status === 200, `got ${r.status} ${r.text}`);
  const scene = r.body?.job?.scenes?.[0];
  check("claim scene carries the keyframe digest", scene?.keyframes?.first?.sha256 === sha, JSON.stringify(scene));
  check(
    "claim keyframe URL is a presigned R2 GET",
    typeof scene?.keyframes?.first?.url === "string" &&
      scene.keyframes.first.url.includes("/nova-clips/keyframes/" + sha) &&
      scene.keyframes.first.url.includes("X-Amz-Signature="),
    scene?.keyframes?.first?.url
  );
  const expected = sha256Hex(Buffer.from(canonicalSingle({ keyframes: { first: sha } }), "utf8"));
  check("claim canonical_hash matches", r.body?.job?.canonical_hash === expected);
  await mf.dispose();
}

async function testCrossOwnerRefused() {
  console.log("[another owner's staged digest is refused]");
  const { mf, db, r2 } = await boot();
  const png = makePng(640, 360);
  const sha = sha256Hex(png);
  // Simulate a digest staged by a different owner identity.
  r2.objects.set("keyframes/" + sha, png);
  await db
    .prepare(`INSERT INTO keyframes (sha256, owner_token_id, content_type, bytes, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(sha, "someone-else", "image/png", png.length, 640, 360, Date.now())
    .run();
  const r = await generate(mf, singleBody(newJobId(), { keyframes: { first: sha } }));
  check("cross-owner digest → 400 keyframe-not-found", r.status === 400 && r.body?.error === "keyframe-not-found", `got ${r.status} ${r.text}`);
  await mf.dispose();
}

async function main() {
  await testGateFiresFirst();
  await testStageValid();
  await testStageInvalid();
  await testGenerateWithKeyframes();
  await testGenerateKeyframeValidation();
  await testNoKeyframeCanonicalRegression();
  await testClaimCarriesKeyframes();
  await testCrossOwnerRefused();
  console.log(`\nkeyframes worker tests: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
