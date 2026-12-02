// NOVA page personal-generate tests (2 Dec 2026 personal-generate
// wiring fix).
//
// Loads the shipped helpers + generateMotionVideo + novaRetryScene
// + novaUpdateSubmitSummary out of assets/js/main.js (sliced by
// markers, so the test tracks the real source) into a vm sandbox
// with a stubbed DOM + sessionStorage + fetch, and asserts the
// personal/public request wiring:
//   - owner token + chosen purpose -> X-NOVA-OWNER-TOKEN header,
//     audience "personal", nonCommercialPurpose on /api/generate;
//   - owner token without a purpose -> pre-submit refusal, no
//     /api/generate fetch (the purpose is never defaulted);
//   - no token -> the public payload is byte-identical in shape
//     to before (no audience field, no purpose, no owner header);
//   - 401 with a token sent -> the owner-token message, not the
//     generic server message; 503 keeps the capacity message;
//   - purpose persists in session storage and restores visibly;
//   - scene retry carries the owner header only with a token;
//   - the pre-submit summary names the personal purpose state.
//
// Usage (from the repo root):
//   node cloudflare-deploy/test_page_personal_generate.mjs
// Exit 0 when every check passes, 1 otherwise.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(path.join(ROOT, "assets/js/main.js"), "utf8");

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

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error("marker not found: " + startMarker);
  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error("marker not found: " + endMarker);
  return source.slice(start, end);
}

const escapeFn = sliceBetween("function novaEscape", "function buildMotionPlan");
const tokenPurposeHelpers = sliceBetween(
  "const NOVA_KEYFRAME_TOKEN_KEY",
  "function novaKeyframeSlot("
);
const keyframeSlotFn = sliceBetween(
  "function novaKeyframeSlot(",
  "function novaKeyframeSlotHtml("
);
const summaryFn = sliceBetween(
  "function novaUpdateSubmitSummary",
  "/* Generation stage tracker"
);
const retryFn = sliceBetween(
  "async function novaRetryScene",
  "/* ---------- Scene download"
);
const generateFn = sliceBetween(
  "async function generateMotionVideo",
  "function displayMotionVideo"
);

// ------------------------------------------------------------ DOM stub

function makeEl(tag) {
  return {
    tag,
    children: [],
    style: {},
    dataset: {},
    className: "",
    textContent: "",
    innerHTML: "",
    value: "",
    disabled: false,
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    appendChild(c) { this.children.push(c); return c; },
    replaceChildren(...cs) { this.children = [...cs]; },
    addEventListener() {},
    scrollIntoView() {}
  };
}

const JOB = {
  id: "nova-job-11111111-2222-3333-4444-555555555555",
  accessToken: "job-token-abc",
  productionPlan: {
    scenes: [{ prompt: "A dragon mother guards her hatchlings in a stone shelter" }]
  }
};

function makeSandbox() {
  const els = {
    motionGenerateButton: makeEl("button"),
    motionOwnerToken: makeEl("input"),
    motionPurpose: makeEl("select"),
    motionSubmitSummary: makeEl("div")
  };
  const store = new Map();
  const sessionStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); }
  };
  const statusCalls = [];
  const genStatusCalls = [];
  const fetchCalls = [];
  const jobUpdates = [];
  const refreshCalls = [];
  let fetchScript = [];

  const sandbox = {
    window: { location: { origin: "https://nova-ai-studio-cp5.pages.dev" } },
    document: {
      createElement(tag) { return makeEl(tag); },
      createTextNode(text) { return { text }; },
      getElementById(id) { return els[id] || null; },
      body: makeEl("body")
    },
    sessionStorage,
    console,
    URL,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      const next = fetchScript.shift();
      if (!next) throw new Error("unexpected fetch: " + url);
      if (next.throw) throw new TypeError("Failed to fetch");
      return {
        status: next.status,
        ok: next.status >= 200 && next.status < 300,
        json: async () => next.body || {}
      };
    },
    // Page globals the sliced code reads/assigns.
    novaMotionPlan: { scenes: [{ prompt: JOB.productionPlan.scenes[0].prompt }] },
    novaMotionPendingJobId: null,
    novaMotionCreationConfirmed: false,
    novaMotionJob: null,
    novaSceneKeyframes: {},
    // Stubbed collaborators (not under test here).
    novaLicenceNoticeAcknowledged: () => true,
    novaShowLicenceNotice: () => {},
    novaGetProjectSelection: () => null,
    novaGetJob: (id) => (id === JOB.id ? JOB : null),
    novaCreateJob: async () => JOB,
    novaPrepareKeyframesForSubmit: async () => ({ ok: true, byScene: {} }),
    novaStagePendingKeyframes: async () => {},
    novaRenderProductionIdentity: () => {},
    novaUpdateJob: (id, patch) => jobUpdates.push([id, patch]),
    novaScheduleJobRefresh: (id) => refreshCalls.push(id),
    updateMotionStatus: (message, state) => statusCalls.push([message, state]),
    updateMotionGenerateStatus: (message, state) => genStatusCalls.push([message, state])
  };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  vm.runInContext(
    [escapeFn, tokenPurposeHelpers, keyframeSlotFn, summaryFn, retryFn, generateFn].join("\n"),
    sandbox
  );
  return {
    sandbox, els, store, statusCalls, genStatusCalls, fetchCalls, jobUpdates, refreshCalls,
    setFetchScript(script) { fetchScript = [...script]; }
  };
}

