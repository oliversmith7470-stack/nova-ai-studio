/*
 * NOVA AI STUDIO — Cloudflare Pages Worker (Advanced Mode)
 * Migration milestone, 23 Nov 2026: Netlify Functions -> Cloudflare Pages.
 * Authorized by Shina ("Do the migration now on my word").
 *
 * Single-file module Worker. It routes /api/* to the three NOVA handlers
 * and falls through to the static assets (env.ASSETS) for everything else.
 *
 * Contract preserved exactly from the Netlify functions:
 * - Same validation, same status codes, same response messages, including
 *   the verbatim 503 ("NOVA received and saved your production job, but
 *   the Wan 2.2 provider is not configured yet. No video has been
 *   generated.").
 * - Same token scheme: browser-supplied 64-hex token in
 *   X-NOVA-JOB-TOKEN, never rotated, only the SHA-256 hash stored.
 * - Same plan rules: 1-20 scenes, each with a generation prompt;
 *   image <= 7 MB, png/jpeg/webp data URL.
 * - Same job store interface: getJob / createJob / updateJob.
 *
 * Runtime swaps (the only logic changes):
 * - node:crypto SHA-256 -> Web Crypto crypto.subtle.digest (async).
 * - Buffer hex handling -> Uint8Array via hexToBytes.
 * - crypto.timingSafeEqual -> hand-written constant-time compare.
 * - Netlify Blobs store -> Cloudflare D1 (binding NOVA_DB, table jobs).
 * - process.env.GEMINI_API_KEY -> env.GEMINI_API_KEY (Pages secret).
 * - CORS: single Netlify origin -> allow-list (Netlify + Pages origins).
 *
 * Bindings required on the Pages project:
 * - NOVA_DB: D1 database with table jobs (id TEXT PRIMARY KEY, data TEXT).
 * - GEMINI_API_KEY: secret, re-entered (cannot be read out of Netlify).
 * - ASSETS: automatic in Advanced Mode (static files).
 *
 * Closeout Rev 3 (24 Nov 2026, approved plan; implementation
 * authorized, no commit/push/deploy): P2 unknown-API 404 +
 * Vary: Origin; P3 1 MB record-size guard (-> 413); P4 atomic
 * INSERT OR IGNORE job creation; P5 read-once Gemini body
 * parsing. P1 (Gemini access) remains gated on the user's
 * billing/quota verification and security decision.
 *
 * Phase 3 retirement (25 Nov 2026, Rev 2 §4.1): the motion routes
 * above (/api/motion-generate, /api/motion-status) and the verbatim
 * Wan 503 are RETIRED — the "Contract preserved exactly" paragraph
 * no longer holds for them. The frontend now uses POST /api/generate
 * + GET /api/status, whose contract is defined by the Phase 3 design
 * (see the PHASE 3 header below). /api/gemini is untouched.
 */

// ---------------------------------------------------------------- CORS

// Round 3 (reviewer re-review verdict, 27 Nov 2026 §2): the five
// non-commercial purposes are imported from the single shared module
// gpu-cloud/src/api-server/non-commercial-purposes.js — the same list
// the API-side activation.js imports. The Worker previously held its
// own Set literal of the same five strings; two identical copies can
// drift. There is now one literal in the repo. The shared module has
// no dependencies, so it loads in the Workers runtime.
import { NON_COMMERCIAL_PURPOSES } from "./gpu-cloud/src/api-server/non-commercial-purposes.js";

// Pull model (design v1, 28 Nov 2026): the checkpoint is the server-side
// pinned value — a payload checkpoint is ignored. Imported from the same
// single shared module the API-side code uses (gpu-cloud/src/phase6/
// resource-profiles.js), so the Worker and the poller can never disagree
// about which checkpoint a job renders with.
import { CHECKPOINT_SHA256 } from "./gpu-cloud/src/phase6/resource-profiles.js";

const ALLOWED_ORIGINS = [
  "https://nova-ai-studio-5r8o.netlify.app",
  "https://nova-ai-studio-cp5.pages.dev"
];

function corsHeaders(request, allowHeaders, allowMethods) {
  const headers = {
    "Content-Type": "application/json",
    "Vary": "Origin",
    // Phase 3, Rev 2 §12.1: security headers on all API responses.
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Access-Control-Allow-Headers": allowHeaders,
    "Access-Control-Allow-Methods": allowMethods
  };
  const origin = request.headers.get("Origin") || "";
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

// -------------------------------------------------------------- Crypto

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(Math.floor(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// Constant-time byte comparison (Workers has no timingSafeEqual).
function timingSafeEqual(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function tokenMatches(token, storedHash) {
  if (
    typeof token !== "string" ||
    typeof storedHash !== "string"
  ) {
    return false;
  }
  const suppliedHash = hexToBytes(await sha256Hex(token));
  const expectedHash = hexToBytes(storedHash);
  return timingSafeEqual(suppliedHash, expectedHash);
}

// --------------------------------------------------------- Job store
// D1 adapter. Same interface as the Netlify Blobs adapter
// (netlify/functions/lib/nova-job-store.js): validJobId, getJob,
// createJob (create-if-absent), updateJob (read-modify-write,
// stamps updatedAt). D1 is strongly consistent, so the 7-9 s
// Blobs read-after-write lag class does not apply here.

const JOB_ID_RE = /^nova-job-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validJobId(id) {
  return typeof id === "string" && JOB_ID_RE.test(id);
}

// Closeout P3: D1's row limit is 2,000,000 bytes. Guard at 1 MB —
// far above real records (~700 bytes) with headroom for the id
// and JSON overhead — so an oversized record is rejected with a
// clear 413 before INSERT/UPDATE, never a 500 from D1.
const MAX_JOB_RECORD_BYTES = 1000000;

function checkRecordSize(job) {
  const bytes = new TextEncoder().encode(JSON.stringify(job)).length;
  if (bytes > MAX_JOB_RECORD_BYTES) {
    const error = new Error(
      "The production record exceeds the allowed size."
    );
    error.code = "RECORD_TOO_LARGE";
    throw error;
  }
}

function createJobStore(db) {
  async function getJob(jobId) {
    if (!validJobId(jobId)) {
      return null;
    }
    const row = await db
      .prepare("SELECT data FROM jobs WHERE id = ?")
      .bind(jobId)
      .first();
    if (!row) {
      return null;
    }
    return JSON.parse(row.data);
  }

  async function createJob(job) {
    if (!job || !validJobId(job.id)) {
      throw new Error("Invalid NOVA job record.");
    }

    // Closeout P3: reject oversized records before any write.
    checkRecordSize(job);

    // Closeout P4: atomic create-if-absent. A single INSERT OR IGNORE
    // plus a re-read replaces the old check-then-act, so concurrent
    // duplicate creates cannot 500 on the primary-key constraint.
    // meta.changes: 1 = inserted, 0 = ignored (row already existed).
    // If meta is unavailable, `created` is null — informational only;
    // the handler reads result.job + the token check, never `created`.
    const result = await db
      .prepare("INSERT OR IGNORE INTO jobs (id, data) VALUES (?, ?)")
      .bind(job.id, JSON.stringify(job))
      .run();

    const changes =
      result && result.meta && typeof result.meta.changes === "number"
        ? result.meta.changes
        : null;

    const stored = await getJob(job.id);
    if (!stored) {
      throw new Error("NOVA could not save the production job.");
    }

    return {
      created: changes === null ? null : changes === 1,
      job: stored
    };
  }

  async function updateJob(jobId, updater) {
    if (!validJobId(jobId) || typeof updater !== "function") {
      throw new Error("Invalid job update request.");
    }

    const current = await getJob(jobId);
    if (!current) {
      return null;
    }

    const updated = updater(current);
    if (!updated || updated.id !== jobId) {
      throw new Error("The updated job record is invalid.");
    }

    updated.updatedAt = new Date().toISOString();

    // Closeout P3: the guard lives in the store layer, so it
    // protects every writer, present and future.
    checkRecordSize(updated);

    await db
      .prepare("UPDATE jobs SET data = ? WHERE id = ?")
      .bind(JSON.stringify(updated), jobId)
      .run();

    return updated;
  }

  return { validJobId, getJob, createJob, updateJob };
}

// -------------------------------------------------------------- Gemini
// From netlify/functions/gemini.js (v1 handler -> fetch handler).
// Logic, validation, model, status codes and messages unchanged.

async function handleGemini(request, env) {
  const headers = corsHeaders(request, "Content-Type", "POST, OPTIONS");

  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response("", { status: 204, headers });
  }

  if (request.method !== "POST") {
    return respond(405, { error: "Only POST requests are allowed." });
  }

  try {
    const apiKey = env.GEMINI_API_KEY;

    if (!apiKey) {
      return respond(500, { error: "AI service is not configured." });
    }

    const text = await request.text();
    const body = JSON.parse(text || "{}");
    const prompt = typeof body.prompt === "string"
      ? body.prompt.trim()
      : "";

    if (!prompt) {
      return respond(400, { error: "Please enter a writing prompt." });
    }

    if (prompt.length > 4000) {
      return respond(400, {
        error: "Your prompt is too long. Maximum is 4,000 characters."
      });
    }

    // Gemini fix (25 Nov 2026 — see gpu-cloud/docs/nova-gemini-fix-2026-11-25.md).
    // gemini-3.8-flash is unusable: Google returned 503 "high demand"
    // or hung past 60 s on 3 of 3 live attempts. gemini-3.5-flash with
    // NEXORA's exact request shape succeeded 3 of 3 live. NEXORA's
    // thinkingConfig does NOT transfer to 3.8-flash (400
    // INVALID_ARGUMENT: MINIMAL unsupported there), so the model and
    // the shape change together — never one without the other.
    const GEMINI_MODEL = "gemini-3.8-flash";
    // 28 s deadline: Google's successful replies took 5–23 s live;
    // 28 s sits inside the ~30 s practical browser/proxy ceiling (the
    // v6 router draft's verified reasoning). Without a timeout the
    // worker hangs as long as Google does — the live site was observed
    // answering nothing at all for 60 s+ on 25 Nov.
    const GEMINI_TIMEOUT_MS = 28000;

    let response;
    let responseText;
    const startedAt = Date.now();

    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify({
            contents: [{
              parts: [{ text: prompt }]
            }],
            generationConfig: {
              maxOutputTokens: 1500
            }
          }),
          signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
        }
      );

      // Closeout P5: read the body ONCE as text, then parse the saved
      // text. response.json() consumes the body, so a json()-then-
      // text() fallback is unsafe — a failed parse could leave
      // response.text() failing too.
      responseText = await response.text();

      console.info("Gemini upstream response:", JSON.stringify({
        model: GEMINI_MODEL,
        status: response.status,
        ok: response.ok,
        elapsedMs: Date.now() - startedAt
      }));

    } catch (fetchError) {
      console.error("Gemini upstream fetch failure:", JSON.stringify({
        model: GEMINI_MODEL,
        errorName: fetchError?.name ?? "Unknown",
        errorMessage: fetchError?.message ?? "No message",
        elapsedMs: Date.now() - startedAt
      }));

      return respond(502, {
        error: "Gemini is temporarily unavailable. Please try again in a few minutes."
      });
    }

    if (!response.ok) {
      console.error("Gemini API error:", response.status, responseText.slice(0, 500));
      // 429 / 5xx are temporary (overload, rate limit) — say so
      // instead of the generic failure message (v6 router wording).
      if (response.status === 429 || response.status >= 500) {
        return respond(502, {
          error: "Gemini is temporarily unavailable. Please try again in a few minutes."
        });
      }
      return respond(502, {
        error: "The AI service could not complete your request. Please try again."
      });
    }

    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      console.error("Gemini API returned invalid JSON.");
      return respond(502, {
        error: "The AI service could not complete your request. Please try again."
      });
    }

    const candidate = result.candidates?.[0];
    const generatedText = candidate?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!generatedText) {
      // Log the finish reason (NEXORA's distinction): MAX_TOKENS means
      // the model spent its budget thinking instead of answering.
      console.error(
        "Gemini API returned an empty response. Finish reason:",
        candidate?.finishReason ?? "unknown"
      );
      return respond(502, {
        error: "The AI returned an empty response. Please try again."
      });
    }

    return respond(200, { text: generatedText });

  } catch (error) {
    console.error("Function error:", error);

    return respond(500, {
      error: "Something went wrong. Please try again."
    });
  }
}

// ------------------------------------------- Workers AI image endpoint
// Phase 1 (28 Nov 2026, Claude ruling + Claude Phase 1 code): isolated
// POST /api/ai/image (generate) + GET /api/ai/image?key=... (retrieve).
// Owner-only (valid X-NOVA-OWNER-TOKEN) + licence mirror satisfied;
// fail closed on every path. FLUX.1-schnell, 4 steps, prompt 3-500
// chars, 60 neurons est/image, internal daily cap 6000 (best-effort
// R2 counter, not atomic). Free tier only: any inference failure is a
// generic 503, never a paid fallback. Images land in nova-clips under
// ai-images/<day>/<uuid>; retrieval is an owner-gated 302 to a
// 15-minute presigned GET URL (the same pattern as GET /api/download).
// The gate below mirrors the POST /api/generate checks
// (verifyOwnerToken + licenceMirrorSatisfied) without touching that
// handler: the video pipeline is unchanged.

const AI_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const AI_IMAGE_STEPS = 4;
const AI_IMAGE_MAX_BODY = 2048; // bytes
const AI_IMAGE_MAX_PROMPT = 500; // chars
const AI_IMAGE_EST_NEURONS = 60; // conservative per-image estimate (verify vs pricing page)
const AI_IMAGE_NOVA_DAILY_CAP = 6000; // internal cap, not Cloudflare-enforced
const AI_IMAGE_KEY_RE = /^ai-images\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$/;

function aiImageHeaders(request) {
  return {
    ...corsHeaders(request, "Content-Type, X-NOVA-OWNER-TOKEN", "GET, POST, OPTIONS"),
    "cache-control": "no-store",
  };
}

// Shared gate for the image endpoints: owner-only + licence mirror.
// Returns null when allowed, or the denial Response when rejected.
async function aiImageGateDenied(request, env) {
  const respond = (status, data) =>
    new Response(JSON.stringify(data), {
      status,
      headers: aiImageHeaders(request),
    });
  const ownerCheck = verifyOwnerToken(
    env,
    request.headers.get("X-NOVA-OWNER-TOKEN") || ""
  );
  if (!ownerCheck.ok) {
    if (ownerCheck.reason === "not-configured") {
      return respond(500, { error: "service_misconfigured" });
    }
    return respond(401, { error: "forbidden" });
  }
  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, { error: "service_misconfigured" });
  }
  if (!(await licenceMirrorSatisfied(db, CHECKPOINT_SHA256))) {
    return respond(403, { error: "licence-undetermined" });
  }
  return null;
}

async function handleAiImage(request, env) {
  const headers = aiImageHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, { error: "Only POST requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;

  if (!env.AI || !env.CLIPS) {
    return respond(503, { error: "inference_unavailable" });
  }

  // Validate size and prompt.
  const len = Number(request.headers.get("content-length") || 0);
  if (len > AI_IMAGE_MAX_BODY) {
    return respond(413, { error: "request_too_large" });
  }
  let body;
  try {
    const raw = await request.text();
    if (raw.length > AI_IMAGE_MAX_BODY) {
      return respond(413, { error: "request_too_large" });
    }
    body = JSON.parse(raw);
  } catch {
    return respond(400, { error: "bad_request" });
  }
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  if (prompt.length < 3 || prompt.length > AI_IMAGE_MAX_PROMPT) {
    return respond(400, { error: "invalid_prompt" });
  }

  // Internal daily cap (best-effort counter in R2; not atomic, so it
  // is an estimate). The bucket's 1-day lifecycle expires the counter
  // naturally; a missing counter reads as 0.
  const day = new Date().toISOString().slice(0, 10);
  const usageKey = `usage/ai-nova-${day}.json`;
  let used = 0;
  try {
    const o = await env.CLIPS.get(usageKey);
    if (o) used = Number((await o.json()).neurons) || 0;
  } catch { /* treat as 0 */ }
  if (used + AI_IMAGE_EST_NEURONS > AI_IMAGE_NOVA_DAILY_CAP) {
    return respond(429, { error: "daily_cap_reached" });
  }

  // Inference. Any failure -> generic error. No fallback of any kind.
  let b64;
  try {
    const out = await env.AI.run(AI_IMAGE_MODEL, { prompt, steps: AI_IMAGE_STEPS });
    b64 = out?.image;
    if (typeof b64 !== "string" || !b64) throw new Error("empty");
  } catch {
    return respond(503, { error: "inference_unavailable" });
  }

  // base64 -> bytes, verify it is really an image.
  let bytes;
  try {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return respond(502, { error: "bad_inference_output" });
  }
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
  if (!isJpg && !isPng) return respond(502, { error: "bad_inference_output" });

  const key = `ai-images/${day}/${crypto.randomUUID()}.${isPng ? "png" : "jpg"}`;
  try {
    await env.CLIPS.put(key, bytes, {
      httpMetadata: { contentType: isPng ? "image/png" : "image/jpeg" },
    });
    await env.CLIPS.put(
      usageKey,
      JSON.stringify({ neurons: used + AI_IMAGE_EST_NEURONS }),
      { httpMetadata: { contentType: "application/json" } }
    );
  } catch {
    return respond(503, { error: "storage_unavailable" });
  }

  // Return only the key. Fetch it through GET /api/ai/image?key=...
  // (owner-gated, 302 to a 15-minute presigned GET URL).
  return respond(200, { ok: true, key });
}

// GET /api/ai/image?key=ai-images/<day>/<uuid>.(jpg|png): owner-gated
// retrieval. Same gate as generation; the key must match the image
// prefix exactly (no traversal, no other prefix). Returns a 302 to a
// 15-minute presigned GET URL — the same pattern as GET /api/download.
async function handleAiImageDownload(request, env) {
  const headers = aiImageHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, { error: "Only GET requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;

  const key = new URL(request.url).searchParams.get("key") || "";
  if (!AI_IMAGE_KEY_RE.test(key)) {
    return respond(400, { error: "invalid_key" });
  }
  const downloadUrl = await r2PresignedUrl(env, "GET", key, PULL_DOWNLOAD_URL_TTL_SEC);
  if (!downloadUrl) {
    return respond(503, { error: "storage_unavailable" });
  }
  return new Response(null, {
    status: 302,
    headers: { ...headers, Location: downloadUrl },
  });
}

// ------------------------------------------- Agnes provider (29 Nov 2026)
// Shina, 29 Nov ~06:57: "Lets use it then, connect it to nova and nexorq"
// [sic — NEXORA]. This block is the NOVA side only: explicit Agnes
// routes in the Pages Worker. No generic router, no fallback, no paid
// provider, no LTX pull-model change, no /api/generate change.
//
// Proven facts (agnes-proof-test-2026-11-28.md + wiki.agnes-ai.com,
// fetched 29 Nov 2026):
// - Direct API base https://apihub.agnes-ai.com, Bearer AGNES_API_KEY
//   (Pages secret, set by Shina's hand; the connector never releases
//   the raw key, so the Worker reads it only from env).
// - Image: POST /v1/images/generations, model agnes-image-2.5-flash,
//   {model, prompt, size: "1K"|"2K"|"3K"|"4K", ratio,
//   return_base64: true} -> {data: [{url, b64_json}]}. Synchronous;
//   docs recommend a 60-360s client timeout. Proof (URL form): 200 +
//   task_id, b64 empty, URL fetched NoSuchKey (not yet rendered) — the
//   URL form races. This block requests base64 so the bytes come back
//   in the response and nothing is fetched from a result host. If only
//   a URL comes back, it is RECORDED, never fetched.
// - Video: POST /v1/videos, model agnes-video-2.5-flash, {model,
//   prompt, seconds: "5", mode: "text", size: "720P",
//   aspect_ratio: "16:9"} -> {video_id, id/task_id}. Async: poll
//   GET /agnesapi?video_id=<id>&model_name=agnes-video-2.5-flash
//   until status completed/failed; completed carries top-level url.
//   Proof via the local service: 5s 16:9 720p, ~10 min in the free
//   queue (3x 503 queue-busy first), pix_fmt=yuv420p. Direct-API video
//   submit is NOT yet proven live — these routes implement the
//   documented shape; the first live call proves it.
// - 9:16 portrait has a known upstream rotation defect on 2.5-series
//   models: 16:9 only (3:4 also safe per the connector doc). 9:16 is
//   rejected at validation.
// - Pricing (docs): image 1K-4K and video 720P are $0 under the Angel
//   User Trial Price ("currently free for a limited time"). The trial
//   may end: any 402/billing refusal fails closed (502, no retry,
//   never a paid model or paid fallback).
//
// Authorization (Stage 1 updated report): TWO layers, both must pass
// for a submit:
//   (1) master env flag NOVA_AGNES_ENABLED === "true" (off by default;
//       absent or any other value = off). A Pages env change applies
//       only on redeploy, so the flag alone cannot disable immediately.
//   (2) owner-signed grant object in R2 (HMAC-SHA-256 with
//       NOVA_SIGNING_SECRET over the immutable scope), scoped to
//       provider/operation/max jobs/expiry, written only by the
//       owner-token grant route below, decremented (compare-and-swap
//       on the R2 etag) BEFORE dispatch. A refused submit still spends
//       its unit: the decrement happens before the upstream call, so a
//       queue-busy 503 consumes one grant unit. Size grants accordingly.
//   Status reads need the owner gate only (no flag, no grant): reads
//   spend nothing and are needed for manual checks. Grant issuance
//   needs the owner gate only: a grant is inert while the flag is off.
// Job records: R2 JSON under providers/agnes/jobs/<id>.json. The intent
// is written BEFORE the submit with a conditional put
// (onlyIf: {etagDoesNotExist: true}); no submit retries; a timeout
// leaves the job "unknown, manual check" (pollable again — unknown is
// NOT terminal). NOTE: Miniflare 4.20260730.0 does NOT enforce
// etagDoesNotExist and swallows etagMatches failures — the CAS paths
// rest on real-R2 semantics (see worker-agnes.test.mjs header); the
// live test is the real proof. Polling is client-driven: the status route polls
// upstream at most once per 10 s, at most 120 polls, only while the job
// is younger than 24 h. No Worker loops, no cron touch.
// Output fetch: the result-host allowlist starts EMPTY, so completed
// outputs are RECORDED (result_url) and never fetched or saved by the
// Worker — except Agnes IMAGES, which arrive as base64 in the submit
// response itself (no result-host fetch involved) and are stored in R2
// under providers/agnes/images/<day>/<uuid>.png, retrievable through
// the owner-gated download route below. A completed VIDEO can be saved
// only after an owner-authorised live call reveals its result host and
// the allowlist is extended — until then the owner opens the recorded
// result_url in their own browser.

const AGNES_API_BASE = "https://apihub.agnes-ai.com";
const AGNES_IMAGE_MODEL = "agnes-image-2.5-flash";
const AGNES_VIDEO_MODEL = "agnes-video-2.5-flash";
const AGNES_MAX_BODY = 2048; // bytes, submit/grant bodies
const AGNES_MAX_PROMPT = 500; // chars, same as the Phase 1 image endpoint
const AGNES_IMAGE_TIMEOUT_MS = 28000; // inside the ~30 s practical ceiling, as Gemini
const AGNES_VIDEO_SUBMIT_TIMEOUT_MS = 28000;
const AGNES_VIDEO_POLL_TIMEOUT_MS = 10000;
const AGNES_MIN_POLL_INTERVAL_MS = 10000;
const AGNES_MAX_POLL_ATTEMPTS = 120;
const AGNES_MAX_JOB_AGE_MS = 24 * 60 * 60 * 1000;
const AGNES_GRANT_MAX_JOBS = 50;
const AGNES_GRANT_MIN_EXPIRY_SEC = 300;
const AGNES_GRANT_MAX_EXPIRY_SEC = 7 * 24 * 60 * 60;
const AGNES_IMAGE_RATIOS = ["1:1", "3:4", "4:3", "16:9", "2:3", "3:2", "21:9"];
const AGNES_VIDEO_ASPECTS = ["16:9", "3:4"];
const AGNES_JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGNES_IMAGE_KEY_RE = /^providers\/agnes\/images\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg)$/;

function agnesHeaders(request) {
  return {
    ...corsHeaders(request, "Content-Type, X-NOVA-OWNER-TOKEN", "GET, POST, OPTIONS"),
    "cache-control": "no-store",
  };
}

function agnesEnabled(env) {
  return env.NOVA_AGNES_ENABLED === "true";
}

function agnesJobKey(jobId) {
  return `providers/agnes/jobs/${jobId}.json`;
}

function agnesGrantKey(grantId) {
  return `providers/agnes/grants/${grantId}.json`;
}

// Parse a JSON body the same way the Phase 1 image handler does:
// size guard first, then one text read, then one parse. Returns
// { body } or { error: "bad_request" | "request_too_large" }.
async function agnesParseBody(request, maxBytes) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > maxBytes) return { error: "request_too_large" };
  let body;
  try {
    const raw = await request.text();
    if (raw.length > maxBytes) return { error: "request_too_large" };
    body = JSON.parse(raw);
  } catch {
    return { error: "bad_request" };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "bad_request" };
  }
  return { body };
}

function agnesValidPrompt(prompt) {
  return typeof prompt === "string" && prompt.trim().length >= 3 && prompt.trim().length <= AGNES_MAX_PROMPT;
}

// --- Grants -------------------------------------------------------
// Canonical string for the grant HMAC. Covers the IMMUTABLE scope
// only: `remaining` changes on every consumption, so it is NOT signed
// — the counter is protected by the compare-and-swap write (etag
// match), not by the signature. Residual risk, stated plainly: anyone
// with direct R2 write access could reset the counter; only the Worker
// holds R2 credentials, the same residual as the account-wide D1 token
// scope (NEXORA scope ruling, Option A).
function agnesGrantCanonical(grant) {
  return [
    "agnes-grant-v1",
    grant.grantId,
    "agnes",
    grant.operation,
    String(grant.maxJobs),
    grant.expiresAt,
    grant.issuedAt,
  ].join("\n");
}

async function verifyAgnesGrant(env, grant) {
  if (!grant || grant.version !== 1 || grant.provider !== "agnes") {
    return { ok: false, error: "grant_invalid" };
  }
  if (typeof grant.grantId !== "string" || !AGNES_JOB_ID_RE.test(grant.grantId)) {
    return { ok: false, error: "grant_invalid" };
  }
  if (!["image", "video", "both"].includes(grant.operation)) {
    return { ok: false, error: "grant_invalid" };
  }
  if (!Number.isInteger(grant.maxJobs) || grant.maxJobs < 1 || grant.maxJobs > AGNES_GRANT_MAX_JOBS) {
    return { ok: false, error: "grant_invalid" };
  }
  if (!Number.isInteger(grant.remaining) || grant.remaining < 0 || grant.remaining > grant.maxJobs) {
    return { ok: false, error: "grant_invalid" };
  }
  if (typeof grant.expiresAt !== "string" || Number.isNaN(Date.parse(grant.expiresAt))) {
    return { ok: false, error: "grant_invalid" };
  }
  if (typeof grant.issuedAt !== "string" || Number.isNaN(Date.parse(grant.issuedAt))) {
    return { ok: false, error: "grant_invalid" };
  }
  if (typeof grant.signature !== "string" || !/^[0-9a-f]{64}$/.test(grant.signature)) {
    return { ok: false, error: "grant_invalid" };
  }
  const secrets = [env.NOVA_SIGNING_SECRET, env.NOVA_SIGNING_SECRET_PREVIOUS].filter(
    (s) => typeof s === "string" && s.length > 0
  );
  if (secrets.length === 0) return { ok: false, error: "grant_invalid" };
  const canonical = agnesGrantCanonical(grant);
  const presented = new TextEncoder().encode(grant.signature.toLowerCase());
  for (const secret of secrets) {
    const expected = await hmacSha256Hex(secret, canonical);
    if (timingSafeEqual(new TextEncoder().encode(expected), presented)) {
      if (Date.parse(grant.expiresAt) <= Date.now()) {
        return { ok: false, error: "grant_expired" };
      }
      return { ok: true };
    }
  }
  return { ok: false, error: "grant_invalid" };
}

function isR2PreconditionError(err) {
  return /precondition|412|etag/i.test(String((err && err.message) || err || ""));
}

// Decrement a grant BEFORE dispatch (compare-and-swap on the R2 etag,
// up to 3 attempts). Returns { ok: true, grant } or
// { ok: false, error }. A refused submit still spends its unit.
async function consumeAgnesGrant(env, grantId, operation) {
  if (typeof grantId !== "string" || !AGNES_JOB_ID_RE.test(grantId)) {
    return { ok: false, error: "grant_not_found" };
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const obj = await env.CLIPS.get(agnesGrantKey(grantId));
    if (!obj) return { ok: false, error: "grant_not_found" };
    let grant;
    try {
      grant = await obj.json();
    } catch {
      return { ok: false, error: "grant_invalid" };
    }
    const verified = await verifyAgnesGrant(env, grant);
    if (!verified.ok) return { ok: false, error: verified.error };
    if (grant.operation !== "both" && grant.operation !== operation) {
      return { ok: false, error: "grant_operation_mismatch" };
    }
    if (grant.remaining <= 0) return { ok: false, error: "grant_exhausted" };
    const next = { ...grant, remaining: grant.remaining - 1 };
    try {
      await env.CLIPS.put(agnesGrantKey(grantId), JSON.stringify(next), {
        httpMetadata: { contentType: "application/json" },
        onlyIf: { etagMatches: obj.etag },
      });
      return { ok: true, grant: next };
    } catch (err) {
      if (isR2PreconditionError(err)) continue; // lost the race; re-read and retry
      throw err;
    }
  }
  return { ok: false, error: "grant_unavailable" };
}

function grantErrorStatus(error) {
  if (error === "grant_not_found") return 404;
  if (error === "grant_exhausted") return 409;
  if (error === "grant_unavailable") return 503;
  return 403; // grant_invalid, grant_expired, grant_operation_mismatch
}

// Spend one grant unit for a submit. Returns { ok: true, grant } or
// { ok: false, status, error }. Call only after the request body has
// validated — a malformed request must not burn a unit.
async function agnesSpendGrant(env, operation, grantId) {
  if (typeof grantId !== "string" || !AGNES_JOB_ID_RE.test(grantId)) {
    return { ok: false, status: 400, error: "invalid_grant_id" };
  }
  const consumed = await consumeAgnesGrant(env, grantId, operation);
  if (!consumed.ok) {
    return { ok: false, status: grantErrorStatus(consumed.error), error: consumed.error };
  }
  return { ok: true, grant: consumed.grant };
}

// --- Job records --------------------------------------------------
function newAgnesJob({ operation, grantId, prompt, extra }) {
  const now = new Date().toISOString();
  return {
    version: 1,
    provider: "agnes",
    operation,
    jobId: crypto.randomUUID(),
    grantId,
    prompt,
    ...extra,
    status: "submitted",
    upstreamTaskId: null,
    upstreamVideoId: null,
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
}

async function agnesPutJob(env, job) {
  job.updatedAt = new Date().toISOString();
  await env.CLIPS.put(agnesJobKey(job.jobId), JSON.stringify(job), {
    httpMetadata: { contentType: "application/json" },
  });
}

async function agnesGetJob(env, jobId) {
  if (typeof jobId !== "string" || !AGNES_JOB_ID_RE.test(jobId)) return null;
  const obj = await env.CLIPS.get(agnesJobKey(jobId));
  if (!obj) return null;
  try {
    const job = await obj.json();
    if (!job || job.provider !== "agnes") return null;
    return job;
  } catch {
    return null;
  }
}

// --- Grant issuance -----------------------------------------------
// POST /api/p/agnes/grant — owner-only (aiImageGateDenied). The master
// flag is NOT required: a grant is inert while the flag is off.
async function handleAgnesGrant(request, env) {
  const headers = agnesHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, { error: "Only POST requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;

  if (!env.NOVA_SIGNING_SECRET) {
    return respond(500, { error: "service_misconfigured" });
  }
  if (!env.CLIPS) {
    return respond(503, { error: "storage_unavailable" });
  }

  const parsed = await agnesParseBody(request, AGNES_MAX_BODY);
  if (parsed.error) {
    return respond(parsed.error === "request_too_large" ? 413 : 400, { error: parsed.error });
  }
  const body = parsed.body;

  const operation = body.operation === undefined ? "both" : body.operation;
  if (!["image", "video", "both"].includes(operation)) {
    return respond(400, { error: "invalid_operation" });
  }
  const maxJobs = body.maxJobs === undefined ? 5 : body.maxJobs;
  if (!Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > AGNES_GRANT_MAX_JOBS) {
    return respond(400, { error: "invalid_max_jobs" });
  }
  const expiresInSec = body.expiresInSec === undefined ? 3600 : body.expiresInSec;
  if (
    !Number.isInteger(expiresInSec) ||
    expiresInSec < AGNES_GRANT_MIN_EXPIRY_SEC ||
    expiresInSec > AGNES_GRANT_MAX_EXPIRY_SEC
  ) {
    return respond(400, { error: "invalid_expiry" });
  }

  const now = Date.now();
  const grant = {
    version: 1,
    provider: "agnes",
    grantId: crypto.randomUUID(),
    operation,
    maxJobs,
    remaining: maxJobs,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiresInSec * 1000).toISOString(),
    signature: "",
  };
  grant.signature = await hmacSha256Hex(env.NOVA_SIGNING_SECRET, agnesGrantCanonical(grant));
  try {
    await env.CLIPS.put(agnesGrantKey(grant.grantId), JSON.stringify(grant), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagDoesNotExist: true },
    });
  } catch (err) {
    if (isR2PreconditionError(err)) return respond(409, { error: "grant_exists" });
    return respond(503, { error: "storage_unavailable" });
  }
  return respond(200, {
    ok: true,
    grant_id: grant.grantId,
    operation: grant.operation,
    remaining: grant.remaining,
    expires_at: grant.expiresAt,
  });
}

