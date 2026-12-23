// TestDuel — sandbox (no LLM). Copies the project to temp, drops in the candidate test,
// runs vitest+coverage (×N for flaky) and Stryker, parses into run_result.
//
// The test is written by a model, i.e. it is untrusted code. So by default it runs in Docker:
// no network, no orchestrator environment variables, sees only the temp copy of the project
// and node_modules (read-only). Env:
//   TESTDUEL_ISOLATION=docker|process  (process — no isolation, only for trusted tests)
//   TESTDUEL_DOCKER_IMAGE              (needs Node and `ps`: Stryker fails without ps, hence not -slim)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isAllowedTestPath } from './gates.ts';
import { ensureAnalysisTools } from './tools.ts';
import { parseCoverageFinal, rangeCoverage } from './coverage.ts';
import { listGitFiles } from './files.ts';
import { overlaps } from './git.ts';
import type { LineRange } from './git.ts';
import { runRepoChecks } from './repo-checks.ts';
import type { RunResult, CoverageResult, MutationResult, Survivor, TestFile, TestFailure } from './types.ts';

const EXCLUDE = new Set(['node_modules', 'coverage', 'reports', '.stryker-tmp', '.git']);
const ENV_FILE_OK = new Set(['.env.example', '.env.test']);
const DEFAULT_IMAGE = 'node:22-bookworm';
const CONTAINER_DEPS = '/deps/node_modules';
// Nested in /deps: a module from the cache that misses a package walks up to the project's /deps/node_modules.
// This keeps a single instance of vitest — the project's.
const CONTAINER_TOOLS = '/deps/tools/node_modules';
const MAX_BUFFER = 64 * 1024 * 1024;
const OUT = '.testduel'; // internal run files inside the working copy

type Isolation = 'docker' | 'process';

function isolationMode(): Isolation {
  const mode = process.env.TESTDUEL_ISOLATION || 'docker';
  if (mode !== 'docker' && mode !== 'process') {
    throw new Error(`TESTDUEL_ISOLATION=${mode}: allowed values are docker or process.`);
  }
  return mode;
}

const dockerImage = (): string => process.env.TESTDUEL_DOCKER_IMAGE || DEFAULT_IMAGE;

let readyFor: string | null = null;

// Checks that isolation is available. Call before the first model request: otherwise broken Docker
// shows up only after money is spent. Silently falling back to process is not allowed.
export function assertSandboxReady(): void {
  if (isolationMode() === 'process') {
    if (readyFor !== 'process') {
      console.warn('[!] TESTDUEL_ISOLATION=process: tests run without isolation and can read your files.');
    }
    readyFor = 'process';
    return;
  }
  const image = dockerImage();
  if (readyFor === image) return;

  const info = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' });
  if (info.error || info.status !== 0) {
    throw new Error(
      `Docker is unavailable (${(info.error?.message ?? info.stderr).trim()}). It isolates the generated tests. `
      + 'Start Docker or, only for trusted tests, set TESTDUEL_ISOLATION=process.',
    );
  }
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) {
    console.log(`Pulling image ${image} (one time)...`);
    if (spawnSync('docker', ['pull', image], { stdio: 'inherit' }).status !== 0) {
      throw new Error(`Failed to pull image ${image}.`);
    }
  }
  readyFor = image;
}

function isSecretEnvFile(name: string): boolean {
  return (name === '.env' || name.startsWith('.env.')) && !ENV_FILE_OK.has(name);
}

export function realNodeModules(projectDir: string): string {
  try {
    return fs.realpathSync(path.join(projectDir, 'node_modules'));
  } catch {
    throw new Error(`No node_modules in ${projectDir}: install dependencies there first.`);
  }
}

// Analysis tools from the TestDuel cache (see tools.ts) — for projects without their own coverage/Stryker.
export interface Tools {
  dir: string;      // node_modules with the tools (host)
  links: string[];  // packages vitest looks up from the project root (e.g. @vitest/coverage-v8)
}

export interface Workspace {
  dir: string;      // temp copy of the project (host)
  depsDir: string;  // project node_modules (host, realpath)
  tools: Tools | null;
  dispose: () => void;
}

const skipByName = (name: string): boolean => name === 'node_modules' || name === '.git' || isSecretEnvFile(name);