function generateCall(env) {
  return env.fetchCalls.find((c) => c.url === "/api/generate") || null;
}

async function main() {
  // PG.1 token + purpose -> personal payload, accepted.
  {
    const env = makeSandbox();
    env.els.motionOwnerToken.value = "owner-token-xyz";
    env.els.motionPurpose.value = "own-non-monetised-film";
    env.setFetchScript([{ status: 202, body: { status: "queued", message: "Production request accepted.", provider: "ltx" } }]);
    await env.sandbox.generateMotionVideo();
    const call = generateCall(env);
    const body = call ? JSON.parse(call.init.body) : {};
    check(
      "PG.1 token+purpose -> personal payload with owner header",
      call &&
        call.init.headers["X-NOVA-OWNER-TOKEN"] === "owner-token-xyz" &&
        call.init.headers["X-NOVA-JOB-TOKEN"] === "job-token-abc" &&
        body.audience === "personal" &&
        body.nonCommercialPurpose === "own-non-monetised-film" &&
        body.mode === "plan" && body.model === "ltx-video-2b" &&
        env.statusCalls.some(([m, s]) => s === "queued"),
      JSON.stringify(call && { headers: call.init.headers, body })
    );
  }

  // PG.2 token without purpose -> refusal, no /api/generate fetch.
  {
    const env = makeSandbox();
    env.els.motionOwnerToken.value = "owner-token-xyz";
    env.els.motionPurpose.value = "";
    await env.sandbox.generateMotionVideo();
    check(
      "PG.2 token without purpose -> pre-submit refusal, no fetch",
      env.fetchCalls.length === 0 &&
        env.statusCalls.some(([m, s]) => s === "failed" && /Choose a personal generation purpose/.test(m)) &&
        env.els.motionGenerateButton.textContent === "Retry Generation →" &&
        env.els.motionGenerateButton.disabled === false,
      `fetches=${env.fetchCalls.length} statuses=${JSON.stringify(env.statusCalls)}`
    );
  }

  // PG.3 no token -> public payload shape unchanged, 503 capacity message kept.
  {
    const env = makeSandbox();
    env.els.motionOwnerToken.value = "";
    env.els.motionPurpose.value = "test"; // must be ignored without a token
    env.setFetchScript([{ status: 503, body: { status: "failed", message: "No video generation capacity is available right now. Please try again in a few minutes." } }]);
    await env.sandbox.generateMotionVideo();
    const call = generateCall(env);
    const body = call ? JSON.parse(call.init.body) : {};
    check(
      "PG.3 no token -> public payload identical, 503 capacity message",
      call &&
        !("X-NOVA-OWNER-TOKEN" in call.init.headers) &&
        !("audience" in body) && !("nonCommercialPurpose" in body) &&
        Object.keys(body).sort().join(",") === "fps,frames,jobId,mode,model,resolution,scenes" &&
        env.statusCalls.some(([m, s]) => s === "failed" && /No video generation capacity/.test(m)) &&
        env.sandbox.novaMotionPendingJobId === JOB.id,
      JSON.stringify(call && { headers: call.init.headers, body })
    );
  }

  // PG.4 token+purpose, 401 -> owner-token message, not the generic one.
  {
    const env = makeSandbox();
    env.els.motionOwnerToken.value = "stale-token";
    env.els.motionPurpose.value = "proof";
    env.setFetchScript([{ status: 401, body: { status: "failed", message: "A valid owner token is required." } }]);
    await env.sandbox.generateMotionVideo();
    check(
      "PG.4 401 with token sent -> owner-token message",
      env.statusCalls.some(([m, s]) => s === "failed" &&
        m === "Your owner token was not accepted — check you pasted the current token from your password manager.") &&
        env.sandbox.novaMotionPendingJobId === null,
      JSON.stringify(env.statusCalls)
    );
  }

  // PG.5 token only in session storage (input empty) -> still personal.
  {
    const env = makeSandbox();
    env.store.set("nova-owner-token-session", "stored-token");
    env.store.set("nova-purpose-session", "experiment");
    env.setFetchScript([{ status: 202, body: { status: "queued", message: "Production request accepted." } }]);
    await env.sandbox.generateMotionVideo();
    const call = generateCall(env);
    const body = call ? JSON.parse(call.init.body) : {};
    check(
      "PG.5 stored token+purpose -> personal payload, select restored",
      call &&
        call.init.headers["X-NOVA-OWNER-TOKEN"] === "stored-token" &&
        body.audience === "personal" &&
        body.nonCommercialPurpose === "experiment" &&
        env.els.motionPurpose.value === "experiment",
      JSON.stringify(call && { headers: call.init.headers, body })
    );
  }

  // PG.6 purpose persistence: change writes storage; invalid stored value ignored.
  {
    const env = makeSandbox();
    env.els.motionPurpose.value = "benchmark";
    env.sandbox.novaPurposeChanged();
    const persisted = env.store.get("nova-purpose-session") === "benchmark";
    env.els.motionPurpose.value = "";
    env.store.set("nova-purpose-session", "not-a-purpose");
    const invalidIgnored = env.sandbox.novaPurpose() === "";
    env.els.motionPurpose.value = "";
    env.sandbox.novaPurposeChanged();
    check(
      "PG.6 purpose persists in session storage; invalid value never used",
      persisted && invalidIgnored && !env.store.has("nova-purpose-session"),
      `store=${JSON.stringify([...env.store.entries()])}`
    );
  }

  // PG.7 scene retry carries the owner header only with a token.
  {
    const withToken = makeSandbox();
    withToken.els.motionOwnerToken.value = "owner-token-xyz";
    withToken.setFetchScript([{ status: 202, body: { status: "queued" } }]);
    await withToken.sandbox.novaRetryScene(JOB.id, "0");
    const callA = withToken.fetchCalls.find((c) => c.url === "/api/retry");

    const noToken = makeSandbox();
    noToken.setFetchScript([{ status: 202, body: { status: "queued" } }]);
    await noToken.sandbox.novaRetryScene(JOB.id, "0");
    const callB = noToken.fetchCalls.find((c) => c.url === "/api/retry");

    check(
      "PG.7 retry sends owner header only when a token is present",
      callA && callA.init.headers["X-NOVA-OWNER-TOKEN"] === "owner-token-xyz" &&
        callA.init.headers["X-NOVA-JOB-TOKEN"] === "job-token-abc" &&
        callB && !("X-NOVA-OWNER-TOKEN" in callB.init.headers),
      JSON.stringify({ a: callA && callA.init.headers, b: callB && callB.init.headers })
    );
  }

  // PG.8 submit summary names the personal purpose state.
  {
    const chosen = makeSandbox();
    chosen.els.motionOwnerToken.value = "owner-token-xyz";
    chosen.els.motionPurpose.value = "own-non-monetised-film";
    chosen.sandbox.novaUpdateSubmitSummary();
    const htmlChosen = chosen.els.motionSubmitSummary.innerHTML;

    const missing = makeSandbox();
    missing.els.motionOwnerToken.value = "owner-token-xyz";
    missing.sandbox.novaUpdateSubmitSummary();
    const htmlMissing = missing.els.motionSubmitSummary.innerHTML;

    const publicEnv = makeSandbox();
    publicEnv.sandbox.novaUpdateSubmitSummary();
    const htmlPublic = publicEnv.els.motionSubmitSummary.innerHTML;

    check(
      "PG.8 summary shows chosen purpose / missing purpose / no personal line when public",
      /Personal generation \(owner token\): purpose — My own non-monetised film/.test(htmlChosen) &&
        /not chosen yet \(required before generating\)/.test(htmlMissing) &&
        !/Personal generation/.test(htmlPublic),
      JSON.stringify({ htmlChosen, htmlMissing, htmlPublic })
    );
  }

  console.log(`\npage personal-generate tests: ${passed} passed, ${failed} failed`);
  if (failed) {
    console.log("failures: " + failures.join("; "));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
