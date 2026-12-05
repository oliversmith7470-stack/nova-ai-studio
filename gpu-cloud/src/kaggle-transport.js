// NOVA Personal GPU Cloud — the real Kaggle CLI transport (Rev 4.8 §7).
//
// Executes `kaggle kernels push/status/output` with the owner's
// credentials, for the KaggleExecutor's transport interface
// ({ push, status, output }). This is the transport the personal LTX
// executor uses when one is wired; by default the executor has NO
// transport (human channel) and this module is not constructed at all.
//
// Credential-gated (fail closed): construction throws unless the Kaggle
// credential is present — KAGGLE_USERNAME + KAGGLE_KEY in the
// environment, or ~/.kaggle/kaggle.json (the same rule as
// isKaggleCredentialPresent). The transport never runs without a
// credential and never embeds one: credentials pass through the child
// process environment only, are never logged, never written to a file,
// and never returned in an error. This module itself makes no network
// calls beyond the CLI's own.
//
// The CLI's text output is parsed best-effort (the CLI prints no JSON
// for these commands): push looks for a kernel slug in stdout, status
// looks for the KernelWorkerStatus enum word, output downloads into a
// scratch dir and reads the <jobId>.report.json the notebook writes.
// An unparseable result is an error, never a success — and the
// executor's poll timeout bounds a transport that never reports.
// `kaggle kernels output` has no completion guarantee in one call; the
// executor polls status until complete before calling output.
//
// No live Kaggle execution happens from this module alone: constructing
// it only proves the CLI + credential are present. A push is a real
// Kaggle API call and therefore needs the separately authorised proof
// run — tests use a stub `kaggle` binary on PATH, never the real CLI.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// The Kaggle CLI writes the kernel slug to stdout on a successful push
// (e.g. "Kernel successfully pushed to: <owner>/nova-gpu-cloud-<jobId>").
// The slug is the authority for every later call.
const KERNEL_SLUG_RE = /([A-Za-z0-9_][A-Za-z0-9_.-]*\/nova-gpu-cloud-[A-Za-z0-9_.-]+)/;

// `kaggle kernels status <slug>` prints the KernelWorkerStatus enum.
// Priority order: an ERROR line beats a RUNNING line if both appear
// (a failed kernel can still carry a queued line in the output).
const STATUS_WORDS = ['ERROR', 'COMPLETE', 'RUNNING', 'QUEUED', 'CANCELLED'];
const STATUS_MAP = {
  ERROR: 'error',
  COMPLETE: 'complete',
  RUNNING: 'running',
  QUEUED: 'running',
  CANCELLED: 'error',
};

export function kaggleCredentialPresent({ env = process.env, home = os.homedir() } = {}) {
  const username = env.KAGGLE_USERNAME;
  const key = env.KAGGLE_KEY;
  if (typeof username === 'string' && username.length > 0
    && typeof key === 'string' && key.length > 0) {
    return true;
  }
  try {
    const raw = fs.readFileSync(path.join(home, '.kaggle', 'kaggle.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.username === 'string' && parsed.username.length > 0
      && typeof parsed?.key === 'string' && parsed.key.length > 0;
  } catch {
    return false;
  }
}

// The authenticated Kaggle username: KAGGLE_USERNAME in the
// environment, else the `username` field of ~/.kaggle/kaggle.json.
// Returns null when neither yields one. Used only to decide whether a
// kernel slug belongs to the authenticated user (the exists()
// cross-check); it is never logged.
export function kaggleUsername({ env = process.env, home = os.homedir() } = {}) {
  const fromEnv = env.KAGGLE_USERNAME;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, '.kaggle', 'kaggle.json'), 'utf8'));
    return typeof parsed?.username === 'string' && parsed.username.length > 0
      ? parsed.username
      : null;
  } catch {
    return null;
  }
}

// The CLI's cannot-access shape, bound to the requested slug:
// "Cannot access kernel '<slug>' (Permission 'kernels.get' was denied)".
// This text is AMBIGUOUS on its own — Kaggle prints it both for a
// never-pushed slug and for a private/inaccessible notebook — so it is
// only a verified negative after the owner + list cross-check in
// exists(). It is deliberately NOT a bare /kernels\.get/ regex: a
// blanket match would read every permission error as "does not exist".
function isCannotAccessKernel(output, kernelId) {
  return output.includes(`Cannot access kernel '${kernelId}'`)
    && output.includes("Permission 'kernels.get' was denied");
}

