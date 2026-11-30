// NOVA pull model (M2) — storage-runner R2 backstop (design §4.4).
//
// The R2 lifecycle rule (1-day expiry) is the PRIMARY deleter for
// pull-model clips. The sweep's backstop deletes an object whose expiry
// the lifecycle rule missed: it lists expired scenes via the existing
// list-expired-scenes op, asks the Worker to delete the R2 object (the
// VM holds no R2 credentials), then marks the job's scenes expired.
// One deleted object is one O-23 cleanup operation, subject to the same
// daily ceiling (20000) and the same deletion-intent crash-resume as
// local objects. The backstop never touches the manager — it only
// needs the D1 client, the state store, and the dispatch apply path.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SweepRunner } from '../src/api-server/sweep.js';
import { ApiStateStore } from '../src/api-server/state-store.js';
import { CLEANUP_DAILY_CEILING } from '../src/api-server/constants.js';

const JOB_A = 'nova-job-11111111-2222-4333-8444-555555555555';
const JOB_B = 'nova-job-66666666-7777-4888-9999-000000000000';
const KEY_A = `jobs/${JOB_A}/clip.mp4`;
const KEY_B = `jobs/${JOB_B}/clip.mp4`;
// Correction-4 upload-identity key: jobs/<job_id>/<32-hex upload_id>/clip.mp4.
const KEY_A_NEW = `jobs/${JOB_A}/${'a'.repeat(32)}/clip.mp4`;

function tempState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-sweep-r2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new ApiStateStore(path.join(dir, 'api-state.json'));
}

function makeRunner(t, { expiredRows = [], listScenesRows = [] } = {}) {
  const apiState = tempState(t);
  const r2Deletes = [];
  const applyCalls = [];
  const d1Client = {
    async listExpiredScenes() { return expiredRows; },
    async listScenes(jobId) {
      return listScenesRows.filter((s) => s.job_id === jobId);
    },
    async r2Delete(key) {
      r2Deletes.push(key);
      return { deleted: true };
    },
  };
  const dispatch = {
    async _applyD1(ops) {
      applyCalls.push(ops);
      return { ok: true };
    },
  };
  const runner = new SweepRunner({
    manager: {}, d1Client, apiState, dispatch,
  });
  return { runner, apiState, r2Deletes, applyCalls };
}

function report() {
  return {
    r2ObjectsDeleted: 0, objectsDeleted: 0, resumedIntents: 0,
    markExpiredIssued: 0, markExpiredPending: 0,
    deferredAtCeiling: false, errors: [], breaches: [],
  };
}

test('R2 backstop: deletes the expired clip and marks its scenes expired; non-R2 rows ignored', async (t) => {
  const expiredRows = [
    { job_id: JOB_A, scene_index: 0, output_ref: KEY_A, expires_at: 1000 },
    { job_id: JOB_A, scene_index: 1, output_ref: KEY_A, expires_at: 1000 },
    // A local (pre-pull-model) object reference is not an R2 clip key.
    { job_id: JOB_B, scene_index: 0, output_ref: 'local-objects/abc123', expires_at: 900 },
  ];
  const { runner, r2Deletes, applyCalls } = makeRunner(t, { expiredRows });
  const r = report();
  await runner._runR2Backstop(Date.now(), r);
  assert.equal(r.r2ObjectsDeleted, 1, 'exactly one R2 object deleted (deduped by key)');
  assert.deepEqual(r2Deletes, [KEY_A], 'the Worker delete was called with the clip key');
  assert.equal(r.markExpiredIssued, 1);
  assert.equal(applyCalls.length, 1);
  assert.deepEqual(applyCalls[0], [{ type: 'mark-expired', jobId: JOB_A, sceneIndexes: [0, 1] }]);
  assert.deepEqual(r.errors, []);
});

test('R2 backstop: recognises the correction-4 upload-identity key shape', async (t) => {
  const expiredRows = [
    { job_id: JOB_A, scene_index: 0, output_ref: KEY_A_NEW, expires_at: 1000 },
    // A key with a malformed upload segment is not an R2 clip key.
    { job_id: JOB_B, scene_index: 0, output_ref: `jobs/${JOB_B}/not-hex/clip.mp4`, expires_at: 900 },
  ];
  const { runner, r2Deletes, applyCalls } = makeRunner(t, { expiredRows });
  const r = report();
  await runner._runR2Backstop(Date.now(), r);
  assert.equal(r.r2ObjectsDeleted, 1, 'exactly one R2 object deleted');
  assert.deepEqual(r2Deletes, [KEY_A_NEW], 'the Worker delete was called with the upload-identity key');
  assert.equal(r.markExpiredIssued, 1);
  assert.deepEqual(applyCalls[0], [{ type: 'mark-expired', jobId: JOB_A, sceneIndexes: [0] }]);
  assert.deepEqual(r.errors, []);
});

test('R2 backstop: the daily ceiling defers the delete and records the breach', async (t) => {
  const expiredRows = [
    { job_id: JOB_A, scene_index: 0, output_ref: KEY_A, expires_at: 1000 },
  ];
  const { runner, apiState, r2Deletes } = makeRunner(t, { expiredRows });
  // Fill today's counter to the ceiling.
  apiState.mutate((s) => {
    s.cleanupCounters[runner.dailyCounterKey(Date.now())] = CLEANUP_DAILY_CEILING;
  });
  const r = report();
  await runner._runR2Backstop(Date.now(), r);
  assert.equal(r.r2ObjectsDeleted, 0);
  assert.deepEqual(r2Deletes, [], 'nothing deleted at the ceiling');
  assert.equal(r.deferredAtCeiling, true);
  assert.equal(r.breaches.length, 1, 'a ceiling breach is recorded in the report');
  assert.equal(r.breaches[0].reason, 'ceiling');
  assert.equal(r.breaches[0].count, 1);
});

test('R2 backstop: a crash-mid-delete intent resumes on the next run', async (t) => {
  const { runner, apiState, r2Deletes, applyCalls } = makeRunner(t, {
    listScenesRows: [
      { job_id: JOB_A, scene_index: 0, status: 'succeeded' },
      { job_id: JOB_A, scene_index: 1, status: 'succeeded' },
    ],
  });
  // Simulate a crash: the intent was written (pending) but the delete
  // never completed.
  runner._writeIntent('r2', KEY_A, ['r2-object']);
  const r = report();
  await runner._resumePendingIntents(r);
  assert.equal(r.r2ObjectsDeleted, 1);
  assert.deepEqual(r2Deletes, [KEY_A]);
  assert.equal(r.resumedIntents, 1);
  assert.equal(r.markExpiredIssued, 1);
  assert.deepEqual(applyCalls[0], [{ type: 'mark-expired', jobId: JOB_A, sceneIndexes: [0, 1] }]);
  const intent = apiState.state.deletionIntents[`r2/${KEY_A}`];
  assert.equal(intent.state, 'completed');
});

test('R2 backstop: an already-completed intent is not deleted twice', async (t) => {
  const { runner, apiState, r2Deletes } = makeRunner(t);
  runner._writeIntent('r2', KEY_B, ['r2-object']);
  runner._completeIntent('r2', KEY_B);
  const r = report();
  await runner._resumePendingIntents(r);
  assert.equal(r.r2ObjectsDeleted, 0);
  assert.deepEqual(r2Deletes, []);
  assert.equal(apiState.state.deletionIntents[`r2/${KEY_B}`].state, 'completed');
});
