// test-guard.mjs — test-isolation guard (2 Dec 2026, ChatGPT review
// TONIGHT item 8). Ordinary test runs must never mutate live service
// state. This helper is the single place that decides:
//   - which roots are protected production paths (writes forbidden),
//   - how a test gets its mandatory temp root,
//   - whether destructive (installed-unit) tests may run at all.
//
// Destructive tests require BOTH NOVA_PHASE5_INSTALLED_TESTS=1 and
// NOVA_RUN_DESTRUCTIVE_TESTS=true. An environment variable alone is
// not the boundary: the path guard below is asserted by
// test-isolation.test.mjs, which runs in the default suite.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROTECTED_ROOTS = [
  '/var/lib/nova-api',
  '/etc/nova-api',
  '/etc/systemd/system',
  '/opt/nova-ai-studio',
];

function canonical(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isProtectedPath(p) {
  const target = canonical(p);
  return PROTECTED_ROOTS.some((root) => {
    const r = canonical(root);
    return target === r || target.startsWith(r + path.sep);
  });
}

// Throws when `p` is a protected production path. Every test that
// writes state files calls this on its state root first.
export function assertTestPathSafe(p) {
  if (isProtectedPath(p)) {
    throw new Error(
      `test-isolation guard: refusing to use protected production path ${p}`,
    );
  }
  return p;
}

// Mandatory temp root for state-writing tests: a fresh mkdtemp under
// the OS temp dir, guard-checked. Pair with NOVA_STATE_DIR=<root>
// (honored by the src modules only inside tmp — see novaStateDir()).
export function makeTestRoot(prefix = 'nova-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return assertTestPathSafe(root);
}

export function destructiveEnabled() {
  return (
    process.env.NOVA_PHASE5_INSTALLED_TESTS === '1' &&
    process.env.NOVA_RUN_DESTRUCTIVE_TESTS === 'true'
  );
}
