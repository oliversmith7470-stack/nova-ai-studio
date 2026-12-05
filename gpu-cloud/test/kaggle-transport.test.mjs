// The real Kaggle CLI transport (Rev 4.8 §7): push/status/output against
// a stub `kaggle` binary on PATH. No real Kaggle call, no credential use,
// no spend — the stub records its invocations and answers with canned
// CLI output. The transport's credential gate is tested with fake test
// credentials (never real ones).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm, readFile, writeFile, mkdir, chmod, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { KaggleCliTransport, kaggleCredentialPresent, kaggleUsername } from '../src/kaggle-transport.js';

const FAKE_ENV = {
  ...process.env,
  KAGGLE_USERNAME: 'test-owner',
  KAGGLE_KEY: 'test-key-never-real',
};

// A stub `kaggle` CLI: answers `kernels push/status/output` with canned
// output and records every invocation in $STUB_LOG. Behaviour is driven
// by $STUB_MODE: ok | push-fail | status-error | status-garbage |
// output-no-report | output-bad-report | output-nested |
// output-nested-no-path | output-nested-no-clip |
// output-nested-two-reports.
const STUB_SCRIPT = `#!/bin/sh
echo "$@" >> "$STUB_LOG"
case "$1 $2" in
  "kernels push")
    if [ "$STUB_MODE" = "push-fail" ]; then echo "push failed: quota" >&2; exit 1; fi
    if [ "$STUB_MODE" = "push-batch-full" ]; then
      n=0; [ -f "$STUB_LOG.count" ] && n=$(cat "$STUB_LOG.count")
      n=$((n + 1)); echo "$n" > "$STUB_LOG.count"
      if [ "$n" -lt 2 ]; then echo "Kernel push error: Maximum batch GPU session count of 2 reached."; exit 0; fi
    fi
    echo "Kernel successfully pushed to: test-owner/nova-gpu-cloud-nova-job-stub"
    exit 0
    ;;
  "kernels status")
    case "$STUB_MODE" in
      "status-error") echo "KernelWorkerStatus.ERROR" ;;
      "status-garbage") echo "something entirely unparseable" ;;
      "status-not-found") echo "404: kernel not found" >&2; exit 1 ;;
      "status-cannot-access"|"cannot-access-list-empty"|"cannot-access-list-present"|"cannot-access-list-fail"|"cannot-access-list-garbage"|"cannot-access-other-owner") echo "Cannot access kernel '$3' (Permission 'kernels.get' was denied). The most likely cause is a wrong kernel slug. The benchmark_task_slug returned by get_benchmark_leaderboard differs from the actual kernel slug — use the slug from the notebook URL (kaggle.com/code/owner/KERNEL-SLUG), not from the leaderboard. It can also occur if the notebook is private." >&2; exit 1 ;;
      "status-auth-fail") echo "401 Unauthorized — invalid Kaggle API credentials. Please set KAGGLE_USERNAME and KAGGLE_KEY, or place kaggle.json in ~/.kaggle/." >&2; exit 1 ;;
      "status-permission-generic") echo "Permission denied while accessing the kernel API." >&2; exit 1 ;;
      "status-net-fail") echo "Connection error: failed to connect to www.kaggle.com" >&2; exit 1 ;;
      *) echo "KernelWorkerStatus.COMPLETE" ;;
    esac
    exit 0
    ;;
  "kernels list")
    case "$STUB_MODE" in
      "cannot-access-list-empty") echo '[{"ref":"test-owner/nova-gpu-cloud-other-1","title":"Other","author":"Test Owner","lastRunTime":"2026-11-29 00:00:00.000000","totalVotes":0}]'; exit 0 ;;
      "cannot-access-list-present") echo '[{"ref":"test-owner/nova-gpu-cloud-nova-job-stub","title":"NOVA GPU Cloud — job-stub","author":"Test Owner","lastRunTime":"2026-11-29 00:00:00.000000","totalVotes":0}]'; exit 0 ;;
      "cannot-access-list-fail") echo "Connection reset by peer" >&2; exit 1 ;;
      "cannot-access-list-garbage") echo "not json at all"; exit 0 ;;
      *) echo '[]'; exit 0 ;;
    esac
    ;;
  "datasets status")
    case "$STUB_MODE" in
      "dataset-not-found") echo "404: dataset not found" >&2; exit 1 ;;
      "dataset-processing") echo "processing" ;;
      "dataset-garbage") echo "something entirely unparseable" ;;
      "dataset-auth-fail") echo "401 Unauthorized" >&2; exit 1 ;;
      *) echo "ready" ;;
    esac
    exit 0
    ;;
  "datasets create")
    if [ "$STUB_MODE" = "dataset-create-fail" ]; then echo "create failed: quota" >&2; exit 1; fi
    echo "Your private Dataset is being created. Please check progress at https://www.kaggle.com/datasets/test-owner/nova-kf-stub"
    exit 0
    ;;
  "kernels output")
    # $4 is the -p dir, $5 is the kernel slug
    dir="$4"
    case "$STUB_MODE" in
      "output-no-report") exit 0 ;;
      "output-bad-report") echo "{not json" > "$dir/nova-job-stub.report.json"; exit 0 ;;
      "output-nested")
        mkdir -p "$dir/output"
        echo '{"jobId":"nova-job-stub","status":"completed","peak_vram_gib":12.64,"output":{"path":"/kaggle/working/output/nova-job-stub.mp4","size_bytes":14,"sha256":"deadbeef"}}' > "$dir/output/nova-job-stub.report.json"
        printf 'fake-mp4-bytes' > "$dir/output/nova-job-stub.mp4"
        exit 0
        ;;
      "output-nested-no-path")
        mkdir -p "$dir/output"
        echo '{"jobId":"nova-job-stub","status":"completed","peak_vram_gib":12.64}' > "$dir/output/nova-job-stub.report.json"
        printf 'fake-mp4-bytes' > "$dir/output/nova-job-stub.mp4"
        exit 0
        ;;
      "output-nested-no-clip")
        mkdir -p "$dir/output"
        echo '{"jobId":"nova-job-stub","status":"completed","peak_vram_gib":12.64,"output":{"path":"/kaggle/working/output/nova-job-stub.mp4"}}' > "$dir/output/nova-job-stub.report.json"
        exit 0
        ;;
      "output-nested-two-reports")
        echo '{"jobId":"old-flat","status":"completed"}' > "$dir/old-flat.report.json"
        touch -t 202601010000 "$dir/old-flat.report.json"
        mkdir -p "$dir/output"
        echo '{"jobId":"new-nested","status":"completed","output":{"path":"/kaggle/working/output/new-nested.mp4"}}' > "$dir/output/new-nested.report.json"
        touch -t 202611300000 "$dir/output/new-nested.report.json"
        printf 'new-clip-bytes' > "$dir/output/new-nested.mp4"
        exit 0
        ;;
      *) echo '{"jobId":"nova-job-stub","status":"completed","peak_vram_gib":12.64}' > "$dir/nova-job-stub.report.json"; exit 0 ;;
    esac
    ;;
  *)
    echo "unknown command: $@" >&2; exit 2 ;;
esac
`;

