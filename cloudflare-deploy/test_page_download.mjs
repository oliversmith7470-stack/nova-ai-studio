// NOVA page download/preview tests (2 Dec 2026 download fix).
//
// Loads the download/preview helpers out of the SHIPPED
// assets/js/main.js (sliced by markers, so the test tracks the
// real source) into a vm sandbox with a stubbed DOM + fetch, and
// asserts the token-header JSON flow: download triggers an anchor
// to the presigned URL, preview sets the presigned URL as the
// video src with one stale-URL retry, and 401/410/network errors
// surface honestly.
//
// Usage (from the repo root): node cloudflare-deploy/test_page_download.mjs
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

const helpers = sliceBetween(
  "function novaSceneIndexFromDownloadUrl",
  "async function generateMotionVideo"
);
const displayFn = sliceBetween(
  "function displayMotionVideo",
  "\n}\n"
) + "\n}\n";

// ------------------------------------------------------------ DOM stub

function makeEl(tag) {
  return {
    tag,
    children: [],
    style: {},
    dataset: {},
    className: "",
    textContent: "",
    attrs: {},
    listeners: {},
    clicked: false,
    removed: false,
    src: "",
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    appendChild(c) { this.children.push(c); return c; },
    replaceChildren(...cs) { this.children = [...cs]; },
    remove() { this.removed = true; },
    click() { this.clicked = true; },
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    },
    fire(type) { (this.listeners[type] || []).forEach((fn) => fn()); },
    scrollIntoView() {}
  };
}