// --- Image submit -------------------------------------------------
// POST /api/p/agnes/image/submit — owner gate + master flag + grant,
// then one synchronous upstream call (base64 form). The image bytes
// come back in the response, so no result host is ever fetched.
async function handleAgnesImageSubmit(request, env) {
  const headers = agnesHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, { error: "Only POST requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;
  if (!agnesEnabled(env)) {
    return respond(503, { error: "agnes_disabled" });
  }

  const parsed = await agnesParseBody(request, AGNES_MAX_BODY);
  if (parsed.error) {
    return respond(parsed.error === "request_too_large" ? 413 : 400, { error: parsed.error });
  }
  const body = parsed.body;
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!agnesValidPrompt(prompt)) {
    return respond(400, { error: "invalid_prompt" });
  }
  const size = body.size === undefined ? "1K" : body.size;
  if (!["1K", "2K", "3K", "4K"].includes(size)) {
    return respond(400, { error: "invalid_size" });
  }
  const ratio = body.ratio === undefined ? "1:1" : body.ratio;
  if (!AGNES_IMAGE_RATIOS.includes(ratio)) {
    return respond(400, { error: "invalid_ratio" });
  }

  if (!env.AGNES_API_KEY) {
    return respond(500, { error: "agnes_not_configured" });
  }
  if (!env.CLIPS) {
    return respond(503, { error: "storage_unavailable" });
  }

  const spent = await agnesSpendGrant(env, "image", body.grant_id);
  if (!spent.ok) return respond(spent.status, { error: spent.error });

  const job = newAgnesJob({
    operation: "image",
    grantId: spent.grant.grantId,
    prompt,
    extra: { size, ratio },
  });
  try {
    await env.CLIPS.put(agnesJobKey(job.jobId), JSON.stringify(job), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagDoesNotExist: true },
    });
  } catch (err) {
    if (isR2PreconditionError(err)) return respond(409, { error: "job_exists" });
    return respond(503, { error: "storage_unavailable" });
  }

  let upstreamStatus = null;
  let upstreamText = "";
  try {
    const startedAt = Date.now();
    const res = await fetch(`${AGNES_API_BASE}/v1/images/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.AGNES_API_KEY}`,
      },
      body: JSON.stringify({
        model: AGNES_IMAGE_MODEL,
        prompt,
        size,
        ratio,
        return_base64: true,
      }),
      signal: AbortSignal.timeout(AGNES_IMAGE_TIMEOUT_MS),
    });
    upstreamStatus = res.status;
    upstreamText = await res.text();
    console.info("Agnes image upstream response:", JSON.stringify({
      status: res.status,
      ok: res.ok,
      elapsedMs: Date.now() - startedAt,
    }));
  } catch (fetchError) {
    // Timeout or network failure: the job is "unknown, manual check".
    // No retry — a retry could double-spend the grant and the upstream
    // call may still have completed.
    job.status = "unknown";
    job.error = "upstream_timeout";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }

  job.upstreamStatus = upstreamStatus;
  if (upstreamStatus === 402) {
    // Billing refusal: the free trial may have ended. Fail closed.
    job.status = "failed";
    job.error = "agnes_billing";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }
  if (upstreamStatus === 503) {
    job.status = "failed";
    job.error = "agnes_queue_busy";
    await agnesPutJob(env, job);
    return respond(503, { error: "agnes_queue_busy" });
  }
  if (upstreamStatus < 200 || upstreamStatus >= 300) {
    job.status = "failed";
    job.error = "agnes_upstream_error";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }

  let result;
  try {
    result = JSON.parse(upstreamText);
  } catch {
    job.status = "failed";
    job.error = "agnes_bad_response";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }
  const datum = Array.isArray(result?.data) ? result.data[0] : null;
  if (typeof datum?.task_id === "string") job.upstreamTaskId = datum.task_id;
  if (typeof result?.id === "string") job.upstreamTaskId = result.id;
  if (typeof result?.task_id === "string") job.upstreamTaskId = result.task_id;

  const b64 = typeof datum?.b64_json === "string" ? datum.b64_json : "";
  if (b64) {
    let bytes;
    try {
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch {
      job.status = "failed";
      job.error = "agnes_bad_response";
      await agnesPutJob(env, job);
      return respond(502, { error: "agnes_unavailable" });
    }
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
    const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
    if (!isPng && !isJpg) {
      job.status = "failed";
      job.error = "agnes_bad_response";
      await agnesPutJob(env, job);
      return respond(502, { error: "agnes_unavailable" });
    }
    const day = new Date().toISOString().slice(0, 10);
    const key = `providers/agnes/images/${day}/${crypto.randomUUID()}.${isPng ? "png" : "jpg"}`;
    try {
      await env.CLIPS.put(key, bytes, {
        httpMetadata: { contentType: isPng ? "image/png" : "image/jpeg" },
      });
    } catch {
      job.status = "failed";
      job.error = "storage_unavailable";
      await agnesPutJob(env, job);
      return respond(503, { error: "storage_unavailable" });
    }
    job.status = "completed";
    job.r2Key = key;
    job.saved = true;
    await agnesPutJob(env, job);
    return respond(200, {
      ok: true,
      job_id: job.jobId,
      operation: "image",
      status: "completed",
      key,
    });
  }

  // URL-only response (the form the 28 Nov proof saw): record the URL,
  // never fetch it — the result-host allowlist is empty.
  if (typeof datum?.url === "string" && datum.url) {
    job.status = "completed_unverified";
    job.resultUrl = datum.url;
    await agnesPutJob(env, job);
    return respond(200, {
      ok: true,
      job_id: job.jobId,
      operation: "image",
      status: "completed_unverified",
      result_url: datum.url,
      saved: false,
    });
  }

  job.status = "failed";
  job.error = "agnes_bad_response";
  await agnesPutJob(env, job);
  return respond(502, { error: "agnes_unavailable" });
}

// --- Image status -------------------------------------------------
// GET /api/p/agnes/image/status?id=<jobId> — owner gate only. No
// upstream image poll endpoint exists in the official docs, so the
// stored record IS the status.
async function handleAgnesImageStatus(request, env) {
  const headers = agnesHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, { error: "Only GET requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;
  if (!env.CLIPS) {
    return respond(503, { error: "storage_unavailable" });
  }

  const jobId = new URL(request.url).searchParams.get("id") || "";
  const job = await agnesGetJob(env, jobId);
  if (!job || job.operation !== "image") {
    return respond(404, { error: "job_not_found" });
  }
  return respond(200, { ok: true, job, polled: false });
}

// --- Image download -----------------------------------------------
// GET /api/p/agnes/image/download?key=providers/agnes/images/<day>/<uuid>.(png|jpg)
// Owner-gated 302 to a 15-minute presigned GET URL — the same pattern
// as GET /api/ai/image. The key must match the Agnes images prefix
// exactly (no traversal, no other prefix).
async function handleAgnesImageDownload(request, env) {
  const headers = agnesHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, { error: "Only GET requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;

  const key = new URL(request.url).searchParams.get("key") || "";
  if (!AGNES_IMAGE_KEY_RE.test(key)) {
    return respond(400, { error: "invalid_key" });
  }
  const downloadUrl = await r2PresignedUrl(env, "GET", key, PULL_DOWNLOAD_URL_TTL_SEC);
  if (!downloadUrl) {
    return respond(503, { error: "storage_unavailable" });
  }
  return new Response(null, {
    status: 302,
    headers: { ...headers, Location: downloadUrl },
  });
}

// --- Video submit -------------------------------------------------
// POST /api/p/agnes/video/submit — owner gate + master flag + grant,
// then one upstream task creation. Async: the job is "queued" and the
// client polls GET /api/p/agnes/video/status.
async function handleAgnesVideoSubmit(request, env) {
  const headers = agnesHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, { error: "Only POST requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;
  if (!agnesEnabled(env)) {
    return respond(503, { error: "agnes_disabled" });
  }

  const parsed = await agnesParseBody(request, AGNES_MAX_BODY);
  if (parsed.error) {
    return respond(parsed.error === "request_too_large" ? 413 : 400, { error: parsed.error });
  }
  const body = parsed.body;
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!agnesValidPrompt(prompt)) {
    return respond(400, { error: "invalid_prompt" });
  }
  const seconds = body.seconds === undefined ? 5 : Number(body.seconds);
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 12) {
    return respond(400, { error: "invalid_seconds" });
  }
  const aspectRatio = body.aspect_ratio === undefined ? "16:9" : body.aspect_ratio;
  if (!AGNES_VIDEO_ASPECTS.includes(aspectRatio)) {
    return respond(400, { error: "invalid_aspect_ratio" });
  }

  if (!env.AGNES_API_KEY) {
    return respond(500, { error: "agnes_not_configured" });
  }
  if (!env.CLIPS) {
    return respond(503, { error: "storage_unavailable" });
  }

  const spent = await agnesSpendGrant(env, "video", body.grant_id);
  if (!spent.ok) return respond(spent.status, { error: spent.error });

  const job = newAgnesJob({
    operation: "video",
    grantId: spent.grant.grantId,
    prompt,
    extra: { seconds, aspectRatio },
  });
  try {
    await env.CLIPS.put(agnesJobKey(job.jobId), JSON.stringify(job), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagDoesNotExist: true },
    });
  } catch (err) {
    if (isR2PreconditionError(err)) return respond(409, { error: "job_exists" });
    return respond(503, { error: "storage_unavailable" });
  }

  let upstreamStatus = null;
  let upstreamText = "";
  try {
    const startedAt = Date.now();
    const res = await fetch(`${AGNES_API_BASE}/v1/videos`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.AGNES_API_KEY}`,
      },
      body: JSON.stringify({
        model: AGNES_VIDEO_MODEL,
        prompt,
        seconds: String(seconds),
        mode: "text",
        size: "720P",
        aspect_ratio: aspectRatio,
      }),
      signal: AbortSignal.timeout(AGNES_VIDEO_SUBMIT_TIMEOUT_MS),
    });
    upstreamStatus = res.status;
    upstreamText = await res.text();
    console.info("Agnes video upstream response:", JSON.stringify({
      status: res.status,
      ok: res.ok,
      elapsedMs: Date.now() - startedAt,
    }));
  } catch (fetchError) {
    // Timeout or network failure: the job is "unknown, manual check".
    // No retry — the upstream call may still have created the task.
    job.status = "unknown";
    job.error = "upstream_timeout";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }

  job.upstreamStatus = upstreamStatus;
  if (upstreamStatus === 402) {
    job.status = "failed";
    job.error = "agnes_billing";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }
  if (upstreamStatus === 503) {
    job.status = "failed";
    job.error = "agnes_queue_busy";
    await agnesPutJob(env, job);
    return respond(503, { error: "agnes_queue_busy" });
  }
  if (upstreamStatus < 200 || upstreamStatus >= 300) {
    job.status = "failed";
    job.error = "agnes_upstream_error";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }

  let result;
  try {
    result = JSON.parse(upstreamText);
  } catch {
    job.status = "failed";
    job.error = "agnes_bad_response";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }
  const videoId = typeof result?.video_id === "string" ? result.video_id : "";
  if (!videoId) {
    job.status = "failed";
    job.error = "agnes_bad_response";
    await agnesPutJob(env, job);
    return respond(502, { error: "agnes_unavailable" });
  }
  job.status = "queued";
  job.upstreamVideoId = videoId;
  if (typeof result?.id === "string") job.upstreamTaskId = result.id;
  if (typeof result?.task_id === "string") job.upstreamTaskId = result.task_id;
  await agnesPutJob(env, job);
  return respond(202, {
    ok: true,
    job_id: job.jobId,
    operation: "video",
    status: "queued",
    video_id: videoId,
  });
}

// --- Video status -------------------------------------------------
// GET /api/p/agnes/video/status?id=<jobId> — owner gate only. Polls
// upstream at most once per 10 s, at most 120 polls, only while the job
// is younger than 24 h. Terminal / stale / capped / too-soon reads are
// served from the stored record with polled: false.
async function handleAgnesVideoStatus(request, env) {
  const headers = agnesHeaders(request);
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, { error: "Only GET requests are allowed." });
  }

  const denied = await aiImageGateDenied(request, env);
  if (denied) return denied;
  if (!env.CLIPS) {
    return respond(503, { error: "storage_unavailable" });
  }

  const jobId = new URL(request.url).searchParams.get("id") || "";
  const job = await agnesGetJob(env, jobId);
  if (!job || job.operation !== "video") {
    return respond(404, { error: "job_not_found" });
  }

  if (job.status === "completed" || job.status === "failed") {
    return respond(200, { ok: true, job, polled: false });
  }
  if (Date.now() - Date.parse(job.createdAt) > AGNES_MAX_JOB_AGE_MS) {
    return respond(200, { ok: true, job, polled: false, stale: true });
  }
  if (job.attempts >= AGNES_MAX_POLL_ATTEMPTS) {
    return respond(200, { ok: true, job, polled: false, poll_limit_reached: true });
  }
  if (job.polledAt && Date.now() - Date.parse(job.polledAt) < AGNES_MIN_POLL_INTERVAL_MS) {
    return respond(200, { ok: true, job, polled: false });
  }
  if (!job.upstreamVideoId) {
    // Submitted but never accepted upstream (e.g. the submit timed
    // out): nothing to poll. The record says "unknown, manual check".
    return respond(200, { ok: true, job, polled: false });
  }
  if (!env.AGNES_API_KEY) {
    return respond(200, { ok: true, job, polled: false });
  }

  // One upstream poll. The caller re-polls.
  job.attempts += 1;
  job.polledAt = new Date().toISOString();
  let upstreamStatus = null;
  let upstreamText = "";
  try {
    const pollUrl =
      `${AGNES_API_BASE}/agnesapi?video_id=${encodeURIComponent(job.upstreamVideoId)}` +
      `&model_name=${encodeURIComponent(AGNES_VIDEO_MODEL)}`;
    const res = await fetch(pollUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${env.AGNES_API_KEY}` },
      signal: AbortSignal.timeout(AGNES_VIDEO_POLL_TIMEOUT_MS),
    });
    upstreamStatus = res.status;
    upstreamText = await res.text();
  } catch (fetchError) {
    job.status = "unknown";
    job.error = "upstream_timeout";
    await agnesPutJob(env, job);
    return respond(200, { ok: true, job, polled: true });
  }

  job.upstreamStatus = upstreamStatus;
  if (upstreamStatus === 404) {
    job.status = "failed";
    job.error = "agnes_task_gone";
  } else if (upstreamStatus === 402) {
    job.status = "failed";
    job.error = "agnes_billing";
  } else if (upstreamStatus === 503) {
    job.error = "agnes_queue_busy"; // status unchanged: still queued/in_progress
  } else if (upstreamStatus < 200 || upstreamStatus >= 300) {
    job.error = "agnes_upstream_error";
  } else {
    let result = null;
    try {
      result = JSON.parse(upstreamText);
    } catch {
      result = null;
    }
    if (result && typeof result === "object") {
      if (typeof result.progress === "number") job.progress = result.progress;
      const upstreamState = typeof result.status === "string" ? result.status : "";
      if (upstreamState === "completed") {
        job.status = "completed";
        job.progress = 100;
        job.error = null;
        // The result host is NOT in the allowlist (empty), so the
        // video is recorded, never fetched or saved.
        if (typeof result.url === "string" && result.url) job.resultUrl = result.url;
      } else if (upstreamState === "failed") {
        job.status = "failed";
        job.error = "agnes_failed";
      } else if (upstreamState === "queued" || upstreamState === "in_progress") {
        job.status = upstreamState;
        job.error = null;
      }
      // Any other upstream status string leaves the stored status alone.
    } else {
      job.error = "agnes_bad_response";
    }
  }
  await agnesPutJob(env, job);
  return respond(200, { ok: true, job, polled: true });
}

// ------------------------------------------- Retired routes (25 Nov 2026)
// Rev 2 §4.1: /api/motion-generate and /api/motion-status are RETIRED.
// The frontend was retargeted in the same change (assets/js/main.js now
// posts to POST /api/generate and polls GET /api/status), so no live
// caller remains. Both paths now fall through to the "Unknown API path"
// 404 below. The old handlers (handleMotionGenerate, handleMotionStatus),
// their validation helpers (validPlan, validateImage, buildScenes) and
// the verbatim Wan 503 message (UNAVAILABLE_MESSAGE) were removed with
// them — the message is retired, not relocated: the Phase 3
// /api/generate path returns the honest capacity 503 (Rev 2 §4.2/§6.4)
// and never carries Wan wording (T31-ROUTES V10). The shared job-store
// layer (createJobStore / checkRecordSize) is retained: its record-size
// guard still protects the Phase 3 creation path (handleGenerate) and
// is still pinned by the closeout P3.5 source guard. /api/gemini is
// untouched.


// ====================================================== PHASE 3 (25 Nov 2026)
// Website Integration, Rev 2 as corrected by Rev 3–3.5 (FINAL CONSOLIDATED
// APPROVAL — "APPROVED — DESIGN ONLY"; implementation authorised by Shina
// 25 Nov 2026 17:14 WAT, code + tests only — no commit, push, deploy, live
// database writes, paid GPU dispatch, or production activation).
//
// SCOPE of this block: Worker/API + D1 core only.
// - POST /api/generate, GET /api/status, GET /api/download, GET /api/capacity,
//   GET /api/export/jobs, POST /api/retry, POST /internal/d1-apply,
//   GET /internal/d1-read, POST /internal/reconcile (GitHub Actions
//   scheduler route, 25 Nov 2026 — the live 15-minute trigger),
//   scheduled() (same reconciliation + 24h escalation, D1 side — kept as
//   a thin wrapper; NEVER fires on Pages, which has no cron triggers).
// - Worker-sole-D1-access (Rev 3 §C-1.1); canonical-request-v1 (Rev 3.1
//   §A-3.1.1 + Rev 3.2 §B-3.2.10); atomic rate limits (Rev 3 §C-1.6);
//   creation batch 2+N with footprint rule + creationToken (Rev 3.3 §C-3.3.1,
//   Rev 3.4 §C-3.4.1); per-index attempt-1 completeness (Rev 3.5 §C-3.5.1);
//   controlled-test mode only (Rev 3 §C-1.4); retention ENABLED, 30 days
//   (owner decision 25 Nov ~18:21 WAT, Q3 APPROVED — supersedes the
//   Rev 3.1 §A-3.1.3 disabled state: job_record_retention_enabled = true,
//   job_record_retention_days = 30).
// - The API process (gpu-cloud/src/api-server.js), the LTX executor, the
//   frontend, CSP remediation, and the About page are other workstreams'
//   files and are NOT touched here. Pull model (design v1, 28 Nov 2026):
//   the Worker IS the origin — it never calls the API process. The VM
//   poller long-polls GET /internal/jobs/next, renders via the existing
//   Kaggle executor, uploads the clip to R2, and posts the result to
//   POST /internal/jobs/:id/result. There is no NOVA_API_ORIGIN in this
//   model (unset at cutover, M6).
// - The old /api/motion-generate + /api/motion-status routes were RETIRED
//   25 Nov 2026 per Rev 2 §4.1, in the same change that retargeted the
//   frontend to /api/generate + /api/status (assets/js/main.js). The
//   verbatim Wan 503 message was retired with them. /api/gemini is untouched.
//
// Environment (deployment configuration, never hardcoded):
// - NOVA_API_SECRET: shared HMAC secret (current) — verifies API-process
//   calls to the Worker (POST /internal/d1-apply, /internal/licence-
//   record). NOVA_API_SECRET_PREVIOUS: previous secret during rotation
//   overlap. NOVA_SIGNING_SECRET (+ _PREVIOUS): signs the canonical
//   request (HMAC-SHA-256) for those same internal calls.
// - NOVA_POLLER_SECRET (+ NOVA_POLLER_SECRET_PREVIOUS) and
//   NOVA_POLLER_SIGNING_SECRET (+ _PREVIOUS): the SEPARATE two-secret
//   pair for the VM poller (key id poller-v1). Set on Pages at deploy
//   (M4); the VM-side value lives in the poller's home-directory config.
// - NOVA_R2_ACCOUNT_ID, NOVA_R2_ACCESS_KEY_ID, NOVA_R2_SECRET_ACCESS_KEY:
//   R2 S3 credentials for presigning (bucket nova-clips). Set at deploy
//   (M4). The VM never holds R2 credentials.
// - NOVA_PERSONAL_PRODUCTION_ACTIVATED / NOVA_PUBLIC_PRODUCTION_ACTIVATED
//   ("true"/"false"): Worker-side activation flags, set at deploy (M4)
//   to match the API host's activation.conf at cutover. Public stays
//   "false" (no permitted provider exists).
// - NOVA_API_MODE: "controlled-test" | "production" (default production).
//   NOVA_TEST_KEY: preview-only test credential (controlled-test mode only).
// - NOVA_IP_HASH_SALT: salt for keyed-hash IP storage (§14.3).
// - NOVA_JOB_RECORD_RETENTION_ENABLED ("true"/"false", default "false"),
//   NOVA_JOB_RECORD_RETENTION_DAYS (owner-confirmed "30" since 25 Nov ~18:21 WAT).

const PHASE3_MAX_BODY_BYTES = 16384; // Rev 2 §5.1: 16 KB -> 413
const PHASE3_GEN_LIMIT_PER_HOUR = 10; // Rev 2 §14.1 (provisional)
const PHASE3_POLL_LIMIT_PER_MIN = 60; // Rev 2 §14.1 (provisional)
const PHASE3_ACTIVE_JOB_CAP = 3; // Rev 2 §14.1 / Rev 3 §C-1.6
const PHASE3_RETENTION_CEILING_ROWS = 100000; // Rev 3.1 §A-3.1.4.2
const PHASE3_RETENTION_ALERT_ROWS = 10000; // Rev 3.1 §A-3.1.4.2
const PHASE3_RETENTION_ALERT_BYTES = 10 * 1024 * 1024;
const PHASE3_JOB_TIMEOUT_MS = 30 * 60 * 1000; // Rev 2 §6.3 video default
const PHASE3_ACK_WINDOW_MS = 60 * 1000; // Rev 3.1 §A-3.1.2.2 (API side)

// Pull model (design v1, 28 Nov 2026) — Worker-pull constants. The Worker
// is the origin; the VM poller long-polls GET /internal/jobs/next and the
// API process is never called. There is no NOVA_API_ORIGIN in this model
// (unset at cutover, M6); any remaining reference to it is dead code and
// was removed with the push-model call path.
const PULL_POLL_HOLD_MS_DEFAULT = 30000; // long-poll hold (§3.2)
const PULL_POLL_HOLD_MS_MAX = 30000;
const PULL_POLL_RECHECK_MS = 2000; // re-check interval inside a hold
const PULL_LEASE_MS = 15 * 60 * 1000; // claim lease (15 min)
const PULL_HEARTBEAT_MS = 5 * 60 * 1000; // poller heartbeat interval
const PULL_HEARTBEAT_STALE_MS = 15 * 60 * 1000; // watchdog: heartbeat older than this is stale
const PULL_MAX_ATTEMPTS = 3; // claims before dead-letter
const PULL_JOB_EXPIRY_MS = 24 * 60 * 60 * 1000; // queued job expires after 24 h
const PULL_UPLOAD_URL_TTL_SEC = 12 * 60 * 60; // presigned PUT expiry (12 h, executor backstop) — RETIRED 30 Nov 2026 (correction-4 strengthened recovery): the claim-time PUT URL is no longer minted; see PULL_UPLOAD_READY_TTL_SEC. Kept only so older deploys' references fail loudly, not silently.
// Upload contract (correction-4 strengthened recovery, Claude verdict
// 30 Nov 2026). The Worker and the poller agree on exactly ONE upload
// contract — the poller must never improvise headers after the URL is
// minted:
//  - Object key: Worker-generated, unique per upload attempt:
//    jobs/<job_id>/<upload_id>/clip.mp4 (upload_id = 32 random hex).
//    A retry mints a NEW upload_id, so it can never overwrite a
//    different clip's expected output, and `done` can never be
//    satisfied by a stale object from another attempt.
//  - HTTP method: PUT.
//  - SHA-256: computed by the poller BEFORE upload, from the clip
//    bytes, and attested when it asks for the URL.
//  - Signed headers (all three): host, content-type, x-amz-meta-sha256.
//    The poller MUST send exactly Content-Type: video/mp4 and
//    x-amz-meta-sha256: <clip sha256>. R2 rejects any x-amz-* header
//    that is NOT in SignedHeaders (proven 30 Nov 2026: a PUT carrying
//    x-amz-meta-sha256 on a host-only-signed URL 403s
//    SignatureDoesNotMatch), so the URL is minted AFTER the clip is
//    hashed — the hash is known at signing time.
//  - URL expiry: short-lived (15 min).
//  - Completion: a job is done only after the Worker verifies the
//    stored object (verifyClipObject); a PUT 200 alone completes
//    nothing.
const PULL_UPLOAD_CONTENT_TYPE = "video/mp4"; // the one fixed Content-Type the upload contract signs
const PULL_UPLOAD_READY_TTL_SEC = 15 * 60; // upload-ready presigned PUT expiry (15 min)
const PULL_UPLOAD_ID_RE = /^[0-9a-f]{32}$/; // upload_id shape (32 random hex)
const PULL_CLIP_KEY_RE = /^jobs\/([^/]+)\/([0-9a-f]{32})\/clip\.mp4$/; // clip key shape; group 1 = job id, group 2 = upload id
const PULL_CLIP_MAX_AGE_MS = 24 * 60 * 60 * 1000; // a clip object older than this cannot be the current upload (staleness bound)
const PULL_DOWNLOAD_URL_TTL_SEC = 15 * 60; // presigned GET expiry (15 min)
const PULL_KEYFRAME_URL_TTL_SEC = 60 * 60; // keyframe presigned GET expiry (1 h — covers one claim's permit wait + dispatch download; a re-claim mints fresh URLs)
const PULL_POLLER_MIN_INTERVAL_MS = 5000; // ≥ 1 poll per 5 s per poller id (429 above it)
const PULL_MAX_CLIP_BYTES = 500 * 1024 * 1024; // design cap: 500 MB per clip
const PULL_R2_BUCKET = "nova-clips"; // R2 Standard bucket (§4.1)
const PULL_QUEUE_TERMINAL = new Set(["done", "failed", "dead"]);
const PULL_POLLER_ID = "poller-1"; // the design authorises exactly one poller

// v2: the canonical request includes the audience (and, for personal
// requests, the non-commercial purpose) — two requests that differ only
// in audience are different requests with different identity hashes, so
// a public request can never become personal by changing a field, and a
// personal request can never be replayed as a public one.
// v3 (1 Dec 2026, per-job keyframes): the canonical form gains an
// OPTIONAL keyframes member ({ first, last? } SHA-256 digests) per
// scene. A request without keyframes produces byte-identical v2 bytes,
// so identity hashes — and therefore duplicate detection and permit
// binding — are unchanged for every pre-v3 job; a request WITH
// keyframes hashes differently when any keyframe changes, so a permit
// or duplicate can never silently swap the conditioning image.
const CANONICAL_REQUEST_VERSION = "canonical-request-v3";

// Per-job keyframes (1 Dec 2026). The owner stages a keyframe image via
// POST /api/keyframe (owner-token gated, gate fires before any byte is
// inspected); the Worker validates the image structure, stores the
// bytes content-addressed in R2 (keyframes/<sha256>), and records the
// digest in D1. POST /api/generate then references keyframes by digest
// (mirrors the NEXORA staged-keyframe pattern in
// gpu-cloud/src/api-server/staging-store.js). The claim response carries
// a short-lived presigned GET per referenced keyframe; the poller
// downloads, re-verifies the digest, resizes to 1024x576, and rides
// the frames to Kaggle in a per-job dataset. Bounds: the Worker checks
// structure + dimensions (full decode is re-verified poller-side before
// dispatch); 8 MiB covers a 2048x1152 production keyframe with room.
const KEYFRAME_MAX_BYTES = 8 * 1024 * 1024;
const KEYFRAME_MIN_DIM = 64;
const KEYFRAME_MAX_DIM = 8192;
const KEYFRAME_SHA256_RE = /^[0-9a-f]{64}$/;

function phase3ApiMode(env) {
  return env.NOVA_API_MODE === "controlled-test"
    ? "controlled-test"
    : "production";
}

function phase3RetentionEnabled(env) {
  return env.NOVA_JOB_RECORD_RETENTION_ENABLED === "true";
}

function phase3RetentionDays(env) {
  const n = Number(env.NOVA_JOB_RECORD_RETENTION_DAYS);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ------------------------------------------------- Strict JSON parsing
// Rev 3.2 §B-3.2.10: duplicate keys rejected at any depth before validation
// and hashing; strict integer lexemes; lone surrogates rejected; non-UTF-8
// rejected (fatal TextDecoder, applied by the caller before this parse).
// A hand parser is used because JSON.parse silently keeps the last value
// for a duplicated key. Returns { value, lexemes: Map<path, raw lexeme> }.
// Throws an Error with code "BAD_JSON" on any malformed input.

function parseStrictJson(text) {
  let i = 0;
  const n = text.length;
  const lexemes = new Map();

  function err(message) {
    const e = new Error(message);
    e.code = "BAD_JSON";
    throw e;
  }
  function skipWs() {
    while (
      i < n &&
      (text[i] === " " || text[i] === "\t" ||
        text[i] === "\n" || text[i] === "\r")
    ) {
      i++;
    }
  }
  function checkStringSurrogates(s, path) {
    for (let k = 0; k < s.length; k++) {
      const c = s.charCodeAt(k);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = k + 1 < s.length ? s.charCodeAt(k + 1) : 0;
        if (!(d >= 0xdc00 && d <= 0xdfff)) {
          err("lone surrogate in string at " + path);
        }
        k++;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        err("lone surrogate in string at " + path);
      }
    }
  }
  function parseString(path) {
    // text[i] === '"'
    i++;
    let out = "";
    while (i < n) {
      const c = text[i];
      if (c === '"') {
        i++;
        checkStringSurrogates(out, path);
        return out;
      }
      if (c === "\\") {
        i++;
        if (i >= n) err("unterminated escape in string");
        const e = text[i];
        if (e === '"' || e === "\\" || e === "/") {
          out += e;
          i++;
        } else if (e === "b") {
          out += "\b";
          i++;
        } else if (e === "f") {
          out += "\f";
          i++;
        } else if (e === "n") {
          out += "\n";
          i++;
        } else if (e === "r") {
          out += "\r";
          i++;
        } else if (e === "t") {
          out += "\t";
          i++;
        } else if (e === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            err("bad unicode escape in string");
          }
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else {
          err("bad escape in string");
        }
      } else {
        if (text.charCodeAt(i) < 0x20) {
          err("unescaped control character in string");
        }
        out += c;
        i++;
      }
    }
    err("unterminated string");
  }
  function parseNumber(path) {
    const start = i;
    if (text[i] === "-") i++;
    if (text[i] === "0") {
      i++;
    } else if (text[i] >= "1" && text[i] <= "9") {
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    } else {
      err("bad number at " + path);
    }
    if (text[i] === ".") {
      i++;
      if (!(text[i] >= "0" && text[i] <= "9")) err("bad number at " + path);
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (!(text[i] >= "0" && text[i] <= "9")) err("bad number at " + path);
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    }
    const lex = text.slice(start, i);
    lexemes.set(path, lex);
    return Number(lex);
  }
  function parseValue(path, depth) {
    if (depth > 100) err("nesting too deep");
    skipWs();
    if (i >= n) err("unexpected end of input");
    const c = text[i];
    if (c === "{") {
      i++;
      const obj = {};
      const seen = new Set();
      skipWs();
      if (text[i] === "}") {
        i++;
        return obj;
      }
      while (true) {
        skipWs();
        if (text[i] !== '"') err("expected object key at " + path);
        const key = parseString(path);
        if (seen.has(key)) err("duplicate key: " + key);
        seen.add(key);
        skipWs();
        if (text[i] !== ":") err("expected ':' at " + path);
        i++;
        obj[key] = parseValue(path ? path + "." + key : key, depth + 1);
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return obj;
        }
        err("expected ',' or '}' at " + path);
      }
    }
    if (c === "[") {
      i++;
      const arr = [];
      skipWs();
      if (text[i] === "]") {
        i++;
        return arr;
      }
      let idx = 0;
      while (true) {
        arr.push(parseValue(path + "[" + idx + "]", depth + 1));
        idx++;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return arr;
        }
        err("expected ',' or ']' at " + path);
      }
    }
    if (c === '"') return parseString(path);
    if (c === "-" || (c >= "0" && c <= "9")) return parseNumber(path);
    if (text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    err("unexpected token at " + path);
  }

  const value = parseValue("", 0);
  skipWs();
  if (i !== n) err("trailing content after JSON value");
  return { value, lexemes };
}