async function makeStub(t, mode = 'ok') {
  const dir = await mkdtemp(path.join(tmpdir(), 'nova-kaggle-stub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  await mkdir(binDir);
  await writeFile(path.join(binDir, 'kaggle'), STUB_SCRIPT, { mode: 0o755 });
  await chmod(path.join(binDir, 'kaggle'), 0o755);
  const logPath = path.join(dir, 'stub.log');
  await writeFile(logPath, '');
  const env = {
    ...FAKE_ENV,
    PATH: `${binDir}:${process.env.PATH}`,
    STUB_LOG: logPath,
    STUB_MODE: mode,
  };
  return { dir, binDir, logPath, env };
}

function makeTransport(env, overrides = {}) {
  return new KaggleCliTransport({ env, ...overrides });
}

test('kaggleCredentialPresent: env pair counts; a missing key does not', () => {
  assert.equal(kaggleCredentialPresent({ env: FAKE_ENV }), true);
  assert.equal(kaggleCredentialPresent({ env: { ...FAKE_ENV, KAGGLE_KEY: '' } }), false);
  assert.equal(kaggleCredentialPresent({ env: {}, home: '/nonexistent-home' }), false);
});

test('construction throws without a credential (fail closed, never runs bare)', async (t) => {
  const { env } = await makeStub(t);
  const noCred = { ...env, KAGGLE_USERNAME: '', KAGGLE_KEY: '' };
  assert.throws(() => new KaggleCliTransport({ env: noCred, home: '/nonexistent-home' }), /requires the Kaggle credential/);
});

test('push parses the kernel slug from the CLI output', async (t) => {
  const { env, logPath } = await makeStub(t);
  const transport = makeTransport(env);
  const out = await transport.push('/tmp/some-package');
  assert.deepEqual(out, { ok: true, kernelId: 'test-owner/nova-gpu-cloud-nova-job-stub' });
  const log = await readFile(logPath, 'utf8');
  assert.ok(log.includes('kernels push -p /tmp/some-package --accelerator NvidiaTeslaT4 -t 43200'));
});

test('push failure is an error, never a success', async (t) => {
  const { env } = await makeStub(t, 'push-fail');
  const transport = makeTransport(env);
  await assert.rejects(() => transport.push('/tmp/some-package'), /kaggle CLI failed/);
});

test('push retries while Kaggle batch GPU sessions are full (rc 0 + push error)', async (t) => {
  const { env, logPath } = await makeStub(t, 'push-batch-full');
  const sleeps = [];
  const transport = makeTransport(env, {
    pushRetryMs: 10_000,
    pushRetryIntervalMs: 1_000,
    sleepImpl: async (ms) => { sleeps.push(ms); },
  });
  const out = await transport.push('/tmp/some-package');
  assert.deepEqual(out, { ok: true, kernelId: 'test-owner/nova-gpu-cloud-nova-job-stub' });
  assert.deepEqual(sleeps, [1_000]);
  const log = await readFile(logPath, 'utf8');
  assert.equal(log.split('kernels push').length - 1, 2);
});

test('status maps the KernelWorkerStatus enum (complete / error / unparseable)', async (t) => {
  const okStub = await makeStub(t);
  assert.deepEqual(await makeTransport(okStub.env).status('test-owner/nova-gpu-cloud-nova-job-stub'), { state: 'complete' });

  const errStub = await makeStub(t, 'status-error');
  assert.deepEqual(await makeTransport(errStub.env).status('test-owner/nova-gpu-cloud-nova-job-stub'), { state: 'error', error: 'kernel error' });

  const garbageStub = await makeStub(t, 'status-garbage');
  await assert.rejects(
    () => makeTransport(garbageStub.env).status('test-owner/nova-gpu-cloud-nova-job-stub'),
    /unparseable status/,
  );
});

test('output downloads the report and returns the parsed provider report', async (t) => {
  const { env, dir } = await makeStub(t);
  const transport = makeTransport(env, { outputRoot: path.join(dir, 'out') });
  const report = await transport.output('test-owner/nova-gpu-cloud-nova-job-stub');
  assert.equal(report.jobId, 'nova-job-stub');
  assert.equal(report.status, 'completed');
  assert.equal(report.peak_vram_gib, 12.64);
});

test('output without a report file is an error (executor retries, never succeeds on air)', async (t) => {
  const { env, dir } = await makeStub(t, 'output-no-report');
  const transport = makeTransport(env, { outputRoot: path.join(dir, 'out') });
  await assert.rejects(
    () => transport.output('test-owner/nova-gpu-cloud-nova-job-stub'),
    /no \.report\.json/,
  );
});

test('output with an unparseable report is an error', async (t) => {
  const { env, dir } = await makeStub(t, 'output-bad-report');
  const transport = makeTransport(env, { outputRoot: path.join(dir, 'out') });
  await assert.rejects(
    () => transport.output('test-owner/nova-gpu-cloud-nova-job-stub'),
    /unparseable report/,
  );
});

// -- output() correction (M2-P correction 4 re-run, 30 Nov 2026) --------
// `kaggle kernels output -p` preserves the kernel's working-dir layout:
// the LTX executor writes its report + clip to /kaggle/working/output/,
// so the download tree has them one level down (output/<job>.report.json
// + output/<job>.mp4). The 30 Nov proof run failed on exactly this: the
// old flat scan found no report at the top level although the download
// had succeeded (reproduced live 30 Nov ~09:22 WAT,
// job nova-job-a4de40fb-dce9-4d68-ae74-a705ef434f0c, kernel
// oliversmithh/nova-gpu-cloud-job-f946a210-632a). The transport now
// searches recursively and normalizes the clip into the download root
// (the poller's flat scan of the root is the consumer). The report's
// output.path is the Kaggle-side path; the local clip sits next to the
// report.

test('output finds a nested report and normalizes the clip to the download root', async (t) => {
  const { env, dir } = await makeStub(t, 'output-nested');
  const transport = makeTransport(env, { outputRoot: path.join(dir, 'out') });
  const report = await transport.output('test-owner/nova-gpu-cloud-nova-job-stub');
  assert.equal(report.jobId, 'nova-job-stub');
  assert.equal(report.status, 'completed');
  assert.equal(report.peak_vram_gib, 12.64);
  const kernelDir = path.join(dir, 'out', 'test-owner_nova-gpu-cloud-nova-job-stub');
  const rootFiles = await readdir(kernelDir);
  assert.ok(rootFiles.includes('nova-job-stub.mp4'), 'clip copied to the download root');
  assert.equal(await readFile(path.join(kernelDir, 'nova-job-stub.mp4'), 'utf8'), 'fake-mp4-bytes');
});

test('output without output.path falls back to the .mp4 next to the report', async (t) => {
  const { env, dir } = await makeStub(t, 'output-nested-no-path');
  const transport = makeTransport(env, { outputRoot: path.join(dir, 'out') });
  const report = await transport.output('test-owner/nova-gpu-cloud-nova-job-stub');
  assert.equal(report.jobId, 'nova-job-stub');
  const kernelDir = path.join(dir, 'out', 'test-owner_nova-gpu-cloud-nova-job-stub');
  const rootFiles = await readdir(kernelDir);
  assert.ok(rootFiles.includes('nova-job-stub.mp4'), 'clip copied to the download root');
});

test('output with a nested report and no clip still returns the report (no throw)', async (t) => {
  const { env, dir } = await makeStub(t, 'output-nested-no-clip');
  const transport = makeTransport(env, { outputRoot: path.join(dir, 'out') });
  const report = await transport.output('test-owner/nova-gpu-cloud-nova-job-stub');
  assert.equal(report.jobId, 'nova-job-stub');
  const kernelDir = path.join(dir, 'out', 'test-owner_nova-gpu-cloud-nova-job-stub');
  const rootFiles = await readdir(kernelDir);
  assert.ok(!rootFiles.some((f) => f.toLowerCase().endsWith('.mp4')), 'no clip copied when none exists');
});

test('output with several reports takes the newest across subdirectories', async (t) => {
  const { env, dir } = await makeStub(t, 'output-nested-two-reports');
  const transport = makeTransport(env, { outputRoot: path.join(dir, 'out') });
  const report = await transport.output('test-owner/nova-gpu-cloud-nova-job-stub');
  assert.equal(report.jobId, 'new-nested');
  const kernelDir = path.join(dir, 'out', 'test-owner_nova-gpu-cloud-nova-job-stub');
  const rootFiles = await readdir(kernelDir);
  assert.ok(rootFiles.includes('new-nested.mp4'), 'newest report clip copied to the download root');
  assert.equal(await readFile(path.join(kernelDir, 'new-nested.mp4'), 'utf8'), 'new-clip-bytes');
});

test('a missing kaggle binary is a configuration error, never a success', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nova-kaggle-nobin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...FAKE_ENV, PATH: dir }; // an empty PATH dir: no kaggle
  const transport = makeTransport(env);
  await assert.rejects(() => transport.push('/tmp/some-package'), /kaggle CLI failed/);
});