function makeSandbox() {
  const created = [];
  const preview = makeEl("div");
  const body = makeEl("body");
  const statusCalls = [];
  const genStatusCalls = [];
  const fetchCalls = [];
  let fetchScript = [];
  const jobs = new Map();

  const document = {
    createElement(tag) {
      const el = makeEl(tag);
      created.push(el);
      return el;
    },
    createTextNode(text) { return { text }; },
    getElementById(id) { return id === "motionPreview" ? preview : null; },
    body
  };

  const sandbox = {
    window: { location: { origin: "https://nova-ai-studio-cp5.pages.dev" } },
    document,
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
    novaGetJob: (id) => jobs.get(id) || null,
    updateMotionStatus: (message, state) => statusCalls.push([message, state]),
    updateMotionGenerateStatus: (message, state) => genStatusCalls.push([message, state])
  };
  sandbox.window.document = document;
  vm.createContext(sandbox);
  vm.runInContext(helpers + "\n" + displayFn, sandbox);
  return {
    sandbox, created, preview, body, statusCalls, genStatusCalls, fetchCalls, jobs,
    setFetchScript(script) { fetchScript = [...script]; }
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const PRESIGNED = "https://testacct.r2.cloudflarestorage.com/nova-clips/clips/x/scene-0.mp4?X-Amz-Signature=abc";

async function main() {
  const job = { id: "nova-job-11111111-2222-3333-4444-555555555555", accessToken: "tok-123" };

  // PDL.1 request URL + header, returns presigned URL.
  {
    const env = makeSandbox();
    env.jobs.set(job.id, job);
    env.setFetchScript([{ status: 200, body: { status: "ready", downloadUrl: PRESIGNED } }]);
    const url = await env.sandbox.novaRequestSceneUrl(job, 2);
    const call = env.fetchCalls[0];
    check(
      "PDL.1 requestSceneUrl fetches format=json with job-token header",
      url === PRESIGNED &&
        call.url === `/api/download?jobId=${job.id}&scene=2&format=json` &&
        call.init.headers["X-NOVA-JOB-TOKEN"] === "tok-123",
      JSON.stringify(call)
    );
  }

  // PDL.2 401 -> honest auth error.
  {
    const env = makeSandbox();
    env.setFetchScript([{ status: 401, body: { status: "unauthorized" } }]);
    let message = "";
    try { await env.sandbox.novaRequestSceneUrl(job, 0); } catch (e) { message = e.message; }
    check("PDL.2 401 -> authenticate error", /authenticate/.test(message), message);
  }

  // PDL.3 410 -> expired error.
  {
    const env = makeSandbox();
    env.setFetchScript([{ status: 410, body: { status: "failed" } }]);
    let message = "";
    try { await env.sandbox.novaRequestSceneUrl(job, 0); } catch (e) { message = e.message; }
    check("PDL.3 410 -> expired error", /expired after 24 hours/.test(message), message);
  }

  // PDL.4 network failure -> network error.
  {
    const env = makeSandbox();
    env.setFetchScript([{ throw: true }]);
    let message = "";
    try { await env.sandbox.novaRequestSceneUrl(job, 0); } catch (e) { message = e.message; }
    check("PDL.4 network failure -> network error", /Network error/.test(message), message);
  }

  // PDL.5 200 without downloadUrl -> prepare error (server message preferred).
  {
    const env = makeSandbox();
    env.setFetchScript([{ status: 503, body: { message: "Download is temporarily unavailable." } }]);
    let message = "";
    try { await env.sandbox.novaRequestSceneUrl(job, 0); } catch (e) { message = e.message; }
    check("PDL.5 503 -> server message surfaced", message === "Download is temporarily unavailable.", message);
  }

  // PDL.6 download click: anchor to presigned URL + completed status; double-click guarded.
  {
    const env = makeSandbox();
    env.jobs.set(job.id, job);
    env.setFetchScript([{ status: 200, body: { status: "ready", downloadUrl: PRESIGNED } }]);
    const p1 = env.sandbox.novaDownloadScene(job.id, "0");
    const p2 = env.sandbox.novaDownloadScene(job.id, "0");
    await Promise.all([p1, p2]);
    const anchor = env.created.find((el) => el.tag === "a");
    check(
      "PDL.6 download anchors to presigned URL once (in-flight guard)",
      env.fetchCalls.length === 1 && anchor && anchor.href === PRESIGNED && anchor.clicked &&
        env.genStatusCalls.some(([m, s]) => s === "completed" && /Download started/.test(m)),
      `fetches=${env.fetchCalls.length} anchor=${anchor && anchor.href} statuses=${JSON.stringify(env.genStatusCalls)}`
    );
  }

  // PDL.7 download 401 -> failed status, no anchor click.
  {
    const env = makeSandbox();
    env.jobs.set(job.id, job);
    env.setFetchScript([{ status: 401, body: {} }]);
    await env.sandbox.novaDownloadScene(job.id, "0");
    const anchor = env.created.find((el) => el.tag === "a");
    check(
      "PDL.7 download 401 -> failed status, no anchor",
      !anchor && env.genStatusCalls.some(([m, s]) => s === "failed" && /authenticate/.test(m)),
      JSON.stringify(env.genStatusCalls)
    );
  }

  // PDL.8 preview: video src = presigned URL, completed status.
  {
    const env = makeSandbox();
    env.jobs.set(job.id, job);
    env.setFetchScript([{ status: 200, body: { status: "ready", downloadUrl: PRESIGNED } }]);
    await env.sandbox.novaLoadPreview(job.id, 0, false);
    const video = env.preview.children.find((el) => el.tag === "video");
    check(
      "PDL.8 preview video src is the presigned URL",
      video && video.src === PRESIGNED &&
        env.statusCalls.some(([m, s]) => s === "completed"),
      `video=${video && video.src}`
    );
  }

  // PDL.9 preview error -> one fresh-URL retry, then retry button.
  {
    const env = makeSandbox();
    env.jobs.set(job.id, job);
    const second = PRESIGNED.replace("abc", "def");
    env.setFetchScript([
      { status: 200, body: { status: "ready", downloadUrl: PRESIGNED } },
      { status: 200, body: { status: "ready", downloadUrl: second } }
    ]);
    await env.sandbox.novaLoadPreview(job.id, 0, false);
    let video = env.preview.children.find((el) => el.tag === "video");
    video.fire("error");
    await tick();
    video = env.preview.children.find((el) => el.tag === "video");
    const retriedOk = env.fetchCalls.length === 2 && video && video.src === second;
    video.fire("error");
    await tick();
    const note = env.preview.children.find((el) => el.tag === "p");
    const button = note && note.children.find((el) => el.tag === "button");
    check(
      "PDL.9 preview retries once with fresh URL, then offers Retry button",
      retriedOk && button && button.attrs["data-nova-click"] === "novaPreviewScene" &&
        button.attrs["data-nova-arg"] === job.id && button.attrs["data-nova-arg2"] === "0",
      `fetches=${env.fetchCalls.length} button=${button && JSON.stringify(button.attrs)}`
    );
  }

  // PDL.10 displayMotionVideo routes /api/download URLs through the token flow.
  {
    const env = makeSandbox();
    env.jobs.set(job.id, job);
    env.setFetchScript([{ status: 200, body: { status: "ready", downloadUrl: PRESIGNED } }]);
    env.sandbox.displayMotionVideo(`/api/download?jobId=${job.id}&scene=2`, job.id);
    await tick();
    const video = env.preview.children.find((el) => el.tag === "video");
    check(
      "PDL.10 displayMotionVideo resolves scene 2 via token flow",
      env.fetchCalls.length === 1 && env.fetchCalls[0].url.includes("scene=2&format=json") &&
        video && video.src === PRESIGNED,
      JSON.stringify(env.fetchCalls)
    );
  }

  // PDL.11 legacy external URL -> direct src, no fetch.
  {
    const env = makeSandbox();
    env.sandbox.displayMotionVideo("https://example.com/legacy.mp4", job.id);
    await tick();
    const video = env.preview.children.find((el) => el.tag === "video");
    check(
      "PDL.11 legacy URL plays directly without fetch",
      env.fetchCalls.length === 0 && video && video.src === "https://example.com/legacy.mp4",
      `fetches=${env.fetchCalls.length}`
    );
  }

  // PDL.12 scene index parsing.
  {
    const env = makeSandbox();
    const parse = env.sandbox.novaSceneIndexFromDownloadUrl;
    check(
      "PDL.12 scene index parsed from download URL, garbage -> 0",
      parse("/api/download?jobId=x&scene=3") === 3 &&
        parse("/api/download?jobId=x") === 0 &&
        parse("not a url") === 0,
      ""
    );
  }

  console.log(`\npage download tests: ${passed} passed, ${failed} failed`);
  if (failed) {
    console.log("failures: " + failures.join("; "));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
