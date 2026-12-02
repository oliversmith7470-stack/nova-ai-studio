// NOVA page My Creations tests (2 Dec 2026 placeholder-sections fix).
//
// Loads the shipped My Creations helpers out of assets/js/main.js
// (sliced by markers, so the test tracks the real source) into a
// vm sandbox with stubbed localStorage + DOM + fetch, and asserts:
//   - a completed job renders with Preview/Download actions per
//     ready scene (token-header presigned-URL flow reused);
//   - no jobs -> the honest empty state, empty list;
//   - a completed job older than the 24h clip TTL renders the
//     expired state with no buttons; a live 410 marks it expired;
//   - failed/queued jobs render honestly without download buttons;
//   - the list is bounded to the most recent 20 jobs;
//   - Preview opens the Motion Studio and previews there.
//
// Usage (from the repo root): node cloudflare-deploy/test_page_creations.mjs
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
const jobsKeys = sliceBetween("const NOVA_JOBS_KEY", "function novaNewId");
const loadJobsFn = sliceBetween("function novaLoadJobs", "function novaSaveJobs");
const sceneIndexFn = sliceBetween(
  "function novaSceneIndexFromDownloadUrl",
  "async function novaRequestSceneUrl"
);
const requestUrlFn = sliceBetween(
  "async function novaRequestSceneUrl",
  "async function novaDownloadScene"
);
const creationsBlock = sliceBetween(
  "/* ---------- My Creations",
  "  function toggleMenu"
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
    attrs: {},
    clicked: false,
    removed: false,
    classList: {
      removed: [],
      remove(c) { this.removed.push(c); },
      toggle() {},
      add() {}
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    appendChild(c) { this.children.push(c); return c; },
    remove() { this.removed = true; },
    click() { this.clicked = true; },
    scrollIntoView() { this.scrolled = true; }
  };
}

const HOUR = 60 * 60 * 1000;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

function doneJob(idSuffix, ageMs) {
  const id = "nova-job-" + idSuffix;
  return {
    id,
    accessToken: "tok-" + idSuffix,
    status: "completed",
    createdAt: iso(NOW - ageMs),
    updatedAt: iso(NOW - ageMs),
    scenes: [
      { index: 0, status: "succeeded", videoUrl: `/api/download?jobId=${id}&scene=0` },
      { index: 1, status: "succeeded", videoUrl: `/api/download?jobId=${id}&scene=1` }
    ]
  };
}

function makeSandbox(jobs) {
  const els = {
    creationsList: makeEl("div"),
    creationsEmpty: makeEl("div"),
    creationsStatus: makeEl("p"),
    myCreations: makeEl("section"),
    sidebar: makeEl("aside")
  };
  const store = new Map();
  if (jobs) store.set("nova-motion-jobs", JSON.stringify(jobs));
  const localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); }
  };
  const created = [];
  const fetchCalls = [];
  const studioCalls = [];
  const previewCalls = [];
  let fetchScript = [];

  const sandbox = {
    window: { location: { origin: "https://nova-ai-studio-cp5.pages.dev" } },
    document: {
      createElement(tag) {
        const el = makeEl(tag);
        created.push(el);
        return el;
      },
      createTextNode(text) { return { text }; },
      getElementById(id) { return els[id] || null; },
      body: makeEl("body")
    },
    localStorage,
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
    openMotionStudio: () => studioCalls.push("open"),
    novaPreviewScene: (jobId, sceneIndex) => previewCalls.push([jobId, sceneIndex]),
    novaGetJob: (id) => (jobs || []).find((j) => j.id === id) || null
  };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  vm.runInContext(
    [escapeFn, jobsKeys, loadJobsFn, sceneIndexFn, requestUrlFn, creationsBlock].join("\n"),
    sandbox
  );
  return {
    sandbox, els, created, fetchCalls, studioCalls, previewCalls,
    setFetchScript(script) { fetchScript = [...script]; }
  };
}

const PRESIGNED = "https://testacct.r2.cloudflarestorage.com/nova-clips/clips/x/scene-0.mp4?X-Amz-Signature=abc";