function copyProject(projectDir: string, destDir: string): void {
  const gitFiles = listGitFiles(projectDir);
  if (!gitFiles) {
    // not git: copy everything except run artifacts
    fs.cpSync(projectDir, destDir, { recursive: true, filter: (src: string) => !EXCLUDE.has(path.basename(src)) && !isSecretEnvFile(path.basename(src)) });
    return;
  }
  for (const rel of gitFiles) {
    if (rel.split('/').some(skipByName)) continue;
    const src = path.join(projectDir, rel);
    const stat = fs.lstatSync(src, { throwIfNoEntry: false });
    if (!stat) continue; // deleted in the working tree
    const dest = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dest);
    else if (stat.isDirectory()) fs.cpSync(src, dest, { recursive: true, filter: (f: string) => !skipByName(path.basename(f)) }); // submodule
    else fs.copyFileSync(src, dest);
  }
}

// node_modules of the working copy: the directory itself is its own and writable (vite puts .vite-temp there),
// and packages are links to the read-only original. Packages from tools.links are added on top.
function linkDeps(destDir: string, depsDir: string, depsRoot: string, tools: Tools | null, toolsRoot: string): void {
  const nm = path.join(destDir, 'node_modules');
  fs.mkdirSync(nm);
  for (const entry of fs.readdirSync(depsDir)) {
    if (entry.startsWith('.vite') || entry === '.cache') continue;
    fs.symlinkSync(path.posix.join(depsRoot, entry), path.join(nm, entry));
  }
  for (const pkg of tools?.links ?? []) {
    const scope = pkg.startsWith('@') ? pkg.split('/')[0] : null;
    if (scope) {
      // the scope already exists as a single link → expand into a directory with a link per package
      const scopeDir = path.join(nm, scope);
      if (fs.lstatSync(scopeDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
        fs.unlinkSync(scopeDir);
        fs.mkdirSync(scopeDir);
        for (const child of fs.readdirSync(path.join(depsDir, scope))) {
          fs.symlinkSync(path.posix.join(depsRoot, scope, child), path.join(scopeDir, child));
        }
      } else {
        fs.mkdirSync(scopeDir, { recursive: true });
      }
    }
    fs.symlinkSync(path.posix.join(toolsRoot, pkg), path.join(nm, pkg));
  }
}

export function createWorkspace(projectDir: string, tools: Tools | null = null): Workspace {
  assertSandboxReady();
  const docker = isolationMode() === 'docker';
  if (tools && !docker) {
    throw new Error('Analysis tools from the TestDuel cache work only in Docker. Remove TESTDUEL_ISOLATION=process or install @vitest/coverage-v8 and Stryker in the project itself.');
  }
  const depsDir = realNodeModules(projectDir);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testduel-')));
  const dispose = (): void => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  try {
    copyProject(projectDir, dir);
    linkDeps(dir, depsDir, docker ? CONTAINER_DEPS : depsDir, tools, CONTAINER_TOOLS);
  } catch (e) {
    dispose();
    throw e;
  }
  return { dir, depsDir, tools, dispose };
}

// How the working copy looks to the tool from inside: files in its reports are relative to this path.
export function workspaceRoot(ws: Workspace): string {
  return isolationMode() === 'docker' ? '/work' : ws.dir;
}

export function sandboxLabel(): string {
  return isolationMode() === 'docker' ? `docker (${dockerImage()}), no network` : 'process (no isolation)';
}

// Environment for process mode: only what node needs. API keys do not get here.
function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: '1' };
  for (const name of ['PATH', 'HOME', 'LANG', 'TMPDIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export interface CmdResult {
  status: number | null;
  output: string;
  timedOut: boolean;
}

// Runs a tool (vitest, stryker) in the working copy. A tool from the cache takes priority over the project's.
export function runTool(ws: Workspace, tool: string, args: string[], { timeoutMs }: { timeoutMs?: number } = {}): CmdResult {
  const docker = isolationMode() === 'docker';
  let bin: string;
  if (ws.tools && fs.existsSync(path.join(ws.tools.dir, '.bin', tool))) bin = `${CONTAINER_TOOLS}/.bin/${tool}`;
  else if (fs.existsSync(path.join(ws.depsDir, '.bin', tool))) bin = `node_modules/.bin/${tool}`;
  else throw new Error(`The project has no ${tool} (node_modules/.bin/${tool}).`);

  const name = `testduel-${process.pid}-${Date.now().toString(36)}`;
  const res = docker
    ? spawnSync('docker', [
      'run', '--rm', '--init', '--name', name,
      '--network', 'none',
      '--read-only', '--tmpfs', '/tmp:exec',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '4096',
      ...(process.getuid && process.getgid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
      '--env', 'HOME=/tmp', '--env', 'CI=1',
      '--mount', `type=bind,source=${ws.dir},target=/work`,
      '--mount', `type=bind,source=${ws.depsDir},target=${CONTAINER_DEPS},readonly`,
      ...(ws.tools ? ['--mount', `type=bind,source=${ws.tools.dir},target=${CONTAINER_TOOLS},readonly`] : []),
      '--workdir', '/work',
      dockerImage(), bin, ...args,
    ], { encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: timeoutMs })
    : spawnSync(bin, args, { cwd: ws.dir, encoding: 'utf8', env: minimalEnv(), maxBuffer: MAX_BUFFER, timeout: timeoutMs, killSignal: 'SIGKILL' });

  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  if ((res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    if (docker) spawnSync('docker', ['kill', name], { stdio: 'ignore' }); // only the client is killed, the container is still alive
    return { status: null, output, timedOut: true };
  }
  // A launch failure is not a "red test": otherwise the writer would fix what it never broke.
  const failedToStart = docker && [125, 126, 127].includes(res.status ?? 0);
  if (res.error || failedToStart) {
    throw new Error(`Failed to run ${tool} in the sandbox: ${res.error?.message ?? res.stderr.trim()}`);
  }
  return { status: res.status, output, timedOut: false };
}

function readJSON(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function parseCoverage(tempDir: string, targetFile: string): CoverageResult | null {
  const summary = readJSON(path.join(tempDir, OUT, 'coverage', 'coverage-summary.json'));
  if (!summary) return null;
  const key = Object.keys(summary).find((k) => k.replace(/\\/g, '/').endsWith(`/${targetFile}`));
  const node = key ? summary[key] : null;
  if (!node) return null;
  return {
    target_line: node.lines?.pct ?? null,
    target_branch: node.branches?.pct ?? null,
    target_funcs: node.functions?.pct ?? null,
  };
}

interface TestRun {
  passed: boolean;
  total: number;
  failed: number;
  failures: TestFailure[];
}

// The run outcome comes from the vitest JSON report, not the exit code: it can be non-zero for other reasons.
function parseTestRun(tempDir: string, index: number, output: string): TestRun {
  const report = readJSON(path.join(tempDir, OUT, `vitest-${index}.json`));
  const clean = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!report) return { passed: false, total: 0, failed: 0, failures: [{ test: '(test run)', message: clean(output).slice(-1500) }] };
  const failures: TestFailure[] = [];
  for (const suite of report.testResults ?? []) {
    const failed = (suite.assertionResults ?? []).filter((t: any) => t.status === 'failed');
    for (const t of failed) failures.push({ test: t.fullName, message: clean((t.failureMessages ?? []).join('\n')).slice(0, 800) });
    if (suite.status === 'failed' && failed.length === 0) failures.push({ test: path.basename(suite.name), message: clean(suite.message ?? '').slice(0, 800) });
  }
  const total: number = report.numTotalTests ?? 0;
  if (total === 0 && failures.length === 0) failures.push({ test: '(test run)', message: 'No tests were collected.' });
  return { passed: total > 0 && failures.length === 0, total, failed: report.numFailedTests ?? 0, failures };
}

// Mutant status from the Stryker report. If the tests execute no mutant in the scope, Stryker is left
// without coverage data and runs all tests on each: the mutant comes out Survived though its code never ran.
// A real survivor is always either static or has a non-empty coveredBy.
export function mutantStatus(m: { status: string; static?: boolean; coveredBy?: string[] }): string {
  return m.status === 'Survived' && !m.static && !m.coveredBy?.length ? 'NoCoverage' : m.status;
}

function parseMutation(tempDir: string, scope: LineRange[] | null): MutationResult | null {
  const report = readJSON(path.join(tempDir, 'reports', 'mutation', 'mutation.json'));
  if (!report || !report.files) return null;
  // (the Stryker report is always in reports/mutation: the path is not configurable from the CLI)
  let killed = 0;
  let timeout = 0;
  let survived = 0;
  let noCov = 0;
  const survivors: Survivor[] = [];
  for (const [file, data] of Object.entries(report.files as Record<string, any>)) {
    for (const m of data.mutants || []) {
      const line: number = m.location?.start?.line;
      if (scope && !overlaps([line, line], scope)) continue; // Stryker's range may catch neighboring code
      const loc = `${file}:${m.location?.start?.line}:${m.location?.start?.column}`;
      switch (mutantStatus(m)) {
        case 'Killed': killed++; break;
        case 'Timeout': timeout++; break;
        case 'Survived': survived++; survivors.push({ mutator: m.mutatorName, location: loc, status: 'Survived', replacement: m.replacement }); break;
        case 'NoCoverage': noCov++; survivors.push({ mutator: m.mutatorName, location: loc, status: 'NoCoverage', replacement: m.replacement }); break;
        default: break;
      }
    }
  }
  const detected = killed + timeout;
  const valid = detected + survived + noCov;
  const score = valid === 0 ? null : Number(((detected / valid) * 100).toFixed(2));
  return { mode: scope ? 'changed_lines' : 'target_file', score, killed, timeout, survived, no_coverage: noCov, survivors };
}

const escapeGlob = (file: string): string => file.replace(/[[\]{}()*?!]/g, '\\$&');

export interface RunSandboxOptions {
  projectDir: string;
  targetFile: string;
  testFile: TestFile;
  flakyRuns?: number;
  withMutation?: boolean;
  keepTemp?: boolean;
  // Existing tests of target: run together with the new one. Not set — the whole project suite.
  relatedTests?: string[];
  // The project's own formatter, linter and types for the new test (before the run: the formatter may change the file).
  repoChecks?: boolean;
  // Branch mode: changed lines of target. Mutations run only on them, and coverage is computed over them.
  focus?: LineRange[];
}

export function runSandbox({
  projectDir,
  targetFile,
  testFile,
  flakyRuns = 2,
  withMutation = true,
  keepTemp = false,
  relatedTests,
  repoChecks = false,
  focus,
}: RunSandboxOptions): RunResult {
  const scope = focus?.length ? focus : null;
  if (!isAllowedTestPath(testFile.path)) {
    throw new Error(`Path outside those allowed for tests: ${testFile.path}`);
  }
  const ws = createWorkspace(projectDir, ensureAnalysisTools(realNodeModules(projectDir)));
  const tempDir = ws.dir;
  try {
    const testPath = path.join(tempDir, testFile.path);
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.writeFileSync(testPath, testFile.content, 'utf8');
    const repo_checks = repoChecks ? runRepoChecks(ws, testFile.path) : undefined;
    const test_content = fs.readFileSync(testPath, 'utf8');

    const only = relatedTests ? [...new Set([testFile.path, ...relatedTests])] : [];
    const statuses: (number | null)[] = [];
    const runs: TestRun[] = [];
    for (let i = 0; i < Math.max(1, flakyRuns); i++) {
      const res = runTool(ws, 'vitest', [
        'run', ...only,
        '--coverage.enabled', '--coverage.provider=v8', '--coverage.reporter=json-summary', '--coverage.reporter=json',
        `--coverage.reportsDirectory=${OUT}/coverage`, '--coverage.reportOnFailure', `--coverage.include=${escapeGlob(targetFile)}`,
        '--reporter=json', `--outputFile=${OUT}/vitest-${i}.json`,
      ]);
      statuses.push(res.status);
      runs.push(parseTestRun(tempDir, i, res.output));
    }
    const tests_pass = runs.every((r) => r.passed);
    const flaky = new Set(runs.map((r) => r.passed)).size > 1;
    const coverage = parseCoverage(tempDir, targetFile);
    if (coverage && scope) {
      const lines = parseCoverageFinal(readJSON(path.join(tempDir, OUT, 'coverage', 'coverage-final.json')) ?? {}, workspaceRoot(ws)).get(targetFile);
      if (lines) coverage.changed = rangeCoverage(lines, scope);
    }
    const worst = runs.find((r) => !r.passed) ?? runs[0];

    // Mutation (Stryker) is expensive; run only when withMutation=true (candidate-final).
    let mutation: MutationResult | null = null;
    let strykerExit: number | null = null;
    let strykerError: string | undefined;
    if (withMutation) {
      // All settings are explicit: the target project may have no Stryker config of its own,
      // and --mutate sets exactly target (not what the project config says).
      const stryker = runTool(ws, 'stryker', [
        'run', '--testRunner', 'vitest', '--reporters', 'json', '--coverageAnalysis', 'perTest',
        '--mutate', scope ? scope.map(([s, e]) => `${escapeGlob(targetFile)}:${s}-${e}`).join(',') : escapeGlob(targetFile),
      ]);
      strykerExit = stryker.status;
      mutation = parseMutation(tempDir, scope);
      if (!mutation) strykerError = stryker.output.slice(-2000);
    }

    return {
      target: targetFile,
      stage: withMutation ? 'candidate_final' : 'fast',
      tests_pass,
      flaky,
      tests: { total: worst.total, failed: worst.failed },
      failures: worst.failures,
      repo_checks,
      test_content,
      coverage,
      mutation,
      raw: { vitest_runs: statuses, stryker_exit: strykerExit, stryker_error: strykerError },
      temp_dir: keepTemp ? tempDir : undefined,
    };
  } finally {
    if (!keepTemp) ws.dispose();
  }
}