// -- exists() (M2: the poller's resume idempotency key) --------------------
// exists() answers "does this kernel already exist on Kaggle" so the
// poller resumes a crashed claim instead of pushing a second kernel.
// A 404 / not-found CLI failure is false; any other failure rethrows
// (a transient error must never be read as "does not exist" — that
// would push a duplicate kernel).

test('exists: a known kernel state is true; a 404 is false; garbage rethrows', async (t) => {
  const okStub = await makeStub(t);
  assert.equal(await makeTransport(okStub.env).exists('test-owner/nova-gpu-cloud-nova-job-stub'), true);

  const nfStub = await makeStub(t, 'status-not-found');
  assert.equal(await makeTransport(nfStub.env).exists('test-owner/nova-gpu-cloud-nova-job-missing'), false);

  const garbageStub = await makeStub(t, 'status-garbage');
  await assert.rejects(
    () => makeTransport(garbageStub.env).exists('test-owner/nova-gpu-cloud-nova-job-stub'),
    /unparseable|status/,
  );
});

test('exists requires a kernel id', async (t) => {
  const { env } = await makeStub(t);
  const transport = makeTransport(env);
  await assert.rejects(() => transport.exists(''), /requires a kernel id/);
  await assert.rejects(() => transport.exists(null), /requires a kernel id/);
});