// Strict integer validation against the RAW JSON number lexeme
// (Rev 3.2 §B-3.2.10.3): 24.0, 2.4e1, and booleans are all rejected even
// though they denote integers. `value` must be a JS number and integer,
// and its lexeme must match plain decimal integers only.
function isStrictInteger(parsed, path, value) {
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  const lex = parsed.lexemes.get(path);
  return typeof lex === "string" && /^-?(0|[1-9][0-9]*)$/.test(lex);
}

// ------------------------------------------- Canonical request identity
// Rev 3.1 §A-3.1.1.2 + Rev 3.2 §B-3.2.10.2: canonical-request-v1.
// JSON, UTF-8, compact separators, keys in the FIXED order below (not
// alphabetical). jobId and the job token are NOT part of the canonical
// form. Reference implementation of the bytes: JSON.stringify applied to
// the value built in fixed field order (non-ASCII emitted raw UTF-8,
// exact JSON.stringify escaping, no normalisation, whitespace verbatim).

const GENERATE_ALLOWED_SINGLE = new Set([
  "jobId", "mode", "prompt", "model", "frames", "resolution", "fps",
  "audience", "nonCommercialPurpose", "keyframes"
]);
const GENERATE_ALLOWED_PLAN = new Set([
  "jobId", "mode", "scenes", "model", "frames", "resolution", "fps",
  "audience", "nonCommercialPurpose"
]);

// The five non-commercial purposes a personal (owner-only) job may
// attest (Rev 4.8 §12, item D, option (b) — Kaggle commercial-use
// decision 26 Nov 2026: personal Kaggle = demonstrably non-commercial
// work only) are the imported NON_COMMERCIAL_PURPOSES array — the
// single shared module gpu-cloud/src/api-server/non-commercial-
// purposes.js, also imported by the API-side activation.js. There is
// one literal in the repo; a purpose outside the shared five is
// refused by one gate or the other. (Round 3: the Worker's own Set
// literal of the same five strings was removed — two identical copies
// can drift.) Use .includes() on the array at the check sites below.

// The canonical keyframes member (v3): { first, last? } with lowercase
// digests, in fixed field order. Returns undefined when the scene
// carries no keyframes, so the member is omitted entirely and the
// canonical bytes stay identical to v2.
function canonicalKeyframes(keyframes) {
  if (!keyframes) return undefined;
  const out = { first: keyframes.first };
  if (keyframes.last) out.last = keyframes.last;
  return out;
}

function buildCanonicalRequest(normalized) {
  let obj;
  if (normalized.mode === "single") {
    obj = {
      mode: "single",
      prompt: normalized.prompt,
      model: "ltx-video-2b",
      frames: 121,
      resolution: "1024x576",
      fps: 24,
      audience: normalized.audience
    };
    const kf = canonicalKeyframes(normalized.scenes[0]?.keyframes);
    if (kf) obj.keyframes = kf;
  } else {
    obj = {
      mode: "plan",
      scenes: normalized.scenes.map((s) => {
        const scene = { index: s.index, prompt: s.prompt };
        const kf = canonicalKeyframes(s.keyframes);
        if (kf) scene.keyframes = kf;
        return scene;
      }),
      model: "ltx-video-2b",
      frames: 121,
      resolution: "1024x576",
      fps: 24,
      audience: normalized.audience
    };
  }
  // A personal request's non-commercial purpose is part of its identity:
  // two personal requests that differ only in purpose are different
  // requests. Public requests carry no purpose.
  if (normalized.audience === "personal") {
    obj.nonCommercialPurpose = normalized.nonCommercialPurpose;
  }
  return JSON.stringify(obj);
}

// Validates a parsed POST /api/generate body. Returns { ok: true,
// normalized, canonical } or { ok: false, status, message }.
// `normalized` = { jobId, mode, prompt?, scenes: [{ index, prompt }] }.
function validateGenerateBody(parsed) {
  const body = parsed.value;
  const bad = (message) => ({ ok: false, status: 400, message });

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return bad("Invalid production request.");
  }
  // Job-ID identity (M2-P round 3, reviewer re-review verdict §1): the
  // client supplies only the FORM of the id — `nova-job-<uuid>` — and
  // the server verifies its uniqueness. validJobId checks the form
  // here; uniqueness is enforced by the D1 jobs table (id TEXT PRIMARY
  // KEY) plus the conditional creation batch, and by the 409 below: a
  // second, different request under an already-used jobId is refused,
  // so at most ONE canonical request — one job — ever exists per
  // Worker jobId. That is what makes the signed personal attestation's
  // jobId binding meaningful: the API signs an attestation only for a
  // jobId with a D1 record (dispatch.js loads it before signing), so
  // an attestation can never bind an ID the Worker never issued, and
  // can never be reused for a different job, because no second job
  // with that id can exist.
  if (!validJobId(body.jobId)) {
    return bad("A valid NOVA job ID is required.");
  }
  if (body.mode !== "single" && body.mode !== "plan") {
    return bad("A valid generation mode is required.");
  }
  const allowed =
    body.mode === "single" ? GENERATE_ALLOWED_SINGLE : GENERATE_ALLOWED_PLAN;
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      return bad("Unexpected field: " + key + ".");
    }
  }
  // Every canonical field is required; missing and null both fail here.
  const required =
    body.mode === "single"
      ? ["prompt", "model", "frames", "resolution", "fps"]
      : ["scenes", "model", "frames", "resolution", "fps"];
  for (const field of required) {
    if (!(field in body) || body[field] === null || body[field] === undefined) {
      return bad("Missing required field: " + field + ".");
    }
  }
  if (body.model !== "ltx-video-2b") {
    return bad("Only LTX-Video 2B is available.");
  }
  if (!isStrictInteger(parsed, "frames", body.frames) || body.frames !== 121) {
    return bad("frames must be 121.");
  }
  if (body.resolution !== "1024x576") {
    return bad("resolution must be 1024x576.");
  }
  if (!isStrictInteger(parsed, "fps", body.fps) || body.fps !== 24) {
    return bad("fps must be 24.");
  }
  // Audience (Rev 4.8 §5.3): absent means public. Unknown values fail
  // closed — a request that does not name a known audience is not a
  // request at all. A personal request must EXPLICITLY select a
  // non-commercial purpose (one of the five) — the selection, together
  // with the verified owner token, is the owner's deliberate
  // non-commercial confirmation (M2-P round 2). There is NO default
  // purpose: an absent or unknown purpose is a 400, never a silent
  // default to "proof". A public request may not carry one.
  const audience = body.audience === undefined ? "public" : body.audience;
  if (audience !== "public" && audience !== "personal") {
    return bad("audience must be public or personal.");
  }
  let nonCommercialPurpose = null;
  if (audience === "personal") {
    if (body.nonCommercialPurpose === undefined || body.nonCommercialPurpose === null) {
      return bad("nonCommercialPurpose is required for a personal audience — select one of: " + NON_COMMERCIAL_PURPOSES.join(", ") + ".");
    }
    nonCommercialPurpose = body.nonCommercialPurpose;
    if (!NON_COMMERCIAL_PURPOSES.includes(nonCommercialPurpose)) {
      return bad("nonCommercialPurpose must be one of: " + NON_COMMERCIAL_PURPOSES.join(", ") + ".");
    }
  } else if (body.nonCommercialPurpose !== undefined) {
    return bad("nonCommercialPurpose is only valid for a personal audience.");
  }

  const checkPrompt = (prompt, label) => {
    if (typeof prompt !== "string" || prompt.length < 1 || prompt.length > 2000) {
      return label + " must be between 1 and 2,000 characters.";
    }
    if (prompt.trim().length === 0) {
      return label + " must not be blank.";
    }
    return null;
  };

  // Keyframe references (v3): { first: <sha256>, last?: <sha256> } —
  // digests of images staged via POST /api/keyframe. Shape only here;
  // existence + ownership are verified after the owner-token gate (a
  // request without a valid owner token 401s before any staged-image
  // lookup, so the gate never leaks which digests exist). Digests are
  // normalised to lowercase so the canonical form is case-stable.
  // Keyframes are personal-only (the LTX executor serves the personal
  // audience exclusively): a public request carrying them is a 400,
  // mirroring the nonCommercialPurpose rule above.
  const checkKeyframes = (value, label) => {
    if (audience !== "personal") {
      return { ok: false, message: label + " is only valid for a personal audience." };
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, message: label + " must be an object with a first keyframe digest." };
    }
    for (const key of Object.keys(value)) {
      if (key !== "first" && key !== "last") {
        return { ok: false, message: "Unexpected field in " + label + ": " + key + "." };
      }
    }
    const digest = (v) =>
      typeof v === "string" && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : null;
    const first = digest(value.first);
    if (!first) {
      return { ok: false, message: label + ".first must be a SHA-256 hex digest." };
    }
    const keyframes = { first };
    if (value.last !== undefined) {
      const last = digest(value.last);
      if (!last) {
        return { ok: false, message: label + ".last must be a SHA-256 hex digest." };
      }
      keyframes.last = last;
    }
    return { ok: true, keyframes };
  };

  if (body.mode === "single") {
    const promptError = checkPrompt(body.prompt, "prompt");
    if (promptError) return bad(promptError);
    const scene = { index: 0, prompt: body.prompt };
    if (body.keyframes !== undefined) {
      const kf = checkKeyframes(body.keyframes, "keyframes");
      if (!kf.ok) return bad(kf.message);
      scene.keyframes = kf.keyframes;
    }
    return {
      ok: true,
      normalized: {
        jobId: body.jobId,
        mode: "single",
        prompt: body.prompt,
        scenes: [scene],
        audience,
        nonCommercialPurpose
      }
    };
  }

  if (!Array.isArray(body.scenes) || body.scenes.length < 1 ||
      body.scenes.length > 20) {
    return bad("The production plan must contain between 1 and 20 scenes.");
  }
  const scenes = [];
  let prevIndex = -1;
  for (let s = 0; s < body.scenes.length; s++) {
    const scene = body.scenes[s];
    const path = "scenes[" + s + "]";
    if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
      return bad("Scene " + (s + 1) + " is invalid.");
    }
    for (const key of Object.keys(scene)) {
      if (key !== "index" && key !== "prompt" && key !== "keyframes") {
        return bad("Unexpected field in scene " + (s + 1) + ": " + key + ".");
      }
    }
    if (!("index" in scene) || !("prompt" in scene) ||
        scene.index === null || scene.prompt === null) {
      return bad("Scene " + (s + 1) + " requires index and prompt.");
    }
    if (!isStrictInteger(parsed, path + ".index", scene.index) ||
        scene.index < 0 || scene.index > 19) {
      return bad("Scene " + (s + 1) + " has an invalid index.");
    }
    if (scene.index <= prevIndex) {
      return bad("Scene indexes must be unique and in ascending order.");
    }
    prevIndex = scene.index;
    const promptError = checkPrompt(
      scene.prompt, "Scene " + scene.index + " prompt");
    if (promptError) return bad(promptError);
    const normalizedScene = { index: scene.index, prompt: scene.prompt };
    if (scene.keyframes !== undefined) {
      const kf = checkKeyframes(
        scene.keyframes, "Scene " + scene.index + " keyframes");
      if (!kf.ok) return bad(kf.message);
      normalizedScene.keyframes = kf.keyframes;
    }
    scenes.push(normalizedScene);
  }
  return {
    ok: true,
    normalized: { jobId: body.jobId, mode: "plan", scenes, audience, nonCommercialPurpose }
  };
}

// ------------------------------------------------------- HMAC (Rev 2 §11)
// Canonical request: METHOD + "\n" + PATH (incl. query) + "\n" + TIMESTAMP
// (unix seconds) + "\n" + NONCE (128-bit hex) + "\n" + SHA256_HEX(BODY).
// TWO-SECRET request authentication (Rev 4.8 §8): NOVA_API_SECRET
// authenticates the transport (presented in X-NOVA-API-SECRET, current or
// previous); NOVA_SIGNING_SECRET signs the canonical request (HMAC-SHA-256,
// current or previous during rotation). The transport secret NEVER signs
// anything. Verification order (Rev 3 §C-1.10, as amended by Rev 4.8 §8):
// (1) transport secret present, (2) signature present and well-formed,
// (3) timestamp within ±60 s, (4) signature verifies against a SIGNING
// secret (constant-time), (5) nonce unseen — recorded as used ONLY after
// step 4 passes, so a failed request can never burn a nonce, (6) body
// parses and validates. Any failure -> 401 with { error: "unauthorised" }
// and no further detail. The Worker side has no revocation record (the
// API side owns revocation): a revoked Worker secret is removed from the
// environment on redeploy.

async function hmacSha256Hex(keyText, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keyText),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message)
  );
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Worker as signer (Worker -> API process). Two-secret: the TRANSPORT
// secret is presented in X-NOVA-API-SECRET; the SIGNING secret keys the
// HMAC. Both are required — a missing signing secret throws instead of
// silently falling back to the transport secret. Returns the headers.
// ------------------------------------------------- R2 SigV4 (pull model)
// Pull model (design v1 §4.2/§4.3): the Worker mints presigned
// S3-compatible URLs for the nova-clips bucket — PUT for the poller
// upload, GET for the browser download — and a signed HEAD to verify a
// clip before marking a job done. The VM never holds R2 credentials.
// The Worker holds them as env vars set at deploy (M4):
//   NOVA_R2_ACCOUNT_ID (not secret), NOVA_R2_ACCESS_KEY_ID,
//   NOVA_R2_SECRET_ACCESS_KEY.
// Region is "auto" (R2). The S3 endpoint form is path-style, per the R2
// docs (https://<account>.r2.cloudflarestorage.com/<bucket>/<key>).
// No secret value is ever logged.

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Bytes(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message)
  );
  return new Uint8Array(sig);
}

function sigV4AmzDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    d.getUTCFullYear() +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    "T" +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds()) +
    "Z"
  );
}

async function sigV4Sign(secretKey, datestamp, stringToSign) {
  const kDate = await hmacSha256Bytes(
    new TextEncoder().encode("AWS4" + secretKey),
    datestamp
  );
  const kRegion = await hmacSha256Bytes(kDate, "auto");
  const kService = await hmacSha256Bytes(kRegion, "s3");
  const kSigning = await hmacSha256Bytes(kService, "aws4_request");
  return bytesToHex(await hmacSha256Bytes(kSigning, stringToSign));
}

// Returns the R2 endpoint pieces, or null when the Worker is not
// configured for R2 (missing credentials). Callers fail closed on null.
function r2Endpoint(env) {
  const accountId = env.NOVA_R2_ACCOUNT_ID;
  const accessKey = env.NOVA_R2_ACCESS_KEY_ID;
  const secretKey = env.NOVA_R2_SECRET_ACCESS_KEY;
  if (
    typeof accountId !== "string" || accountId.length === 0 ||
    typeof accessKey !== "string" || accessKey.length === 0 ||
    typeof secretKey !== "string" || secretKey.length === 0
  ) {
    return null;
  }
  return {
    accountId,
    accessKey,
    secretKey,
    host: accountId + ".r2.cloudflarestorage.com"
  };
}

// Mint a presigned URL for one R2 object. method is "PUT" (poller upload)
// or "GET" (browser download) or "DELETE" (backstop). extraQuery adds
// signed query params (e.g. response-content-disposition for downloads).
// signedHeaders is an optional [{ name, value }] list of headers to
// include in SignedHeaders IN ADDITION to "host" — their values are
// part of the canonical request, so the caller MUST send exactly these
// values on the request. R2 rejects any x-amz-* header that is NOT in
// SignedHeaders (proven 30 Nov 2026: PUT + x-amz-meta-sha256 on a
// host-only-signed URL 403s SignatureDoesNotMatch, while AWS ignores
// unsigned headers) — so a PUT that carries x-amz-meta-sha256 MUST be
// minted with it signed; the old comment claiming the poller "may add
// Content-Type / x-amz-meta-* headers to the PUT freely" was FALSE on
// R2 and is corrected here. Returns the URL string, or null when R2 is
// not configured.
async function r2PresignedUrl(env, method, key, expiresInSec, extraQuery, signedHeaders) {
  const ep = r2Endpoint(env);
  if (!ep) return null;
  const now = new Date();
  const amzdate = sigV4AmzDate(now);
  const datestamp = amzdate.slice(0, 8);
  const scope = datestamp + "/auto/s3/aws4_request";
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  // SignedHeaders: "host" always, plus any caller-supplied headers,
  // sorted lowercase per SigV4. Header names are lowercased; values are
  // used verbatim (ours contain no whitespace to normalise).
  const extra = (signedHeaders || [])
    .filter((h) => h && typeof h.name === "string" && typeof h.value === "string")
    .map((h) => ({ name: h.name.toLowerCase(), value: h.value }));
  const signedNames = ["host", ...extra.map((h) => h.name)].sort();
  const headerValues = new Map([["host", ep.host], ...extra.map((h) => [h.name, h.value])]);
  const canonicalHeaders = signedNames.map((n) => n + ":" + headerValues.get(n) + "\n").join("");
  const params = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": ep.accessKey + "/" + scope,
    "X-Amz-Date": amzdate,
    "X-Amz-Expires": String(expiresInSec),
    "X-Amz-SignedHeaders": signedNames.join(";"),
    ...(extraQuery || {})
  };
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(params[k]))
    .join("&");
  const canonicalRequest = [
    method,
    "/" + PULL_R2_BUCKET + "/" + encodedKey,
    canonicalQuery,
    canonicalHeaders,
    signedNames.join(";"),
    "UNSIGNED-PAYLOAD"
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzdate,
    scope,
    await sha256Hex(canonicalRequest)
  ].join("\n");
  const signature = await sigV4Sign(ep.secretKey, datestamp, stringToSign);
  return (
    "https://" + ep.host + "/" + PULL_R2_BUCKET + "/" + encodedKey +
    "?" + canonicalQuery + "&X-Amz-Signature=" + signature
  );
}

// Signed HEAD for one R2 object (clip verification at `done`, design
// §3.3). Returns { exists: true, sha256 } (sha256 is the
// x-amz-meta-sha256 value, or null when absent), { exists: false } on
// 404, or throws on transport/other-status errors. The empty-body hash
// is the SigV4 payload hash for a HEAD with no body.
async function r2HeadObject(env, key) {
  const ep = r2Endpoint(env);
  if (!ep) return { exists: false, error: "r2-unconfigured" };
  const now = new Date();
  const amzdate = sigV4AmzDate(now);
  const datestamp = amzdate.slice(0, 8);
  const scope = datestamp + "/auto/s3/aws4_request";
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const emptyHash = await sha256Hex("");
  const canonicalRequest = [
    "HEAD",
    "/" + PULL_R2_BUCKET + "/" + encodedKey,
    "",
    "host:" + ep.host + "\n",
    "host",
    emptyHash
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzdate,
    scope,
    await sha256Hex(canonicalRequest)
  ].join("\n");
  const signature = await sigV4Sign(ep.secretKey, datestamp, stringToSign);
  const url = "https://" + ep.host + "/" + PULL_R2_BUCKET + "/" + encodedKey;
  const res = await fetch(url, {
    method: "HEAD",
    headers: {
      Authorization:
        "AWS4-HMAC-SHA256 Credential=" + ep.accessKey + "/" + scope +
        ", SignedHeaders=host, Signature=" + signature,
      "X-Amz-Date": amzdate,
      "X-Amz-Content-Sha256": emptyHash
    },
    signal: AbortSignal.timeout(10000)
  });
  if (res.status === 404) return { exists: false };
  if (res.status !== 200) {
    throw new Error("R2 HEAD failed: " + res.status);
  }
  return {
    exists: true,
    sha256: res.headers.get("x-amz-meta-sha256") || null,
    contentLength: res.headers.get("Content-Length")
      ? Number(res.headers.get("Content-Length"))
      : null,
    // Last-Modified (ms since epoch, or null when the header is absent
    // or unparsable) — the strict verifier uses it for the staleness
    // bound.
    lastModified: res.headers.get("Last-Modified")
      ? Date.parse(res.headers.get("Last-Modified"))
      : null
  };
}

// Strict clip verification (Correction C, Claude verdict 30 Nov 2026).
// The `done` state requires ALL of these — a PUT 200 alone completes
// nothing:
//  - key: the exact upload-identity key minted for THIS upload
//    (jobs/<jobId>/<32-hex upload_id>/clip.mp4). A stale object from
//    another attempt lives at a different key and can never satisfy
//    this check; a key for another job, or the retired fixed key, is
//    rejected outright.
//  - exists: a FRESH signed HEAD taken here, at verification time.
//    No cached verification result is ever accepted — every `done`
//    re-verifies live.
//  - length: Content-Length equals the expected clip bytes.
//  - sha256: the stored x-amz-meta-sha256 equals the expected hash.
//  - fresh: Last-Modified is present, not from the future (beyond
//    5 minutes of clock skew), and not older than PULL_CLIP_MAX_AGE_MS
//    — an object older than that cannot be this upload (the key is
//    random and was minted minutes ago).
// Metadata is NOT treated as proof of the bytes on its own: the binding
// between the stored meta and the uploaded bytes is established by R2
// itself (one PUT carries headers + body together) plus the unique key
// and the fresh HEAD. Where independent content proof is required —
// the preflight and the commissioning diagnostic — the object bytes
// are downloaded and hashed (r2GetObjectSha256); the production `done`
// path cannot do that (a 500 MB download+hash does not fit a Worker),
// so it verifies meta + length on the unique key instead.
// Returns { ok: true, checks } or { ok: false, checks, reason } where
// reason names the first failing check. `head` is the live HEAD result
// (returned so the caller can log the checks without re-HEADing).
async function verifyClipObject(env, { key, jobId, sha256, bytes }) {
  const checks = { key: false, exists: false, length: false, sha256: false, fresh: false };
  const m = typeof key === "string" ? key.match(PULL_CLIP_KEY_RE) : null;
  if (!m || m[1] !== jobId) {
    return { ok: false, checks, reason: "key mismatch" };
  }
  checks.key = true;
  if (!/^[0-9a-f]{64}$/i.test(sha256 || "")) {
    return { ok: false, checks, reason: "invalid expected sha256" };
  }
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > PULL_MAX_CLIP_BYTES) {
    return { ok: false, checks, reason: "invalid expected bytes" };
  }
  let head;
  try {
    head = await r2HeadObject(env, key);
  } catch (e) {
    return { ok: false, checks, reason: "verification failed", error: e && e.message, head: null };
  }
  if (!head.exists) {
    return { ok: false, checks, reason: "clip not found", head };
  }
  checks.exists = true;
  if (head.contentLength !== bytes) {
    return { ok: false, checks, reason: "byte length mismatch", head };
  }
  checks.length = true;
  if (head.sha256 === null || head.sha256.toLowerCase() !== sha256.toLowerCase()) {
    return { ok: false, checks, reason: "sha256 mismatch", head };
  }
  checks.sha256 = true;
  const nowMs = Date.now();
  const lm = head.lastModified;
  if (
    typeof lm !== "number" || Number.isNaN(lm) ||
    lm > nowMs + 5 * 60 * 1000 ||
    nowMs - lm > PULL_CLIP_MAX_AGE_MS
  ) {
    return { ok: false, checks, reason: "stale object", head };
  }
  checks.fresh = true;
  return { ok: true, checks, head };
}

// Download one R2 object and hash its bytes (independent content
// proof, Correction C). Signed GET, streamed through SHA-256 — the
// body is never held whole in memory. Only for SMALL objects
// (maxBytes cap, default 1 MB): the commissioning/preflight test
// objects are bytes-long, and a Worker must never pull a production
// clip. Returns { sha256, bytes } or throws on transport/other-status
// errors; { exists: false } on 404.
async function r2GetObjectSha256(env, key, maxBytes = 1024 * 1024) {
  const ep = r2Endpoint(env);
  if (!ep) return { exists: false, error: "r2-unconfigured" };
  const url = await r2PresignedUrl(env, "GET", key, 60);
  if (!url) return { exists: false, error: "r2-unavailable" };
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (res.status === 404) return { exists: false };
  if (res.status !== 200) {
    throw new Error("R2 GET failed: " + res.status);
  }
  // Fail fast on a declared length above the cap — never pull a large
  // object into the Worker at all.
  const declared = res.headers.get("Content-Length")
    ? Number(res.headers.get("Content-Length"))
    : null;
  if (declared !== null && declared > maxBytes) {
    return { exists: true, error: "content_too_large", bytes: declared };
  }
  const hash = await sha256HexStream(res.body, maxBytes);
  if (hash.bytes > maxBytes) {
    return { exists: true, error: "content_too_large", bytes: hash.bytes };
  }
  return { exists: true, sha256: hash.hex, bytes: hash.bytes };
}

// Stream a ReadableStream through SHA-256. Returns { hex, bytes }.
// The chunks are concatenated for a single crypto.subtle digest (the
// API has no incremental hash) — callers cap the object size
// (r2GetObjectSha256's maxBytes, 1 MB by default) so this stays small.
// Throws "content_too_large" if the stream exceeds maxBytes mid-read.
async function sha256HexStream(body, maxBytes = 1024 * 1024) {
  const reader = body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      try { await reader.cancel(); } catch { /* best-effort */ }
      throw new Error("content_too_large");
    }
  }
  const all = new Uint8Array(bytes);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  const digest = await crypto.subtle.digest("SHA-256", all);
  return { hex: bytesToHex(new Uint8Array(digest)), bytes };
}

// Signed ListBucket probe: GET /<bucket>/?list-type=2&max-keys=1
// with header auth (the r2HeadObject signing shape). Returns true on
// HTTP 200 — the bucket exists and the credentials can list it.
// Throws on transport/other-status errors.
async function r2BucketAccessible(env) {
  const ep = r2Endpoint(env);
  if (!ep) return false;
  const now = new Date();
  const amzdate = sigV4AmzDate(now);
  const datestamp = amzdate.slice(0, 8);
  const scope = datestamp + "/auto/s3/aws4_request";
  const emptyHash = await sha256Hex("");
  const canonicalRequest = [
    "GET",
    "/" + PULL_R2_BUCKET + "/",
    "list-type=2&max-keys=1",
    "host:" + ep.host + "\n",
    "host",
    emptyHash
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzdate,
    scope,
    await sha256Hex(canonicalRequest)
  ].join("\n");
  const signature = await sigV4Sign(ep.secretKey, datestamp, stringToSign);
  const url = "https://" + ep.host + "/" + PULL_R2_BUCKET + "/?list-type=2&max-keys=1";
  const res = await fetch(url, {
    headers: {
      Authorization:
        "AWS4-HMAC-SHA256 Credential=" + ep.accessKey + "/" + scope +
        ", SignedHeaders=host, Signature=" + signature,
      "X-Amz-Date": amzdate,
      "X-Amz-Content-Sha256": emptyHash
    },
    signal: AbortSignal.timeout(10000)
  });
  if (res.status === 200) return true;
  if (res.status === 403 || res.status === 404) return false;
  throw new Error("R2 ListBucket failed: " + res.status);
}

// Upload preflight (Correction D, Claude verdict 30 Nov 2026).
// Verifies the COMPLETE upload pipeline from the Pages runtime before
// any GPU work is spent — not just that the credentials exist. Runs
// Worker-side (the poller holds no R2 credentials and cannot call the
// internal diagnostic route): bucket access -> mint a presigned PUT
// under the exact corrected contract -> PUT a tiny known payload ->
// HEAD-verify -> GET+hash the content -> DELETE the test object ->
// report the current activation flags. No flag is ever written by the
// preflight. Returns { preflight: 'pass'|'fail', checks, flags,
// failedCheck? }. A failing check is RECORDED, never thrown — the
// caller decides what to do. The test key lives under commissioning/
// (Worker-generated, random), so the caller can never steer the
// preflight at an arbitrary key, and the 1-day lifecycle rule cleans
// up any object a failed cleanup leaves behind.
async function r2UploadPreflight(env) {
  const checks = {
    credentials: false,
    bucket: false,
    presign: false,
    signedContract: false,
    put: false,
    verify: false,
    content: false,
    cleanup: false,
    flags: false
  };
  const flags = {
    personal: personalProductionActivated(env),
    public: publicProductionActivated(env)
  };
  // The flags check passes by construction: nothing in this function
  // writes a flag anywhere — the values are reported so the caller can
  // assert they are unchanged (both false outside an authorised
  // activation).
  checks.flags = true;
  if (!r2Endpoint(env)) {
    return { preflight: "fail", checks, flags, failedCheck: "credentials" };
  }
  checks.credentials = true;
  const payload = "nova-r2-preflight\n";
  const payloadSha = await sha256Hex(payload);
  const payloadLen = new TextEncoder().encode(payload).length;
  const rand = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const key = "commissioning/r2-preflight-" + rand + ".txt";
  const cleanupBestEffort = async () => {
    try {
      await r2DeleteObject(env, key);
    } catch {
      // best-effort only; the lifecycle rule is the backstop
    }
  };
  let bucketOk = false;
  try {
    bucketOk = await r2BucketAccessible(env);
  } catch (e) {
    return { preflight: "fail", checks, flags, failedCheck: "bucket", error: e && e.message };
  }
  if (!bucketOk) {
    return { preflight: "fail", checks, flags, failedCheck: "bucket" };
  }
  checks.bucket = true;
  let uploadUrl = null;
  try {
    uploadUrl = await r2PresignedUrl(env, "PUT", key, 300, null, [
      { name: "content-type", value: "text/plain" },
      { name: "x-amz-meta-sha256", value: payloadSha }
    ]);
  } catch (e) {
    return { preflight: "fail", checks, flags, failedCheck: "presign", error: e && e.message };
  }
  if (!uploadUrl) {
    return { preflight: "fail", checks, flags, failedCheck: "presign" };
  }
  checks.presign = true;
  const signed = new URL(uploadUrl).searchParams
    .get("X-Amz-SignedHeaders")
    .split(";");
  if (
    !signed.includes("host") ||
    !signed.includes("content-type") ||
    !signed.includes("x-amz-meta-sha256")
  ) {
    return { preflight: "fail", checks, flags, failedCheck: "signedContract" };
  }
  checks.signedContract = true;
  let putRes;
  try {
    putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "text/plain",
        "x-amz-meta-sha256": payloadSha
      },
      body: payload,
      signal: AbortSignal.timeout(30000)
    });
  } catch (e) {
    await cleanupBestEffort();
    return { preflight: "fail", checks, flags, failedCheck: "put", error: e && e.message };
  }
  if (putRes.status !== 200 && putRes.status !== 204) {
    await cleanupBestEffort();
    return { preflight: "fail", checks, flags, failedCheck: "put", status: putRes.status };
  }
  checks.put = true;
  let head;
  try {
    head = await r2HeadObject(env, key);
  } catch (e) {
    await cleanupBestEffort();
    return { preflight: "fail", checks, flags, failedCheck: "verify", error: e && e.message };
  }
  if (
    !head.exists ||
    head.sha256 === null ||
    head.sha256.toLowerCase() !== payloadSha ||
    head.contentLength !== payloadLen
  ) {
    await cleanupBestEffort();
    return { preflight: "fail", checks, flags, failedCheck: "verify" };
  }
  checks.verify = true;
  let content;
  try {
    content = await r2GetObjectSha256(env, key);
  } catch (e) {
    await cleanupBestEffort();
    return { preflight: "fail", checks, flags, failedCheck: "content", error: e && e.message };
  }
  if (
    !content.exists ||
    content.error ||
    content.sha256 !== payloadSha ||
    content.bytes !== payloadLen
  ) {
    await cleanupBestEffort();
    return { preflight: "fail", checks, flags, failedCheck: "content" };
  }
  checks.content = true;
  let del;
  try {
    del = await r2DeleteObject(env, key);
  } catch (e) {
    return { preflight: "fail", checks, flags, failedCheck: "cleanup", error: e && e.message };
  }
  if (!del.deleted && !del.absent) {
    return { preflight: "fail", checks, flags, failedCheck: "cleanup" };
  }
  let after;
  try {
    after = await r2HeadObject(env, key);
  } catch (e) {
    return { preflight: "fail", checks, flags, failedCheck: "cleanup", error: e && e.message };
  }
  if (after.exists) {
    return { preflight: "fail", checks, flags, failedCheck: "cleanup" };
  }
  checks.cleanup = true;
  return { preflight: "pass", checks, flags };
}

