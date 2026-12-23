// TestDuel — test gap report (no LLM): run the project's tests with coverage, match the result
// against changed lines, and mutate where tests exist. The target repository is only read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkspace, mutantStatus, realNodeModules, runTool, sandboxLabel, workspaceRoot } from './sandbox.ts';
import { ensureAnalysisTools, packageVersion } from './tools.ts';
import { changedLines, gitInfo, mergeRanges, overlaps, toRanges } from './git.ts';
import type { GitInfo, LineRange } from './git.ts';
import { lineTotals, parseCoverageFinal, rangeCoverage } from './coverage.ts';
import { classify, SOURCE_RE, TEST_RE } from './files.ts';
import type { FileKind } from './files.ts';

const OUT = '.testduel';
const SOURCE_GLOB = '**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}';
// Not a subject of testing. We filter ourselves: a project's own coverage.exclude overrides vitest's default exclusions.
const NOT_SOURCE_RE = /\.d\.[cm]?ts$|(^|\/)[^/]*\.config\.[cm]?[jt]s$|(^|\/)(__mocks__|mocks?)\/|(^|\/)mock\.[^/]+$/;

export type { FileKind };

export interface FileGap {
  file: string;
  kind: FileKind;
  lines_total: number;
  lines_covered: number;
  uncovered: LineRange[];
  untested_functions: string[];
}

export interface ChangedFileGap {
  file: string;
  kind: FileKind;
  measured: boolean; // false — the file is absent from coverage data (excluded by config, type-only)
  changed: LineRange[];
  executable: number;
  covered: number;
  uncovered: LineRange[];
  untested_functions: string[];
}

export interface Mutant {
  file: string;
  line: number;
  mutator: string;
  replacement: string;
}

export interface MutationFile {
  file: string;
  killed: number;
  survived: number;
  no_coverage: number;
  ignored: number;
  score: number | null;
}

export interface MutationSummary {
  status: 'ok' | 'timeout' | 'failed';
  static_ignored: boolean;
  omitted_files: number; // files over the limit, for which mutations were not run
  mutants_run: number; // how many mutants Stryker actually checked (before narrowing to changed lines)
  scope: string[];
  duration_s: number;
  files: MutationFile[];
  survivors: Mutant[];
  error?: string;
}

export interface GapReport {
  generated_at: string;
  repo: { name: string; path: string; git: GitInfo | null };
  base: { ref: string; merge_base: string } | null;
  tools: { vitest: string; coverage: string | null; stryker: string | null; sandbox: string; from_cache: boolean };
  tests: { files: number; total: number; passed: number; failed: number; skipped: number; duration_s: number; failures: { file: string; name: string }[] };
  totals: { files: number; files_never_loaded: number; lines_total: number; lines_covered: number };
  files: FileGap[];
  changed: { source: ChangedFileGap[]; tests: string[]; other: number } | null;
  mutation: MutationSummary | null;
}

export interface AnalyzeOptions {
  projectDir: string;
  base?: string;            // compare with a branch, as in a pull request
  mutation?: boolean;       // true by default
  mutate?: string[];        // explicit list of files to mutate
  mutationTop?: number;     // repository mode: N files with the most executed lines
  maxMutationFiles?: number;
  testTimeoutMin?: number;
  mutationTimeoutMin?: number;
  onProgress?: (message: string) => void;
}