// -- exists() correction (Claude re-verification verdict, 29 Nov 2026) ----
// The CLI's real not-found signal for a never-pushed slug is NOT "404".
// It is exit 1 with (reproduced live 29 Nov ~18:15 WAT,
// `kaggle kernels status oliversmithh/nova-gpu-cloud-job-209a38f6-f91b`,
// stdout empty):
//   Cannot access kernel '<slug>' (Permission 'kernels.get' was denied).
//   The most likely cause is a wrong kernel slug. The benchmark_task_slug
//   returned by get_benchmark_leaderboard differs from the actual kernel
//   slug — use the slug from the notebook URL
//   (kaggle.com/code/owner/KERNEL-SLUG), not from the leaderboard. It can
//   also occur if the notebook is private.
// The same text is printed for a private/inaccessible notebook, so it is
// ambiguous on its own: exists() treats it as "does not exist" ONLY when
// the slug belongs to the authenticated user AND `kernels list --mine`
// confirms the slug is absent from the owner's list. No blanket
// /kernels\.get/ regex: every other permission error still throws.

test('exists: verified nonexistent kernel returns false (cannot-access + list cross-check)', async (t) => {
  const { env, logPath } = await makeStub(t, 'cannot-access-list-empty');
  assert.equal(await makeTransport(env).exists('test-owner/nova-gpu-cloud-job-missing'), false);
  const log = await readFile(logPath, 'utf8');
  assert.ok(log.includes('kernels list --mine --format json --page-size 200'), 'cross-check ran');
});

