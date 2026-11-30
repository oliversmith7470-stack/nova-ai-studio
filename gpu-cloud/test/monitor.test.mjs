// Proof-run job monitor: terminal-status contract + immediate exit.
//
// Regression: the 30 Nov 2026 correction-4 proof run's /api/status
// returned status "succeeded" (poll#11, 19:24:29Z) and the old monitor kept
// polling because its terminal list lacked it. The terminal set here is
// exactly the Worker's PARENT_TERMINAL (_worker.js): succeeded,
// partial_failed, failed, cancelled, expired.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TERMINAL_JOB_STATUSES,
  isTerminalJobStatus,
  extractJobStatus,
  pollUntilTerminal,
} from '../scripts/monitor.mjs';

// The contract set, frozen: succeeded is the fix; the rest are the
// Worker's other terminal parent statuses.
test('terminal set is exactly the Worker PARENT_TERMINAL contract', () => {
  assert.deepEqual(
    [...TERMINAL_JOB_STATUSES].sort(),
    ['cancelled', 'expired', 'failed', 'partial_failed', 'succeeded'],
  );
  assert.ok(Object.isFrozen(TERMINAL_JOB_STATUSES));
});

test('"succeeded" is terminal (correction-4 proof regression)', () => {
  assert.equal(isTerminalJobStatus('succeeded'), true);
});

for (const status of ['partial_failed', 'failed', 'cancelled', 'expired']) {
  test(`"${status}" is terminal`, () => {
    assert.equal(isTerminalJobStatus(status), true);
  });
}

for (const status of ['queued', 'dispatched', 'running']) {
  test(`"${status}" is not terminal`, () => {
    assert.equal(isTerminalJobStatus(status), false);
  });
}

// Contract boundaries: none of these is a parent status the Worker can
// emit as terminal (see scripts/monitor.mjs header).
for (const status of ['timed-out', 'done', 'completed', 'error', 'terminal-failed', 'missing', 'unknown']) {
  test(`"${status}" is not a terminal job status`, () => {
    assert.equal(isTerminalJobStatus(status), false);
  });
}

test('non-string statuses are not terminal', () => {
  for (const status of [null, undefined, '', 0, {}, []]) {
    assert.equal(isTerminalJobStatus(status), false);
  }
});

test('extractJobStatus reads status, falls back to state, null otherwise', () => {
  assert.equal(
    extractJobStatus('{"status":"succeeded","queue":{"state":"done"}}'),
    'succeeded',
  );
  assert.equal(extractJobStatus('{"state":"failed"}'), 'failed');
  assert.equal(extractJobStatus('{"status":"queued"}'), 'queued');
  assert.equal(extractJobStatus('not json'), null);
  assert.equal(extractJobStatus(''), null);
  assert.equal(extractJobStatus('{"error":"nope"}'), null);
  assert.equal(extractJobStatus(null), null);
  assert.equal(extractJobStatus('{"status":42}'), null);
});

test('pollUntilTerminal exits immediately on "succeeded" with no further polling', async () => {
  let fetches = 0;
  let sleeps = 0;
  const fetchStatus = async () => {
    fetches += 1;
    return 'succeeded';
  };
  const result = await pollUntilTerminal(fetchStatus, {
    pollIntervalMs: 60_000,
    deadlineMs: 300 * 60 * 1000,
    sleepFn: async () => { sleeps += 1; },
  });
  assert.deepEqual(result, { status: 'succeeded', polls: 1, timedOut: false });
  assert.equal(fetches, 1);
  assert.equal(sleeps, 0);
});

// Every other terminal status must also stop the loop on the first poll.
for (const status of ['partial_failed', 'failed', 'cancelled', 'expired']) {
  test(`pollUntilTerminal exits immediately on "${status}"`, async () => {
    let fetches = 0;
    let sleeps = 0;
    const fetchStatus = async () => {
      fetches += 1;
      return status;
    };
    const result = await pollUntilTerminal(fetchStatus, {
      pollIntervalMs: 60_000,
      deadlineMs: 300 * 60 * 1000,
      sleepFn: async () => { sleeps += 1; },
    });
    assert.deepEqual(result, { status, polls: 1, timedOut: false });
    assert.equal(fetches, 1);
    assert.equal(sleeps, 0);
  });
}

test('pollUntilTerminal polls through non-terminal statuses and stops at the terminal one', async () => {
  const sequence = ['queued', 'running', 'succeeded'];
  let fetches = 0;
  let sleeps = 0;
  const seen = [];
  const fetchStatus = async (n) => {
    fetches += 1;
    seen.push(n);
    return sequence[fetches - 1];
  };
  const result = await pollUntilTerminal(fetchStatus, {
    pollIntervalMs: 60_000,
    deadlineMs: 300 * 60 * 1000,
    sleepFn: async () => { sleeps += 1; },
  });
  assert.deepEqual(result, { status: 'succeeded', polls: 3, timedOut: false });
  assert.equal(fetches, 3);
  // Sleeps only after the two non-terminal polls — none after terminal.
  assert.equal(sleeps, 2);
  assert.deepEqual(seen, [1, 2, 3]);
});

test('pollUntilTerminal reports timeout and stops polling after the deadline', async () => {
  let now = 0;
  let fetches = 0;
  let sleeps = 0;
  const fetchStatus = async () => {
    fetches += 1;
    return 'queued';
  };
  const result = await pollUntilTerminal(fetchStatus, {
    pollIntervalMs: 60_000,
    deadlineMs: 1000,
    nowFn: () => now,
    sleepFn: async () => {
      sleeps += 1;
      now += 60_000;
    },
  });
  assert.deepEqual(result, { status: null, polls: 1, timedOut: true });
  assert.equal(fetches, 1);
  assert.equal(sleeps, 1);
});

test('pollUntilTerminal treats unparseable polls as non-terminal and keeps polling', async () => {
  const sequence = [null, null, 'failed'];
  let fetches = 0;
  let sleeps = 0;
  const fetchStatus = async () => {
    fetches += 1;
    return sequence[fetches - 1];
  };
  const result = await pollUntilTerminal(fetchStatus, {
    pollIntervalMs: 60_000,
    deadlineMs: 300 * 60 * 1000,
    sleepFn: async () => { sleeps += 1; },
  });
  assert.deepEqual(result, { status: 'failed', polls: 3, timedOut: false });
  assert.equal(fetches, 3);
  assert.equal(sleeps, 2);
});
