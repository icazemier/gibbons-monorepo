/**
 * Bounded retry for the workspace-wide JSR publish, with the JSR
 * half-success trap handled explicitly.
 *
 * `jsr publish` can fail AFTER the registry has already created the version
 * server-side (2026-12-11: gibbons-postgresql@6.1.1-beta.0 was created at
 * 10:15:13 and the CLI errored at 10:15:16 on a transparency-log 500), so a
 * blind retry would publish over an existing version. After every failed
 * attempt the registries are checked first — a version that is already
 * served counts as success, whatever the CLI said. On the retry, packages
 * whose version is already published skip (`jsr publish` exits 0 on a
 * version it has) and the missing ones publish; the last attempt gets the
 * full propagation window as its arbiter, and the always-run verify job has
 * the final word. Evidence beats exit codes.
 */
import { spawnSync } from 'node:child_process';
import { log, error } from 'node:console';
import { setTimeout as sleep } from 'node:timers/promises';
import process from 'node:process';

const ATTEMPTS = 3;
// Wait before the 2nd and 3rd attempt, with jitter on top: the sibling
// repositories release in the same window, so simultaneous retries must not
// stampede the very registry that is struggling.
const BACKOFF_MS = [30_000, 120_000];
const JITTER_MS = [15_000, 30_000];

// Between attempts the answer must be fast, not exhaustive: the full
// propagation window belongs to the always-run verify job. Two quick polls
// settle "already served" versus "not coming".
const FAST_RETRIES = 2;
const FAST_RETRY_DELAY_MS = 15_000;

const run = (command, args, extraEnv = {}) => {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  return result.status;
};

// tools/verify-published.ts walks every workspace package and asserts both
// registries serve its version; the env overrides shrink its retry budget.
const bothRegistriesServeEverything = (retries, delayMs) =>
  run('node', ['tools/verify-published.ts'], {
    VERIFY_RETRIES: String(retries),
    VERIFY_RETRY_DELAY_MS: String(delayMs),
  }) === 0;

const waitWithJitter = async (index) => {
  const ms = BACKOFF_MS[index] + Math.floor(Math.random() * JITTER_MS[index]);
  log(`jsr-publish-retry: waiting ${Math.round(ms / 1000)}s`);
  await sleep(ms);
};

for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  log(`jsr-publish-retry: publish to JSR — attempt ${attempt}/${ATTEMPTS}`);
  const status = run('pnpm', [
    '-r',
    '--workspace-concurrency=1',
    'run',
    'publish:jsr',
  ]);

  if (status === 0) {
    log(`jsr-publish-retry: JSR publish succeeded on attempt ${attempt}`);
    process.exit(0);
  }

  log(
    `jsr-publish-retry: attempt ${attempt} failed (exit ${status}) — checking whether every version is already served`
  );

  if (bothRegistriesServeEverything(FAST_RETRIES, FAST_RETRY_DELAY_MS)) {
    log(
      'jsr-publish-retry: both registries already serve every version — the CLI failure was cosmetic, treating the publish as done'
    );
    process.exit(0);
  }

  if (attempt < ATTEMPTS) {
    await waitWithJitter(attempt - 1);
    continue;
  }

  // Final arbiter with the default full window: gibbons-mongodb was measured
  // 4m30s to appear on 2026-12-04, so the last word on "did it ship?" is
  // registry evidence, not the exit code.
  if (bothRegistriesServeEverything()) {
    log(
      'jsr-publish-retry: both registries serve every version after the full window — treating the publish as done'
    );
    process.exit(0);
  }

  error(
    `jsr-publish-retry: JSR publish failed ${ATTEMPTS} attempts and not every version is served by both registries — reporting failure`
  );
  process.exit(1);
}
