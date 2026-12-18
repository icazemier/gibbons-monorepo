/**
 * Asserts that both registries actually serve the version each package declares.
 *
 * Publishing is idempotent by design — npm and JSR both skip a version they
 * already have and exit 0 — so a green publish step proves nothing shipped. The
 * 3.1.0 release is the reason this exists: npm served it while JSR was still on
 * 3.0.2, and every step in the run had reported success.
 *
 * Every package is checked on every run, including ones that got no release.
 * Their declared version is already published, so the assertion holds for them
 * too, and a registry that silently fell behind is caught rather than assumed.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { log, error } from 'node:console';
import process from 'node:process';
import { isRecord, readManifest } from './package-files.ts';

/**
 * Both registries answer with a `versions` map keyed by version. Anything else
 * — an error body, a 404 page, a rename — counts as not served rather than
 * throwing, because the caller retries.
 */
export const servesVersion = (body: unknown, version: string): boolean =>
  isRecord(body) &&
  isRecord(body.versions) &&
  Object.hasOwn(body.versions, version);

export const registryUrls = (name: string): readonly RegistryTarget[] => [
  { label: 'npm', url: `https://registry.npmjs.org/${name}` },
  { label: 'JSR', url: `https://jsr.io/${name}/meta.json` },
];

export interface RegistryTarget {
  readonly label: string;
  readonly url: string;
}

// A publish is visible within seconds, but not always instantly, so a miss is
// retried before it is called a failure. npm's registry can take minutes to
// serve a freshly published version (async processing / CDN propagation):
// the 3.1.2-beta.2 release measured ~57s, and the 2026-12-04 releases
// measured gibbons-mongodb at 4m30s after the publish step had exited 0 —
// well past the old 2-minute window, which red-X'd a release that had fully
// shipped. The window below outlasts that measured worst case, so a
// slow-but-healthy npm publish is not mistaken for a missing one. A miss
// only ever costs the retry budget, so the cost of a generous window is paid
// only by the slowest package; the rest return as soon as their version is
// served.
//
// The budget is tunable for callers that need a fast answer instead of the
// full window: tools/jsr-publish-retry.mjs checks between its publish
// attempts with a tight budget, so a half-succeeded publish is recognized
// as success without waiting minutes for a version that is not coming.
const RETRIES = Number(process.env.VERIFY_RETRIES ?? 60);
const RETRY_DELAY_MS = Number(process.env.VERIFY_RETRY_DELAY_MS ?? 10000);

const isServed = async (
  target: RegistryTarget,
  version: string
): Promise<boolean> => {
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const response = await globalThis.fetch(target.url, {
        headers: { accept: 'application/json' },
      });
      if (response.ok && servesVersion(await response.json(), version)) {
        return true;
      }
    } catch (reason) {
      // Unreachable is indistinguishable from not-caught-up-yet, so it retries
      // rather than crashing the run.
      const message = reason instanceof Error ? reason.message : String(reason);
      log(`  ${target.label}: unreachable (${message}), retrying`);
    }
    if (attempt < RETRIES) await sleep(RETRY_DELAY_MS);
  }
  return false;
};

const packageManifestFiles = async (
  packagesDirectory: string
): Promise<readonly string[]> => {
  const entries = await readdir(packagesDirectory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(packagesDirectory, entry.name, 'package.json'));
};

// The live registry sweep only runs when this file is executed directly
// (`node tools/verify-published.ts` — the release's verify job). It must NOT
// run on import, because tools/verify-published.spec.ts imports these pure
// helpers for its unit tests, and `pnpm test:tools` feeds every spec into the
// same Node test run. If the sweep ran on import, a registry that fell behind
// — exactly the failure this tool exists to catch — would red-X test:tools,
// which gates the release's `lint` job, which is what would republish the
// missing version. That is a deadlock: the tool that detects the outage would
// block the release that fixes it. Guarding on `import.meta.main` keeps the
// check live for the verify job while letting the unit tests stay green.
let failed = false;

if (import.meta.main) {
  for (const manifestFile of await packageManifestFiles('packages')) {
    const { name, version } = await readManifest(manifestFile);
    log(`${name}@${version}`);

    for (const target of registryUrls(name)) {
      if (await isServed(target, version)) {
        log(`  ${target.label}: serving ${version}`);
      } else {
        error(`  ${target.label}: does NOT serve ${version}`);
        failed = true;
      }
    }
  }

  if (failed) {
    error(
      'a package is missing from a registry; the release did not fully ship'
    );
    process.exit(1);
  }

  log('every package is live on npm and JSR');
}