// Delete one R2 object (storage-runner backstop, design §4.4 — the
// lifecycle rule is the primary deleter; this is the backstop for an
// object whose expiry the lifecycle rule missed). Mints a short-lived
// presigned DELETE URL and fetches it. Returns { deleted: true } on
// 200/204, { deleted: false, absent: true } on 404 (already gone —
// idempotent, never an error), or throws on transport/other-status
// errors. Returns { deleted: false, error: "r2-unconfigured" } when
// R2 is not configured (the caller fails closed).
async function r2DeleteObject(env, key) {
  const url = await r2PresignedUrl(env, "DELETE", key, 60);
  if (!url) return { deleted: false, error: "r2-unconfigured" };
  const res = await fetch(url, {
    method: "DELETE",
    signal: AbortSignal.timeout(10000)
  });
  if (res.status === 404) return { deleted: false, absent: true };
  if (res.status !== 200 && res.status !== 204) {
    throw new Error("R2 DELETE failed: " + res.status);
  }
  return { deleted: true };
}

// Worker as verifier (API process -> Worker, /internal/*).
// Returns { ok: true } or { ok: false, step } (step is logged, never
// returned to the caller). Supports the rotation overlap: the presented
// secret may be the current or the previous secret.
// Generic two-secret verifier: the same shape the API side uses in
// gpu-cloud/src/api-server/auth.js. Transport secret (step 1) + HMAC
// signature over method\npath\ntimestamp\nnonce\nbodyHash (step 4) +
// single-use nonce (step 5). The caller supplies the secret sets, so the
// API secret and the poller secret are never interchangeable — a request
// signed with one cannot authenticate as the other.
async function verifyTwoSecretRequest(request, env, bodyText, secrets, signingSecrets) {
  const db = env.NOVA_DB;
  if (!db) return { ok: false, step: 1 };
  secrets = (secrets || []).filter(
    (s) => typeof s === "string" && s.length > 0
  );
  signingSecrets = (signingSecrets || []).filter(
    (s) => typeof s === "string" && s.length > 0
  );
  // (1) A Worker without a signing secret authenticates nothing.
  if (secrets.length === 0 || signingSecrets.length === 0) return { ok: false, step: 1 };

  // (1) secret present: the presented secret must match a configured one.
  // Compared by hash so the comparison itself is constant-time.
  const presented = request.headers.get("X-NOVA-API-SECRET") || "";
  let presentedMatches = false;
  if (typeof presented === "string" && presented.length > 0) {
    const presentedHash = await sha256Hex(presented);
    for (const s of secrets) {
      if (timingSafeEqual(hexToBytes(presentedHash), hexToBytes(await sha256Hex(s)))) {
        presentedMatches = true;
      }
    }
  }
  if (!presentedMatches) return { ok: false, step: 1 };

  // (2) signature present and well-formed; nonce present and well-formed.
  const signature = request.headers.get("X-NOVA-SIGNATURE") || "";
  if (!/^[0-9a-f]{64}$/i.test(signature)) return { ok: false, step: 2 };
  const nonce = request.headers.get("X-NOVA-NONCE") || "";
  if (!/^[0-9a-f]{32}$/i.test(nonce)) return { ok: false, step: 2 };

  // (3) timestamp within ±60 seconds.
  const timestamp = request.headers.get("X-NOVA-TIMESTAMP") || "";
  if (!/^[0-9]+$/.test(timestamp)) return { ok: false, step: 3 };
  const ts = Number(timestamp);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > 60) return { ok: false, step: 3 };

  // (4) signature verifies against a configured SIGNING secret
  // (constant-time; current, then previous during rotation). The
  // transport secret never signs anything — a signature made with it
  // fails here even though step 1 passed.
  const url = new URL(request.url);
  const path = url.pathname + url.search;
  const bodyHash = await sha256Hex(bodyText);
  const canonical = [request.method, path, timestamp, nonce, bodyHash].join("\n");
  let signatureOk = false;
  for (const signingSecret of signingSecrets) {
    const expected = await hmacSha256Hex(signingSecret, canonical);
    if (timingSafeEqual(hexToBytes(expected), hexToBytes(signature))) {
      signatureOk = true;
      break;
    }
  }
  if (!signatureOk) return { ok: false, step: 4 };

  // (5) nonce unseen — consumed ONLY now, after the signature verified.
  try {
    const res = await db
      .prepare(
        "INSERT OR IGNORE INTO hmac_nonces (nonce, expires_at) VALUES (?, ?)"
      )
      .bind(nonce, (ts + 360) * 1000)
      .run();
    const changes =
      res && res.meta && typeof res.meta.changes === "number"
        ? res.meta.changes
        : 0;
    if (changes !== 1) return { ok: false, step: 5 };
    // Best-effort prune of expired nonces; a prune failure never fails auth.
    try {
      await db
        .prepare("DELETE FROM hmac_nonces WHERE expires_at < ?")
        .bind(Date.now())
        .run();
    } catch {
      // ignore
    }
  } catch {
    return { ok: false, step: 5 };
  }
  return { ok: true };
}

// Worker as verifier (API process -> Worker, /internal/*).
// Returns { ok: true } or { ok: false, step } (step is logged, never
// returned to the caller). Supports the rotation overlap: the presented
// secret may be the current or the previous secret.
async function verifyInternalAuth(request, env, bodyText) {
  return verifyTwoSecretRequest(
    request,
    env,
    bodyText,
    [env.NOVA_API_SECRET, env.NOVA_API_SECRET_PREVIOUS],
    [env.NOVA_SIGNING_SECRET, env.NOVA_SIGNING_SECRET_PREVIOUS]
  );
}

// Pull model: VM poller -> Worker, /internal/jobs/*. The poller secret
// (NOVA_POLLER_SECRET, key id poller-v1) is a SEPARATE secret from the
// owner token and from the API secret; it is set on Pages at deploy
// (M4) and lives in the poller's home-directory config on the VM. The
// poller must also present X-NOVA-POLLER-ID: poller-1 (the design
// authorises exactly one poller). A poller request can never
// authenticate as an API call, and vice versa.
async function verifyPollerAuth(request, env, bodyText) {
  const keyId = request.headers.get("X-NOVA-POLLER-KEY-ID") || "";
  if (keyId !== "poller-v1") return { ok: false, step: 0 };
  const pollerId = request.headers.get("X-NOVA-POLLER-ID") || "";
  if (pollerId !== PULL_POLLER_ID) return { ok: false, step: 0 };
  return verifyTwoSecretRequest(
    request,
    env,
    bodyText,
    [env.NOVA_POLLER_SECRET, env.NOVA_POLLER_SECRET_PREVIOUS],
    [env.NOVA_POLLER_SIGNING_SECRET, env.NOVA_POLLER_SIGNING_SECRET_PREVIOUS]
  );
}

// ------------------------------------------------- Pull-model helpers
// Activation flags in the pull model are Worker-side Pages env vars
// (set at deploy, M4, to match the API host's activation.conf at
// cutover). The Worker no longer asks the API for capacity — there is
// no API origin in this model. If the env vars and the host file ever
// disagree, the dispatch-time VM-side commissioning check governs;
// the Worker-side flag only controls what the site admits.
function personalProductionActivated(env) {
  return env.NOVA_PERSONAL_PRODUCTION_ACTIVATED === "true";
}
function publicProductionActivated(env) {
  return env.NOVA_PUBLIC_PRODUCTION_ACTIVATED === "true";
}

// Feature-flag registry (2 Dec 2026, ChatGPT review Q3): every flag
// the Worker reads, with owner, default and review point. Flags are
// read exactly as "true" (fail-closed); experimental flags must not
// silently become permanent — each carries a review note.
//   NOVA_PERSONAL_PRODUCTION_ACTIVATED  owner: Shina  default: off
//     Activated 1 Dec 2026 (permanent, owner decision). Review: none
//     scheduled; deactivation is an owner action only.
//   NOVA_PUBLIC_PRODUCTION_ACTIVATED    owner: Shina  default: off
//     Public capacity gate. Must stay off until the owner approves
//     public opening after abuse/quota review.
//   NOVA_AGNES_ENABLED                  owner: Shina  default: off
//     Agnes provider master switch (images only in production use).
//   NOVA_API_MODE                       owner: Shina  default: (unset)
//     "controlled-test" enables the controlled-test gate paths.
//   NOVA_JOB_RECORD_RETENTION_ENABLED   owner: Shina  default: off
//     Job-record retention sweep (NOVA_JOB_RECORD_RETENTION_DAYS).
const NOVA_FEATURE_FLAGS = [
  "NOVA_PERSONAL_PRODUCTION_ACTIVATED",
  "NOVA_PUBLIC_PRODUCTION_ACTIVATED",
  "NOVA_AGNES_ENABLED",
  "NOVA_API_MODE",
  "NOVA_JOB_RECORD_RETENTION_ENABLED"
];

// Worker configuration validation (2 Dec 2026): the API surface
// fails closed with an explicit config error when a required
// binding is absent, instead of an opaque handler exception.
// Returns a Response when misconfigured, else null.
function workerConfigError(request, env) {
  const db = env && env.NOVA_DB;
  if (!db || typeof db.prepare !== "function") {
    return new Response(
      JSON.stringify({
        status: "failed",
        error: "config",
        message: "NOVA is not configured: the database binding is missing."
      }),
      {
        status: 500,
        headers: corsHeaders(request, "Content-Type", "GET, POST, OPTIONS")
      }
    );
  }
  return null;
}

// Licence mirror (design v1 §7.2): true when a determination for the
// pinned checkpoint is mirrored in D1. The mirror is a fail-fast copy
// only; the authoritative record is the VM-side file, checked by the
// poller at dispatch.
async function licenceMirrorSatisfied(db, checkpointSha256) {
  try {
    const row = await db
      .prepare(
        "SELECT determination_id FROM licence_mirror WHERE checkpoint_sha256 = ? LIMIT 1"
      )
      .bind(checkpointSha256)
      .first();
    return !!row;
  } catch {
    return false;
  }
}

// Poller liveness (design v1 §7.3): the poller is alive when it has
// polled within the last 5 minutes.
async function pollerAlive(db, nowMs) {
  try {
    const row = await db
      .prepare(
        "SELECT last_poll_at FROM poller_heartbeat WHERE poller_id = ?"
      )
      .bind(PULL_POLLER_ID)
      .first();
    return !!row && nowMs - row.last_poll_at < PULL_HEARTBEAT_MS;
  } catch {
    return false;
  }
}

// Claim the oldest queued personal job, atomically. The UPDATE…RETURNING
// is a single D1 statement, so two pollers (there is only one by design)
// could never claim the same row. The claim is recorded with the
// caller, the attempt count, and a 15-minute lease. Returns the queue
// row, or null when nothing is queued. A job marked
// proof-in-flight-external is never claimed (it is retrieved outside
// the pull model by the operator).
async function claimNextJob(db, pollerId, nowMs) {
  const row = await db
    .prepare(
      `UPDATE pull_queue
         SET state = 'claimed', claimed_by = ?, claimed_at = ?,
             lease_until = ?, heartbeat_at = ?, attempts = attempts + 1,
             updated_at = ?
       WHERE job_id = (
         SELECT job_id FROM pull_queue
         WHERE state = 'queued'
           AND audience = 'personal'
         ORDER BY created_at ASC, job_id ASC
         LIMIT 1
       )
       RETURNING job_id, canonical_hash, attempts, created_at`
    )
    .bind(pollerId, nowMs, nowMs + PULL_LEASE_MS, nowMs, nowMs)
    .first();
  return row || null;
}

// Watchdog sweep (design v1 §2.3). Runs on the 15-minute reconcile
// trigger (handleScheduled) AND at claim time, because Pages Functions
// have no cron triggers — the design's 5-minute cron watchdog is
// replaced by these two triggers (see the design-deviations note in
// the M1 report). Effects, all recorded:
//  - claimed/rendering with a stale heartbeat (> 15 min) and
//    attempts < 3: back to queued (the poller crashed or lost its
//    lease; requeue is safe because the kernel slug is deterministic).
//  - claimed/rendering with a stale heartbeat and attempts >= 3: dead
//    (dead-letter; the operator must intervene).
//  - queued for more than 24 h: failed 'permit-never-issued' (the
//    operator never issued a permit for the job's hash).
// Returns { requeued, deadLettered, expired }.
async function sweepStaleClaims(db, nowMs) {
  const out = { requeued: 0, deadLettered: 0, expired: 0 };
  const staleAt = nowMs - PULL_HEARTBEAT_STALE_MS;
  try {
    const re = await db
      .prepare(
        `UPDATE pull_queue
           SET state = 'queued', claimed_by = NULL, claimed_at = NULL,
               lease_until = NULL, heartbeat_at = NULL, updated_at = ?
         WHERE state IN ('claimed', 'rendering')
           AND heartbeat_at < ?
           AND attempts < ?`
      )
      .bind(nowMs, staleAt, PULL_MAX_ATTEMPTS)
      .run();
    out.requeued = re && re.meta ? re.meta.changes || 0 : 0;
  } catch (e) {
    console.error("[NOVA] pull watchdog requeue failed:", e && e.message);
  }
  try {
    const dead = await db
      .prepare(
        `UPDATE pull_queue
           SET state = 'dead', error = 'lease-expired', updated_at = ?
         WHERE state IN ('claimed', 'rendering')
           AND heartbeat_at < ?
           AND attempts >= ?`
      )
      .bind(nowMs, staleAt, PULL_MAX_ATTEMPTS)
      .run();
    out.deadLettered = dead && dead.meta ? dead.meta.changes || 0 : 0;
  } catch (e) {
    console.error("[NOVA] pull watchdog dead-letter failed:", e && e.message);
  }
  try {
    const old = await db
      .prepare(
        "SELECT job_id FROM pull_queue WHERE state = 'queued' AND created_at < ?"
      )
      .bind(nowMs - PULL_JOB_EXPIRY_MS)
      .all();
    const rows = old && old.results ? old.results : [];
    for (const r of rows) {
      const idxRows = await db
        .prepare("SELECT DISTINCT scene_index FROM scenes WHERE job_id = ?")
        .bind(r.job_id)
        .all();
      const indexes = ((idxRows && idxRows.results) || []).map(
        (x) => x.scene_index
      );
      await markJobFailed(db, r.job_id, indexes, "permit-never-issued", nowMs);
      await db
        .prepare(
          "UPDATE pull_queue SET state = 'failed', error = 'permit-never-issued', updated_at = ? WHERE job_id = ? AND state = 'queued'"
        )
        .bind(nowMs, r.job_id)
        .run();
      out.expired += 1;
    }
  } catch (e) {
    console.error("[NOVA] pull watchdog expiry failed:", e && e.message);
  }
  return out;
}

// Queue position for a job: 1 + the number of queued jobs created
// before it (1 = next to be claimed). Best-effort; 1 on any failure.
async function pullQueuePosition(db, jobId) {
  try {
    const self = await db
      .prepare("SELECT created_at FROM pull_queue WHERE job_id = ?")
      .bind(jobId)
      .first();
    if (!self) return 1;
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS c FROM pull_queue
         WHERE state = 'queued'
           AND (created_at < ? OR (created_at = ? AND job_id < ?))`
      )
      .bind(self.created_at, self.created_at, jobId)
      .first();
    return (row ? Number(row.c) : 0) + 1;
  } catch {
    return 1;
  }
}

// ------------------------------------------- Kaggle status vocabulary
// DESIGN-MAPPING DECISION (proofs workstream, verified live via Kaggle CLI,
// 25 Nov 2026 — recorded here for the coordinator's final report).
// The wire vocabulary is the prefixed enum `KernelWorkerStatus.*` with
// SEVEN members: QUEUED, RUNNING, COMPLETE, ERROR, CANCEL_REQUESTED,
// CANCEL_ACKNOWLEDGED, NEW_SCRIPT. The design (Rev 3.2 §B-3.2.3.3) assumes
// bare QUEUED/RUNNING/COMPLETE/ERROR and defines six getExecutionState
// states: never-received, accepted, running, completed, failed, unknown.
// This function strips the `KernelWorkerStatus.` prefix and maps all seven
// wire members onto the six design states, FAIL-CLOSED:
//   - QUEUED -> accepted (capacity committed, queued).
//   - RUNNING -> running.
//   - COMPLETE -> completed (finished; still awaits its fileReport to
//     finalise — a completed status never finalises a job on its own).
//   - ERROR -> failed (terminal failure).
//   - CANCEL_REQUESTED -> unknown: a cancel is in flight and the outcome is
//     uncertain — the execution may still complete or be cancelled. It is
//     NOT treated as accepted and NOT treated as failed; reconciliation
//     holds both reservations and waits. Mapping it to failed would release
//     reservations for a job that may still run.
//   - CANCEL_ACKNOWLEDGED -> failed (reason: executor-cancelled): the
//     platform has acknowledged the cancellation, so the execution will
//     not run — a definitive terminal non-success. The failure reason is
//     recorded as a cancellation, not an error, so the operator log shows
//     what actually happened. Safe to release reservations and fail the job.
//   - NEW_SCRIPT -> unknown: the script was received but is not yet queued
//     — acceptance is unconfirmed. Mapping it to never-received would fail
//     a job that exists and may still queue; holding as unknown lets the
//     60-second window and the periodic reconciliation resolve it.
//   - Anything else, or an absent value -> unknown (fail-closed default).
// The authoritative mapping lives where the Kaggle query is executed (the
// API-process executor, another workstream — it MUST apply this same table
// at the source). This Worker-side copy is defence-in-depth: the Worker's
// execution-level status resolution normalises any state it receives
// through this table before deciding, so a raw prefixed value can never be
// misread as an acceptance. No Kaggle job was dispatched to test this.

const KAGGLE_STATUS_MAP = {
  QUEUED: "accepted",
  RUNNING: "running",
  COMPLETE: "completed",
  ERROR: "failed",
  CANCEL_REQUESTED: "unknown",
  CANCEL_ACKNOWLEDGED: "failed",
  NEW_SCRIPT: "unknown"
};

function normalizeExecutorState(raw) {
  if (typeof raw !== "string" || raw.length === 0) return "unknown";
  let value = raw;
  const prefix = "KernelWorkerStatus.";
  if (value.startsWith(prefix)) value = value.slice(prefix.length);
  value = value.toUpperCase();
  return KAGGLE_STATUS_MAP[value] || "unknown";
}

function kaggleCancelReason(raw) {
  if (typeof raw !== "string") return null;
  let value = raw;
  const prefix = "KernelWorkerStatus.";
  if (value.startsWith(prefix)) value = value.slice(prefix.length);
  return value.toUpperCase() === "CANCEL_ACKNOWLEDGED"
    ? "executor-cancelled"
    : null;
}

// ------------------------------------------------- Atomic rate limiting
// Rev 3 §C-1.6: ONE single-statement upsert handles first-use,
// current-window, expired-window, and limit-reached. The outcome is read
// from meta.changes AFTER the statement completes — never used to build
// another statement in the same batch. changes 1 -> allowed; 0 -> 429.

async function rateLimitCheck(db, key, windowMs, limit, nowMs) {
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const windowEnd = windowStart + windowMs;
  const res = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, window_end, count, updated_at)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         window_start = CASE WHEN rate_limits.window_end <= excluded.window_start
                             THEN excluded.window_start ELSE rate_limits.window_start END,
         window_end = CASE WHEN rate_limits.window_end <= excluded.window_start
                           THEN excluded.window_end ELSE rate_limits.window_end END,
         count = CASE WHEN rate_limits.window_end <= excluded.window_start
                      THEN 1 ELSE rate_limits.count + 1 END,
         updated_at = excluded.updated_at
       WHERE (rate_limits.window_end <= excluded.window_start)
          OR (rate_limits.count < ?)`
    )
    .bind(key, windowStart, windowEnd, nowMs, limit)
    .run();
  const changes =
    res && res.meta && typeof res.meta.changes === "number"
      ? res.meta.changes
      : 0;
  if (changes === 1) return { allowed: true, retryAfter: 0 };
  return {
    allowed: false,
    retryAfter: Math.max(1, Math.ceil((windowEnd - nowMs) / 1000))
  };
}

// Keyed-hash IP storage (Rev 2 §14.3): the raw IP is NEVER stored. The
// Worker reads the client IP from CF-Connecting-IP only; X-Forwarded-For
// is never trusted. A missing header (local test) hashes as "unknown".
async function ipRateKey(env, request, scope) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const salt = env.NOVA_IP_HASH_SALT || "nova-ip-hash-salt-v1";
  const hash = await hmacSha256Hex(salt, ip);
  return "ip-" + scope + ":" + hash;
}

// ------------------------------------------------- Retention measurement
// Rev 3.2 §B-3.2.6.2: the retained-bytes figure is the LOGICAL UTF-8
// payload of jobs + scenes (never claimed as physical storage). Exact SQL,
// used identically by the alert check and the sweep report. Counted
// population (Rev 3.2 §B-3.2.5.2): ALL jobs + scenes rows, terminal and
// non-terminal alike; rate_limits excluded.

const RETENTION_MEASURE_SQL = `
  SELECT
    (SELECT COUNT(*) FROM jobs) + (SELECT COUNT(*) FROM scenes) AS retained_rows,
    (SELECT COALESCE(SUM(LENGTH(CAST(id AS BLOB)) + LENGTH(CAST(data AS BLOB))), 0)
       FROM jobs)
    + (SELECT COALESCE(SUM(
          LENGTH(CAST(job_id AS BLOB))
          + LENGTH(CAST(execution_id AS BLOB))
          + LENGTH(CAST(COALESCE(provider_job_id, '') AS BLOB))
          + LENGTH(CAST(status AS BLOB))
          + LENGTH(CAST(COALESCE(error, '') AS BLOB))
          + LENGTH(CAST(COALESCE(output_ref, '') AS BLOB))
          + 32
        ), 0)
       FROM scenes) AS retained_bytes`;

async function measureRetention(db) {
  const row = await db.prepare(RETENTION_MEASURE_SQL).first();
  return {
    retainedRows: row ? Number(row.retained_rows) || 0 : 0,
    retainedBytes: row ? Number(row.retained_bytes) || 0 : 0
  };
}

async function countRetainedRows(db) {
  const row = await db
    .prepare(
      "SELECT (SELECT COUNT(*) FROM jobs) + (SELECT COUNT(*) FROM scenes) AS total"
    )
    .first();
  return row ? Number(row.total) || 0 : 0;
}

// ------------------------------------------- Aggregate recompute (SQL)
// Rev 3 §C-1.3 statement 2, verbatim: the parent aggregate is recomputed
// in SQL from the LATEST attempt per scene index. Never moves backwards
// from running to queued; never overwrites a terminal parent (cancelled /
// expired); a retry's queued row moves partial_failed -> running. Bind
// [jobId, jobId, jobId].

const AGGREGATE_RECOMPUTE_SQL = `
  WITH latest AS (
    SELECT scene_index, MAX(attempt) AS max_attempt
    FROM scenes WHERE job_id = ? GROUP BY scene_index
  ),
  cur AS (
    SELECT s.status AS st FROM scenes s
    JOIN latest l ON l.scene_index = s.scene_index AND l.max_attempt = s.attempt
    WHERE s.job_id = ?
  )
  UPDATE jobs SET data = json_set(data, '$.status', (
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM cur WHERE st IN ('dispatched','running')) THEN 'running'
      WHEN EXISTS (SELECT 1 FROM cur WHERE st = 'queued')
       AND EXISTS (SELECT 1 FROM cur WHERE st = 'succeeded') THEN 'running'
      WHEN NOT EXISTS (SELECT 1 FROM cur WHERE st <> 'succeeded') THEN 'succeeded'
      WHEN EXISTS (SELECT 1 FROM cur WHERE st = 'succeeded')
       AND EXISTS (SELECT 1 FROM cur WHERE st IN ('failed','timed-out','cancelled')) THEN 'partial_failed'
      WHEN NOT EXISTS (SELECT 1 FROM cur WHERE st NOT IN ('failed','timed-out','cancelled')) THEN 'failed'
      ELSE 'queued'
    END
  ))
  WHERE id = ?
    AND json_extract(data, '$.status') NOT IN ('cancelled','expired')`;

// Scene statuses that are terminal for the aggregate / retry rules.
const SCENE_TERMINAL = new Set(["succeeded", "failed", "timed-out", "cancelled"]);
const PARENT_TERMINAL = new Set([
  "succeeded", "partial_failed", "failed", "cancelled", "expired"
]);

// Completeness (Rev 3.5 §C-3.5.1.2): a job's initial scene set is complete
// iff, for EVERY expected scene index, exactly one row exists with that
// job_id, that scene_index, and attempt = 1. Retry rows (attempt >= 2)
// are NEVER substitutes. A total row count is never a completeness check.
function findMissingAttempt1Indexes(expectedIndexes, sceneRows) {
  const present = new Set();
  for (const row of sceneRows) {
    if (row.attempt === 1) present.add(row.scene_index);
  }
  return expectedIndexes.filter((idx) => !present.has(idx));
}

function planIndexesFromJob(job) {
  if (job.mode === "plan" && Array.isArray(job.scenes)) {
    return job.scenes.map((s) => s.index);
  }
  return [0];
}

// ------------------------------------------- Worker -> API process
// Rev 2 §3.4/§3.5 + Rev 3 §C-1.7: a resolvable HOSTNAME is mandatory for
// the API origin. A literal IPv4/IPv6 address is NOT permitted (Workers
// subrequests require a hostname URL) — such an origin is treated as
// unconfigured, the API is unreachable, and generation returns the honest
// 503. `localhost` is a hostname, not a literal IP, and is permitted (the
// controlled-test harness uses it). The origin is a deployment parameter,
// never hardcoded, never guessed.

// ------------------------------------------------- Owner-token gate (§4.1)
// Rev 4.8 §5.3 + reviewer correction: the Worker verifies the ACTUAL
// owner token (env.NOVA_OWNER_TOKEN) with a constant-time comparison.
// The API-side ownerTokenId check is only a secondary consistency check
// — it is NEVER described as authoritative owner authentication, because
// an identifier is not a credential: anyone who can name the id would
// pass it. The token VALUE never touches the API host and never leaves
// this Worker; it is compared here, in the Worker, and only the
// Worker-asserted ownerTokenId (env.NOVA_OWNER_TOKEN_ID) is bound to the
// job record and the submit body.
// Returns { ok: true } or { ok: false, reason } where reason is
// "not-configured" (no token configured on this Worker — a deployment
// error, surfaced as 500), "missing" (no token presented), or "invalid"
// (wrong token, or a revoked/previous-generation token — indistinguishable
// by design, both fail closed).
function verifyOwnerToken(env, presented) {
  const expected = env.NOVA_OWNER_TOKEN;
  if (typeof expected !== "string" || expected.length === 0) {
    return { ok: false, reason: "not-configured" };
  }
  if (typeof presented !== "string" || presented.length === 0) {
    return { ok: false, reason: "missing" };
  }
  if (presented.length !== expected.length) {
    return { ok: false, reason: "invalid" };
  }
  const ok = timingSafeEqual(
    new TextEncoder().encode(presented),
    new TextEncoder().encode(expected)
  );
  return ok ? { ok: true } : { ok: false, reason: "invalid" };
}

// ------------------------------------------------- Capacity preflight (§4.3)
// The Worker-side port of the API's verifyCapacityResponse
// (gpu-cloud/src/api-server/activation.js): verifies a signed capacity
// response through the actual Worker boundary before routing on it.
// Checks, in order: the signing secret is configured; the signature is
// well-formed; the timestamp is well-formed and within ±5 s; the nonce
// is well-formed; the HMAC verifies (constant-time) over
// timestamp + "\n" + requestNonce + "\n" + SHA256_HEX(body); the body
// parses and carries the required boolean fields; the audience and the
// nonce echo match the request; and the body is internally consistent
// (authorised implies activated, production mode, no kill-switch; a
// reason is present exactly when the mode is unauthorised). Returns
// { ok: true, body } or { ok: false, reason }.
// POST /internal/submit (Rev 2 §3.4, Rev 3.2 §B-3.2.8): the response
// carries dispatchState "slot-claimed" (or "executor-accepted" when
// acceptance already arrived). The 202 is returned after the spending
// reservation exists AND the slot is claimed — executor acceptance is
// confirmed asynchronously and reported through status, not a precondition
// of the 202. A spending reservation alone is never sufficient for a 202.
// ------------------------------------------------- Creation batch (D1)
// Rev 3.2 §B-3.2.1 + Rev 3.3 §C-3.3.1 + Rev 3.4 §C-3.4.1: ONE D1 batch()
// of exactly 2+N statements, constructed ENTIRELY before submission.
// Statement 1: combined conditional parent insert — (a) no row with this
// jobId, (b) per-token active-job cap < 3, (c) COMPLETE footprint fits:
// existing retained rows + 1 + N <= 100000. Statements 2..N+1: one
// marker-gated scene insert per initial scene row (attempt 1, deterministic
// execution ID). NO NOT EXISTS on the scene inserts: on the fresh path the
// marker matches, so an insert either inserts exactly one row or fails
// with a PRIMARY KEY violation that rolls the whole batch back; on the
// duplicate path the fresh marker matches no stored parent, so every scene
// insert is a no-op by construction. Statement N+2: read-back of the parent
// row. If a statement fails, the whole batch rolls back (no partial state).

function buildCreationBatch(db, jobData, scenes, creationToken) {
  const n = scenes.length;
  const stmts = [];
  stmts.push(
    db
      .prepare(
        `INSERT INTO jobs (id, data)
         SELECT ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE id = ?)
           AND (SELECT COUNT(*) FROM jobs
                WHERE json_extract(data, '$.accessTokenHash') = ?
                  AND json_extract(data, '$.status')
                      NOT IN ('succeeded','failed','timed-out','cancelled','expired')) < 3
           AND (SELECT COUNT(*) FROM jobs) + (SELECT COUNT(*) FROM scenes) + 1 + ? <= 100000`
      )
      .bind(
        jobData.id,
        JSON.stringify(jobData),
        jobData.id,
        jobData.accessTokenHash,
        n
      )
  );
  for (const scene of scenes) {
    const executionId =
      jobData.id + ":scene-" + scene.index + ":attempt-1";
    stmts.push(
      db
        .prepare(
          `INSERT INTO scenes (job_id, scene_index, attempt, execution_id, provider_job_id,
                              status, error, output_ref, expires_at, updated_at)
           SELECT ?, ?, 1, ?, NULL, 'queued', NULL, NULL, NULL, ?
           WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?
                         AND json_extract(data, '$.creationToken') = ?)`
        )
        .bind(
          jobData.id,
          scene.index,
          executionId,
          jobData.createdAtMs,
          jobData.id,
          creationToken
        )
    );
  }
  // Pull model (design v1 §3.1 step 8): one pull_queue row per job,
  // guarded by the same creationToken check as the scene rows, so a
  // failed batch rolls back the queue row with the rest. The row is the
  // dispatch: the poller claims it, never the API.
  stmts.push(
    db
      .prepare(
        `INSERT INTO pull_queue (job_id, state, canonical_hash, audience,
                               claimed_by, claimed_at, lease_until,
                               heartbeat_at, attempts, r2_key, clip_sha256,
                               clip_bytes, error, created_at, updated_at)
         SELECT ?, 'queued', ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL,
                NULL, NULL, ?, ?
         WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?
                       AND json_extract(data, '$.creationToken') = ?)`
      )
      .bind(
        jobData.id,
        jobData.requestIdentityHash,
        jobData.audience || "public",
        jobData.createdAtMs,
        jobData.createdAtMs,
        jobData.id,
        creationToken
      )
  );
  stmts.push(
    db.prepare("SELECT id, data FROM jobs WHERE id = ?").bind(jobData.id)
  );
  return stmts;
}

// Mark a job + its scenes failed after a dispatch failure (compensation,
// Rev 2 §10.3): one batch — per-scene conditional failure updates, the
// SQL-side aggregate recompute, and the reconciliation flag. No
// read-modify-write: every statement is conditional SQL.
async function markJobFailed(db, jobId, sceneIndexes, reason, nowMs) {
  const stmts = [];
  for (const idx of sceneIndexes) {
    stmts.push(
      db
        .prepare(
          `UPDATE scenes SET status = 'failed', error = ?, updated_at = ?
           WHERE job_id = ? AND scene_index = ? AND attempt = (
             SELECT MAX(attempt) FROM scenes WHERE job_id = ? AND scene_index = ?)
             AND status NOT IN ('succeeded','failed','timed-out','cancelled')`
        )
        .bind(reason, nowMs, jobId, idx, jobId, idx)
    );
  }
  stmts.push(db.prepare(AGGREGATE_RECOMPUTE_SQL).bind(jobId, jobId, jobId));
  stmts.push(
    db
      .prepare(
        "UPDATE jobs SET data = json_set(data, '$.reconciliationNeeded', 1, '$.updatedAt', ?) WHERE id = ?"
      )
      .bind(new Date(nowMs).toISOString(), jobId)
  );
  await db.batch(stmts);
}

