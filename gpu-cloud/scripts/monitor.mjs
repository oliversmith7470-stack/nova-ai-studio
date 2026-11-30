// Proof-run job monitor: poll GET /api/status until the job reaches a
// terminal parent status, then exit immediately.
//
// Terminal set (verified against the API contract, 30 Nov 2026 — see note
// below): the Worker computes the parent status in AGGREGATE_RECOMPUTE_SQL
// and declares the terminal parents in PARENT_TERMINAL (_worker.js):
//   succeeded, partial_failed, failed, cancelled, expired
// The live proof run's /api/status returned status "succeeded" (poll#11,
// 19:24:29Z, 30 Nov) and the old monitor kept polling because its list
// lacked it — this module is the fix (Claude correction-4 re-verification
// verdict, 30 Nov 2026).
//
// Names deliberately NOT in the set (all verified by a repo-wide search):
// - "timed-out": scene-level only (SCENE_TERMINAL); the parent aggregate
//   folds it into "failed" / "partial_failed", so a parent never reports it.
// - "done": a pull-queue state (queue.state), not a job status.
// - "completed" / "completed_unverified" / "unknown": the Agnes job domain,
//   not the GPU job's /api/status.
// - "terminal-failed": occurs nowhere in the repo — not a status the API
//   can emit. (Claude's verdict listed it, but the verdict's own rule is
//   that status names must match the API contract rather than be guessed.)
// - "error": a response field (error: null | string), not a status value.
//
// Usage:
//   node scripts/monitor.mjs <job.json> [logFile] [baseUrl] [pollSecs] [timeoutMins]
// Defaults: baseUrl https://nova-ai-studio-cp5.pages.dev, 60s polls,
// 300-minute deadline, log next to the job file as monitor.log.
// Exit 0 on a terminal status, 2 on timeout.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Exactly the Worker's PARENT_TERMINAL (_worker.js). Frozen: the monitor
// must never invent a status name.
export const TERMINAL_JOB_STATUSES = Object.freeze([
  'succeeded',
  'partial_failed',
  'failed',
  'cancelled',
  'expired',
]);

const TERMINAL_SET = new Set(TERMINAL_JOB_STATUSES);

export function isTerminalJobStatus(status) {
  return typeof status === 'string' && TERMINAL_SET.has(status);
}

// Extract the job status from an /api/status response body: the top-level
// `status` field, falling back to `state` for older response shapes.
// Returns null when the body is not JSON or carries neither field.
export function extractJobStatus(bodyText) {
  if (typeof bodyText !== 'string') return null;
  let parsed = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const status = parsed.status ?? parsed.state;
  return typeof status === 'string' ? status : null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Poll fetchStatus until it reports a terminal status or the deadline
// passes. fetchStatus(pollNumber) resolves to a status string (or null
// when the poll failed / was unparseable); it is called exactly once per
// poll and never again after a terminal status is observed.
// Returns { status, polls, timedOut } — status is null on timeout.
// onPoll(pollNumber, status) is called after every poll, before the
// terminal check returns.
export async function pollUntilTerminal(fetchStatus, {
  pollIntervalMs = 60_000,
  deadlineMs = 300 * 60 * 1000,
  sleepFn = sleep,
  nowFn = Date.now,
  onPoll = null,
} = {}) {
  const deadline = nowFn() + deadlineMs;
  let polls = 0;
  while (nowFn() < deadline) {
    polls += 1;
    const status = await fetchStatus(polls);
    if (onPoll) onPoll(polls, status);
    if (isTerminalJobStatus(status)) {
      return { status, polls, timedOut: false };
    }
    if (nowFn() >= deadline) break;
    await sleepFn(pollIntervalMs);
  }
  return { status: null, polls, timedOut: true };
}

async function main(argv) {
  const [jobFile, logFileArg, baseUrlArg, pollSecsArg, timeoutMinsArg] = argv;
  if (!jobFile) {
    console.error('usage: node scripts/monitor.mjs <job.json> [logFile] [baseUrl] [pollSecs] [timeoutMins]');
    process.exit(2);
  }
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const logFile = logFileArg || jobFile.replace(/[^/]+$/, 'monitor.log');
  const baseUrl = (baseUrlArg || 'https://nova-ai-studio-cp5.pages.dev').replace(/\/$/, '');
  const pollIntervalMs = (Number(pollSecsArg) || 60) * 1000;
  const deadlineMs = (Number(timeoutMinsArg) || 300) * 60 * 1000;
  const log = (line) => fs.appendFileSync(logFile, line + '\n');

  const fetchStatus = async (n) => {
    const t = new Date().toISOString();
    try {
      const res = await fetch(`${baseUrl}/api/status?jobId=${job.jobId}`, {
        headers: { 'X-NOVA-JOB-TOKEN': job.jobToken },
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.text();
      log(`${t} poll#${n} http=${res.status} ${body}`);
      return extractJobStatus(body);
    } catch (e) {
      log(`${t} poll#${n} ERROR ${e.message}`);
      return null;
    }
  };

  const result = await pollUntilTerminal(fetchStatus, {
    pollIntervalMs,
    deadlineMs,
    onPoll: (n, status) => {
      if (isTerminalJobStatus(status)) {
        log(`${new Date().toISOString()} TERMINAL status=${status}`);
      }
    },
  });
  if (result.timedOut) {
    log(`${new Date().toISOString()} TIMEOUT ${Math.round(deadlineMs / 60000)}min, ${result.polls} polls`);
    console.log(`TIMEOUT ${Math.round(deadlineMs / 60000)}min`);
    process.exit(2);
  }
  console.log(`TERMINAL after ${result.polls} polls: ${result.status}`);
  process.exit(0);
}

const invokedAsScript = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  await main(process.argv.slice(2));
}