async function main() {
  // CR.1 completed job -> entry with preview+download per ready scene.
  {
    const job = doneJob("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", 1 * HOUR);
    const env = makeSandbox([job]);
    env.sandbox.novaRenderCreations();
    const html = env.els.creationsList.innerHTML;
    check(
      "CR.1 completed job renders status, scene count, preview+download actions",
      html.includes("Status: completed") &&
        html.includes("Scenes: 2") &&
        html.includes('data-nova-click="novaCreationsPreview"') &&
        html.includes('data-nova-click="novaCreationsDownload"') &&
        html.includes("Preview Scene 1") && html.includes("Download Scene 2") &&
        env.els.creationsEmpty.style.display === "none",
      html.slice(0, 400)
    );
  }

  // CR.2 no jobs -> honest empty state, empty list.
  {
    const env = makeSandbox([]);
    env.sandbox.novaRenderCreations();
    check(
      "CR.2 no jobs -> empty state visible, list empty",
      env.els.creationsList.innerHTML === "" &&
        env.els.creationsEmpty.style.display === "block",
      `list=${env.els.creationsList.innerHTML} empty=${env.els.creationsEmpty.style.display}`
    );
  }

  // CR.3 completed job older than 24h -> expired state, no buttons.
  {
    const job = doneJob("11111111-2222-3333-4444-555555555555", 30 * HOUR);
    const env = makeSandbox([job]);
    env.sandbox.novaRenderCreations();
    const html = env.els.creationsList.innerHTML;
    check(
      "CR.3 job older than clip TTL -> expired state, no action buttons",
      html.includes("Status: expired") &&
        /kept for 24 hours/.test(html) &&
        !html.includes("novaCreationsDownload") &&
        !html.includes("novaCreationsPreview"),
      html.slice(0, 400)
    );
  }

  // CR.4 failed + queued jobs render honestly, no download buttons.
  {
    const failedJob = {
      id: "nova-job-99999999-8888-7777-6666-555555555555",
      accessToken: "tok-f",
      status: "failed",
      error: "provider timeout",
      createdAt: iso(NOW - HOUR),
      updatedAt: iso(NOW - HOUR),
      scenes: [{ index: 0, status: "failed" }]
    };
    const queuedJob = {
      id: "nova-job-12345678-1234-1234-1234-123456789abc",
      accessToken: "tok-q",
      status: "queued",
      createdAt: iso(NOW),
      updatedAt: null,
      scenes: [{ index: 0, status: "queued" }]
    };
    const env = makeSandbox([queuedJob, failedJob]);
    env.sandbox.novaRenderCreations();
    const html = env.els.creationsList.innerHTML;
    check(
      "CR.4 failed job shows its error; queued job shows status; neither offers downloads",
      html.includes("Generation failed: provider timeout") &&
        html.includes("Status: queued") &&
        !html.includes("novaCreationsDownload"),
      html.slice(0, 500)
    );
  }

  // CR.5 list bounded to the most recent 20.
  {
    const jobs = [];
    for (let i = 0; i < 25; i++) {
      jobs.push(doneJob(`00000000-0000-0000-0000-${String(i).padStart(12, "0")}`, HOUR));
    }
    const env = makeSandbox(jobs);
    env.sandbox.novaRenderCreations();
    const entries = (env.els.creationsList.innerHTML.match(/class="motion-scene"/g) || []).length;
    check("CR.5 list bounded to 20 entries", entries === 20, `entries=${entries}`);
  }

  // CR.6 download success anchors to presigned URL; 410 marks expired.
  {
    const job = doneJob("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", 1 * HOUR);
    const env = makeSandbox([job]);
    env.setFetchScript([{ status: 200, body: { status: "ready", downloadUrl: PRESIGNED } }]);
    await env.sandbox.novaCreationsDownload(job.id, "0");
    const anchor = env.created.find((el) => el.tag === "a");
    const okFirst =
      anchor && anchor.href === PRESIGNED && anchor.clicked &&
      /Download started for Scene 1/.test(env.els.creationsStatus.textContent);

    env.setFetchScript([{ status: 410, body: { status: "failed" } }]);
    await env.sandbox.novaCreationsDownload(job.id, "1");
    const html = env.els.creationsList.innerHTML;
    check(
      "CR.6 download anchors to presigned URL; 410 -> expired state on re-render",
      okFirst &&
        /expired/.test(env.els.creationsStatus.textContent) &&
        html.includes("Status: expired") &&
        !html.includes("novaCreationsDownload"),
      `status=${env.els.creationsStatus.textContent} html=${html.slice(0, 300)}`
    );
  }

  // CR.7 preview opens the Motion Studio and previews there.
  {
    const job = doneJob("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", 1 * HOUR);
    const env = makeSandbox([job]);
    env.sandbox.novaCreationsPreview(job.id, "1");
    check(
      "CR.7 preview opens Motion Studio and previews the scene",
      env.studioCalls.length === 1 &&
        env.previewCalls.length === 1 &&
        env.previewCalls[0][0] === job.id &&
        env.previewCalls[0][1] === "1",
      JSON.stringify({ studio: env.studioCalls, preview: env.previewCalls })
    );
  }

  // CR.8 legacy job with only downloadUrl -> ready scene derived from URL.
  {
    const legacy = {
      id: "nova-job-legacy00-0000-0000-0000-000000000000",
      accessToken: "tok-l",
      status: "completed",
      createdAt: iso(NOW - HOUR),
      updatedAt: iso(NOW - HOUR),
      scenes: [],
      downloadUrl: "/api/download?jobId=nova-job-legacy00-0000-0000-0000-000000000000&scene=0"
    };
    const env = makeSandbox([legacy]);
    env.sandbox.novaRenderCreations();
    const html = env.els.creationsList.innerHTML;
    check(
      "CR.8 legacy downloadUrl-only job offers preview+download for scene 1",
      html.includes("Preview Scene 1") && html.includes("Download Scene 1"),
      html.slice(0, 300)
    );
  }

  console.log(`\npage creations tests: ${passed} passed, ${failed} failed`);
  if (failed) {
    console.log("failures: " + failures.join("; "));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