// Read the request body as raw bytes with the 16 KB guard and fatal UTF-8
// decoding (Rev 2 §5.1, Rev 3.2 §B-3.2.10.2). Returns { text } or
// { error: { status, message } }.
async function readRawBody(request) {
  let buf;
  try {
    buf = await request.arrayBuffer();
  } catch {
    return { error: { status: 400, message: "Invalid request body." } };
  }
  if (buf.byteLength > PHASE3_MAX_BODY_BYTES) {
    return {
      error: {
        status: 413,
        message: "The request body exceeds the allowed size."
      }
    };
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return {
      error: { status: 400, message: "The request body is not valid UTF-8." }
    };
  }
  return { text };
}

// Controlled-test mode gate (Rev 3 §C-1.4). The mode is a property of the
// deployment, never of a request: no request parameter, header, or body
// field can enable it. Returns null when the request may proceed, or
// { status, body } to return immediately.
// - production + test key presented -> 401 (no test credential exists there)
// - controlled-test + test key presented but wrong -> 401
// - controlled-test + no test key -> 503 (a public request)
// - production (any request) -> 503 (no production capacity authorised)
function controlledTestGate(request, env) {
  const mode = phase3ApiMode(env);
  const presented = request.headers.get("X-NOVA-TEST-KEY");
  if (mode === "production") {
    if (presented) {
      return {
        status: 401,
        body: { error: "unauthorised" }
      };
    }
    return {
      status: 503,
      body: {
        error: "capacity_unavailable",
        message:
          "No video generation capacity is available right now. Please try again in a few minutes.",
        retryAfterSeconds: 120
      }
    };
  }
  // controlled-test mode
  if (!presented) {
    return {
      status: 503,
      body: {
        error: "capacity_unavailable",
        message:
          "No video generation capacity is available right now. Please try again in a few minutes.",
        retryAfterSeconds: 120
      }
    };
  }
  const expected = env.NOVA_TEST_KEY;
  if (
    typeof expected !== "string" ||
    expected.length === 0 ||
    presented.length !== expected.length ||
    !timingSafeEqual(
      new TextEncoder().encode(presented),
      new TextEncoder().encode(expected)
    )
  ) {
    return { status: 401, body: { error: "unauthorised" } };
  }
  return null;
}

// Build the GET /api/status body (Rev 2 §4.2) from a job record + its
// scene rows. One entry per planned scene index, latest attempt only.
// While a retry is active the retried scene reports retrying: true and the
// parent reports running (Rev 3 §C-1.5 communication rule).
async function buildStatusBody(db, job, nowMs) {
  const rows = await db
    .prepare(
      `SELECT scene_index, attempt, execution_id, provider_job_id, status,
              error, output_ref, expires_at, updated_at
       FROM scenes WHERE job_id = ? ORDER BY scene_index ASC, attempt ASC`
    )
    .bind(job.id)
    .all();
  const sceneRows = (rows && rows.results) || [];
  const latest = new Map();
  for (const r of sceneRows) {
    const cur = latest.get(r.scene_index);
    if (!cur || r.attempt > cur.attempt) latest.set(r.scene_index, r);
  }
  const scenes = [];
  let expiresAt = null;
  for (const idx of planIndexesFromJob(job)) {
    const r = latest.get(idx);
    if (!r) {
      // Incomplete initial scene set (Rev 3.4/3.5): surfaced honestly.
      scenes.push({
        index: idx,
        attempt: 1,
        executionId: job.id + ":scene-" + idx + ":attempt-1",
        status: "missing",
        error: "Scene row missing.",
        expiresAt: null,
        retrying: false,
        downloadUrl: null
      });
      continue;
    }
    const exp = r.expires_at === null || r.expires_at === undefined
      ? null
      : r.expires_at;
    if (exp !== null && (expiresAt === null || exp > expiresAt)) {
      expiresAt = exp;
    }
    const earlierFailed = sceneRows.some(
      (x) =>
        x.scene_index === idx &&
        x.attempt < r.attempt &&
        (x.status === "failed" || x.status === "timed-out")
    );
    const retrying =
      r.attempt > 1 &&
      earlierFailed &&
      (r.status === "queued" ||
        r.status === "dispatched" ||
        r.status === "running");
    const downloadable =
      r.status === "succeeded" &&
      r.output_ref &&
      exp !== null &&
      exp > nowMs;
    scenes.push({
      index: idx,
      attempt: r.attempt,
      executionId: r.execution_id,
      status: r.status,
      error: r.error || null,
      expiresAt: exp,
      retrying,
      downloadUrl: downloadable
        ? "/api/download?jobId=" + job.id + "&scene=" + idx
        : null
    });
  }
  const firstReady = scenes.find((s) => s.downloadUrl);
  const body = {
    jobId: job.id,
    status: job.status,
    engine: job.engine || "ltx-video-2b",
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    progress:
      job.status === "running"
        ? { stage: "generating", framesTotal: 121 }
        : null,
    expiresAt,
    downloadUrl: firstReady ? firstReady.downloadUrl : null,
    error: job.error || null,
    scenes,
    dispatchState: job.dispatchState || null,
    ...(job.deploymentMode === "controlled-test"
      ? { mode: "controlled-test" }
      : {})
  };
  // Pull model: surface the queue state when a queue row exists, so
  // the site can show 'waiting for permit' / queue position without a
  // second call. Best-effort; the status body stands without it.
  try {
    const q = await db
      .prepare(
        "SELECT state, attempts, error FROM pull_queue WHERE job_id = ?"
      )
      .bind(job.id)
      .first();
    if (q) {
      body.queue = {
        state: q.state,
        attempts: q.attempts,
        error: q.error || null,
        needs_permit: job.needsPermit === true,
        queue_position:
          q.state === "queued"
            ? await pullQueuePosition(db, job.id)
            : null
      };
    }
  } catch {
    // ignore
  }
  return body;
}

function capacityUnavailableBody() {
  return {
    error: "capacity_unavailable",
    message:
      "No video generation capacity is available right now. Please try again in a few minutes.",
    retryAfterSeconds: 120
  };
}

// ------------------------------------------------- Per-job keyframes
// POST /api/keyframe (1 Dec 2026): stage one keyframe image for later
// reference by POST /api/generate. The owner-token gate fires BEFORE
// the body is read or inspected — an unauthenticated submission 401s
// without the Worker ever looking at the bytes, so the endpoint cannot
// be used as an image-validation oracle. Validation is structural
// (magic + dimension parse + chunk/marker walk, bounds-checked); the
// poller fully decodes and re-verifies the digest before dispatch, so
// a structurally-plausible-but-undecodable image fails loudly at
// dispatch, never silently renders. Bytes are stored content-addressed
// in R2 (keyframes/<sha256>) and the digest is recorded in D1 bound to
// the verified owner identity; /api/generate refuses a digest that was
// not staged by that identity.

async function sha256BytesHex(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Structural image validation. Returns { ok: true, contentType, width,
// height } or { ok: false, message }. PNG: 8-byte magic, IHDR first
// (13-byte payload), then a bounds-checked chunk walk that must reach
// IEND exactly at the end of the buffer. JPEG: SOI, a marker walk that
// must find a SOF0/SOF1/SOF2 dimension record and an SOS, and the file
// must end with EOI. Dimensions must sit inside
// [KEYFRAME_MIN_DIM, KEYFRAME_MAX_DIM] on both axes (the poller
// centre-crops + resizes to the 1024x576 render size).
function parseKeyframeImage(bytes) {
  const bad = (message) => ({ ok: false, message });
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) {
    return bad("The keyframe image is too small to be a valid image.");
  }
  const dimsOk = (w, h) =>
    Number.isInteger(w) && Number.isInteger(h) &&
    w >= KEYFRAME_MIN_DIM && w <= KEYFRAME_MAX_DIM &&
    h >= KEYFRAME_MIN_DIM && h <= KEYFRAME_MAX_DIM;
  // PNG
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e &&
    bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a &&
    bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    const u32 = (o) =>
      ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
    const typeAt = (o) =>
      String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (bytes.length < 8 + 8 + 13 + 4 || u32(8) !== 13 || typeAt(12) !== "IHDR") {
      return bad("The keyframe image is not a valid PNG.");
    }
    const width = u32(16);
    const height = u32(20);
    if (!dimsOk(width, height)) {
      return bad("The keyframe image dimensions are out of range.");
    }
    let offset = 8;
    let sawIend = false;
    while (offset + 8 <= bytes.length) {
      const len = u32(offset);
      const type = typeAt(offset + 4);
      if (offset + 12 + len > bytes.length) {
        return bad("The keyframe image is not a valid PNG.");
      }
      offset += 12 + len;
      if (type === "IEND") {
        sawIend = offset === bytes.length;
        break;
      }
    }
    if (!sawIend) {
      return bad("The keyframe image is not a valid PNG.");
    }
    return { ok: true, contentType: "image/png", width, height };
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
      return bad("The keyframe image is not a valid JPEG.");
    }
    let offset = 2;
    let width = 0;
    let height = 0;
    let sawSos = false;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        return bad("The keyframe image is not a valid JPEG.");
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd9) break; // EOI
      if (marker === 0xda) { sawSos = true; break; } // SOS: entropy data follows
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2; // standalone marker, no length
        continue;
      }
      const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (segLen < 2 || offset + 2 + segLen > bytes.length) {
        return bad("The keyframe image is not a valid JPEG.");
      }
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (segLen < 7) {
          return bad("The keyframe image is not a valid JPEG.");
        }
        height = (bytes[offset + 5] << 8) | bytes[offset + 6];
        width = (bytes[offset + 7] << 8) | bytes[offset + 8];
      }
      offset += 2 + segLen;
    }
    if (!sawSos || !dimsOk(width, height)) {
      return bad(
        width || height
          ? "The keyframe image dimensions are out of range."
          : "The keyframe image is not a valid JPEG."
      );
    }
    return { ok: true, contentType: "image/jpeg", width, height };
  }
  return bad("The keyframe image must be a PNG or JPEG image.");
}

async function handleKeyframeUpload(request, env) {
  const headers = corsHeaders(
    request,
    "Content-Type, X-NOVA-OWNER-TOKEN",
    "POST, OPTIONS"
  );
  const respond = (status, data, extra) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...headers, ...(extra || {}) }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, {
      status: "failed",
      message: "Only POST requests are allowed."
    });
  }

  // Owner-token gate FIRST (before the body is read): the same gate as
  // a personal /api/generate. Missing/wrong/revoked tokens fail closed
  // with the same generic 401; an unconfigured Worker is a 500.
  const ownerCheck = verifyOwnerToken(
    env,
    request.headers.get("X-NOVA-OWNER-TOKEN") || ""
  );
  if (!ownerCheck.ok) {
    if (ownerCheck.reason === "not-configured") {
      return respond(500, {
        status: "failed",
        message: "NOVA could not stage the keyframe. Please try again."
      });
    }
    return respond(401, {
      status: "failed",
      message: "A valid owner token is required."
    });
  }
  const verifiedOwnerTokenId = env.NOVA_OWNER_TOKEN_ID;
  if (typeof verifiedOwnerTokenId !== "string" || verifiedOwnerTokenId.length === 0) {
    return respond(500, {
      status: "failed",
      message: "NOVA could not stage the keyframe. Please try again."
    });
  }
  // A personal request in PRODUCTION mode bypasses the controlled-test
  // gate (same rule as /api/generate); in controlled-test mode the test
  // key is still required.
  const gate = phase3ApiMode(env) === "production"
    ? null
    : controlledTestGate(request, env);
  if (gate) {
    return respond(gate.status, { status: "failed", ...gate.body });
  }

  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, {
      status: "failed",
      message: "NOVA could not stage the keyframe. Please try again."
    });
  }
  if (!r2Endpoint(env)) {
    return respond(503, {
      status: "failed",
      error: "r2-unavailable",
      message: "Keyframe staging is not available right now. Please try again later."
    });
  }
  const nowMs = Date.now();
  const ipKey = await ipRateKey(env, request, "kf");
  const rl = await rateLimitCheck(
    db,
    ipKey,
    3600000,
    PHASE3_GEN_LIMIT_PER_HOUR,
    nowMs
  );
  if (!rl.allowed) {
    return respond(
      429,
      {
        status: "failed",
        message: "Rate limit exceeded. Please try again later."
      },
      { "Retry-After": String(rl.retryAfter) }
    );
  }

  let buf;
  try {
    buf = await request.arrayBuffer();
  } catch {
    return respond(400, {
      status: "failed",
      message: "Invalid request body."
    });
  }
  if (buf.byteLength > KEYFRAME_MAX_BYTES) {
    return respond(413, {
      status: "failed",
      message: "The keyframe image exceeds the allowed size."
    });
  }
  const bytes = new Uint8Array(buf);
  const parsedImage = parseKeyframeImage(bytes);
  if (!parsedImage.ok) {
    return respond(400, { status: "failed", message: parsedImage.message });
  }
  const declaredType = (request.headers.get("Content-Type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (declaredType !== parsedImage.contentType) {
    return respond(400, {
      status: "failed",
      message: "The keyframe Content-Type does not match the image."
    });
  }

  const sha256 = await sha256BytesHex(buf);
  const key = "keyframes/" + sha256;

  // Content-addressed: an identical re-stage by the same owner is an
  // idempotent 200 (the object and row already exist).
  const existing = await db
    .prepare("SELECT sha256, owner_token_id FROM keyframes WHERE sha256 = ?")
    .bind(sha256)
    .first();
  if (existing) {
    if (existing.owner_token_id !== verifiedOwnerTokenId) {
      return respond(409, {
        status: "failed",
        error: "keyframe-conflict",
        message: "This keyframe digest is bound to a different owner identity."
      });
    }
    return respond(200, {
      status: "staged",
      keyframe: {
        sha256,
        contentType: parsedImage.contentType,
        bytes: buf.byteLength,
        width: parsedImage.width,
        height: parsedImage.height
      }
    });
  }

  // Store the bytes, then verify the stored object exists (a PUT 200
  // alone completes nothing — the upload contract's rule), then record
  // the digest. R2 first: a D1 row must never point at absent bytes.
  const putUrl = await r2PresignedUrl(env, "PUT", key, 15 * 60);
  if (!putUrl) {
    return respond(503, {
      status: "failed",
      error: "r2-unavailable",
      message: "Keyframe staging is not available right now. Please try again later."
    });
  }
  let putRes;
  try {
    putRes = await fetch(putUrl, { method: "PUT", body: buf });
  } catch (e) {
    console.error("[NOVA] keyframe R2 PUT failed:", e && e.message);
    return respond(500, {
      status: "failed",
      message: "NOVA could not stage the keyframe. Please try again."
    });
  }
  if (!putRes.ok) {
    console.error("[NOVA] keyframe R2 PUT status:", putRes.status);
    return respond(500, {
      status: "failed",
      message: "NOVA could not stage the keyframe. Please try again."
    });
  }
  const head = await r2HeadObject(env, key);
  if (!head.exists) {
    console.error("[NOVA] keyframe R2 verify failed for " + sha256.slice(0, 12));
    return respond(500, {
      status: "failed",
      message: "NOVA could not stage the keyframe. Please try again."
    });
  }
  await db
    .prepare(
      `INSERT OR IGNORE INTO keyframes
         (sha256, owner_token_id, content_type, bytes, width, height, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      sha256,
      verifiedOwnerTokenId,
      parsedImage.contentType,
      buf.byteLength,
      parsedImage.width,
      parsedImage.height,
      nowMs
    )
    .run();
  const row = await db
    .prepare("SELECT sha256, owner_token_id FROM keyframes WHERE sha256 = ?")
    .bind(sha256)
    .first();
  if (!row || row.owner_token_id !== verifiedOwnerTokenId) {
    return respond(409, {
      status: "failed",
      error: "keyframe-conflict",
      message: "This keyframe digest is bound to a different owner identity."
    });
  }
  return respond(200, {
    status: "staged",
    keyframe: {
      sha256,
      contentType: parsedImage.contentType,
      bytes: buf.byteLength,
      width: parsedImage.width,
      height: parsedImage.height
    }
  });
}

// Post-gate keyframe existence check for /api/generate: every digest
// referenced by the normalized request must have a staged row bound to
// the verified owner identity. Returns { ok: true } or
// { ok: false, missing: [digest, ...] }.
async function verifyStagedKeyframes(db, normalized, ownerTokenId) {
  const digests = new Set();
  for (const scene of normalized.scenes) {
    if (scene.keyframes) {
      digests.add(scene.keyframes.first);
      if (scene.keyframes.last) digests.add(scene.keyframes.last);
    }
  }
  if (digests.size === 0) return { ok: true };
  const list = [...digests];
  const placeholders = list.map(() => "?").join(", ");
  const res = await db
    .prepare(
      `SELECT sha256 FROM keyframes
        WHERE owner_token_id = ? AND sha256 IN (${placeholders})`
    )
    .bind(ownerTokenId, ...list)
    .all();
  const found = new Set(((res && res.results) || []).map((r) => r.sha256));
  const missing = list.filter((d) => !found.has(d));
  if (missing.length === 0) return { ok: true };
  // Name the first scene/role whose digest is missing (2 Dec 2026
  // keyframe UX): the owner submitted these digests, so naming their
  // own scene leaks nothing and makes the refusal actionable.
  for (const scene of normalized.scenes) {
    if (!scene.keyframes) continue;
    if (missing.includes(scene.keyframes.first)) {
      return { ok: false, missing, sceneIndex: scene.index, role: "first" };
    }
    if (scene.keyframes.last && missing.includes(scene.keyframes.last)) {
      return { ok: false, missing, sceneIndex: scene.index, role: "last" };
    }
  }
  return { ok: false, missing };
}

// ------------------------------------------------- POST /api/generate
// Rev 2 §4.2 + §5.1, Rev 3 §C-1.4/§C-1.6/§C-2.1/§C-2.2, Rev 3.1 §A-3.1.1,
// Rev 3.2 §B-3.2.1/§B-3.2.2/§B-3.2.8, Rev 3.3 §C-3.3.1, Rev 3.4 §C-3.4.1,
// Rev 3.5 §C-3.5.1.

async function handleGenerate(request, env) {
  const headers = corsHeaders(
    request,
    "Content-Type, X-NOVA-JOB-TOKEN, X-NOVA-TEST-KEY, X-NOVA-OWNER-TOKEN",
    "POST, OPTIONS"
  );
  const respond = (status, data, extra) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...headers, ...(extra || {}) }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, {
      status: "failed",
      message: "Only POST requests are allowed."
    });
  }

  const raw = await readRawBody(request);
  if (raw.error) {
    return respond(raw.error.status, {
      status: "failed",
      message: raw.error.message
    });
  }
  let parsed;
  try {
    parsed = parseStrictJson(raw.text);
  } catch {
    return respond(400, { status: "failed", message: "Invalid JSON request." });
  }
  const v = validateGenerateBody(parsed);
  if (!v.ok) {
    return respond(400, {
      jobId:
        parsed.value && typeof parsed.value.jobId === "string"
          ? parsed.value.jobId
          : undefined,
      status: "failed",
      message: v.message
    });
  }
  const normalized = v.normalized;
  const jobId = normalized.jobId;

  const token = request.headers.get("X-NOVA-JOB-TOKEN") || "";
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    return respond(400, {
      jobId,
      status: "failed",
      message: "A valid 64-character NOVA job access token is required."
    });
  }

  // Personal audience — owner-token gate (Rev 4.8 §5.3, reviewer
  // correction). The ACTUAL owner token is verified here, in the Worker,
  // with a constant-time comparison against env.NOVA_OWNER_TOKEN. A
  // request-supplied ownerTokenId or any other identifier is NOT
  // authentication and is ignored: the verified identity bound to the
  // job is env.NOVA_OWNER_TOKEN_ID, asserted by this Worker. Missing,
  // wrong, or revoked (previous-generation) tokens all fail closed
  // with 401 and the same generic message; a Worker with no owner
  // token configured is a deployment error (500). This runs before the
  // controlled-test gate and before any job record is created, so a
  // personal request without a valid owner token can never create a
  // personal job — fresh or duplicate.
  const isPersonal = normalized.audience === "personal";
  let verifiedOwnerTokenId = null;
  if (isPersonal) {
    const ownerCheck = verifyOwnerToken(
      env,
      request.headers.get("X-NOVA-OWNER-TOKEN") || ""
    );
    if (!ownerCheck.ok) {
      if (ownerCheck.reason === "not-configured") {
        return respond(500, {
          jobId,
          status: "failed",
          message: "NOVA could not save the production job. Please try again."
        });
      }
      return respond(401, {
        jobId,
        status: "failed",
        message: "A valid owner token is required."
      });
    }
    verifiedOwnerTokenId = env.NOVA_OWNER_TOKEN_ID;
    if (typeof verifiedOwnerTokenId !== "string" || verifiedOwnerTokenId.length === 0) {
      return respond(500, {
        jobId,
        status: "failed",
        message: "NOVA could not save the production job. Please try again."
      });
    }
  }

  // Controlled-test mode gate (deployment fact, never a request field).
  // A personal request in PRODUCTION mode bypasses this gate — the gate
  // 503s all production requests, and the personal path is instead gated
  // by the capacity preflight below (owner token + signed capacity).
  // In controlled-test mode the test key is still required for personal
  // requests, exactly as for public ones. A public request never
  // bypasses the gate, even when it carries an owner token.
  const gate = isPersonal && phase3ApiMode(env) === "production"
    ? null
    : controlledTestGate(request, env);
  if (gate) {
    return respond(gate.status, { jobId, status: "failed", ...gate.body });
  }

  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, {
      jobId,
      status: "failed",
      message: "NOVA could not save the production job. Please try again."
    });
  }
  const nowMs = Date.now();

  // Per-IP generation limit (10/hour, atomic upsert).
  const ipKey = await ipRateKey(env, request, "gen");
  const rl = await rateLimitCheck(
    db,
    ipKey,
    3600000,
    PHASE3_GEN_LIMIT_PER_HOUR,
    nowMs
  );
  if (!rl.allowed) {
    return respond(
      429,
      {
        jobId,
        status: "failed",
        message: "Rate limit exceeded. Please try again later."
      },
      { "Retry-After": String(rl.retryAfter) }
    );
  }

  // Pull model (design v1 §3.1 steps 5–7): the Worker no longer calls
  // the API — there is no API origin in this model, and no job record
  // is created until the checks below pass.
  // (5) Licence mirror: the determination for the pinned checkpoint
  // must be mirrored in D1, or the job would wait forever for a
  // dispatch the VM-side licence check would refuse. 403
  // licence-undetermined, NO job record.
  // (6) Activation: a public request is refused (public stays 503 —
  // no permitted provider exists for it, in either mode). A personal
  // request is admitted with the personal flag on, or admitted as
  // queued with needs_permit: true when the flag is off (visible on
  // /api/status as 'waiting for permit'); the poller dispatches it
  // when its live VM-side activation read authorises dispatch, or
  // when the commissioningAuthorised() permit predicate passes
  // (activation-or-permit, 1 Dec 2026).
  // (7) Poller liveness is NOT a gate at enqueue: a job queued while
  // the poller is offline waits for the poller to return (EX-PULL-1,
  // approved). Poller state is visible on /api/capacity.
  if (!isPersonal) {
    return respond(503, { jobId, ...capacityUnavailableBody() });
  }
  if (!(await licenceMirrorSatisfied(db, CHECKPOINT_SHA256))) {
    return respond(403, {
      jobId,
      status: "failed",
      error: "licence-undetermined",
      message: "Video generation is not available right now. Please try again later."
    });
  }
  // Keyframe existence (post-gate): every referenced digest must have
  // been staged by this verified owner identity. Runs after the owner
  // gate, so an unauthenticated request 401s before any staged-image
  // lookup — the gate never leaks which digests exist.
  const kfCheck = await verifyStagedKeyframes(db, normalized, verifiedOwnerTokenId);
  if (!kfCheck.ok) {
    const where = Number.isInteger(kfCheck.sceneIndex)
      ? "Scene " + (kfCheck.sceneIndex + 1) + " " + (kfCheck.role === "last" ? "last-frame" : "first-frame") + " keyframe has not been staged. "
      : "A referenced keyframe has not been staged. ";
    return respond(400, {
      jobId,
      status: "failed",
      error: "keyframe-not-found",
      message: where + "Stage it via POST /api/keyframe first."
    });
  }
  const needsPermit = !personalProductionActivated(env);

  const tokenHash = await sha256Hex(token);
  const canonical = buildCanonicalRequest(normalized);
  const requestIdentityHash = await sha256Hex(canonical);
  const creationToken = crypto.randomUUID();
  const nowIso = new Date(nowMs).toISOString();
  const jobData = {
    id: jobId,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdAtMs: nowMs,
    status: "queued",
    mode: normalized.mode,
    engine: "ltx-video-2b",
    model: "ltx-video-2b",
    frames: 121,
    resolution: "1024x576",
    fps: 24,
    accessTokenHash: tokenHash,
    requestIdentityHash,
    requestIdentityVersion: CANONICAL_REQUEST_VERSION,
    dispatchState: "intent-recorded",
    creationToken,
    deploymentMode: phase3ApiMode(env)
  };
  // Personal binding: the verified identity (Worker-asserted, never a
  // request field), the audience, and the owner's explicitly selected
  // purpose are stored on the job record. ownerDeliberateActVerified
  // here is the WORKER-side audit record that the Worker verified the
  // owner's deliberate act (owner token verified against the actual
  // secret + purpose explicitly selected in the same authenticated
  // session) — it records the Worker's verification of the owner token
  // and purpose selection, NOT any statement about the content, and it
  // is NOT sent to the API and the API never trusts it; the API
  // generates its own signed attestation. (Round 3: renamed from
  // nonCommercialAttested — a field named `nonCommercialAttested: true`
  // in the audit record reads as an assertion, which is exactly the
  // failure the signed attestation was meant to remove. The old name
  // survives only as the name of the incoming request boolean, which
  // the API ignores outright.) No purpose default:
  // normalized.nonCommercialPurpose is always set for personal jobs
  // (validateGenerateBody refuses the request without one). The
  // API-side ownerTokenId check is a secondary consistency check on
  // this value.
  if (isPersonal) {
    jobData.audience = "personal";
    jobData.ownerTokenId = verifiedOwnerTokenId;
    jobData.ownerDeliberateActVerified = true;
    jobData.nonCommercialPurpose = normalized.nonCommercialPurpose;
    // Pull model: the flag-off job waits for a permit (the poller only
    // dispatches it when the VM-side commissioningAuthorised() predicate
    // passes). Stored so /api/status can show 'waiting for permit'.
    jobData.needsPermit = needsPermit;
  }
  if (normalized.mode === "single") {
    jobData.prompt = normalized.prompt;
    if (normalized.scenes[0].keyframes) {
      jobData.keyframes = normalized.scenes[0].keyframes;
    }
  } else {
    jobData.scenes = normalized.scenes;
  }
  try {
    checkRecordSize(jobData);
  } catch (e) {
    if (e && e.code === "RECORD_TOO_LARGE") {
      return respond(413, {
        jobId,
        status: "failed",
        message: "The production record exceeds the allowed size."
      });
    }
    throw e;
  }

  let results;
  try {
    results = await db.batch(
      buildCreationBatch(db, jobData, normalized.scenes, creationToken)
    );
  } catch (e) {
    // A statement failed: the whole batch rolled back; no partial state.
    console.error("[NOVA] creation batch failed:", e && e.message);
    return respond(500, {
      jobId,
      status: "failed",
      message: "NOVA could not save the production job. Please try again."
    });
  }

  const parentChanges =
    results && results[0] && results[0].meta
      ? results[0].meta.changes
      : 0;
  const readBack =
    results && results.length > 0
      ? results[results.length - 1].results &&
        results[results.length - 1].results[0]
      : null;

  if (parentChanges === 1) {
    // Fresh creation. Defence-in-depth assertion (Rev 3.4 §C-3.4.1.2):
    // every scene insert AND the pull_queue insert must report
    // changes = 1. It is NOT the atomicity mechanism (the PRIMARY KEY
    // rollback is) — if it ever trips, a relied-on D1 property does not
    // hold: do not enqueue, alert, return 500.
    let allInserted = true;
    for (let k = 1; k <= normalized.scenes.length + 1; k++) {
      const c =
        results[k] && results[k].meta ? results[k].meta.changes : 0;
      if (c !== 1) allInserted = false;
    }
    if (!allInserted) {
      console.error(
        "[NOVA] creation insert tripwire: jobId=" + jobId +
          " — a scene or queue insert reported changes != 1 after the parent insert. " +
          "Flagged incomplete-scene-set; NOT enqueuing; escalate for re-review."
      );
      try {
        await db
          .prepare(
            "UPDATE jobs SET data = json_set(data, '$.incompleteSceneSet', 1) WHERE id = ?"
          )
          .bind(jobId)
          .run();
      } catch {
        // best-effort flagging
      }
      return respond(500, {
        jobId,
        status: "failed",
        message: "NOVA could not save the production job. Please try again."
      });
    }
    // Pull model (design v1 §3.1.9): the job is queued in D1 for the VM
    // poller; there is no dispatch call. The poller claims it, renders
    // via the existing Kaggle executor, and posts the result. The
    // response is 200 with the queue position and the permit state.
    const queuePosition = await pullQueuePosition(db, jobId);
    return respond(200, {
      jobId,
      status: "queued",
      engine: "ltx-video-2b",
      createdAt: jobData.createdAt,
      expiresAt: null,
      needs_permit: needsPermit,
      queue_position: queuePosition,
      poll_url: "/api/status?jobId=" + jobId
    });
  }

  if (readBack) {
    // Duplicate path (Rev 3 §C-2.1): ownership, then request identity.
    const existing = JSON.parse(readBack.data);
    if (!(await tokenMatches(token, existing.accessTokenHash))) {
      return respond(401, {
        jobId,
        status: "failed",
        message: "A valid NOVA job access token is required."
      });
    }
    // Worker job-ID uniqueness, enforced (M2-P round 3, reviewer
    // re-review verdict §1): a jobId already used by a DIFFERENT
    // canonical request is refused here — the attestation bound to that
    // jobId can never be reused for another job, because the other job
    // cannot be created under the same id. An identical retry is not a
    // reuse: it returns the existing job (or its recovery path) with
    // the identical idempotency keys, never a second job.
    if (existing.requestIdentityHash !== requestIdentityHash) {
      return respond(409, {
        jobId,
        status: "failed",
        error: "conflict",
        message: "jobId already used with a different request"
      });
    }
    // Creation-path verification (Rev 3.5 §C-3.5.1.2): per-index attempt-1.
    const sceneRows = await db
      .prepare("SELECT scene_index, attempt FROM scenes WHERE job_id = ?")
      .bind(jobId)
      .all();
    const missing = findMissingAttempt1Indexes(
      planIndexesFromJob(existing),
      (sceneRows && sceneRows.results) || []
    );
    if (missing.length > 0) {
      console.error(
        "[NOVA] incomplete-scene-set jobId=" + jobId +
          " missing indexes=" + missing.join(",") +
          " — duplicate returned unchanged; dispatch recovery suspended."
      );
      return respond(200, await buildStatusBody(db, existing, nowMs));
    }
    // Pull model: a duplicate with identical identity returns the
    // existing job's status (200). There is no dispatch to wait for or
    // recover — the queue row IS the dispatch. If the job exists but
    // has no queue row (created before the pull model, or the row was
    // lost), insert one when the job is not terminal so the poller can
    // still claim it; a terminal job returns its status unchanged.
    const queueRow = await db
      .prepare("SELECT state FROM pull_queue WHERE job_id = ?")
      .bind(jobId)
      .first();
    if (!queueRow && !PARENT_TERMINAL.has(existing.status)) {
      try {
        await db
          .prepare(
            `INSERT OR IGNORE INTO pull_queue
               (job_id, state, canonical_hash, audience, claimed_by,
                claimed_at, lease_until, heartbeat_at, attempts, r2_key,
                clip_sha256, clip_bytes, error, created_at, updated_at)
             VALUES (?, 'queued', ?, ?, NULL, NULL, NULL, NULL, 0, NULL,
                     NULL, NULL, NULL, ?, ?)`
          )
          .bind(
            jobId,
            existing.requestIdentityHash || "",
            existing.audience || "public",
            nowMs,
            nowMs
          )
          .run();
      } catch {
        // best-effort; the status body below is still the answer
      }
    }
    return respond(200, await buildStatusBody(db, existing, nowMs));
  }

  // changes = 0 and no row: a limit fired. Diagnostic read only — the
  // outcome (a refusal either way) rests on statement 1 alone.
  const retained = await countRetainedRows(db);
  if (retained + 1 + normalized.scenes.length > PHASE3_RETENTION_CEILING_ROWS) {
    console.error(
      "[NOVA] retention-backlog refusal jobId=" + jobId +
        " retained=" + retained
    );
    return respond(503, {
      jobId,
      error: "retention-backlog",
      message:
        "NOVA cannot accept new generations right now. Please try again later.",
      retryAfterSeconds: 120
    });
  }
  const activeRow = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM jobs
       WHERE json_extract(data, '$.accessTokenHash') = ?
         AND json_extract(data, '$.status')
             NOT IN ('succeeded','failed','timed-out','cancelled','expired')`
    )
    .bind(tokenHash)
    .first();
  if (activeRow && Number(activeRow.c) >= PHASE3_ACTIVE_JOB_CAP) {
    return respond(
      429,
      {
        jobId,
        status: "failed",
        message: "Too many active jobs for this token. Please try again later."
      },
      { "Retry-After": "60" }
    );
  }
  return respond(500, {
    jobId,
    status: "failed",
    message: "NOVA could not save the production job. Please try again."
  });
}