export class KaggleCliTransport {
  constructor({
    execImpl = null,
    env = process.env,
    home = os.homedir(),
    kaggleBin = 'kaggle',
    outputRoot = path.join(os.tmpdir(), 'nova-kaggle-output'),
    kernelTimeoutSeconds = 43200,
    commandTimeoutMs = 120_000,
    pushRetryMs = 2 * 60 * 60_000,
    pushRetryIntervalMs = 60_000,
    sleepImpl = null,
  } = {}) {
    if (!kaggleCredentialPresent({ env, home })) {
      throw new Error(
        'KaggleCliTransport requires the Kaggle credential (KAGGLE_USERNAME + KAGGLE_KEY, or ~/.kaggle/kaggle.json) — refusing to construct without one',
      );
    }
    this.execImpl = execImpl ?? execFileAsync;
    this.env = env;
    this.home = home;
    this.kaggleBin = kaggleBin;
    this.outputRoot = outputRoot;
    this.kernelTimeoutSeconds = kernelTimeoutSeconds;
    this.commandTimeoutMs = commandTimeoutMs;
    this.pushRetryMs = pushRetryMs;
    this.pushRetryIntervalMs = pushRetryIntervalMs;
    this.sleepImpl = sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async _run(args) {
    let out;
    try {
      out = await this.execImpl(this.kaggleBin, args, {
        env: this.env,
        timeout: this.commandTimeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch (err) {
      // A missing binary surfaces as ENOENT — a configuration error,
      // never a success. A timeout surfaces as ETIMEDOUT. Neither is
      // retried here; the executor's poll timeout bounds the job.
      // The CLI's output is attached (cliOutput, never logged by this
      // module) so callers can distinguish "kernel not found" from a
      // transient failure — the poller's resume-before-push depends on
      // it. The error MESSAGE is unchanged.
      const code = err && err.code ? String(err.code) : 'unknown';
      const wrapped = new Error(`kaggle CLI failed (${args[0]} ${args[1] ?? ''}): ${code}`);
      wrapped.cliOutput = String(err?.stdout ?? '') + String(err?.stderr ?? '');
      throw wrapped;
    }
    return String(out.stdout ?? '') + String(out.stderr ?? '');
  }

  // Push a job package dir as a GPU kernel. Returns { ok: true, kernelId }
  // or throws. The kernel id is parsed from the CLI's stdout.
  //
  // Kaggle caps concurrent batch GPU sessions (observed: 2). When the cap
  // is full the CLI exits 0 and prints "Kernel push error: Maximum batch
  // GPU session count of 2 reached." — a queue-full condition, not a job
  // failure. Retry the push until a session slot frees (bounded by
  // pushRetryMs) instead of failing the scene.
  async push(packageDir) {
    if (typeof packageDir !== 'string' || packageDir.length === 0) {
      throw new Error('KaggleCliTransport.push requires a package directory');
    }
    const deadline = Date.now() + this.pushRetryMs;
    for (;;) {
      const output = await this._run([
        'kernels', 'push',
        '-p', packageDir,
        '--accelerator', 'NvidiaTeslaT4',
        '-t', String(this.kernelTimeoutSeconds),
      ]);
      const match = output.match(KERNEL_SLUG_RE);
      if (match) {
        return { ok: true, kernelId: match[1] };
      }
      if (/Maximum batch GPU session count/i.test(output)
        && Date.now() + this.pushRetryIntervalMs <= deadline) {
        await this.sleepImpl(this.pushRetryIntervalMs);
        continue;
      }
      throw new Error('kaggle kernels push succeeded but no kernel slug was found in its output');
    }
  }

  // Poll a kernel's status. Returns { state: 'running'|'complete'|'error',
  // error? }. An unparseable status is an error, never a success.
  async status(kernelId) {
    if (typeof kernelId !== 'string' || kernelId.length === 0) {
      throw new Error('KaggleCliTransport.status requires a kernel id');
    }
    const output = await this._run(['kernels', 'status', kernelId]);
    // Preferred parse: the CLI prints the enum as
    // "KernelWorkerStatus.RUNNING" (or COMPLETE/ERROR/QUEUED/CANCELLED).
    const enumMatch = output.match(/KernelWorkerStatus\.([A-Z_]+)/);
    if (enumMatch) {
      const state = STATUS_MAP[enumMatch[1]];
      if (state) {
        return state === 'error'
          ? { state, error: `kernel ${enumMatch[1].toLowerCase()}` }
          : { state };
      }
      throw new Error(`kaggle kernels status returned an unknown status for ${kernelId}: ${enumMatch[1]}`);
    }
    // Fallback: a bare enum word anywhere in the output.
    for (const word of STATUS_WORDS) {
      if (output.includes(word)) {
        const state = STATUS_MAP[word];
        return state === 'error'
          ? { state, error: `kernel ${word.toLowerCase()}` }
          : { state };
      }
    }
    throw new Error(`kaggle kernels status returned an unparseable status for ${kernelId}`);
  }

  // The owner's kernel list, as refs. `kernels list --mine --format
  // json --page-size 200` returns a JSON array of { ref, ... } ordered
  // newest-first; page-size 200 is the CLI maximum. A failure or an
  // unparseable result throws — the caller must not read it as
  // "absent": a missed page would push a duplicate kernel. (In the
  // poller's use the slug was pushed recently, so it sits on the first
  // page; the never-pushed case is unaffected by paging.)
  async _listMineRefs() {
    const output = await this._run([
      'kernels', 'list', '--mine', '--format', 'json', '--page-size', '200',
    ]);
    let parsed;
    try {
      parsed = JSON.parse(output.trim());
    } catch {
      throw new Error('kaggle kernels list --mine returned unparseable output');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('kaggle kernels list --mine returned a non-array result');
    }
    return parsed.map((entry) => entry?.ref).filter((ref) => typeof ref === 'string');
  }

  // Does this kernel exist on Kaggle? Returns true when `kernels
  // status` parses to a known state. Returns false ONLY on a verified
  // negative: (a) the CLI explicitly reports the kernel missing
  // (404 / not found), or (b) the CLI reports `Cannot access kernel
  // '<slug>' (Permission 'kernels.get' was denied)` AND the slug
  // belongs to the authenticated user AND a `kernels list --mine`
  // cross-check confirms the slug is absent from the owner's kernel
  // list. The cannot-access message is ambiguous on its own — Kaggle
  // prints the same text for a private/inaccessible notebook — so it
  // is never treated as "does not exist" without that verification.
  // Any other failure (auth, network, unparseable output, a list
  // failure, an owner mismatch) throws: the caller must NOT treat it
  // as "does not exist" and push a second kernel. The poller uses this
  // for resume-before-push: a crashed poller resumes the existing
  // kernel instead of pushing a duplicate.
  async exists(kernelId) {
    if (typeof kernelId !== 'string' || kernelId.length === 0) {
      throw new Error('KaggleCliTransport.exists requires a kernel id');
    }
    try {
      await this.status(kernelId);
      return true;
    } catch (err) {
      const out = String(err?.cliOutput ?? err?.message ?? '');
      if (/404|not\s*found/i.test(out)) return false;
      if (isCannotAccessKernel(out, kernelId)) {
        const owner = kernelId.split('/')[0];
        const username = kaggleUsername({ env: this.env, home: this.home });
        if (owner && username && owner === username) {
          const refs = await this._listMineRefs();
          return refs.includes(kernelId);
        }
      }
      throw err;
    }
  }

  // -- datasets (per-job keyframes) --------------------------------------
  //
  // Per-job keyframe frames ride a private per-job dataset (the
  // executor attaches it via kernel-metadata dataset_sources). The
  // poller creates it once per (job, scene) under a deterministic
  // slug and waits for readiness before pushing the kernel.

  // Dataset status. Returns { state: 'ready' | 'processing' }. An
  // unparseable status throws — the caller must not read it as ready.
  async datasetStatus(datasetId) {
    if (typeof datasetId !== 'string' || datasetId.length === 0) {
      throw new Error('KaggleCliTransport.datasetStatus requires a dataset id');
    }
    const output = await this._run(['datasets', 'status', datasetId]);
    if (/ready/i.test(output)) return { state: 'ready' };
    if (/process|pending|creating|queued/i.test(output)) return { state: 'processing' };
    throw new Error(`kaggle datasets status returned an unparseable status for ${datasetId}`);
  }

  // Does this dataset exist? True when `datasets status` parses to a
  // known state (ready or processing). False ONLY on a verified
  // negative: (a) the CLI explicitly reports 404 / not found, or
  // (b) the CLI reports 403 Forbidden on GetDatasetStatus AND the
  // dataset belongs to the authenticated user AND a `datasets list
  // --mine` cross-check confirms the slug is absent from the owner's
  // dataset list. Kaggle answers 403 (not 404) for a never-created
  // dataset slug — the same existence-hiding shape as kernels — so
  // the bare 403 is never treated as "does not exist" without that
  // verification (proven live 4 Dec 2026: two keyframe jobs failed
  // on this before the fix). Any other failure throws: the caller
  // must not read it as "absent" and create a duplicate.
  async datasetExists(datasetId) {
    if (typeof datasetId !== 'string' || datasetId.length === 0) {
      throw new Error('KaggleCliTransport.datasetExists requires a dataset id');
    }
    try {
      await this.datasetStatus(datasetId);
      return true;
    } catch (err) {
      const out = String(err?.cliOutput ?? err?.message ?? '');
      if (/404|not\s*found/i.test(out)) return false;
      if (/403|forbidden/i.test(out)) {
        const owner = datasetId.split('/')[0];
        const username = kaggleUsername({ env: this.env, home: this.home });
        if (owner && username && owner === username) {
          const refs = await this._listMineDatasetRefs();
          return refs.includes(datasetId);
        }
      }
      throw err;
    }
  }

  async _listMineDatasetRefs() {
    const output = await this._run([
      'datasets', 'list', '--mine', '--format', 'json', '--page-size', '200',
    ]);
    let parsed;
    try {
      parsed = JSON.parse(output.trim());
    } catch {
      throw new Error('kaggle datasets list --mine returned unparseable output');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('kaggle datasets list --mine returned a non-array result');
    }
    return parsed.map((entry) => entry?.ref).filter((ref) => typeof ref === 'string');
  }

  // Create a private dataset from a local dir (must carry
  // dataset-metadata.json + the frame files). Returns { ok: true }.
  // Readiness is polled separately via datasetStatus — creation is
  // asynchronous on Kaggle's side.
  async datasetCreate(dir) {
    if (typeof dir !== 'string' || dir.length === 0) {
      throw new Error('KaggleCliTransport.datasetCreate requires a directory');
    }
    await this._run(['datasets', 'create', '-p', dir]);
    return { ok: true };
  }

  // Download a completed kernel's output and return the provider report
  // (the <jobId>.report.json the notebook writes). Returns the parsed
  // report object. Throws when the report is missing or unparseable —
  // the executor records the poll error and retries next interval.
  // `kaggle kernels output -p` preserves the kernel's working-dir
  // layout, so the report may sit in a subdirectory (the LTX executor
  // writes to /kaggle/working/output/): the search is recursive and
  // the newest report wins (a re-run overwrites, never appends). The
  // clip is normalized into the download root (see
  // normalizeClipToRoot) so the consumer's flat scan of this dir finds
  // it.
  async output(kernelId) {
    if (typeof kernelId !== 'string' || kernelId.length === 0) {
      throw new Error('KaggleCliTransport.output requires a kernel id');
    }
    const dir = path.join(this.outputRoot, kernelId.replace(/[^A-Za-z0-9_.-]/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    await this._run(['kernels', 'output', '-p', dir, kernelId]);
    const reportFiles = findFilesRecursive(dir, '.report.json');
    if (reportFiles.length === 0) {
      throw new Error(`kaggle kernels output for ${kernelId} contains no .report.json`);
    }
    // The notebook writes exactly one report file; if several are
    // present, the newest wins (a re-run overwrites, never appends).
    const reportPath = reportFiles
      .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)[0].f;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dir, reportPath), 'utf8'));
    } catch {
      throw new Error(`kaggle kernels output for ${kernelId} has an unparseable report (${reportPath})`);
    }
    normalizeClipToRoot(dir, reportPath, parsed);
    return parsed;
  }
}

// Recursively collect files ending in `suffix` under `root`, as paths
// relative to `root`. Symlinked directories are not followed (a
// download tree must not loop).
function findFilesRecursive(root, suffix) {
  const found = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        found.push(path.relative(root, full));
      }
    }
  };
  walk(root);
  return found;
}

