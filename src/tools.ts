// TestDuel — analysis tools for projects that lack them. Installed into the TestDuel cache, not into someone's
// repository, and attached only inside the sandbox. Network is needed once per set of versions.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tools } from './sandbox.ts';

const STRYKER_VERSION = '10.2.0';

export function packageVersion(nodeModules: string, name: string): string | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(nodeModules, name, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

function cacheRoot(): string {
  return process.env.TESTDUEL_CACHE_DIR
    || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'testduel');
}

// null — the project has everything. Else a cache with the missing: coverage matching vitest's version, and Stryker.
export function ensureAnalysisTools(depsDir: string): Tools | null {
  const vitest = packageVersion(depsDir, 'vitest');
  if (!vitest) throw new Error('Only Vitest is supported so far: there is no vitest package in the project node_modules.');

  const specs: string[] = [];
  const links: string[] = [];
  if (!packageVersion(depsDir, '@vitest/coverage-v8')) {
    specs.push(`@vitest/coverage-v8@${vitest}`); // vitest and coverage versions must match
    links.push('@vitest/coverage-v8');
  }
  if (!packageVersion(depsDir, '@stryker-mutator/core') || !packageVersion(depsDir, '@stryker-mutator/vitest-runner')) {
    specs.push(`@stryker-mutator/core@${STRYKER_VERSION}`, `@stryker-mutator/vitest-runner@${STRYKER_VERSION}`);
  }
  if (specs.length === 0) return null;

  const key = specs.map((s) => s.replace(/^@/, '').replace(/[/@]/g, '-')).join('+');
  const dir = path.join(cacheRoot(), 'tools', key);
  if (!fs.existsSync(path.join(dir, '.ready'))) {
    const tmp = `${dir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ private: true }));
    console.log(`Installing analysis tools into the cache (one time): ${specs.join(', ')}`);
    // --legacy-peer-deps: do not pull a second vitest instance (it is a peer) — the project's must be used.
    const res = spawnSync('npm', ['install', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', ...specs], { cwd: tmp, encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error(`Failed to install analysis tools: ${(res.error?.message ?? res.stderr).trim().slice(-1500)}`);
    }
    fs.writeFileSync(path.join(tmp, '.ready'), specs.join('\n'));
    // Another run could install the same set meanwhile: leave a ready cache alone, it may already be in use.
    const ready = (): boolean => fs.existsSync(path.join(dir, '.ready'));
    if (ready()) {
      fs.rmSync(tmp, { recursive: true, force: true });
    } else {
      try {
        fs.rmSync(dir, { recursive: true, force: true }); // half-installed leftover
        fs.renameSync(tmp, dir);
      } catch (err) {
        fs.rmSync(tmp, { recursive: true, force: true });
        if (!ready()) throw err;
      }
    }
  }
  return { dir: path.join(dir, 'node_modules'), links };
}