function readJSON(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');
const tail = (s: string): string => stripAnsi(s).slice(-2000);

// A rough "how easy is it to unit-test" heuristic: component, hook, code with browser or
// network APIs (needs test doubles), or pure logic.

// without synthetic names such as (anonymous_3), (empty-report), <instance_members_initializer>
const named = (names: string[]): string[] => [...new Set(names.filter((n) => /^[\w$.#]+$/.test(n)))];
const escapeGlob = (file: string): string => file.replace(/[[\]{}()*?!]/g, '\\$&');

function runMutation(
  ws: ReturnType<typeof createWorkspace>, specs: string[], onlyLines: Map<string, LineRange[]> | null, timeoutMin: number, omitted: number,
): MutationSummary {
  // Mutants in module-level code (constants) need a full test restart for each one. Changed lines
  // have few of them, so we check them; on whole files we skip them, or the run drags on.
  const ignoreStatic = onlyLines ? [] : ['--ignoreStatic'];
  const reportFile = path.join(ws.dir, 'reports', 'mutation', 'mutation.json');
  fs.rmSync(reportFile, { force: true });
  const concurrency = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));
  const started = Date.now();
  const run = runTool(ws, 'stryker', [
    'run', '--testRunner', 'vitest', '--reporters', 'json', '--coverageAnalysis', 'perTest',
    ...ignoreStatic, '--concurrency', String(concurrency), '--mutate', specs.join(','),
  ], { timeoutMs: timeoutMin * 60_000 });
  const base = { static_ignored: !onlyLines, omitted_files: omitted, mutants_run: 0, scope: specs, duration_s: Math.round((Date.now() - started) / 1000), files: [], survivors: [] };
  if (run.timedOut) return { ...base, status: 'timeout', error: `Stryker did not finish within ${timeoutMin} min.` };
  const report = readJSON(reportFile);
  if (!report?.files) return { ...base, status: 'failed', error: tail(run.output) };

  const files: MutationFile[] = [];
  const survivors: Mutant[] = [];
  for (const [file, data] of Object.entries<any>(report.files)) {
    const only = onlyLines?.get(file);
    const count = { Killed: 0, Timeout: 0, Survived: 0, NoCoverage: 0, Ignored: 0 } as Record<string, number>;
    for (const m of data.mutants ?? []) {
      const status = mutantStatus(m);
      if (status !== 'Ignored') base.mutants_run++;
      const line: number = m.location.start.line;
      if (only && !overlaps([line, line], only)) continue;
      count[status] = (count[status] ?? 0) + 1;
      if (status === 'Survived') survivors.push({ file, line, mutator: m.mutatorName, replacement: String(m.replacement ?? '').replace(/\s+/g, ' ').slice(0, 100) });
    }
    const detected = count.Killed + count.Timeout;
    const valid = detected + count.Survived + count.NoCoverage;
    files.push({
      file, killed: detected, survived: count.Survived, no_coverage: count.NoCoverage, ignored: count.Ignored,
      score: valid === 0 ? null : Number(((detected / valid) * 100).toFixed(1)),
    });
  }
  // The file was in scope but its changed lines have nothing to mutate: that is a measurement too.
  for (const file of onlyLines?.keys() ?? []) {
    if (!files.some((f) => f.file === file)) files.push({ file, killed: 0, survived: 0, no_coverage: 0, ignored: 0, score: null });
  }
  survivors.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { ...base, status: 'ok', files, survivors };
}

export function analyzeGaps(opts: AnalyzeOptions): GapReport {
  const log = opts.onProgress ?? (() => {});
  const projectDir = fs.realpathSync(opts.projectDir);
  const depsDir = realNodeModules(projectDir);
  const tools = ensureAnalysisTools(depsDir);
  const changes = opts.base ? changedLines(projectDir, opts.base) : null; // before the run: a bad ref must not cost minutes

  const ws = createWorkspace(projectDir, tools);
  try {
    log('Running the project tests with coverage...');
    const started = Date.now();
    const run = runTool(ws, 'vitest', [
      'run', '--coverage.enabled', '--coverage.provider=v8', '--coverage.reporter=json',
      `--coverage.reportsDirectory=${OUT}/coverage`, '--coverage.reportOnFailure', `--coverage.include=${SOURCE_GLOB}`,
      '--reporter=json', `--outputFile=${OUT}/vitest.json`,
    ], { timeoutMs: (opts.testTimeoutMin ?? 15) * 60_000 });
    const duration_s = Math.round((Date.now() - started) / 1000);

    // Did not start ≠ tests failed: no gap report is built from a run that never happened.
    if (run.timedOut) throw new Error('The tests exceeded the time limit; no report was built.');
    const vitest = readJSON(path.join(ws.dir, OUT, 'vitest.json'));
    if (!vitest) throw new Error(`Vitest produced no report: the tests did not start.\n${tail(run.output)}`);
    if (!vitest.numTotalTests) throw new Error('Vitest found no tests; no report is built from an empty run.');
    const coverageJson = readJSON(path.join(ws.dir, OUT, 'coverage', 'coverage-final.json'));
    if (!coverageJson) throw new Error(`No coverage data.\n${tail(run.output)}`);

    const root = workspaceRoot(ws);
    const failures: { file: string; name: string }[] = [];
    for (const suite of vitest.testResults ?? []) {
      for (const t of suite.assertionResults ?? []) {
        if (t.status === 'failed') failures.push({ file: path.relative(root, suite.name), name: t.fullName });
      }
    }

    const coverage = parseCoverageFinal(coverageJson, root);
    const kinds = new Map<string, FileKind>();
    const kindOf = (file: string): FileKind => {
      if (!kinds.has(file)) {
        let source = '';
        try { source = fs.readFileSync(path.join(ws.dir, file), 'utf8'); } catch { /* the file may have been deleted */ }
        kinds.set(file, classify(file, source));
      }
      return kinds.get(file)!;
    };

    const files: FileGap[] = [];
    for (const [file, cov] of coverage) {
      if (TEST_RE.test(file) || NOT_SOURCE_RE.test(file)) continue;
      const { total, covered } = lineTotals(cov);
      files.push({
        file, kind: kindOf(file), lines_total: total, lines_covered: covered,
        uncovered: toRanges([...cov.lines].filter(([, n]) => n === 0).map(([line]) => line)),
        untested_functions: named(cov.functions.filter((f) => f.count === 0).map((f) => f.name)),
      });
    }

    let changed: GapReport['changed'] = null;
    if (changes) {
      changed = { source: [], tests: [], other: 0 };
      for (const [file, ranges] of changes.files) {
        if (!SOURCE_RE.test(file) || NOT_SOURCE_RE.test(file)) { changed.other++; continue; }
        if (TEST_RE.test(file)) { changed.tests.push(file); continue; }
        const cov = coverage.get(file);
        const gap: ChangedFileGap = { file, kind: kindOf(file), measured: Boolean(cov), changed: mergeRanges(ranges), executable: 0, covered: 0, uncovered: [], untested_functions: [] };
        if (cov) {
          Object.assign(gap, rangeCoverage(cov, gap.changed));
          gap.untested_functions = named(cov.functions.filter((f) => f.count === 0 && overlaps([f.line, f.endLine], gap.changed)).map((f) => f.name));
        }
        changed.source.push(gap);
      }
      changed.source.sort((a, b) => (b.executable - b.covered) - (a.executable - a.covered) || a.file.localeCompare(b.file));
      changed.tests.sort();
    }

    // Mutations tell something only where tests already exist: uncovered code is in the coverage report anyway.
    let specs: string[] = [];
    let omitted = 0;
    let onlyLines: Map<string, LineRange[]> | null = null;
    if (opts.mutation !== false) {
      const max = opts.maxMutationFiles ?? 25;
      if (opts.mutate?.length) {
        specs = opts.mutate.map(escapeGlob);
      } else if (changed) {
        const candidates = changed.source.filter((c) => c.covered > 0);
        const targets = candidates.slice(0, max);
        omitted = candidates.length - targets.length;
        onlyLines = new Map(targets.map((c) => [c.file, c.changed]));
        specs = targets.flatMap((c) => c.changed.map(([s, e]) => `${escapeGlob(c.file)}:${s}-${e}`));
      } else if (opts.mutationTop) {
        // files where tests call at least one function: files of constants only have nothing to mutate
        const called = (f: FileGap): boolean => coverage.get(f.file)!.functions.some((fn) => fn.count > 0);
        specs = files.filter(called).sort((a, b) => b.lines_covered - a.lines_covered).slice(0, opts.mutationTop).map((f) => escapeGlob(f.file));
      }
    }
    let mutation: MutationSummary | null = null;
    if (specs.length > 0) {
      log(`Running mutation tests (${specs.length} code section(s))...`);
      mutation = runMutation(ws, specs, onlyLines, opts.mutationTimeoutMin ?? 20, omitted);
    }

    const toolVersion = (name: string): string | null => packageVersion(depsDir, name) ?? (tools ? packageVersion(tools.dir, name) : null);
    return {
      generated_at: new Date().toISOString(),
      repo: { name: path.basename(projectDir), path: projectDir, git: gitInfo(projectDir) },
      base: changes && opts.base ? { ref: opts.base, merge_base: changes.mergeBase } : null,
      tools: {
        vitest: packageVersion(depsDir, 'vitest')!, coverage: toolVersion('@vitest/coverage-v8'),
        stryker: toolVersion('@stryker-mutator/core'), sandbox: sandboxLabel(), from_cache: Boolean(tools),
      },
      tests: {
        files: (vitest.testResults ?? []).length, total: vitest.numTotalTests, passed: vitest.numPassedTests,
        failed: vitest.numFailedTests, skipped: (vitest.numPendingTests ?? 0) + (vitest.numTodoTests ?? 0), duration_s, failures,
      },
      totals: {
        files: files.length, files_never_loaded: files.filter((f) => f.lines_covered === 0).length,
        lines_total: files.reduce((n, f) => n + f.lines_total, 0), lines_covered: files.reduce((n, f) => n + f.lines_covered, 0),
      },
      files, changed, mutation,
    };
  } finally {
    ws.dispose();
  }
}