test('exists: cannot-access but the slug IS in the owner list returns true', async (t) => {
  const { env } = await makeStub(t, 'cannot-access-list-present');
  assert.equal(await makeTransport(env).exists('test-owner/nova-gpu-cloud-nova-job-stub'), true);
});

test('exists: cannot-access for another owner is a conservative failure (no list call)', async (t) => {
  const { env, logPath } = await makeStub(t, 'cannot-access-other-owner');
  await assert.rejects(
    () => makeTransport(env).exists('someone-else/nova-gpu-cloud-job-x'),
    /kaggle CLI failed/,
  );
  const log = await readFile(logPath, 'utf8');
  assert.ok(!log.includes('kernels list'), 'owner mismatch short-circuits before any list call');
});

test('exists: ambiguous permission-denied is a conservative failure', async (t) => {
  const genericStub = await makeStub(t, 'status-permission-generic');
  await assert.rejects(
    () => makeTransport(genericStub.env).exists('test-owner/nova-gpu-cloud-job-x'),
    /kaggle CLI failed/,
  );

  const listFailStub = await makeStub(t, 'cannot-access-list-fail');
  await assert.rejects(
    () => makeTransport(listFailStub.env).exists('test-owner/nova-gpu-cloud-job-missing'),
    /kaggle CLI failed/,
  );

  const listGarbageStub = await makeStub(t, 'cannot-access-list-garbage');
  await assert.rejects(
    () => makeTransport(listGarbageStub.env).exists('test-owner/nova-gpu-cloud-job-missing'),
    /unparseable output|kaggle CLI failed/,
  );
});