// Resolve the rendered clip relative to the report's own directory and
// copy it into the download root when it is not already there. The
// consumer (poller dispatchScene) finds the clip by a flat scan of
// this dir, so the transport guarantees that layout: the report's
// output.path is the Kaggle-side path (e.g.
// /kaggle/working/output/<job>.mp4), never the local one — the local
// file sits next to the report. Without a usable output.path, fall
// back to the single .mp4 next to the report. Best effort only: a
// missing clip is NOT an error here — the consumer reports
// "contains no MP4" if there is none.
function normalizeClipToRoot(dir, reportPath, parsed) {
  const reportDir = path.join(dir, path.dirname(reportPath));
  let clipName = null;
  const outPath = parsed?.output?.path;
  if (typeof outPath === 'string' && outPath.length > 0) {
    clipName = path.basename(outPath);
  }
  let clipSrc = clipName !== null ? path.join(reportDir, clipName) : null;
  if (clipSrc === null || !fs.existsSync(clipSrc)) {
    let siblings = [];
    try {
      siblings = fs.readdirSync(reportDir).filter((f) => f.toLowerCase().endsWith('.mp4')).sort();
    } catch {
      siblings = [];
    }
    if (siblings.length === 0) return;
    clipSrc = path.join(reportDir, siblings[0]);
    clipName = siblings[0];
  }
  const clipDst = path.join(dir, clipName);
  if (clipSrc === clipDst) return;
  try {
    fs.copyFileSync(clipSrc, clipDst);
  } catch {
    // Best effort only: the consumer reports a missing clip itself.
  }
}