// --------------------------------------------------- POST /api/retry
// Rev 3 §C-1.5 + Rev 3.2 §B-3.2.5/§B-3.2.8: retry one failed/timed-out
// scene as a NEW attempt (new execution ID, old attempt untouched).
// Preconditions in order: job exists (404); token (401); scene exists
// (404); latest attempt terminal failed/timed-out (400); no active attempt
// (409); parent not expired (410), not cancelled (400). A retry counts
// toward the per-IP generation limit and the per-token active-job cap.

async function handleRetry(request, env) {
  const headers = corsHeaders(
    request,
    // X-NOVA-OWNER-TOKEN is allowed so the page can carry the
    // owner's token on a personal job's retry (2 Dec 2026
    // personal-generate wiring). The retry still authenticates
    // by job token; the header is not read here.
    "Content-Type, X-NOVA-JOB-TOKEN, X-NOVA-TEST-KEY, X-NOVA-OWNER-TOKEN",
    "POST, OPTIONS"
  );
  const respond = (status, data, extra) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...headers, ...(extra || {}) }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, {
      status: "failed",
      message: "Only POST requests are allowed."
    });
  }

  const raw = await readRawBody(request);
  if (raw.error) {
    return respond(raw.error.status, {
      status: "failed",
      message: raw.error.message
    });
  }
  let parsed;
  try {
    parsed = parseStrictJson(raw.text);
  } catch {
    return respond(400, { status: "failed", message: "Invalid JSON request." });
  }
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return respond(400, { status: "failed", message: "Invalid retry request." });
  }
  const jobId = body.jobId;
  if (!validJobId(jobId)) {
    return respond(400, {
      status: "failed",
      message: "A valid NOVA job ID is required."
    });
  }
  if (
    !isStrictInteger(parsed, "sceneIndex", body.sceneIndex) ||
    body.sceneIndex < 0 ||
    body.sceneIndex > 19
  ) {
    return respond(400, {
      jobId,
      status: "failed",
      message: "A valid scene index is required."
    });
  }
  const sceneIndex = body.sceneIndex;

  const token = request.headers.get("X-NOVA-JOB-TOKEN") || "";
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    return respond(400, {
      jobId,
      status: "failed",
      message: "A valid 64-character NOVA job access token is required."
    });
  }

  // Production-mode bypass (2 Dec 2026 keyframe-UX fix): retry is
  // job-token authenticated and only personal jobs can exist in
  // production mode, so it follows the same rule as /api/generate
  // and /api/keyframe — the controlled-test gate applies only in
  // controlled-test mode. Before this fix every production retry
  // 503'd at the gate and the Retry action could never work. The
  // job-token, licence-mirror and capacity checks below still gate
  // every retry.
  const gate = phase3ApiMode(env) === "production"
    ? null
    : controlledTestGate(request, env);
  if (gate) {
    return respond(gate.status, { jobId, status: "failed", ...gate.body });
  }

  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, {
      jobId,
      status: "failed",
      message: "NOVA could not save the production job. Please try again."
    });
  }
  const nowMs = Date.now();

  const ipKey = await ipRateKey(env, request, "gen");
  const rl = await rateLimitCheck(
    db,
    ipKey,
    3600000,
    PHASE3_GEN_LIMIT_PER_HOUR,
    nowMs
  );
  if (!rl.allowed) {
    return respond(
      429,
      {
        jobId,
        status: "failed",
        message: "Rate limit exceeded. Please try again later."
      },
      { "Retry-After": String(rl.retryAfter) }
    );
  }

  // Pull model: no API origin. The licence mirror still gates a retry —
  // a retried job the VM-side licence check would refuse must not be
  // requeued to wait forever.
  if (!(await licenceMirrorSatisfied(db, CHECKPOINT_SHA256))) {
    return respond(403, {
      jobId,
      status: "failed",
      error: "licence-undetermined",
      message: "Video generation is not available right now. Please try again later."
    });
  }

  const jobRow = await db
    .prepare("SELECT id, data FROM jobs WHERE id = ?")
    .bind(jobId)
    .first();
  if (!jobRow) {
    return respond(404, {
      jobId,
      status: "not_found",
      message: "NOVA could not find this production job."
    });
  }
  const job = JSON.parse(jobRow.data);
  if (!(await tokenMatches(token, job.accessTokenHash))) {
    return respond(401, {
      jobId,
      status: "failed",
      message: "A valid NOVA job access token is required."
    });
  }
  if (!planIndexesFromJob(job).includes(sceneIndex)) {
    return respond(404, {
      jobId,
      status: "not_found",
      message: "NOVA could not find this scene."
    });
  }
  const sceneRows = await db
    .prepare(
      `SELECT scene_index, attempt, status FROM scenes
       WHERE job_id = ? AND scene_index = ? ORDER BY attempt ASC`
    )
    .bind(jobId, sceneIndex)
    .all();
  const rows = (sceneRows && sceneRows.results) || [];
  if (rows.length === 0) {
    return respond(404, {
      jobId,
      status: "not_found",
      message: "NOVA could not find this scene."
    });
  }
  const latest = rows[rows.length - 1];
  // Rev 3 §C-1.5 lists the preconditions in order, but the two state
  // checks overlap when the latest attempt is in flight, and the 409's own
  // message names what it guards: "a RETRY is already in flight for this
  // scene". A queued/dispatched/running latest attempt is a retry in
  // flight only when it IS a retry (attempt > 1) — that is the
  // simultaneous-retry case, and reading it this way makes the §C-1.5
  // acceptance test deterministic ("two simultaneous retries ... exactly
  // one succeeds (202) and the other receives 409"): whichever request
  // reads second sees the winner's in-flight retry attempt and gets 409.
  // A queued ORIGINAL attempt (attempt 1, never failed) is not a retry
  // in flight — the scene is simply not retryable, and the first check
  // (latest attempt failed/timed-out, else 400) answers it. A succeeded
  // latest attempt likewise falls through to the 400.
  if (
    ["queued", "dispatched", "running"].includes(latest.status) &&
    latest.attempt > 1
  ) {
    return respond(409, {
      jobId,
      status: "failed",
      message: "A retry is already in flight for this scene."
    });
  }
  if (latest.status !== "failed" && latest.status !== "timed-out") {
    return respond(400, {
      jobId,
      status: "failed",
      message: "Scene is not in a retryable state."
    });
  }
  if (job.status === "expired") {
    return respond(410, {
      jobId,
      status: "failed",
      message: "This video expired after 24 hours."
    });
  }
  if (job.status === "cancelled") {
    return respond(400, {
      jobId,
      status: "failed",
      message: "Job is cancelled."
    });
  }

  // The retry counts as a new active job for the per-token cap (§C-1.5):
  // active jobs for this token excluding this job must be below the cap.
  const tokenHash = await sha256Hex(token);
  const activeRow = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM jobs
       WHERE json_extract(data, '$.accessTokenHash') = ?
         AND id != ?
         AND json_extract(data, '$.status')
             NOT IN ('succeeded','failed','timed-out','cancelled','expired')`
    )
    .bind(tokenHash, jobId)
    .first();
  if (activeRow && Number(activeRow.c) >= PHASE3_ACTIVE_JOB_CAP) {
    return respond(
      429,
      {
        jobId,
        status: "failed",
        message: "Too many active jobs for this token. Please try again later."
      },
      { "Retry-After": "60" }
    );
  }

  const attempt = latest.attempt + 1;
  const executionId = jobId + ":scene-" + sceneIndex + ":attempt-" + attempt;
  let results;
  try {
    results = await db.batch([
      db
        .prepare(
          `INSERT INTO scenes (job_id, scene_index, attempt, execution_id, provider_job_id,
                              status, error, output_ref, expires_at, updated_at)
           SELECT ?, ?, ?, ?, NULL, 'queued', NULL, NULL, NULL, ?
           WHERE NOT EXISTS (SELECT 1 FROM scenes
                             WHERE job_id = ? AND scene_index = ? AND attempt = ?)
             AND (SELECT COUNT(*) FROM jobs) + (SELECT COUNT(*) FROM scenes) < 100000`
        )
        .bind(
          jobId, sceneIndex, attempt, executionId, nowMs,
          jobId, sceneIndex, attempt
        ),
      db.prepare(AGGREGATE_RECOMPUTE_SQL).bind(jobId, jobId, jobId)
    ]);
  } catch (e) {
    console.error("[NOVA] retry insert failed:", e && e.message);
    return respond(500, {
      jobId,
      status: "failed",
      message: "NOVA could not save the production job. Please try again."
    });
  }
  const inserted =
    results && results[0] && results[0].meta ? results[0].meta.changes : 0;
  if (inserted !== 1) {
    // Either the attempt row already exists (a concurrent retry won) or
    // the ceiling refused it. Disambiguate by reading the row.
    const existing = await db
      .prepare(
        "SELECT execution_id FROM scenes WHERE job_id = ? AND scene_index = ? AND attempt = ?"
      )
      .bind(jobId, sceneIndex, attempt)
      .first();
    if (existing) {
      return respond(409, {
        jobId,
        status: "failed",
        message: "A retry is already in flight for this scene."
      });
    }
    const retained = await countRetainedRows(db);
    if (retained >= PHASE3_RETENTION_CEILING_ROWS) {
      console.error(
        "[NOVA] retention-backlog refusal on retry jobId=" + jobId +
          " retained=" + retained
      );
      return respond(503, {
        jobId,
        error: "retention-backlog",
        message:
          "NOVA cannot accept new generations right now. Please try again later.",
        retryAfterSeconds: 120
      });
    }
    return respond(500, {
      jobId,
      status: "failed",
      message: "NOVA could not save the production job. Please try again."
    });
  }

  // Pull model: the retry requeues the job for the poller. The queue
  // row returns to 'queued' with a fresh claim budget (attempts reset —
  // a deliberate user retry is a new claim cycle, not a crash), the
  // parent status is recomputed from the new attempt row, and the
  // response is 200 (the job is queued, not dispatched).
  await db
    .prepare(
      `UPDATE pull_queue
         SET state = 'queued', claimed_by = NULL, claimed_at = NULL,
             lease_until = NULL, heartbeat_at = NULL, attempts = 0,
             error = NULL, updated_at = ?
       WHERE job_id = ?`
    )
    .bind(nowMs, jobId)
    .run();
  await db.prepare(AGGREGATE_RECOMPUTE_SQL).bind(jobId, jobId, jobId).run();
  return respond(200, {
    jobId,
    sceneIndex,
    attempt,
    executionId,
    status: "queued",
    dispatchState: job.dispatchState || "intent-recorded"
  });
}

// -------------------------------------------------- GET /api/status
// Rev 2 §4.2: conditional requests via ETag (updatedAt); 304 on match.
// Per-IP poll limit 60/minute (Rev 2 §14.1).

async function handlePhase3Status(request, env) {
  const headers = corsHeaders(
    request,
    "Content-Type, X-NOVA-JOB-TOKEN",
    "GET, OPTIONS"
  );
  const respond = (status, data, extra) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...headers, ...(extra || {}) }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, {
      status: "failed",
      message: "Only GET requests are allowed."
    });
  }

  const url = new URL(request.url);
  const jobId = url.searchParams.get("jobId");
  if (!validJobId(jobId)) {
    return respond(400, {
      status: "failed",
      message: "A valid NOVA job ID is required."
    });
  }

  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, {
      jobId,
      status: "failed",
      message: "NOVA could not retrieve the production job."
    });
  }
  const nowMs = Date.now();
  const ipKey = await ipRateKey(env, request, "poll");
  const rl = await rateLimitCheck(
    db,
    ipKey,
    60000,
    PHASE3_POLL_LIMIT_PER_MIN,
    nowMs
  );
  if (!rl.allowed) {
    return respond(
      429,
      {
        jobId,
        status: "failed",
        message: "Rate limit exceeded. Please try again later."
      },
      { "Retry-After": String(rl.retryAfter) }
    );
  }

  const row = await db
    .prepare("SELECT id, data FROM jobs WHERE id = ?")
    .bind(jobId)
    .first();
  if (!row) {
    return respond(404, {
      jobId,
      status: "not_found",
      message: "NOVA could not find this production job."
    });
  }
  const job = JSON.parse(row.data);
  const token = request.headers.get("X-NOVA-JOB-TOKEN") || "";
  if (!(await tokenMatches(token, job.accessTokenHash))) {
    return respond(401, {
      jobId,
      status: "unauthorized",
      message: "A valid NOVA job access token is required."
    });
  }

  const etag = '"' + (job.updatedAt || job.createdAt || "") + '"';
  if (request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  const body = await buildStatusBody(db, job, nowMs);
  return respond(200, body, { ETag: etag });
}

// ------------------------------------------------ GET /api/download
// Rev 2 §4.2: access-expiry check runs BEFORE any byte is served (§9.1).
// Expired -> 410, no API call, no bytes. The Worker redeems the delivery
// ref through the API process and streams the response through; it never
// buffers the whole file. Idle timeout 30 s with no bytes received (§3.5).

async function handleDownload(request, env) {
  const headers = {
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
  };
  const origin = request.headers.get("Origin") || "";
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  const respond = (status, data) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...headers, "Content-Type": "application/json" }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, {
      status: "failed",
      message: "Only GET requests are allowed."
    });
  }

  const url = new URL(request.url);
  const jobId = url.searchParams.get("jobId");
  if (!validJobId(jobId)) {
    return respond(400, {
      status: "failed",
      message: "A valid NOVA job ID is required."
    });
  }
  const sceneParam = url.searchParams.get("scene") || "0";
  if (!/^(0|[1-9][0-9]*)$/.test(sceneParam)) {
    return respond(400, {
      jobId,
      status: "failed",
      message: "A valid scene index is required."
    });
  }
  const sceneIndex = Number(sceneParam);
  if (sceneIndex < 0 || sceneIndex > 19) {
    return respond(400, {
      jobId,
      status: "failed",
      message: "A valid scene index is required."
    });
  }

  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, {
      jobId,
      status: "failed",
      message: "NOVA could not retrieve the production job."
    });
  }
  const nowMs = Date.now();
  const jobRow = await db
    .prepare("SELECT id, data FROM jobs WHERE id = ?")
    .bind(jobId)
    .first();
  if (!jobRow) {
    return respond(404, {
      jobId,
      status: "not_found",
      message: "NOVA could not find this production job."
    });
  }
  const job = JSON.parse(jobRow.data);
  const token = request.headers.get("X-NOVA-JOB-TOKEN") || "";
  if (!(await tokenMatches(token, job.accessTokenHash))) {
    return respond(401, {
      jobId,
      status: "unauthorized",
      message: "A valid NOVA job access token is required."
    });
  }
  const sceneRow = await db
    .prepare(
      `SELECT scene_index, attempt, execution_id, status, error, output_ref, expires_at
       FROM scenes WHERE job_id = ? AND scene_index = ? ORDER BY attempt DESC LIMIT 1`
    )
    .bind(jobId, sceneIndex)
    .first();
  if (!sceneRow) {
    return respond(404, {
      jobId,
      status: "failed",
      message: "NOVA could not find output for this scene."
    });
  }
  // Access expiry first: never served after expiry, even if the object
  // still physically exists (§9.1).
  if (
    job.status === "expired" ||
    (sceneRow.expires_at !== null &&
      sceneRow.expires_at !== undefined &&
      sceneRow.expires_at <= nowMs)
  ) {
    return respond(410, {
      jobId,
      status: "failed",
      message: "This video expired after 24 hours."
    });
  }
  if (sceneRow.status !== "succeeded" || !sceneRow.output_ref) {
    return respond(404, {
      jobId,
      status: "failed",
      message: "NOVA could not find output for this scene."
    });
  }

  // Pull model (design v1 §4.3): the clip lives in R2, not on the API
  // host. After the same auth + expiry checks, the Worker returns a
  // short-lived presigned GET URL (15-minute expiry) as a 302 redirect,
  // so the browser downloads directly from R2. NOTE (2 Dec 2026): a
  // plain link navigation or <video> element can NOT use this route
  // directly — neither can send the X-NOVA-JOB-TOKEN header, so both
  // land on the 401 above. The page therefore asks for the presigned
  // URL as JSON (?format=json, same token check) and then navigates /
  // plays that URL; the 302 form remains for header-carrying clients
  // (the Android app's DownloadManager path). The scene row's
  // output_ref is the R2 key; the queue row's r2_key must agree with
  // it (defence in depth — a mismatch means the record is corrupt).
  const queueRow = await db
    .prepare("SELECT r2_key FROM pull_queue WHERE job_id = ?")
    .bind(jobId)
    .first();
  if (!queueRow || queueRow.r2_key !== sceneRow.output_ref) {
    console.error("[NOVA] download: queue r2_key mismatch jobId=" + jobId);
    return respond(404, {
      jobId,
      status: "failed",
      message: "NOVA could not find output for this scene."
    });
  }
  const downloadUrl = await r2PresignedUrl(
    env,
    "GET",
    sceneRow.output_ref,
    PULL_DOWNLOAD_URL_TTL_SEC,
    {
      "response-content-disposition":
        'attachment; filename="nova-' + jobId + "-scene-" + sceneIndex + '.mp4"'
    }
  );
  if (!downloadUrl) {
    console.error("[NOVA] download: R2 not configured.");
    return respond(503, {
      jobId,
      status: "failed",
      message: "Download is temporarily unavailable."
    });
  }
  // JSON mode (2 Dec 2026 download fix): the page cannot attach the
  // job-token header to a plain navigation or a <video> element, and
  // a fetch() following the 302 cannot read the R2 body (the bucket
  // has no CORS rules). So the page fetches THIS route with the
  // header and format=json, receives the presigned URL in JSON, and
  // then navigates (download — the presigned URL carries the
  // attachment disposition) or plays it (preview — native Range
  // seeking). The token + expiry checks above are identical for
  // both representations; only the success shape differs.
  if (url.searchParams.get("format") === "json") {
    return respond(200, {
      jobId,
      scene: sceneIndex,
      status: "ready",
      downloadUrl,
      expiresInSec: PULL_DOWNLOAD_URL_TTL_SEC
    });
  }
  return new Response(null, {
    status: 302,
    headers: { ...headers, Location: downloadUrl }
  });
}

// ------------------------------------------------ GET /api/capacity
// Rev 2 §4.2/§6.4 + Rev 3 §C-1.4: public, unauthenticated, rate-limited.
// In production, available is false with reason "no-production-capacity"
// until production capacity is authorised. In controlled-test mode the
// response is available: true ONLY with mode: "controlled-test" — never
// available: true without it. The badge shows "Controlled test", never
// "Available". No live capacity probe exists on the Worker side: the
// design assigns capacity reporting to the API process's worker registry
// (§6.1) but defines no Worker->API capacity endpoint, so the Worker
// answers from its configured deployment mode (see impl notes).

async function handleCapacity(request, env) {
  const headers = corsHeaders(request, "Content-Type", "GET, OPTIONS");
  const respond = (status, data, extra) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...headers, ...(extra || {}) }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, {
      status: "failed",
      message: "Only GET requests are allowed."
    });
  }

  const db = env.NOVA_DB;
  const nowMs = Date.now();
  let queueDepth = 0;
  if (db) {
    const ipKey = await ipRateKey(env, request, "cap");
    const rl = await rateLimitCheck(
      db,
      ipKey,
      60000,
      PHASE3_POLL_LIMIT_PER_MIN,
      nowMs
    );
    if (!rl.allowed) {
      return respond(
        429,
        {
          status: "failed",
          message: "Rate limit exceeded. Please try again later."
        },
        { "Retry-After": String(rl.retryAfter) }
      );
    }
    try {
      // Pull model: queue depth is the number of jobs waiting for the
      // poller in pull_queue (not the jobs-table status count).
      const row = await db
        .prepare("SELECT COUNT(*) AS c FROM pull_queue WHERE state = 'queued'")
        .first();
      queueDepth = row ? Number(row.c) || 0 : 0;
    } catch {
      queueDepth = 0;
    }
  }

  if (phase3ApiMode(env) === "controlled-test") {
    return respond(200, {
      engine: "ltx-video-2b",
      available: true,
      mode: "controlled-test",
      reason: "controlled-test-only",
      queueDepth,
      message: "Controlled test only — this is not public generation capacity."
    });
  }
  // Pull model (design v1 §7.3): the Worker answers capacity from its
  // own state — no API call. Personal capacity = the personal flag is
  // on AND the poller is alive (polled within 5 min) AND the licence
  // mirror holds the pinned checkpoint. Public capacity never exists.
  // The response shape is unchanged; the reason names the blocking
  // factor when unavailable.
  const mirror = await licenceMirrorSatisfied(db, CHECKPOINT_SHA256);
  const alive = await pollerAlive(db, nowMs);
  const flag = personalProductionActivated(env);
  if (!flag) {
    return respond(200, {
      engine: "ltx-video-2b",
      available: false,
      reason: "not-activated",
      queueDepth,
      message: "Personal production is not activated yet."
    });
  }
  if (!mirror) {
    return respond(200, {
      engine: "ltx-video-2b",
      available: false,
      reason: "licence-undetermined",
      queueDepth,
      message: "Video generation is not available right now. Please try again later."
    });
  }
  if (!alive) {
    return respond(200, {
      engine: "ltx-video-2b",
      available: false,
      reason: "poller-offline",
      queueDepth,
      message: "No video generation capacity is available right now. Please try again in a few minutes."
    });
  }
  return respond(200, {
    engine: "ltx-video-2b",
    available: true,
    reason: "personal-production",
    queueDepth,
    message: "Personal generation capacity is available."
  });
}

// ------------------------------------------- GET /api/export/jobs
// MINIMAL route — NO design spec exists for it anywhere in the approved
// design set. Rev 2 names no export endpoint in §4.2, and Rev 3.2
// §A-3.1.6.2 / the reviewer package list it only as one of the "three
// authorised new routes" for the route inventory — no auth, shape, or
// pagination is specified. This is therefore the minimal version the
// T31-ROUTES test expects (route exists, token-scoped listing), and it
// is documented as such here and in the test report; a fuller export
// contract (fields, filters, format) needs a design decision first.
// Contract (minimal, implemented 25 Nov 2026):
// - GET only (other methods -> 405); OPTIONS -> 204.
// - Auth: the caller's 64-hex X-NOVA-JOB-TOKEN is required (400 if
//   missing/malformed, same rule as /api/generate). Only jobs whose
//   stored accessTokenHash matches that token are listed — a caller
//   can never enumerate another caller's jobs. No prompt, scene, or
//   token material is ever returned.
// - Poll rate limit (60/min/IP, same scope as /api/status) -> 429.
// - Pagination: ?limit= (default 50, clamped 1..100), ?offset=
//   (default 0, must be >= 0); invalid values -> 400.
// - Scan bound: at most the 500 most recently created job rows are
//   examined, so the listing cannot scan the whole 100,000-row
//   ceiling on every call. `total` counts matches within that window.
// - Response: 200 { jobs: [{ jobId, status, engine, mode, createdAt,
//   updatedAt }], total, limit, offset }, newest first. Per-scene
//   detail (expiry, download URLs) stays on GET /api/status.
async function handleExportJobs(request, env) {
  const headers = corsHeaders(
    request,
    "Content-Type, X-NOVA-JOB-TOKEN",
    "GET, OPTIONS"
  );
  const respond = (status, data, extra) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...headers, ...(extra || {}) }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, {
      status: "failed",
      message: "Only GET requests are allowed."
    });
  }

  const token = request.headers.get("X-NOVA-JOB-TOKEN") || "";
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    return respond(400, {
      status: "failed",
      message: "A valid 64-character NOVA job access token is required."
    });
  }

  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, {
      status: "failed",
      message: "NOVA could not retrieve the production jobs."
    });
  }
  const nowMs = Date.now();
  const ipKey = await ipRateKey(env, request, "poll");
  const rl = await rateLimitCheck(
    db,
    ipKey,
    60000,
    PHASE3_POLL_LIMIT_PER_MIN,
    nowMs
  );
  if (!rl.allowed) {
    return respond(
      429,
      {
        status: "failed",
        message: "Rate limit exceeded. Please try again later."
      },
      { "Retry-After": String(rl.retryAfter) }
    );
  }

  const url = new URL(request.url);
  const limitRaw = url.searchParams.get("limit");
  const offsetRaw = url.searchParams.get("offset");
  let limit = 50;
  let offset = 0;
  if (limitRaw !== null) {
    limit = Number(limitRaw);
    if (!Number.isInteger(limit)) {
      return respond(400, {
        status: "failed",
        message: "limit must be an integer."
      });
    }
    limit = Math.min(100, Math.max(1, limit));
  }
  if (offsetRaw !== null) {
    offset = Number(offsetRaw);
    if (!Number.isInteger(offset) || offset < 0) {
      return respond(400, {
        status: "failed",
        message: "offset must be a non-negative integer."
      });
    }
  }

  const tokenHash = await sha256Hex(token);
  const rows = await db
    .prepare("SELECT id, data FROM jobs ORDER BY rowid DESC LIMIT 500")
    .all();
  const mine = [];
  for (const row of (rows && rows.results) || []) {
    let job;
    try {
      job = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (job.accessTokenHash !== tokenHash) continue;
    mine.push({
      jobId: job.id,
      status: job.status,
      engine: job.engine || "ltx-video-2b",
      mode: job.mode || null,
      createdAt: job.createdAt || null,
      updatedAt: job.updatedAt || null
    });
  }
  return respond(200, {
    jobs: mine.slice(offset, offset + limit),
    total: mine.length,
    limit,
    offset
  });
}

// --------------------------------------- POST /internal/d1-apply
// Rev 3 §C-1.1 (Worker-sole-D1-access) + §B-3.2.2 (mark-submitted) +
// Rev 3.4 §C-3.4.2.2 (repair-scene-row): the API process reaches D1 ONLY
// through this endpoint. The body is { requestId, mutations: [...] }.
// Each mutation is one of a FIXED enumerated set; the Worker maps each to
// its own fixed, parameterised SQL. No arbitrary SQL is accepted. The whole
// batch applies as one D1 batch() transaction; the commit point is the
// Worker's successful response. A repeated requestId returns the stored
// outcome without re-applying; mutations are idempotent by construction
// as well, so a double apply could not double-apply state.
// Auth: same HMAC scheme as §11, reverse direction (API signs, Worker
// verifies, §C-1.10 order — nonce consumed only after signature verifies).
// A call without a valid signature is 401 and touches nothing.

const D1_APPLY_SCENE_STATUSES = new Set([
  "queued", "dispatched", "running", "succeeded",
  "failed", "timed-out", "cancelled"
]);

function buildD1ApplyStatements(db, mutations, nowMs) {
  // Returns { stmts, results: [{type}] } or throws { code, message }.
  // Validation runs BEFORE any statement is built, so a bad mutation
  // rejects the whole call with nothing applied.
  const stmts = [];
  const results = [];
  for (const m of mutations) {
    if (!m || typeof m !== "object" || typeof m.type !== "string") {
      const e = new Error("Invalid mutation.");
      e.code = "BAD_MUTATION";
      throw e;
    }
    if (m.type === "scene-update") {
      if (
        !validJobId(m.jobId) ||
        !Number.isInteger(m.sceneIndex) ||
        m.sceneIndex < 0 ||
        m.sceneIndex > 19 ||
        !Number.isInteger(m.attempt) ||
        m.attempt < 1 ||
        !D1_APPLY_SCENE_STATUSES.has(m.status)
      ) {
        const e = new Error("Invalid scene-update mutation.");
        e.code = "BAD_MUTATION";
        throw e;
      }
      stmts.push(
        db
          .prepare(
            `UPDATE scenes
             SET status = ?, error = ?, output_ref = ?, expires_at = ?, updated_at = ?
             WHERE job_id = ? AND scene_index = ? AND attempt = ?
               AND status NOT IN ('succeeded','failed','timed-out','cancelled')`
          )
          .bind(
            m.status,
            m.error !== undefined ? m.error : null,
            m.outputRef !== undefined ? m.outputRef : null,
            m.expiresAt !== undefined ? m.expiresAt : null,
            nowMs,
            m.jobId,
            m.sceneIndex,
            m.attempt
          )
      );
      stmts.push(
        db.prepare(AGGREGATE_RECOMPUTE_SQL).bind(m.jobId, m.jobId, m.jobId)
      );
      results.push({ type: "scene-update" });
    } else if (m.type === "mark-expired") {
      if (
        !validJobId(m.jobId) ||
        !Array.isArray(m.sceneIndexes) ||
        m.sceneIndexes.length === 0 ||
        m.sceneIndexes.some(
          (i) => !Number.isInteger(i) || i < 0 || i > 19
        )
      ) {
        const e = new Error("Invalid mark-expired mutation.");
        e.code = "BAD_MUTATION";
        throw e;
      }
      for (const idx of m.sceneIndexes) {
        stmts.push(
          db
            .prepare(
              `UPDATE scenes SET status = 'expired', output_ref = NULL, updated_at = ?
               WHERE job_id = ? AND scene_index = ? AND status = 'succeeded'`
            )
            .bind(nowMs, m.jobId, idx)
        );
      }
      // Parent becomes expired only when every scene is in a terminal
      // state and at least one scene expired in this batch.
      stmts.push(
        db
          .prepare(
            `UPDATE jobs SET data = json_set(data, '$.status', 'expired', '$.updatedAt', ?)
             WHERE id = ?
               AND NOT EXISTS (SELECT 1 FROM scenes WHERE job_id = ?
                 AND status NOT IN ('expired','failed','timed-out','cancelled'))
               AND EXISTS (SELECT 1 FROM scenes WHERE job_id = ? AND status = 'expired')`
          )
          .bind(new Date(nowMs).toISOString(), m.jobId, m.jobId, m.jobId)
      );
      results.push({ type: "mark-expired" });
    } else if (m.type === "delete-rows") {
      // Explicit table + IDs only. Unknown table -> 400, touches nothing.
      // Job/scene record deletion for retention reasons is gated in
      // handleD1Apply (Rev 3.1 §A-3.1.3.2 as amended by the owner decision
      // 25 Nov ~18:21 WAT: retention ENABLED, 30 days): allowed only while
      // enabled with a period set. rate_limits rows (expired windows) are
      // always deletable. Age eligibility of a retained row is the
      // caller's (sweep's) responsibility once retention is enabled.
      const tables = { jobs: "id", scenes: "execution_id", rate_limits: "key" };
      if (
        !Object.prototype.hasOwnProperty.call(tables, m.table) ||
        !Array.isArray(m.ids) ||
        m.ids.length === 0 ||
        m.ids.some((id) => typeof id !== "string" || id.length === 0)
      ) {
        const e = new Error("Invalid delete-rows mutation.");
        e.code = "BAD_MUTATION";
        throw e;
      }
      results.push({ type: "delete-rows" });
      // The retention gate is enforced in handleD1Apply (it needs env),
      // before the batch is submitted; the statement is built here.
      const col = tables[m.table];
      const placeholders = m.ids.map(() => "?").join(",");
      stmts.push(
        db
          .prepare(
            "DELETE FROM " + m.table + " WHERE " + col + " IN (" + placeholders + ")"
          )
          .bind(...m.ids)
      );
    } else if (m.type === "mark-submitted") {
      if (
        !validJobId(m.jobId) ||
        !Array.isArray(m.executions) ||
        m.executions.length === 0 ||
        m.executions.some(
          (x) =>
            !x ||
            !Number.isInteger(x.sceneIndex) ||
            x.sceneIndex < 0 ||
            x.sceneIndex > 19 ||
            !Number.isInteger(x.attempt) ||
            x.attempt < 1 ||
            typeof x.providerJobId !== "string"
        )
      ) {
        const e = new Error("Invalid mark-submitted mutation.");
        e.code = "BAD_MUTATION";
        throw e;
      }
      stmts.push(
        db
          .prepare(
            "UPDATE jobs SET data = json_set(data, '$.dispatchState', 'submitted') WHERE id = ? AND json_extract(data, '$.dispatchState') = 'intent-recorded'"
          )
          .bind(m.jobId)
      );
      for (const x of m.executions) {
        stmts.push(
          db
            .prepare(
              "UPDATE scenes SET provider_job_id = ? WHERE job_id = ? AND scene_index = ? AND attempt = ? AND provider_job_id IS NULL"
            )
            .bind(x.providerJobId, m.jobId, x.sceneIndex, x.attempt)
        );
      }
      results.push({ type: "mark-submitted" });
    } else if (m.type === "repair-scene-row") {
      // Rev 3.4 §C-3.4.2.2: exactly one initial scene row (attempt 1),
      // guarded by the accepted single-row ceiling condition
      // (retained + 1 <= 100000). NOT EXISTS makes it idempotent.
      if (
        !validJobId(m.jobId) ||
        !Number.isInteger(m.sceneIndex) ||
        m.sceneIndex < 0 ||
        m.sceneIndex > 19
      ) {
        const e = new Error("Invalid repair-scene-row mutation.");
        e.code = "BAD_MUTATION";
        throw e;
      }
      const executionId = m.jobId + ":scene-" + m.sceneIndex + ":attempt-1";
      stmts.push(
        db
          .prepare(
            `INSERT INTO scenes (job_id, scene_index, attempt, execution_id, provider_job_id,
                                status, error, output_ref, expires_at, updated_at)
             SELECT ?, ?, 1, ?, NULL, 'queued', NULL, NULL, NULL, ?
             WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?)
               AND NOT EXISTS (SELECT 1 FROM scenes
                               WHERE job_id = ? AND scene_index = ? AND attempt = 1)
               AND (SELECT COUNT(*) FROM jobs) + (SELECT COUNT(*) FROM scenes) < 100000`
          )
          .bind(
            m.jobId,
            m.sceneIndex,
            executionId,
            nowMs,
            m.jobId,
            m.jobId,
            m.sceneIndex
          )
      );
      results.push({ type: "repair-scene-row" });
    } else {
      const e = new Error("Unknown mutation type: " + m.type + ".");
      e.code = "BAD_MUTATION";
      throw e;
    }
  }
  return { stmts, results };
}

async function handleD1Apply(request, env) {
  const headers = corsHeaders(request, "Content-Type", "POST, OPTIONS");
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return respond(405, { error: "Only POST requests are allowed." });
  }
  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, { error: "service unavailable" });
  }

  const raw = await readRawBody(request);
  if (raw.error) {
    return respond(raw.error.status, { error: "unauthorised" });
  }
  // Verification order §C-1.10: signature first (steps 1–5), body
  // parsing/validation only after (step 6). A failure returns 401 with
  // { error: "unauthorised" } and no further detail.
  const auth = await verifyInternalAuth(request, env, raw.text);
  if (!auth.ok) {
    console.error("[NOVA] /internal/d1-apply rejected at step " + auth.step);
    return respond(401, { error: "unauthorised" });
  }

  let parsed;
  try {
    parsed = parseStrictJson(raw.text);
  } catch {
    return respond(400, { error: "Invalid JSON request." });
  }
  const body = parsed.value;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.requestId !== "string" ||
    body.requestId.length === 0 ||
    !Array.isArray(body.mutations) ||
    body.mutations.length === 0 ||
    body.mutations.length > 25
  ) {
    return respond(400, { error: "Invalid d1-apply request." });
  }

  // Idempotency: a repeated requestId returns the stored outcome.
  const prior = await db
    .prepare("SELECT result_json FROM d1_apply_requests WHERE request_id = ?")
    .bind(body.requestId)
    .first();
  if (prior) {
    return respond(200, JSON.parse(prior.result_json));
  }

  // Retention gate for delete-rows on jobs/scenes (Rev 3.1 §A-3.1.3.2 as
  // amended by the owner decision 25 Nov ~18:21 WAT: retention ENABLED,
  // 30 days). Deletion is allowed only while enabled AND a period is set;
  // otherwise no job/scene row is deleted.
  for (const m of body.mutations) {
    if (
      m &&
      m.type === "delete-rows" &&
      (m.table === "jobs" || m.table === "scenes") &&
      (!phase3RetentionEnabled(env) || phase3RetentionDays(env) === null)
    ) {
      return respond(403, {
        error: "retention-deletion-disabled",
        message: !phase3RetentionEnabled(env)
          ? "Job record retention is disabled; job/scene records are not deleted."
          : "Job record retention period is unset; job/scene records are not deleted."
      });
    }
  }

  const nowMs = Date.now();
  let built;
  try {
    built = buildD1ApplyStatements(db, body.mutations, nowMs);
  } catch (e) {
    if (e && e.code === "BAD_MUTATION") {
      return respond(400, { error: e.message });
    }
    throw e;
  }

  let batchResults;
  try {
    batchResults = await db.batch(built.stmts);
  } catch (e) {
    console.error("[NOVA] /internal/d1-apply batch failed:", e && e.message);
    return respond(500, { error: "d1-apply failed" });
  }
  // Per-mutation outcomes: changes of the mutation's first statement.
  // (A scene-update contributes two statements; its outcome is the
  // first statement's change count.)
  const outcomes = [];
  let stmtIdx = 0;
  for (const m of body.mutations) {
    const first = batchResults[stmtIdx];
    outcomes.push({
      type: m.type,
      changes:
        first && first.meta && typeof first.meta.changes === "number"
          ? first.meta.changes
          : null
    });
    stmtIdx +=
      m.type === "scene-update"
        ? 2
        : m.type === "mark-expired"
          ? m.sceneIndexes.length + 1
          : m.type === "mark-submitted"
            ? 1 + m.executions.length
            : 1;
  }
  const result = { requestId: body.requestId, results: outcomes };
  try {
    await db
      .prepare(
        "INSERT OR IGNORE INTO d1_apply_requests (request_id, result_json, created_at) VALUES (?, ?, ?)"
      )
      .bind(body.requestId, JSON.stringify(result), nowMs)
      .run();
  } catch {
    // The mutations already committed; the replay record is best-effort.
  }
  return respond(200, result);
}

// ----------------------------------------- GET /internal/d1-read
// Rev 3 §C-1.1: fixed, named read operations only. No arbitrary SQL.
// Auth: same HMAC verification as /internal/d1-apply (GET, empty body).
// Ops: get-job, list-scenes, list-expired-scenes, list-pending-jobs
// (§C-1.1) + list-terminal-jobs and list-expired-rate-limits (additions
// 25 Nov ~18:21+ WAT closing the retention-enumeration design gap —
// impl notes §10.4).

async function handleD1Read(request, env) {
  const headers = corsHeaders(request, "Content-Type", "GET, OPTIONS");
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return respond(405, { error: "Only GET requests are allowed." });
  }
  const db = env.NOVA_DB;
  if (!db) {
    return respond(500, { error: "service unavailable" });
  }

  const auth = await verifyInternalAuth(request, env, "");
  if (!auth.ok) {
    console.error("[NOVA] /internal/d1-read rejected at step " + auth.step);
    return respond(401, { error: "unauthorised" });
  }

  const url = new URL(request.url);
  const op = url.searchParams.get("op");
  const jobId = url.searchParams.get("jobId");
  const nowMs = Date.now();

  if (op === "get-job") {
    if (!validJobId(jobId)) {
      return respond(400, { error: "A valid NOVA job ID is required." });
    }
    const row = await db
      .prepare("SELECT id, data FROM jobs WHERE id = ?")
      .bind(jobId)
      .first();
    return respond(200, { op, job: row || null });
  }
  if (op === "list-scenes") {
    if (!validJobId(jobId)) {
      return respond(400, { error: "A valid NOVA job ID is required." });
    }
    const rows = await db
      .prepare(
        `SELECT job_id, scene_index, attempt, execution_id, provider_job_id,
                status, error, output_ref, expires_at, updated_at
         FROM scenes WHERE job_id = ? ORDER BY scene_index ASC, attempt ASC`
      )
      .bind(jobId)
      .all();
    return respond(200, { op, scenes: (rows && rows.results) || [] });
  }
  if (op === "list-expired-scenes") {
    const rows = await db
      .prepare(
        `SELECT job_id, scene_index, attempt, execution_id, provider_job_id,
                status, error, output_ref, expires_at, updated_at
         FROM scenes WHERE status = 'succeeded'
           AND expires_at IS NOT NULL AND expires_at <= ?
         ORDER BY expires_at ASC LIMIT 500`
      )
      .bind(nowMs)
      .all();
    return respond(200, { op, scenes: (rows && rows.results) || [] });
  }
  if (op === "list-pending-jobs") {
    const rows = await db
      .prepare(
        `SELECT id, data FROM jobs
         WHERE json_extract(data, '$.status')
           NOT IN ('succeeded','partial_failed','failed','cancelled','expired')
         ORDER BY id ASC LIMIT 100`
      )
      .all();
    return respond(200, { op, jobs: (rows && rows.results) || [] });
  }
  if (op === "list-terminal-jobs") {
    // Retention enumeration (ADDITION 25 Nov ~18:21+ WAT — design gap,
    // see impl notes §10.4). The design's §C-1.1 inventory has no op
    // listing terminal jobs, so the API sweep could only delete jobs it
    // had itself observed reaching terminal. Returns terminal jobs,
    // oldest-terminal-first, bounded. Only id/status/terminalAtMs are
    // returned (never the full data blob — a list op must not bulk-expose
    // prompts). terminalAtMs is MAX(scenes.updated_at), the same
    // terminal-age measure the Worker's own scheduled() sweep uses
    // (§10.1); null for a terminal job with no scene rows (the caller
    // falls back to a get-job read). Optional beforeMs bounds the scan
    // (the sweep passes now - retentionMs for the eligible set; with
    // beforeMs, null-terminalAtMs rows are excluded). Optional limit
    // (default 100, clamped 1..500).
    const limitRaw = url.searchParams.get("limit");
    let limit = 100;
    if (limitRaw !== null) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1 || n > 500) {
        return respond(400, { error: "Invalid limit." });
      }
      limit = n;
    }
    const beforeRaw = url.searchParams.get("beforeMs");
    let beforeMs = null;
    if (beforeRaw !== null) {
      const n = Number(beforeRaw);
      if (!Number.isInteger(n) || n < 0) {
        return respond(400, { error: "Invalid beforeMs." });
      }
      beforeMs = n;
    }
    const terminalList = [...PARENT_TERMINAL].map((s) => "'" + s + "'").join(",");
    const baseSql =
      `SELECT j.id AS id, json_extract(j.data, '$.status') AS status,
              MAX(s.updated_at) AS terminal_at_ms
       FROM jobs j LEFT JOIN scenes s ON s.job_id = j.id
       WHERE json_extract(j.data, '$.status') IN (${terminalList})
       GROUP BY j.id`;
    const rows =
      beforeMs === null
        ? await db
            .prepare(
              baseSql +
                ` ORDER BY (terminal_at_ms IS NULL), terminal_at_ms ASC LIMIT ?`
            )
            .bind(limit)
            .all()
        : await db
            .prepare(
              baseSql +
                ` HAVING MAX(s.updated_at) < ? ORDER BY terminal_at_ms ASC LIMIT ?`
            )
            .bind(beforeMs, limit)
            .all();
    const jobs = ((rows && rows.results) || []).map((r) => ({
      id: r.id,
      status: r.status,
      terminalAtMs:
        r.terminal_at_ms === null || r.terminal_at_ms === undefined
          ? null
          : Number(r.terminal_at_ms)
    }));
    return respond(200, { op, jobs });
  }
  if (op === "list-expired-rate-limits") {
    // Rate-limit cleanup enumeration (ADDITION 25 Nov ~18:21+ WAT —
    // design gap, see impl notes §10.4). §14.3/§15 provide for expired
    // rate-limit rows to be deleted by cleanup, and §C-1.1 delete-rows
    // already allows the rate_limits table, but no d1-read op enumerates
    // the expired rows, so the API sweep's rateLimitRowsDeleted stayed 0.
    // Returns expired rows (window_end <= now), oldest expiry first,
    // bounded. Optional limit (default 100, clamped 1..500).
    const limitRaw = url.searchParams.get("limit");
    let limit = 100;
    if (limitRaw !== null) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1 || n > 500) {
        return respond(400, { error: "Invalid limit." });
      }
      limit = n;
    }
    const rows = await db
      .prepare(
        `SELECT key, window_start, window_end, count, updated_at
         FROM rate_limits WHERE window_end <= ?
         ORDER BY window_end ASC LIMIT ?`
      )
      .bind(nowMs, limit)
      .all();
    return respond(200, { op, rateLimits: (rows && rows.results) || [] });
  }
  return respond(400, { error: "Unknown read operation." });
}

// --------------------------------------- POST /internal/reconcile
// GitHub Actions scheduler route (25 Nov 2026): Pages Functions have no
// cron triggers, so the 15-minute reconciliation cannot be driven by a
// cron trigger on this deployment. A GitHub Actions workflow
// (.github/workflows/retention-reconcile.yml) POSTs here every 15
// minutes instead. Auth: shared secret CRON_SECRET (a Pages production
// env var), compared in constant time against the `Authorization:
// Bearer <secret>` header. Fail closed: secret unset -> 503, wrong or
// missing secret -> 401, no D1 binding -> 500. The request body is
// ignored. No CORS headers are set — no browser ever calls this
// endpoint; curl does not need CORS. Runs the SAME handleScheduled()
// reconciliation as scheduled() and returns its summary as JSON, so a
// failed run is visible in the workflow log and the operator can verify
// each run's counts.

function secretsEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ae = new TextEncoder().encode(a);
  const be = new TextEncoder().encode(b);
  let diff = ae.length ^ be.length;
  const n = Math.max(ae.length, be.length);
  for (let i = 0; i < n; i++) {
    diff |= (ae[i] || 0) ^ (be[i] || 0);
  }
  return diff === 0;
}

async function handleReconcile(request, env) {
  const headers = {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff"
  };
  const respond = (status, data) =>
    new Response(JSON.stringify(data), { status, headers });
  if (request.method !== "POST") {
    return respond(405, { error: "Only POST requests are allowed." });
  }
  const configured = env.CRON_SECRET;
  if (typeof configured !== "string" || configured.length === 0) {
    return respond(503, { error: "cron_secret_unset" });
  }
  const auth = request.headers.get("Authorization") || "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!secretsEqual(presented, configured)) {
    console.error("[NOVA] /internal/reconcile rejected: bad or missing secret");
    return respond(401, { error: "unauthorised" });
  }
  if (!env.NOVA_DB) {
    return respond(500, { error: "service unavailable" });
  }
  const summary = await handleScheduled(null, env);
  return respond(200, summary);
}

// ------------------------------------------------- scheduled()
// The 15-minute reconciliation timer, D1 side (Rev 3.2 §B-3.2.7, Rev 3.5
// §C-3.5.1.2), plus the 24-hour escalation. The Worker can only do the
// D1-side items: completeness flagging (per-index attempt-1), retention
// measurement + alert, retention deletion of eligible job/scene rows
// (only while retention is enabled with a period set — owner decision
// 25 Nov ~18:21 WAT, 30 days), and escalation logging. Executor-state
// reconciliation (getExecutionState, reservation release, dispatch
// recovery) is the API process's timer — it owns the executor, the
// dispatch journal, and storage. The Worker NEVER marks scenes expired:
// mark-expired follows storage deletion (§B-3.2.9), which only the API
// process can confirm.

async function handleScheduled(event, env) {
  const db = env.NOVA_DB;
  // Summary returned to the caller (the GitHub Actions endpoint reports
  // it as JSON; the scheduled() wrapper ignores it). Counts are
  // best-effort: per-row failures are logged at the call site, while
  // `errors` counts only the step-level failures that abort a whole step.
  const summary = {
    ok: true,
    retainedRows: null,
    retainedBytes: null,
    retentionBacklogAlert: false,
    retentionDeletion: {
      enabled: phase3RetentionEnabled(env),
      days: phase3RetentionDays(env),
      deletedJobs: 0,
      deletedScenes: 0
    },
    pullWatchdog: { requeued: 0, deadLettered: 0, expired: 0 },
    jobsChecked: 0,
    incompleteFlagged: 0,
    escalated: 0,
    errors: 0
  };
  if (!db) return { ...summary, ok: false, error: "no_database" };
  const nowMs = Date.now();

  // 0. Pull-model watchdog sweep (design v1 §2.3). Pages Functions have
  // no cron triggers, so the 5-minute cron watchdog in the design is
  // replaced by this 15-minute reconcile sweep plus the claim-time
  // sweep in GET /internal/jobs/next. Requeues stale claims, dead-
  // letters at 3 attempts, expires 24 h-old queued jobs.
  try {
    summary.pullWatchdog = await sweepStaleClaims(db, nowMs);
    console.log(
      "[NOVA scheduled] pull watchdog requeued=" + summary.pullWatchdog.requeued +
        " deadLettered=" + summary.pullWatchdog.deadLettered +
        " expired=" + summary.pullWatchdog.expired
    );
  } catch (e) {
    console.error("[NOVA scheduled] pull watchdog failed:", e && e.message);
    summary.errors++;
  }

  // 1. Retention measurement + alert (Rev 3.1 §A-3.1.4.2, Rev 3.2 §B-3.2.6).
  try {
    const m = await measureRetention(db);
    summary.retainedRows = m.retainedRows;
    summary.retainedBytes = m.retainedBytes;
    console.log(
      "[NOVA scheduled] retained rows=" + m.retainedRows +
        " bytes=" + m.retainedBytes + " (logical UTF-8 payload)"
    );
    if (
      m.retainedRows >= PHASE3_RETENTION_ALERT_ROWS ||
      m.retainedBytes >= PHASE3_RETENTION_ALERT_BYTES
    ) {
      summary.retentionBacklogAlert = true;
      console.log(
        "[NOVA scheduled] retention-backlog-alert rows=" + m.retainedRows +
          " bytes=" + m.retainedBytes
      );
    }
    if (!phase3RetentionEnabled(env)) {
      console.log(
        "[NOVA scheduled] retention-deletion: disabled (unconfirmed)"
      );
    } else if (phase3RetentionDays(env) === null) {
      console.log(
        "[NOVA scheduled] retention-deletion: enabled but no retention period set (job_record_retention_days unset)"
      );
    }
  } catch (e) {
    console.error("[NOVA scheduled] retention measurement failed:", e && e.message);
    summary.errors++;
  }

  // 1b. Retention deletion (owner decision 25 Nov ~18:21 WAT: Q3 APPROVED,
  // job_record_retention_enabled = true, job_record_retention_days = 30;
  // Rev 3.1 §A-3.1.3.2 as amended by that decision). A job/scene record is
  // eligible only once its parent job's terminal state is MORE than N days
  // old. Terminal age is measured from MAX(scenes.updated_at) — the last
  // scene transition, hence the parent's terminal-transition time.
  // (jobs.data $.updatedAt is NOT used for jobs WITH scenes: the Phase 3
  // SQL paths do not maintain it on status transitions, so it can predate
  // the terminal state by days.) Order: oldest first. Per job, scene rows
  // first, the parent job row LAST — the D1 analogue of the §B-3.2.9
  // journal order (refs -> chunks -> index-last): the parent row
  // is the index of the job's existence, so a crash between the two steps
  // leaves the job discoverable for resume by the next sweep (its scenes
  // delete is then a no-op). A terminal job with NO scene rows is deleted
  // on a fallback age — jobs.data $.updatedAt — because in production a
  // job with no scenes can only exist after an interrupted two-step
  // deletion (creation is atomic: parent + scenes together), and leaving
  // it would orphan the parent forever, against the §B-3.2.9 resume rule.
  // If that fallback timestamp is missing or unparseable, the job is
  // retained (fail closed). The storage-side journal itself (§B-3.2.9)
  // is API-process-owned and is not implemented here.
  // Deletions are D1 rows; the O-23 daily counter lives in the API
  // process (manager store) and counts them from the operator-log
  // figures below.
  if (phase3RetentionEnabled(env) && phase3RetentionDays(env) !== null) {
    const days = phase3RetentionDays(env);
    const cutoffMs = nowMs - days * 24 * 3600 * 1000;
    try {
      const terminalList = [...PARENT_TERMINAL].map((s) => "'" + s + "'").join(",");
      const eligible = await db
        .prepare(
          `SELECT j.id AS id, MAX(s.updated_at) AS last_update
           FROM jobs j JOIN scenes s ON s.job_id = j.id
           WHERE json_extract(j.data, '$.status') IN (${terminalList})
           GROUP BY j.id
           HAVING MAX(s.updated_at) < ?
           ORDER BY MAX(s.updated_at) ASC`
        )
        .bind(cutoffMs)
        .all();
      let deletedJobs = 0;
      let deletedScenes = 0;
      for (const row of (eligible && eligible.results) || []) {
        try {
          const sd = await db
            .prepare("DELETE FROM scenes WHERE job_id = ?")
            .bind(row.id)
            .run();
          const jd = await db
            .prepare("DELETE FROM jobs WHERE id = ?")
            .bind(row.id)
            .run();
          deletedScenes +=
            sd && sd.meta && typeof sd.meta.changes === "number" ? sd.meta.changes : 0;
          deletedJobs +=
            jd && jd.meta && typeof jd.meta.changes === "number" ? jd.meta.changes : 0;
        } catch (e) {
          console.error(
            "[NOVA scheduled] retention deletion failed for " + row.id + ":",
            e && e.message
          );
        }
      }
      // Fallback: terminal jobs with NO scene rows (only reachable via an
      // interrupted two-step deletion — creation is atomic). Age falls back
      // to jobs.data $.updatedAt; missing/unparseable -> retained.
      try {
        const orphans = await db
          .prepare(
            `SELECT id, json_extract(data, '$.updatedAt') AS updated_at
             FROM jobs
             WHERE json_extract(data, '$.status') IN (${terminalList})
               AND NOT EXISTS (SELECT 1 FROM scenes WHERE job_id = jobs.id)`
          )
          .all();
        for (const row of (orphans && orphans.results) || []) {
          const t = Date.parse(row.updated_at || "");
          if (!Number.isFinite(t) || nowMs - t <= days * 24 * 3600 * 1000) continue;
          try {
            const jd = await db
              .prepare("DELETE FROM jobs WHERE id = ?")
              .bind(row.id)
              .run();
            deletedJobs +=
              jd && jd.meta && typeof jd.meta.changes === "number" ? jd.meta.changes : 0;
          } catch (e) {
            console.error(
              "[NOVA scheduled] retention deletion failed for " + row.id + ":",
              e && e.message
            );
          }
        }
      } catch (e) {
        console.error("[NOVA scheduled] retention orphan scan failed:", e && e.message);
      }
      console.log(
        "[NOVA scheduled] retention-deletion: enabled (" + days + " days), deleted " +
          deletedJobs + " job records, " + deletedScenes + " scene rows"
      );
      summary.retentionDeletion.deletedJobs = deletedJobs;
      summary.retentionDeletion.deletedScenes = deletedScenes;
    } catch (e) {
      console.error("[NOVA scheduled] retention deletion failed:", e && e.message);
      summary.errors++;
    }
  }

  // 2. Completeness check for non-terminal jobs + 24h escalation.
  let jobs;
  try {
    const res = await db
      .prepare(
        `SELECT id, data FROM jobs
         WHERE json_extract(data, '$.status')
           NOT IN ('succeeded','partial_failed','failed','cancelled','expired')
         ORDER BY id ASC LIMIT 200`
      )
      .all();
    jobs = (res && res.results) || [];
    summary.jobsChecked = jobs.length;
  } catch (e) {
    console.error("[NOVA scheduled] pending-jobs read failed:", e && e.message);
    summary.errors++;
    return summary;
  }
  for (const row of jobs) {
    let job;
    try {
      job = JSON.parse(row.data);
    } catch {
      continue;
    }
    try {
      const sceneRows = await db
        .prepare("SELECT scene_index, attempt FROM scenes WHERE job_id = ?")
        .bind(row.id)
        .all();
      const missing = findMissingAttempt1Indexes(
        planIndexesFromJob(job),
        (sceneRows && sceneRows.results) || []
      );
      if (missing.length > 0) {
        summary.incompleteFlagged++;
        console.log(
          "[NOVA scheduled] incomplete-scene-set jobId=" + row.id +
            " missing indexes=" + missing.join(",")
        );
        await db
          .prepare(
            "UPDATE jobs SET data = json_set(data, '$.incompleteSceneSet', json(?)) WHERE id = ?"
          )
          .bind(JSON.stringify(missing), row.id)
          .run();
      } else if (job.incompleteSceneSet !== undefined) {
        await db
          .prepare(
            "UPDATE jobs SET data = json_remove(data, '$.incompleteSceneSet') WHERE id = ?"
          )
          .bind(row.id)
          .run();
      }
    } catch (e) {
      console.error(
        "[NOVA scheduled] completeness check failed for " + row.id + ":",
        e && e.message
      );
      summary.errors++;
    }
    // 24-hour escalation (Rev 3.2 §B-3.2.7.2): intent-recorded or
    // reconciliation-needed jobs older than 24h are escalated (visibility
    // only — state and reservations never change on elapsed time alone).
    try {
      const createdAtMs = Number(job.createdAtMs) || 0;
      const needsEscalation =
        createdAtMs > 0 &&
        nowMs - createdAtMs >= 24 * 3600 * 1000 &&
        (job.dispatchState === "intent-recorded" ||
          job.reconciliationNeeded === 1) &&
        job.reconciliationEscalated !== 1;
      if (needsEscalation) {
        summary.escalated++;
        console.log(
          "[NOVA scheduled] reconciliation-escalated jobId=" + row.id +
            " dispatchState=" + job.dispatchState
        );
        await db
          .prepare(
            "UPDATE jobs SET data = json_set(data, '$.reconciliationEscalated', 1) WHERE id = ?"
          )
          .bind(row.id)
          .run();
      }
    } catch (e) {
      console.error(
        "[NOVA scheduled] escalation check failed for " + row.id + ":",
        e && e.message
      );
      summary.errors++;
    }
  }
  return summary;
}

// ------------------------------------------- CSP: nonce injection (HTML)
// Rev 2 §13 + Rev 3 §C-1.9 (Pages workstream inventory, 25 Nov 2026:
// index.html split to 1,652 lines, inline script extracted to
// assets/js/main.js, all 92 inline handlers delegated to data-nova-*
// attributes, all 9 inline style= attributes removed; one <style> block
// per page remains; about.html has no <script> tag at all).
//
// Per-response nonce: a fresh cryptographically random nonce is generated
// for every HTML response, injected into every <script> and <style> tag,
// and set in the CSP header with that same value for scripts and styles.
// DECISION (recorded): the external script is NONCED — 'self' is NOT added
// to script-src. Under `script-src 'nonce-…' 'strict-dynamic'`, host
// sources are ignored by supporting browsers, so adding 'self' would not
// authorise the un-nonced script and would only weaken the policy.
// Cache-Control: no-store is set on EVERY HTML response carrying a nonce
// (Rev 3 §C-1.9(e)) — no public/max-age, so a stale nonce can never be
// replayed with its header.
// REPORT-ONLY (Rev 2 §13.2): the policy ships as
// Content-Security-Policy-Report-Only with report-uri /api/csp-report.
// The ENFORCING Content-Security-Policy header is NOT set here:
// enforcement is a separate step after a full report-only pass with zero
// violations, and is NOT claimed by this implementation.

function freshCspNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function serveAssetWithCsp(request, env) {
  const res = await env.ASSETS.fetch(request);
  const contentType = res.headers.get("Content-Type") || "";
  if (request.method !== "GET" || !contentType.includes("text/html")) {
    return res;
  }
  const nonce = freshCspNonce();
  let html = await res.text();
  // Nonce every <script> and <style> tag that does not already carry one.
  // (index.html: one external <script src="assets/js/main.js"> + one
  // <style>; about.html: one <style>, no script.)
  html = html.replace(
    /<script(?![^>]*\bnonce\s*=)/gi,
    '<script nonce="' + nonce + '"'
  );
  html = html.replace(
    /<style(?![^>]*\bnonce\s*=)/gi,
    '<style nonce="' + nonce + '"'
  );
  const csp =
    "default-src 'self'; " +
    "script-src 'nonce-" + nonce + "' 'strict-dynamic'; " +
    "style-src 'nonce-" + nonce + "'; " +
    // blob: for keyframe preview thumbnails (2 Dec 2026 keyframe UX:
    // object URLs of the owner's own selected images).
    "img-src 'self' data: blob:; " +
    // R2 host: scene previews play the presigned R2 URL directly
    // (2 Dec 2026 download fix) — media elements need no CORS, but
    // an enforcing CSP would block the cross-origin media load
    // without this source.
    "media-src 'self' blob: https://*.r2.cloudflarestorage.com; " +
    "connect-src 'self'; " +
    "font-src 'self'; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "form-action 'self'; " +
    "frame-ancestors 'none'; " +
    "report-uri /api/csp-report";
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy-Report-Only", csp);
  headers.set("Cache-Control", "no-store");
  return new Response(html, { status: res.status, headers });
}

// ------------------------------------------- POST /api/csp-report
// Rev 2 §13.2: records ONLY the violated directive and the page URL —
// no request bodies, no user data, no IP addresses. Rate-limited to 60
// reports per minute per IP (violations are counted, not stored in full).

async function handleCspReport(request, env) {
  const headers = corsHeaders(request, "Content-Type", "POST, OPTIONS");
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Only POST requests are allowed." }), {
      status: 405,
      headers
    });
  }
  const db = env.NOVA_DB;
  if (db) {
    const ipKey = await ipRateKey(env, request, "csp");
    const rl = await rateLimitCheck(db, ipKey, 60000, 60, Date.now());
    if (!rl.allowed) {
      return new Response(null, {
        status: 429,
        headers: { ...headers, "Retry-After": String(rl.retryAfter) }
      });
    }
  }
  try {
    const raw = await readRawBody(request);
    if (!raw.error) {
      const parsed = parseStrictJson(raw.text);
      const report =
        parsed.value && typeof parsed.value === "object"
          ? parsed.value["csp-report"]
          : null;
      if (report && typeof report === "object") {
        console.log(
          "[NOVA CSP] violated-directive=" +
            (report["violated-directive"] || "?") +
            " document-uri=" +
            (report["document-uri"] || "?")
        );
      }
    }
  } catch {
    // A malformed report is still a 204: the endpoint must never fail
    // the page that is reporting.
  }
  return new Response(null, { status: 204, headers });
}

// ------------------------------------------- Pull model: poller API
// Design v1 §3.2/§3.3/§7.2. The VM poller is the only caller of
// /internal/jobs/*; it authenticates with the SEPARATE poller secret
// (verifyPollerAuth — never the owner token, never the API secret).

