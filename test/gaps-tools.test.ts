// A project without coverage and Stryker: the tools come from the TestDuel cache.
// The first run needs access to npm; after that the cache is reused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { analyzeGaps } from '../src/gaps.ts';
import { createWorkspace } from '../src/sandbox.ts';
import { footprint, gitProject, sampleProject } from './helpers.ts';

const root = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..');
process.env.TESTDUEL_CACHE_DIR = path.join(root, 'node_modules', '.cache', 'testduel');

function projectWithoutTools(): string {
  const dir = gitProject();
  fs.rmSync(path.join(dir, 'node_modules')); // link to the shared node_modules → own copy made of hard links
  // realpath: if sample-project's node_modules were a link, `cp -a` would copy the link itself, and the removal below would hit the original
  const cp = spawnSync('cp', ['-al', fs.realpathSync(path.join(sampleProject, 'node_modules')), path.join(dir, 'node_modules')]);
  assert.equal(cp.status, 0, String(cp.stderr));
  assert.equal(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false, 'packages may only be removed from a copy');
  for (const pkg of ['@vitest/coverage-v8', '@stryker-mutator', '.bin/stryker']) fs.rmSync(path.join(dir, 'node_modules', pkg), { recursive: true });
  fs.rmSync(path.join(dir, 'stryker.config.json'));
  return dir;
}

test('coverage and mutation work without installing anything into the project itself', () => {
  const dir = projectWithoutTools();
  const before = footprint(dir);

  const report = analyzeGaps({ projectDir: dir, mutate: ['src/math.ts'] });

  assert.equal(footprint(dir), before);
  assert.equal(fs.existsSync(path.join(dir, 'node_modules/@vitest/coverage-v8')), false);
  assert.equal(report.tools.from_cache, true);
  assert.equal(report.tools.coverage, report.tools.vitest); // the versions must match
  assert.equal(report.base, null);
  assert.deepEqual(report.totals, { files: 1, files_never_loaded: 0, lines_total: report.totals.lines_total, lines_covered: report.totals.lines_total });
  assert.equal(report.mutation?.status, 'ok', report.mutation?.error);
  assert.deepEqual(report.mutation!.survivors.map((s) => [s.line, s.mutator]), [[23, 'EqualityOperator'], [24, 'EqualityOperator']]);
});

test('without Docker the tools cache is not used silently', () => {
  process.env.TESTDUEL_ISOLATION = 'process';
  try {
    assert.throws(() => createWorkspace(sampleProject, { dir: '/nonexistent', links: [] }), /work only in Docker/);
  } finally {
    delete process.env.TESTDUEL_ISOLATION;
  }
});
