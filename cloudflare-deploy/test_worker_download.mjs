// NOVA download-route tests (2 Dec 2026 download fix).
//
// Exercises GET /api/download against the REAL _worker.js under
// miniflare with a LOCAL in-memory D1 (fresh every run, never the
// production database) and fake R2 presigning credentials (SigV4
// signing is local crypto, so no network is needed and no real
// bucket is touched). Jobs/scenes/pull_queue rows are seeded
// directly so the suite does not depend on the generate path.
//
// Covers the 2 Dec 2026 fix: ?format=json returns the presigned
// R2 URL as JSON after the SAME token + expiry checks as the
// default 302 form (a plain navigation / <video> element cannot
// send X-NOVA-JOB-TOKEN, and a fetch following the 302 cannot
// read the R2 body — the bucket has no CORS rules).
//
// Usage (from the repo root): node cloudflare-deploy/test_worker_download.mjs
// Exit 0 when every check passes, 1 otherwise.

import { createRequire } from "node:module";
const requireA2 = createRequire(new URL("../a2-impl/package.json", import.meta.url));
const { Miniflare } = requireA2("miniflare");
import { readFileSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "http://test.invalid";

let passed = 0;
let failed = 0;
const failures = [];

function check(name, ok, detail = "") {
  if (ok) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`FAIL ${name} — ${detail}`);
  }
}

const sha256Hex = (t) => createHash("sha256").update(t, "utf8").digest("hex");
const newJobId = () => "nova-job-" + randomUUID();
const newToken = () => randomBytes(32).toString("hex");