// GET /internal/jobs/next — long-poll claim (design §3.2).
// The poller holds the connection up to 30 s (hold query param,
// default 30 s, max 30 s), re-checking every 2 s. A claim is a single
// atomic UPDATE...RETURNING (claimNextJob). No presigned PUT URL is
// minted at claim time (correction-4 strengthened recovery): the URL
// is minted after the clip is rendered and hashed, via POST result
// { state: 'upload-ready' }, because the corrected contract signs the
// clip's x-amz-meta-sha256. R2 must still be configured or the call
// fails closed (503 r2-unavailable) with no claim taken, so a claim
// never strands a job without an upload path. A stale-claim sweep
// runs at claim time (the Pages cron cannot exist — see
// handleScheduled). The poller must poll at most once per 5 s per
// poller id (429 above it). 204 when nothing is queued after the hold.
async function handlePullNext(request, env) {
  const respond = (status, data, extra) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff",
        ...(extra || {})
      }
    });
  if (request.method !== "GET") {
    return respond(405, { error: "method_not_allowed" });
  }
  const auth = await verifyPollerAuth(request, env, "");
  if (!auth.ok) {
    console.error("[NOVA] pull next: poller auth failed step=" + auth.step);
    return respond(401, { error: "unauthorised" });
  }
  const db = env.NOVA_DB;
  if (!db) return respond(500, { error: "no_database" });
  const nowMs = Date.now();

  // Minimum poll interval (design §3.2): 429 + 60 s backoff above
  // 1 poll per 5 s per poller id. Read from the heartbeat row.
  try {
    const last = await db
      .prepare("SELECT last_poll_at FROM poller_heartbeat WHERE poller_id = ?")
      .bind(PULL_POLLER_ID)
      .first();
    if (last && nowMs - last.last_poll_at < PULL_POLLER_MIN_INTERVAL_MS) {
      return respond(
        429,
        { error: "poll_too_fast", message: "Poll at most once per 5 seconds." },
        { "Retry-After": "60" }
      );
    }
  } catch {
    // A heartbeat read failure never blocks a claim.
  }

  // R2 must be configured before any claim (fail closed, no claim).
  if (!r2Endpoint(env)) {
    console.error("[NOVA] pull next: R2 not configured.");
    return respond(503, { error: "r2-unavailable" });
  }

  const url = new URL(request.url);
  const holdRaw = Number(url.searchParams.get("hold") || PULL_POLL_HOLD_MS_DEFAULT);
  const holdMs = Number.isFinite(holdRaw)
    ? Math.min(PULL_POLL_HOLD_MS_MAX, Math.max(0, holdRaw))
    : PULL_POLL_HOLD_MS_DEFAULT;
  const deadline = Date.now() + holdMs;

  // Claim-time watchdog sweep (the second trigger — the first is the
  // 15-minute reconcile sweep in handleScheduled).
  try {
    await sweepStaleClaims(db, nowMs);
  } catch {
    // best-effort; a sweep failure never blocks a claim
  }

  let claimed = null;
  while (true) {
    claimed = await claimNextJob(db, PULL_POLLER_ID, Date.now());
    if (claimed) break;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(PULL_POLL_RECHECK_MS, deadline - Date.now()))
    );
    if (Date.now() >= deadline) break;
  }
  // Stamp the heartbeat on every call, including 204s.
  try {
    await db
      .prepare(
        `INSERT INTO poller_heartbeat (poller_id, last_poll_at, last_job_id)
         VALUES (?, ?, ?)
         ON CONFLICT(poller_id) DO UPDATE
           SET last_poll_at = excluded.last_poll_at,
               last_job_id = COALESCE(excluded.last_job_id, poller_heartbeat.last_job_id)`
      )
      .bind(PULL_POLLER_ID, Date.now(), claimed ? claimed.job_id : null)
      .run();
  } catch {
    // best-effort
  }
  if (!claimed) {
    return new Response(null, { status: 204 });
  }

  // Load the job record + the latest attempt per scene index (a retry
  // renders its newest attempt, not attempt 1).
  const jobRow = await db
    .prepare("SELECT id, data FROM jobs WHERE id = ?")
    .bind(claimed.job_id)
    .first();
  if (!jobRow) {
    // The queue row exists but the job record does not — corrupt state.
    // Release the claim so the watchdog can requeue it, and fail closed.
    await db
      .prepare(
        "UPDATE pull_queue SET state = 'queued', claimed_by = NULL, claimed_at = NULL, lease_until = NULL, heartbeat_at = NULL, updated_at = ? WHERE job_id = ? AND state = 'claimed'"
      )
      .bind(Date.now(), claimed.job_id)
      .run();
    return respond(500, { error: "job_record_missing" });
  }
  const jobRecord = JSON.parse(jobRow.data);
  const attemptRows = await db
    .prepare(
      "SELECT scene_index, MAX(attempt) AS attempt FROM scenes WHERE job_id = ? GROUP BY scene_index"
    )
    .bind(claimed.job_id)
    .all();
  const latestAttempts = new Map();
  for (const r of (attemptRows && attemptRows.results) || []) {
    latestAttempts.set(r.scene_index, r.attempt);
  }
  const plan =
    jobRecord.mode === "single"
      ? [{
          index: 0,
          prompt: jobRecord.prompt,
          ...(jobRecord.keyframes ? { keyframes: jobRecord.keyframes } : {})
        }]
      : Array.isArray(jobRecord.scenes)
        ? jobRecord.scenes
        : [];
  const scenes = [];
  for (const s of plan) {
    const scene = {
      index: s.index,
      prompt: s.prompt,
      attempt: latestAttempts.get(s.index) || 1
    };
    if (s.keyframes) {
      // Per-job keyframes: mint a short-lived presigned GET per frame.
      // The poller downloads immediately at dispatch and re-verifies
      // the digest; a re-claim mints fresh URLs. A mint failure fails
      // closed (release the claim, 500) — a claim must never strand a
      // keyframe job without its conditioning image.
      const firstUrl = await r2PresignedUrl(
        env, "GET", "keyframes/" + s.keyframes.first, PULL_KEYFRAME_URL_TTL_SEC
      );
      const lastUrl = s.keyframes.last
        ? await r2PresignedUrl(
            env, "GET", "keyframes/" + s.keyframes.last, PULL_KEYFRAME_URL_TTL_SEC
          )
        : null;
      if (!firstUrl || (s.keyframes.last && !lastUrl)) {
        await db
          .prepare(
            "UPDATE pull_queue SET state = 'queued', claimed_by = NULL, claimed_at = NULL, lease_until = NULL, heartbeat_at = NULL, updated_at = ? WHERE job_id = ? AND state = 'claimed'"
          )
          .bind(Date.now(), claimed.job_id)
          .run();
        return respond(500, { error: "keyframe_url_unavailable" });
      }
      scene.keyframes = { first: { sha256: s.keyframes.first, url: firstUrl } };
      if (s.keyframes.last) {
        scene.keyframes.last = { sha256: s.keyframes.last, url: lastUrl };
      }
    }
    scenes.push(scene);
  }

  // The claim response carries NO upload URL. The presigned PUT is
  // minted AFTER the clip is rendered and hashed (POST result
  // { state: 'upload-ready' }) — the corrected contract signs the
  // clip's x-amz-meta-sha256, which is unknowable at claim time, and a
  // 12-hour host-only-signed URL would be dead surface that invites
  // exactly the signature mismatch this correction fixes. R2 must still
  // be configured before any claim (checked above) so a claim never
  // strands a job without an upload path.
  return respond(200, {
    job: {
      job_id: claimed.job_id,
      canonical_hash: claimed.canonical_hash,
      audience: jobRecord.audience || "personal",
      mode: jobRecord.mode,
      prompt: jobRecord.mode === "single" ? jobRecord.prompt : undefined,
      scenes,
      frames: jobRecord.frames || 121,
      resolution: jobRecord.resolution || "1024x576",
      fps: jobRecord.fps || 24,
      checkpoint_sha256: CHECKPOINT_SHA256
    },
    lease_until: Date.now() + PULL_LEASE_MS,
    heartbeat_interval_ms: PULL_HEARTBEAT_MS
  });
}

// POST /internal/jobs/:id/result — poller result + heartbeat
// (design §3.3). States: rendering (heartbeat, extends the lease),
// upload-ready (mint the corrected presigned PUT after hashing),
// preflight (run the upload preflight before GPU work), done (clip
// verified in R2, then the job completes), failed (the job fails). The
// claimed_by poller must match the caller, else 409. A
// terminal queue row (done/failed/dead) accepts no further result.
async function handlePullResult(request, env, jobId) {
  const respond = (status, data) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff"
      }
    });
  if (request.method !== "POST") {
    return respond(405, { error: "method_not_allowed" });
  }
  if (!validJobId(jobId)) {
    return respond(400, { error: "invalid_job_id" });
  }
  const raw = await readRawBody(request);
  if (raw.error) {
    return respond(raw.error.status, { error: raw.error.message });
  }
  const auth = await verifyPollerAuth(request, env, raw.text);
  if (!auth.ok) {
    console.error("[NOVA] pull result: poller auth failed step=" + auth.step);
    return respond(401, { error: "unauthorised" });
  }
  let parsed;
  try {
    parsed = parseStrictJson(raw.text);
  } catch {
    return respond(400, { error: "invalid_json" });
  }
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return respond(400, { error: "invalid_body" });
  }
  const state = body.state;
  // States: rendering (heartbeat), upload-ready (mint the corrected
  // presigned PUT after hashing), preflight (run the upload preflight
  // before GPU work), done (clip verified in R2, then the job
  // completes), failed (the job fails).
  if (
    state !== "rendering" && state !== "upload-ready" &&
    state !== "preflight" && state !== "done" && state !== "failed"
  ) {
    return respond(400, { error: "invalid_state" });
  }
  const db = env.NOVA_DB;
  if (!db) return respond(500, { error: "no_database" });
  const nowMs = Date.now();

  const queueRow = await db
    .prepare(
      "SELECT job_id, state, claimed_by, attempts, r2_key FROM pull_queue WHERE job_id = ?"
    )
    .bind(jobId)
    .first();
  if (!queueRow) {
    return respond(404, { error: "unknown_job" });
  }
  if (PULL_QUEUE_TERMINAL.has(queueRow.state)) {
    return respond(409, { error: "already_terminal", state: queueRow.state });
  }
  if (queueRow.state !== "claimed" && queueRow.state !== "rendering") {
    return respond(409, { error: "not_claimed", state: queueRow.state });
  }
  if (queueRow.claimed_by !== PULL_POLLER_ID) {
    return respond(409, { error: "claimed_by_other" });
  }

  if (state === "rendering") {
    // Heartbeat: extend the lease by a full 15 minutes from now.
    await db
      .prepare(
        `UPDATE pull_queue
           SET state = 'rendering', heartbeat_at = ?, lease_until = ?,
               updated_at = ?
         WHERE job_id = ? AND state IN ('claimed', 'rendering')`
      )
      .bind(nowMs, nowMs + PULL_LEASE_MS, nowMs, jobId)
      .run();
    return respond(200, { job_id: jobId, state: "rendering", lease_until: nowMs + PULL_LEASE_MS });
  }

  if (state === "upload-ready") {
    // Mint the corrected presigned PUT for a clip the poller has
    // rendered and hashed (Correction A + fix (b)). The poller attests
    // the clip's SHA-256 and byte length; the Worker mints a FRESH
    // upload identity (random 32-hex upload_id) and a short-lived
    // (15 min) PUT URL for jobs/<jobId>/<upload_id>/clip.mp4 with
    // host + content-type + x-amz-meta-sha256 in SignedHeaders. A
    // retry mints a NEW upload_id, so it can never overwrite a
    // different clip's expected output, and `done` can never be
    // satisfied by a stale object. The queue state is NOT changed (the
    // job stays claimed/rendering); the lease is extended because the
    // poller is alive and about to upload.
    const clipSha =
      typeof body.clip_sha256 === "string" ? body.clip_sha256 : "";
    const clipBytes =
      typeof body.clip_bytes === "number" ? body.clip_bytes : null;
    if (!/^[0-9a-f]{64}$/i.test(clipSha)) {
      return respond(400, { error: "invalid_clip_sha256" });
    }
    if (clipBytes === null || !Number.isInteger(clipBytes) || clipBytes <= 0 || clipBytes > PULL_MAX_CLIP_BYTES) {
      return respond(400, { error: "invalid_clip_bytes" });
    }
    if (!r2Endpoint(env)) {
      return respond(503, { error: "r2-unavailable" });
    }
    const uploadId = [...crypto.getRandomValues(new Uint8Array(16))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const r2Key = "jobs/" + jobId + "/" + uploadId + "/clip.mp4";
    const uploadUrl = await r2PresignedUrl(env, "PUT", r2Key, PULL_UPLOAD_READY_TTL_SEC, null, [
      { name: "content-type", value: PULL_UPLOAD_CONTENT_TYPE },
      { name: "x-amz-meta-sha256", value: clipSha.toLowerCase() }
    ]);
    if (!uploadUrl) {
      return respond(503, { error: "r2-unavailable" });
    }
    await db
      .prepare(
        `UPDATE pull_queue
           SET heartbeat_at = ?, lease_until = ?, updated_at = ?
         WHERE job_id = ? AND state IN ('claimed', 'rendering')`
      )
      .bind(nowMs, nowMs + PULL_LEASE_MS, nowMs, jobId)
      .run();
    return respond(200, {
      job_id: jobId,
      state: "upload-ready",
      upload_id: uploadId,
      r2_key: r2Key,
      upload_url: uploadUrl,
      upload_expires_at: nowMs + PULL_UPLOAD_READY_TTL_SEC * 1000,
      content_type: PULL_UPLOAD_CONTENT_TYPE,
      clip_sha256: clipSha.toLowerCase(),
      clip_bytes: clipBytes
    });
  }

  if (state === "preflight") {
    // Run the upload preflight (Correction D) before any GPU work.
    // A 'fail' result does NOT fail the job: the poller stops
    // heartbeating and lets the watchdog requeue (the preflight runs
    // before any permit is consumed, so nothing is burned). The lease
    // is extended because the poller is alive.
    if (!r2Endpoint(env)) {
      return respond(503, { error: "r2-unavailable" });
    }
    let result;
    try {
      result = await r2UploadPreflight(env);
    } catch (e) {
      console.error("[NOVA] pull result: preflight threw:", e && e.message);
      return respond(502, { error: "preflight_failed" });
    }
    await db
      .prepare(
        `UPDATE pull_queue
           SET heartbeat_at = ?, lease_until = ?, updated_at = ?
         WHERE job_id = ? AND state IN ('claimed', 'rendering')`
      )
      .bind(nowMs, nowMs + PULL_LEASE_MS, nowMs, jobId)
      .run();
    return respond(200, {
      job_id: jobId,
      state: "preflight",
      preflight: result.preflight,
      checks: result.checks,
      flags: result.flags,
      ...(result.failedCheck ? { failed_check: result.failedCheck } : {})
    });
  }

  if (state === "failed") {
    const reason =
      typeof body.error === "string" && body.error.length > 0
        ? body.error
        : "render-failed";
    const idxRows = await db
      .prepare("SELECT DISTINCT scene_index FROM scenes WHERE job_id = ?")
      .bind(jobId)
      .all();
    const indexes = ((idxRows && idxRows.results) || []).map(
      (x) => x.scene_index
    );
    await markJobFailed(db, jobId, indexes, reason, nowMs);
    await db
      .prepare(
        "UPDATE pull_queue SET state = 'failed', error = ?, updated_at = ? WHERE job_id = ?"
      )
      .bind(reason, nowMs, jobId)
      .run();
    return respond(200, { job_id: jobId, state: "failed" });
  }

  // state === "done": verify the clip in R2 BEFORE marking anything
  // (Correction C — strict verification). The poller attests the
  // sha256 + byte length it uploaded AND the upload-identity key it
  // uploaded to; verifyClipObject checks the key, a fresh HEAD,
  // length, stored meta hash and staleness. Any failure is 409
  // clip-mismatch — the job stays claimed for the poller to fix or
  // the watchdog to requeue. A PUT 200 alone never completes a job.
  const r2Key = typeof body.r2_key === "string" ? body.r2_key : "";
  const clipSha =
    typeof body.clip_sha256 === "string" ? body.clip_sha256 : "";
  const clipBytes =
    typeof body.clip_bytes === "number" ? body.clip_bytes : null;
  if (!/^[0-9a-f]{64}$/i.test(clipSha)) {
    return respond(400, { error: "invalid_clip_sha256" });
  }
  if (clipBytes === null || !Number.isInteger(clipBytes) || clipBytes <= 0 || clipBytes > PULL_MAX_CLIP_BYTES) {
    return respond(400, { error: "invalid_clip_bytes" });
  }
  const m = r2Key.match(PULL_CLIP_KEY_RE);
  if (!m || m[1] !== jobId) {
    return respond(400, { error: "invalid_r2_key" });
  }
  let verdict;
  try {
    verdict = await verifyClipObject(env, {
      key: r2Key,
      jobId,
      sha256: clipSha,
      bytes: clipBytes
    });
  } catch (e) {
    console.error("[NOVA] pull result: clip verification threw:", e && e.message);
    return respond(502, { error: "clip_verification_failed" });
  }
  if (!verdict.ok) {
    if (verdict.reason === "verification failed") {
      console.error("[NOVA] pull result: R2 HEAD failed:", verdict.error);
      return respond(502, { error: "clip_verification_failed" });
    }
    return respond(409, { error: "clip-mismatch", detail: verdict.reason });
  }
  const expiresAt = nowMs + 24 * 60 * 60 * 1000;
  const sceneRows = await db
    .prepare("SELECT scene_index, MAX(attempt) AS attempt FROM scenes WHERE job_id = ? GROUP BY scene_index")
    .bind(jobId)
    .all();
  const stmts = [];
  for (const r of (sceneRows && sceneRows.results) || []) {
    stmts.push(
      db
        .prepare(
          `UPDATE scenes SET status = 'succeeded', output_ref = ?, expires_at = ?, updated_at = ?
           WHERE job_id = ? AND scene_index = ? AND attempt = ?`
        )
        .bind(r2Key, expiresAt, nowMs, jobId, r.scene_index, r.attempt)
    );
  }
  stmts.push(db.prepare(AGGREGATE_RECOMPUTE_SQL).bind(jobId, jobId, jobId));
  await db.batch(stmts);
  await db
    .prepare(
      `UPDATE pull_queue
         SET state = 'done', r2_key = ?, clip_sha256 = ?, clip_bytes = ?,
             error = NULL, updated_at = ?
       WHERE job_id = ?`
    )
    .bind(r2Key, clipSha.toLowerCase(), clipBytes, nowMs, jobId)
    .run();
  return respond(200, {
    job_id: jobId,
    state: "done",
    expires_at: expiresAt
  });
}

// POST /internal/licence-record — operator records a licence
// determination mirror (design v1 §7.2). Auth is the same two-secret
// internal auth as POST /internal/d1-apply (the API-side operator
// secret), NOT the poller secret and NOT the owner token. The mirror is
// a fail-fast copy only; the authoritative record is the VM-side file.
// An existing determination_id is refused without force: true, and a
// forced overwrite writes an audit line to the Worker log.
async function handleLicenceRecord(request, env) {
  const respond = (status, data) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff"
      }
    });
  if (request.method !== "POST") {
    return respond(405, { error: "method_not_allowed" });
  }
  const raw = await readRawBody(request);
  if (raw.error) {
    return respond(raw.error.status, { error: raw.error.message });
  }
  const auth = await verifyInternalAuth(request, env, raw.text);
  if (!auth.ok) {
    console.error("[NOVA] licence-record: internal auth failed step=" + auth.step);
    return respond(401, { error: "unauthorised" });
  }
  let parsed;
  try {
    parsed = parseStrictJson(raw.text);
  } catch {
    return respond(400, { error: "invalid_json" });
  }
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return respond(400, { error: "invalid_body" });
  }
  const determinationId =
    typeof body.determination_id === "string" ? body.determination_id : "";
  const kind = typeof body.kind === "string" ? body.kind : "";
  const licenceSha =
    typeof body.licence_text_sha256 === "string" ? body.licence_text_sha256 : "";
  const checkpointSha =
    typeof body.checkpoint_sha256 === "string" ? body.checkpoint_sha256 : "";
  const determinedAt =
    typeof body.determined_at === "string" ? body.determined_at : "";
  if (
    determinationId.length === 0 ||
    kind !== "owner-determination" ||
    !/^[0-9a-f]{64}$/i.test(licenceSha) ||
    !/^[0-9a-f]{64}$/i.test(checkpointSha) ||
    !Number.isFinite(Date.parse(determinedAt))
  ) {
    return respond(400, { error: "invalid_body" });
  }
  const db = env.NOVA_DB;
  if (!db) return respond(500, { error: "no_database" });
  const nowMs = Date.now();
  const existing = await db
    .prepare("SELECT determination_id FROM licence_mirror WHERE determination_id = ?")
    .bind(determinationId)
    .first();
  if (existing && body.force !== true) {
    return respond(409, {
      error: "already_recorded",
      message: "determination_id already recorded; pass force: true to overwrite."
    });
  }
  if (existing) {
    console.log(
      "[NOVA] licence-mirror OVERWRITE determination_id=" + determinationId +
        " checkpoint_sha256=" + checkpointSha
    );
    await db
      .prepare(
        `UPDATE licence_mirror
           SET kind = ?, licence_text_sha256 = ?, checkpoint_sha256 = ?,
               determined_at = ?, evidence_ref = ?, recorded_at = ?,
               recorded_by = 'operator'
         WHERE determination_id = ?`
      )
      .bind(
        kind,
        licenceSha.toLowerCase(),
        checkpointSha.toLowerCase(),
        determinedAt,
        typeof body.evidence_ref === "string" ? body.evidence_ref : null,
        nowMs,
        determinationId
      )
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO licence_mirror
           (determination_id, kind, licence_text_sha256, checkpoint_sha256,
            determined_at, evidence_ref, recorded_at, recorded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'operator')`
      )
      .bind(
        determinationId,
        kind,
        licenceSha.toLowerCase(),
        checkpointSha.toLowerCase(),
        determinedAt,
        typeof body.evidence_ref === "string" ? body.evidence_ref : null,
        nowMs
      )
      .run();
  }
  return respond(200, { recorded: true, determination_id: determinationId });
}

// POST /internal/r2-delete — storage-runner R2 backstop (design §4.4).
// Auth is the same two-secret internal auth as POST /internal/d1-apply
// (the API-side operator secret), NOT the poller secret and NOT the
// owner token. The VM holds no R2 credentials, so the runner asks the
// Worker to delete. The key is restricted to the pull-model clip
// shapes — jobs/<job_id>/clip.mp4 (legacy fixed key) or
// jobs/<job_id>/<32-hex upload_id>/clip.mp4 (correction-4 upload
// identity) — this endpoint can never delete an arbitrary bucket
// object. Deleting an absent object is a success (already gone).
async function handleR2Delete(request, env) {
  const respond = (status, data) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff"
      }
    });
  if (request.method !== "POST") {
    return respond(405, { error: "method_not_allowed" });
  }
  const raw = await readRawBody(request);
  if (raw.error) {
    return respond(raw.error.status, { error: raw.error.message });
  }
  const auth = await verifyInternalAuth(request, env, raw.text);
  if (!auth.ok) {
    console.error("[NOVA] r2-delete: internal auth failed step=" + auth.step);
    return respond(401, { error: "unauthorised" });
  }
  let parsed;
  try {
    parsed = parseStrictJson(raw.text);
  } catch {
    return respond(400, { error: "invalid_json" });
  }
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return respond(400, { error: "invalid_body" });
  }
  const key = typeof body.key === "string" ? body.key : "";
  const m = key.match(/^jobs\/([^/]+)\/(?:([0-9a-f]{32})\/)?clip\.mp4$/);
  if (!m || !validJobId(m[1])) {
    return respond(400, { error: "invalid_key" });
  }
  if (!r2Endpoint(env)) {
    return respond(503, { error: "r2-unavailable" });
  }
  let out;
  try {
    out = await r2DeleteObject(env, key);
  } catch (err) {
    console.error("[NOVA] r2-delete: R2 DELETE failed:", err && err.message);
    return respond(502, { error: "r2-delete-failed" });
  }
  if (out.error) {
    return respond(503, { error: "r2-unavailable" });
  }
  return respond(200, { deleted: out.deleted, absent: !!out.absent, key });
}

// POST /internal/r2-check — R2 pre-GPU proof diagnostic (Claude verdict
// 30 Nov 2026, §D pre-GPU R2 proof protocol). Owner-authorised,
// internal API-secret auth only (same two-secret auth as
// /internal/r2-delete). Narrow scope: keys are restricted to
// commissioning/r2-check-<32 hex>.txt, minted by the Worker itself on
// "presign" — the caller can never mint a PUT for an arbitrary key.
// COMMISSIONING-ONLY, temporarily retained (Claude verdict 30 Nov 2026
// §4: harden and temporarily retain): remove this route once
// correction 4 is proven end-to-end; do NOT expand it.
// Actions:
//   presign -> { presigned: true, key, uploadUrl, signedHeaders,
//     contentType?, sha256? } (the URL is returned to the authorised
//     caller only; never logged). The caller may pass sha256 +
//     content_type to have them SIGNED (the corrected upload contract:
//     host + content-type + x-amz-meta-sha256); without them the URL is
//     host-only-signed, exactly as before. The response names the
//     signed headers so the caller sends exactly those — and only
//     those — headers on the PUT.
//   verify  -> { exists, length, sha256, sha256Match } via signed HEAD;
//     with content: true, also downloads the (small) object and hashes
//     it -> { contentSha256Match } (independent content proof).
//   delete  -> { deleted, absent } via presigned DELETE
// The presigned PUT is minted with the same production signing code,
// configuration and bucket as the poller upload path. The Worker never
// sees the test payload; the caller PUTs it over HTTPS using the URL
// exactly as returned.
async function handleR2Check(request, env) {
  const respond = (status, data) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff"
      }
    });
  if (request.method !== "POST") {
    return respond(405, { error: "method_not_allowed" });
  }
  const raw = await readRawBody(request);
  if (raw.error) {
    return respond(raw.error.status, { error: raw.error.message });
  }
  const auth = await verifyInternalAuth(request, env, raw.text);
  if (!auth.ok) {
    console.error("[NOVA] r2-check: internal auth failed step=" + auth.step);
    return respond(401, { error: "unauthorised" });
  }
  let parsed;
  try {
    parsed = parseStrictJson(raw.text);
  } catch {
    return respond(400, { error: "invalid_json" });
  }
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return respond(400, { error: "invalid_body" });
  }
  const action = typeof body.action === "string" ? body.action : "";
  if (action !== "presign" && action !== "verify" && action !== "delete") {
    return respond(400, { error: "invalid_action" });
  }
  if (!r2Endpoint(env)) {
    return respond(503, { error: "r2-unavailable" });
  }
  const CHECK_KEY_RE = /^commissioning\/r2-check-[0-9a-f]{32}\.txt$/;
  if (action === "presign") {
    // Optional corrected-contract mint: when the caller supplies the
    // payload's sha256 + content_type, they are SIGNED (host +
    // content-type + x-amz-meta-sha256) so the PUT exercises the exact
    // production upload contract. Without them the URL stays
    // host-only-signed (the original gate behaviour). Either way the
    // response names the signed headers — the caller must send exactly
    // those headers, and R2 rejects any other x-amz-* header.
    const wantSha = typeof body.sha256 === "string" ? body.sha256 : "";
    const wantType = typeof body.content_type === "string" ? body.content_type : "";
    const wantSigned = wantSha !== "" || wantType !== "";
    if (wantSigned) {
      if (!/^[0-9a-f]{64}$/i.test(wantSha)) {
        return respond(400, { error: "invalid_expected" });
      }
      if (wantType !== "text/plain" && wantType !== PULL_UPLOAD_CONTENT_TYPE) {
        return respond(400, { error: "invalid_content_type" });
      }
    }
    const rand = [...crypto.getRandomValues(new Uint8Array(16))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const key = "commissioning/r2-check-" + rand + ".txt";
    const uploadUrl = await r2PresignedUrl(
      env, "PUT", key, 300, null,
      wantSigned
        ? [
            { name: "content-type", value: wantType },
            { name: "x-amz-meta-sha256", value: wantSha.toLowerCase() }
          ]
        : null
    );
    if (!uploadUrl) {
      return respond(503, { error: "r2-unavailable" });
    }
    return respond(200, {
      presigned: true,
      key,
      uploadUrl,
      signedHeaders: wantSigned
        ? ["host", "content-type", "x-amz-meta-sha256"]
        : ["host"],
      ...(wantSigned
        ? { contentType: wantType, sha256: wantSha.toLowerCase() }
        : {})
    });
  }
  const key = typeof body.key === "string" ? body.key : "";
  if (!CHECK_KEY_RE.test(key)) {
    return respond(400, { error: "invalid_key" });
  }
  if (action === "verify") {
    const wantSha = typeof body.sha256 === "string" ? body.sha256 : "";
    const wantLen = typeof body.length === "number" ? body.length : -1;
    if (!/^[0-9a-f]{64}$/i.test(wantSha) || wantLen < 0) {
      return respond(400, { error: "invalid_expected" });
    }
    // content: true asks for independent content proof (Correction C):
    // the object bytes are downloaded and hashed against the expected
    // digest, instead of trusting the stored meta alone. Only for
    // small commissioning objects (r2GetObjectSha256 caps at 1 MB).
    const wantContent = body.content === true;
    let head;
    try {
      head = await r2HeadObject(env, key);
    } catch (err) {
      console.error("[NOVA] r2-check verify: R2 HEAD failed:", err && err.message);
      return respond(502, { error: "r2-verify-failed" });
    }
    if (!head.exists) {
      return respond(200, { exists: false, key });
    }
    const out = {
      exists: true,
      key,
      length: head.contentLength,
      sha256: head.sha256,
      sha256Match:
        head.sha256 !== null &&
        head.sha256.toLowerCase() === wantSha.toLowerCase() &&
        head.contentLength === wantLen
    };
    if (!wantContent) {
      return respond(200, out);
    }
    let content;
    try {
      content = await r2GetObjectSha256(env, key);
    } catch (err) {
      console.error("[NOVA] r2-check verify: R2 GET failed:", err && err.message);
      return respond(502, { error: "r2-verify-failed" });
    }
    if (content.error) {
      return respond(200, { ...out, contentSha256Match: false, contentError: content.error });
    }
    return respond(200, {
      ...out,
      contentSha256Match:
        content.exists &&
        content.sha256 === wantSha.toLowerCase() &&
        content.bytes === wantLen
    });
  }
  let out;
  try {
    out = await r2DeleteObject(env, key);
  } catch (err) {
    console.error("[NOVA] r2-check delete: R2 DELETE failed:", err && err.message);
    return respond(502, { error: "r2-delete-failed" });
  }
  if (out.error) {
    return respond(503, { error: "r2-unavailable" });
  }
  return respond(200, { deleted: out.deleted, absent: !!out.absent, key });
}

// --------------------------------------------------------------- Router
// /api/* goes to the NOVA handlers; everything else serves the
// static assets, exactly as the Pages static hosting did before.

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Config validation (2 Dec 2026): API/internal routes fail
    // closed with an explicit config error when the database
    // binding is missing; static assets still serve.
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/internal/")) {
      const configError = workerConfigError(request, env);
      if (configError) return configError;
    }

    if (url.pathname === "/api/gemini") {
      return handleGemini(request, env);
    }

    // Workers AI image endpoint (Phase 1, 28 Nov 2026): POST generates,
    // GET retrieves an ai-images/* key (owner-gated 302 to a presigned
    // GET URL). Any other method on the path gets a 405 from the
    // handlers themselves.
    if (url.pathname === "/api/ai/image") {
      return request.method === "POST"
        ? handleAiImage(request, env)
        : handleAiImageDownload(request, env);
    }

    // Agnes provider (29 Nov 2026): explicit routes, no router picks
    // a provider and there is no fallback. Submit needs the owner
    // gate + master flag + grant; status/download need the owner gate.
    if (url.pathname === "/api/p/agnes/grant") {
      return handleAgnesGrant(request, env);
    }
    if (url.pathname === "/api/p/agnes/image/submit") {
      return handleAgnesImageSubmit(request, env);
    }
    if (url.pathname === "/api/p/agnes/image/status") {
      return handleAgnesImageStatus(request, env);
    }
    if (url.pathname === "/api/p/agnes/image/download") {
      return handleAgnesImageDownload(request, env);
    }
    if (url.pathname === "/api/p/agnes/video/submit") {
      return handleAgnesVideoSubmit(request, env);
    }
    if (url.pathname === "/api/p/agnes/video/status") {
      return handleAgnesVideoStatus(request, env);
    }

    // Phase 3 (Rev 2 §4.2, Rev 3 §C-1.1/§C-1.5). The old
    // /api/motion-generate + /api/motion-status routes were retired
    // 25 Nov 2026 (Rev 2 §4.1) and fall through to the "Unknown API
    // path" 404 below.
    if (url.pathname === "/api/keyframe") {
      return handleKeyframeUpload(request, env);
    }
    if (url.pathname === "/api/generate") {
      return handleGenerate(request, env);
    }
    if (url.pathname === "/api/status") {
      return handlePhase3Status(request, env);
    }
    if (url.pathname === "/api/download") {
      return handleDownload(request, env);
    }
    if (url.pathname === "/api/capacity") {
      return handleCapacity(request, env);
    }
    if (url.pathname === "/api/export/jobs") {
      return handleExportJobs(request, env);
    }
    if (url.pathname === "/api/retry") {
      return handleRetry(request, env);
    }
    if (url.pathname === "/internal/d1-apply") {
      return handleD1Apply(request, env);
    }
    if (url.pathname === "/internal/d1-read") {
      return handleD1Read(request, env);
    }
    if (url.pathname === "/internal/reconcile") {
      return handleReconcile(request, env);
    }
    // Pull model (design v1 §3.2/§3.3/§7.2): the VM poller API.
    if (url.pathname === "/internal/jobs/next") {
      return handlePullNext(request, env);
    }
    const pullResultMatch = url.pathname.match(
      /^\/internal\/jobs\/([^/]+)\/result$/
    );
    if (pullResultMatch) {
      return handlePullResult(request, env, decodeURIComponent(pullResultMatch[1]));
    }
    if (url.pathname === "/internal/licence-record") {
      return handleLicenceRecord(request, env);
    }
    if (url.pathname === "/internal/r2-delete") {
      return handleR2Delete(request, env);
    }
    if (url.pathname === "/internal/r2-check") {
      return handleR2Check(request, env);
    }
    if (url.pathname === "/api/csp-report") {
      return handleCspReport(request, env);
    }

    // Closeout P2: unknown API paths get a machine-readable 404,
    // not the SPA HTML (a 200 HTML page is not an API answer).
    if (url.pathname.startsWith("/api/")) {
      const headers = corsHeaders(
        request,
        "Content-Type, X-NOVA-JOB-TOKEN",
        "GET, POST, OPTIONS"
      );
      return new Response(
        JSON.stringify({ error: "Unknown API path." }),
        { status: 404, headers }
      );
    }

    // Static assets. HTML responses go through the CSP nonce injection
    // (per-response nonce + report-only CSP + Cache-Control: no-store);
    // every other asset passes through untouched.
    return serveAssetWithCsp(request, env);
  },

  // Phase 3 scheduled handler: the 15-minute reconciliation timer
  // (D1 side) + 24h escalation. NOTE (25 Nov 2026): this NEVER fires on
  // a Pages deployment — Pages Functions have no cron triggers, and the
  // account has no Worker service to attach one to (verified: the
  // Workers API lists zero services; the old script name was never
  // verified). The live trigger is the GitHub Actions workflow POSTing
  // to /internal/reconcile, which runs the same handleScheduled(). This
  // export is KEPT as a thin wrapper: the worker test suite exercises
  // it directly, the reconciliation stays callable if the site ever
  // moves to Workers, and every step of handleScheduled is idempotent
  // (conditional deletes, set-once flags), so a duplicate run is safe.
  // Do NOT treat it as a live path on Pages.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(event, env));
  }
};
