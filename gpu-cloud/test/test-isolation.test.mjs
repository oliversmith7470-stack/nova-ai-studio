// test-isolation.test.mjs — the guard's own tests (2 Dec 2026).
// Runs in the DEFAULT suite: proves the isolation boundary itself
// works, so "the dangerous test was skipped" is never the only
// evidence. Covers: path guard, temp-root creation, destructive
// gating defaults, the src modules' NOVA_STATE_DIR tmp-only rule,
// and that the installed-unit test files require the destructive
// opt-in before they can touch production state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  PROTECTED_ROOTS,
  isProtectedPath,
  assertTestPathSafe,
  makeTestRoot,
  destructiveEnabled,
} from './test-guard.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const TEST_DIR = import.meta.dirname;

test('guard: every protected root and its children are refused', () => {
  for (const root of PROTECTED_ROOTS) {
    assert.equal(isProtectedPath(root), true, root);
    assert.equal(isProtectedPath(path.join(root, 'child', 'file.json')), true, root);
    assert.throws(() => assertTestPathSafe(path.join(root, 'x')), /protected production path/);
  }
});

test('guard: temp roots are accepted and created under os.tmpdir()', () => {
  const root = makeTestRoot('nova-isolation-');
  try {
    assert.equal(isProtectedPath(root), false);
    assert.ok(root.startsWith(path.resolve(os.tmpdir())), root);
    assert.equal(fs.statSync(root).isDirectory(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('guard: destructive tests are OFF by default', () => {
  // The default suite runs without the destructive opt-in; if a
  // future run sets it, this assertion is the tripwire that says so.
  if (process.env.NOVA_RUN_DESTRUCTIVE_TESTS !== 'true') {
    assert.equal(destructiveEnabled(), false);
  }
});

test('guard: NOVA_STATE_DIR is honored only inside tmp (counter module)', () => {
  const counterModule = path.join(
    REPO_ROOT, 'gpu-cloud/src/api-server/startup-counter.mjs',
  );
  const probe = (env) => {
    const r = spawnSync('node', ['--input-type=module', '-e',
      `import { COUNTER_PATH, novaStateDir } from '${counterModule}'; console.log(JSON.stringify({ COUNTER_PATH, dir: novaStateDir() }));`,
    ], { encoding: 'utf8', env: { ...process.env, ...env } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim());
  };
  // Unset -> production path.
  const unset = probe({ NOVA_STATE_DIR: '' });
  assert.equal(unset.COUNTER_PATH, '/var/lib/nova-api/startup-attempts');
  // Outside tmp -> ignored, production path stands.
  const outside = probe({ NOVA_STATE_DIR: '/etc/nova-api' });
  assert.equal(outside.COUNTER_PATH, '/var/lib/nova-api/startup-attempts');
  // Inside tmp -> honored.
  const tmpRoot = makeTestRoot('nova-state-dir-');
  try {
    const inside = probe({ NOVA_STATE_DIR: tmpRoot });
    assert.equal(inside.COUNTER_PATH, `${tmpRoot}/startup-attempts`);
    assert.equal(inside.dir, tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('guard: installed-unit test files require the destructive opt-in', () => {
  for (const file of ['phase5-installed.test.mjs', 'phase5-installed-slow.test.mjs']) {
    const src = fs.readFileSync(path.join(TEST_DIR, file), 'utf8');
    assert.match(src, /destructiveEnabled\(\)/, `${file} gates on destructiveEnabled()`);
    assert.doesNotMatch(
      src,
      /const ENABLED = process\.env\.NOVA_PHASE5_INSTALLED_TESTS === '1';/,
      `${file} must not enable on the phase5 flag alone`,
    );
  }
});

test('guard: default npm test excludes the installed-unit files', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'gpu-cloud/package.json'), 'utf8'));
  assert.ok(pkg.scripts.test, 'test script exists');
  // The default script must EXCLUDE the installed files (grep -v) or
  // never name them; a bare positive mention would run them.
  const excludes = /grep -v phase5-installed/.test(pkg.scripts.test);
  const namesPositively = /phase5-installed/.test(pkg.scripts.test) && !excludes;
  assert.equal(namesPositively, false, 'default test must exclude installed files');
  assert.ok(pkg.scripts['test:destructive'], 'test:destructive script exists');
  assert.match(pkg.scripts['test:destructive'], /NOVA_RUN_DESTRUCTIVE_TESTS=true/);
  assert.match(pkg.scripts['test:destructive'], /phase5-installed\.test\.mjs/);
});