async function applySchema(db) {
  const schema = readFileSync(path.join(ROOT, "d1/schema.sql"), "utf8");
  const noComments = schema.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  for (const stmt of noComments.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}

async function boot() {
  const mf = new Miniflare({
    root: ROOT,
    modules: true,
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    scriptPath: path.join(ROOT, "_worker.js"),
    d1Databases: { NOVA_DB: "nova-download-test" },
    d1Persist: false,
    compatibilityDate: "2025-01-01",
    bindings: {
      NOVA_API_SECRET: "download-test-api-secret",
      NOVA_API_MODE: "controlled-test",
      NOVA_TEST_KEY: "download-test-key",
      NOVA_IP_HASH_SALT: "download-test-salt",
      NOVA_API_ORIGIN: "http://localhost:9",
      // Fake R2 presigning credentials: signing is local, the
      // minted URL is never fetched by this suite.
      NOVA_R2_ACCOUNT_ID: "testacct",
      NOVA_R2_ACCESS_KEY_ID: "test-access-key",
      NOVA_R2_SECRET_ACCESS_KEY: "test-secret-key"
    }
  });
  const db = await mf.getD1Database("NOVA_DB");
  await applySchema(db);
  return { mf, db };
}

async function callDownload(mf, query, token) {
  const headers = {};
  if (token !== undefined) headers["X-NOVA-JOB-TOKEN"] = token;
  const res = await mf.dispatchFetch(SITE + "/api/download?" + query, {
    method: "GET",
    headers,
    redirect: "manual"
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function seedJob(db, { status = "succeeded", scenes }) {
  const jobId = newJobId();
  const token = newToken();
  const now = Date.now();
  const data = {
    id: jobId,
    status,
    accessTokenHash: sha256Hex(token),
    createdAt: now,
    updatedAt: now
  };
  await db.prepare("INSERT INTO jobs (id, data) VALUES (?, ?)")
    .bind(jobId, JSON.stringify(data)).run();
  for (const scene of scenes) {
    await db.prepare(
      `INSERT INTO scenes (job_id, scene_index, attempt, execution_id, provider_job_id, status, error, output_ref, expires_at, updated_at)
       VALUES (?, ?, 1, ?, NULL, ?, NULL, ?, ?, ?)`
    ).bind(
      jobId,
      scene.index,
      jobId + ":scene-" + scene.index + ":attempt-1",
      scene.status,
      scene.outputRef || null,
      scene.expiresAt === undefined ? now + 86400000 : scene.expiresAt,
      now
    ).run();
  }
  const firstRef = scenes.find((s) => s.outputRef);
  await db.prepare(
    `INSERT INTO pull_queue (job_id, state, canonical_hash, audience, attempts, r2_key, created_at, updated_at)
     VALUES (?, 'done', 'test-hash', 'personal', 1, ?, ?, ?)`
  ).bind(jobId, firstRef ? firstRef.outputRef : null, now, now).run();
  return { jobId, token };
}

async function main() {
  const { mf, db } = await boot();
  try {
    const ready = await seedJob(db, {
      scenes: [
        { index: 0, status: "succeeded", outputRef: "clips/ready/scene-0.mp4" },
        { index: 1, status: "succeeded", outputRef: "clips/ready/scene-1.mp4" }
      ]
    });
    // pull_queue.r2_key must agree with the requested scene's
    // output_ref; the seeded row carries scene 0's key, so point
    // it at scene 1's key for the scene-1 checks below by seeding
    // a second job for scene 1.
    const readyScene1 = await seedJob(db, {
      scenes: [
        { index: 0, status: "failed", outputRef: null },
        { index: 1, status: "succeeded", outputRef: "clips/ready1/scene-1.mp4" }
      ]
    });
    const expired = await seedJob(db, {
      scenes: [
        { index: 0, status: "succeeded", outputRef: "clips/expired/scene-0.mp4", expiresAt: Date.now() - 1000 }
      ]
    });
    const running = await seedJob(db, {
      status: "running",
      scenes: [{ index: 0, status: "running", outputRef: null }]
    });

    // DLJ.1 default form + valid token -> 302 to presigned R2 URL.
    let r = await callDownload(mf, `jobId=${ready.jobId}&scene=0`, ready.token);
    const loc = r.headers.get("Location") || "";
    check(
      "DLJ.1 default download -> 302 presigned R2 URL with attachment disposition",
      r.status === 302 &&
        loc.startsWith("https://testacct.r2.cloudflarestorage.com/nova-clips/clips/ready/scene-0.mp4") &&
        loc.includes("X-Amz-Signature=") &&
        decodeURIComponent(loc).includes(`attachment; filename="nova-${ready.jobId}-scene-0.mp4"`),
      `HTTP ${r.status} loc=${loc.slice(0, 160)}`
    );

    // DLJ.2 JSON form + valid token -> 200 ready + presigned URL.
    r = await callDownload(mf, `jobId=${ready.jobId}&scene=0&format=json`, ready.token);
    check(
      "DLJ.2 format=json -> 200 ready with presigned downloadUrl",
      r.status === 200 && r.json && r.json.status === "ready" &&
        r.json.jobId === ready.jobId && r.json.scene === 0 &&
        typeof r.json.downloadUrl === "string" &&
        r.json.downloadUrl.startsWith("https://testacct.r2.cloudflarestorage.com/nova-clips/") &&
        r.json.downloadUrl.includes("X-Amz-Signature=") &&
        decodeURIComponent(r.json.downloadUrl).includes(`attachment; filename="nova-${ready.jobId}-scene-0.mp4"`) &&
        r.json.expiresInSec === 900,
      `HTTP ${r.status} ${r.text.slice(0, 200)}`
    );

    // DLJ.3 JSON form + wrong token -> 401 (token check unchanged).
    r = await callDownload(mf, `jobId=${ready.jobId}&scene=0&format=json`, newToken());
    check("DLJ.3 format=json wrong token -> 401", r.status === 401, `HTTP ${r.status}`);

    // DLJ.4 default form + wrong token -> 401 (regression).
    r = await callDownload(mf, `jobId=${ready.jobId}&scene=0`, newToken());
    check("DLJ.4 default wrong token -> 401", r.status === 401, `HTTP ${r.status}`);

    // DLJ.5 JSON form + no token header -> 401.
    r = await callDownload(mf, `jobId=${ready.jobId}&scene=0&format=json`, undefined);
    check("DLJ.5 format=json no token -> 401", r.status === 401, `HTTP ${r.status}`);

    // DLJ.6 expired scene -> 410 in JSON form too.
    r = await callDownload(mf, `jobId=${expired.jobId}&scene=0&format=json`, expired.token);
    check("DLJ.6 format=json expired scene -> 410", r.status === 410, `HTTP ${r.status}`);

    // DLJ.7 unknown job -> 404.
    r = await callDownload(mf, `jobId=${newJobId()}&scene=0&format=json`, newToken());
    check("DLJ.7 format=json unknown job -> 404", r.status === 404, `HTTP ${r.status}`);

    // DLJ.8 scene not succeeded -> 404.
    r = await callDownload(mf, `jobId=${running.jobId}&scene=0&format=json`, running.token);
    check("DLJ.8 format=json running scene -> 404", r.status === 404, `HTTP ${r.status}`);

    // DLJ.9 unknown format value -> default 302 form.
    r = await callDownload(mf, `jobId=${ready.jobId}&scene=0&format=xml`, ready.token);
    check(
      "DLJ.9 unknown format -> 302 default form",
      r.status === 302 && (r.headers.get("Location") || "").includes("X-Amz-Signature="),
      `HTTP ${r.status}`
    );

    // DLJ.10 scene 1 JSON -> scene-1 disposition.
    r = await callDownload(mf, `jobId=${readyScene1.jobId}&scene=1&format=json`, readyScene1.token);
    check(
      "DLJ.10 format=json scene 1 -> ready with scene-1 filename",
      r.status === 200 && r.json && r.json.scene === 1 &&
        decodeURIComponent(r.json.downloadUrl || "").includes(`attachment; filename="nova-${readyScene1.jobId}-scene-1.mp4"`),
      `HTTP ${r.status} ${r.text.slice(0, 200)}`
    );

    // DLJ.11 invalid scene param -> 400 in JSON form too.
    r = await callDownload(mf, `jobId=${ready.jobId}&scene=-1&format=json`, ready.token);
    check("DLJ.11 format=json invalid scene -> 400", r.status === 400, `HTTP ${r.status}`);

    // DLJ.12 OPTIONS preflight still 204.
    const opt = await mf.dispatchFetch(SITE + "/api/download", { method: "OPTIONS", redirect: "manual" });
    check("DLJ.12 OPTIONS -> 204", opt.status === 204, `HTTP ${opt.status}`);
  } finally {
    await mf.dispose();
  }

  console.log(`\ndownload worker tests: ${passed} passed, ${failed} failed`);
  if (failed) {
    console.log("failures: " + failures.join("; "));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