test('exists: authentication failure is a conservative failure', async (t) => {
  const { env } = await makeStub(t, 'status-auth-fail');
  await assert.rejects(
    () => makeTransport(env).exists('test-owner/nova-gpu-cloud-job-x'),
    /kaggle CLI failed/,
  );
});

test('exists: CLI/network failure is a conservative failure', async (t) => {
  const { env } = await makeStub(t, 'status-net-fail');
  await assert.rejects(
    () => makeTransport(env).exists('test-owner/nova-gpu-cloud-job-x'),
    /kaggle CLI failed/,
  );
});

test('kaggleUsername: env pair, kaggle.json fallback, neither returns null', async (t) => {
  assert.equal(kaggleUsername({ env: FAKE_ENV }), 'test-owner');
  const dir = await mkdtemp(path.join(tmpdir(), 'nova-kaggle-home-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, '.kaggle'));
  await writeFile(path.join(dir, '.kaggle', 'kaggle.json'), JSON.stringify({ username: 'json-owner', key: 'k' }));
  assert.equal(kaggleUsername({ env: {}, home: dir }), 'json-owner');
  assert.equal(kaggleUsername({ env: {}, home: '/nonexistent-home' }), null);
});

// -- datasets (per-job keyframes, 1 Dec 2026) --------------------------------

test('datasetStatus maps ready / processing and rejects garbage', async (t) => {
  assert.deepEqual(await makeTransport((await makeStub(t)).env).datasetStatus('test-owner/nova-kf-x'), { state: 'ready' });
  assert.deepEqual(await makeTransport((await makeStub(t, 'dataset-processing')).env).datasetStatus('test-owner/nova-kf-x'), { state: 'processing' });
  await assert.rejects(
    async () => makeTransport((await makeStub(t, 'dataset-garbage')).env).datasetStatus('test-owner/nova-kf-x'),
    /unparseable/,
  );
});

test('datasetExists: verified negative only on 404; other failures throw', async (t) => {
  assert.equal(await makeTransport((await makeStub(t)).env).datasetExists('test-owner/nova-kf-x'), true);
  assert.equal(await makeTransport((await makeStub(t, 'dataset-processing')).env).datasetExists('test-owner/nova-kf-x'), true, 'processing still exists');
  assert.equal(await makeTransport((await makeStub(t, 'dataset-not-found')).env).datasetExists('test-owner/nova-kf-x'), false);
  await assert.rejects(
    async () => makeTransport((await makeStub(t, 'dataset-auth-fail')).env).datasetExists('test-owner/nova-kf-x'),
    /kaggle CLI failed/,
    'an auth failure is never read as "absent"',
  );
});

test('datasetCreate pushes the dir and records the invocation', async (t) => {
  const { env, logPath } = await makeStub(t);
  const transport = makeTransport(env);
  assert.deepEqual(await transport.datasetCreate('/tmp/kf-dir'), { ok: true });
  const log = await readFile(logPath, 'utf8');
  assert.ok(log.includes('datasets create -p /tmp/kf-dir'));
});

test('datasetCreate failure is an error, never a success', async (t) => {
  const { env } = await makeStub(t, 'dataset-create-fail');
  await assert.rejects(() => makeTransport(env).datasetCreate('/tmp/kf-dir'), /kaggle CLI failed/);
});
