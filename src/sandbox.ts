// TestDuel — sandbox (без LLM). Копирует проект во temp, подкладывает кандидат-тест,
// гоняет vitest+coverage (×N для flaky) и Stryker, парсит в run_result.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { RunResult, CoverageResult, MutationResult, Survivor, TestFile } from './types.ts';

const EXCLUDE = new Set(['node_modules', 'coverage', 'reports', '.stryker-tmp', '.git']);

function copyProject(projectDir: string, destDir: string): void {
  fs.cpSync(projectDir, destDir, {
    recursive: true,
    filter: (src: string) => !EXCLUDE.has(path.basename(src)),
  });
  fs.symlinkSync(path.join(projectDir, 'node_modules'), path.join(destDir, 'node_modules'), 'dir');
}

function runCmd(args: string[], cwd: string): { status: number | null } {
  const res = spawnSync('npx', args, { cwd, encoding: 'utf8' });
  return { status: res.status };
}

function readJSON(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function parseCoverage(tempDir: string, targetFile: string): CoverageResult | null {
  const summary = readJSON(path.join(tempDir, 'coverage', 'coverage-summary.json'));
  if (!summary) return null;
  const key = Object.keys(summary).find((k) => k.replace(/\\/g, '/').endsWith(targetFile));
  const node = key ? summary[key] : summary.total;
  if (!node) return null;
  return {
    target_line: node.lines?.pct ?? null,
    target_branch: node.branches?.pct ?? null,
    target_funcs: node.functions?.pct ?? null,
  };
}

function parseMutation(tempDir: string): MutationResult | null {
  const report = readJSON(path.join(tempDir, 'reports', 'mutation', 'mutation.json'));
  if (!report || !report.files) return null;
  let killed = 0;
  let timeout = 0;
  let survived = 0;
  let noCov = 0;
  const survivors: Survivor[] = [];
  for (const [file, data] of Object.entries(report.files as Record<string, any>)) {
    for (const m of data.mutants || []) {
      const loc = `${file}:${m.location?.start?.line}:${m.location?.start?.column}`;
      switch (m.status) {
        case 'Killed': killed++; break;
        case 'Timeout': timeout++; break;
        case 'Survived': survived++; survivors.push({ mutator: m.mutatorName, location: loc, status: 'Survived' }); break;
        case 'NoCoverage': noCov++; survivors.push({ mutator: m.mutatorName, location: loc, status: 'NoCoverage' }); break;
        default: break;
      }
    }
  }
  const detected = killed + timeout;
  const valid = detected + survived + noCov;
  const score = valid === 0 ? null : Number(((detected / valid) * 100).toFixed(2));
  return { mode: 'target_file', score, killed, timeout, survived, no_coverage: noCov, survivors };
}

export interface RunSandboxOptions {
  projectDir: string;
  targetFile: string;
  testFile: TestFile;
  flakyRuns?: number;
  withMutation?: boolean;
  keepTemp?: boolean;
}

export function runSandbox({
  projectDir,
  targetFile,
  testFile,
  flakyRuns = 2,
  withMutation = true,
  keepTemp = false,
}: RunSandboxOptions): RunResult {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testduel-'));
  try {
    copyProject(projectDir, tempDir);

    const testPath = path.join(tempDir, testFile.path);
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.writeFileSync(testPath, testFile.content, 'utf8');

    const vitestStatuses: (number | null)[] = [];
    for (let i = 0; i < Math.max(1, flakyRuns); i++) {
      vitestStatuses.push(runCmd(['vitest', 'run', '--coverage'], tempDir).status);
    }
    const tests_pass = vitestStatuses.every((s) => s === 0);
    const flaky = new Set(vitestStatuses).size > 1;
    const coverage = parseCoverage(tempDir, targetFile);

    // Mutation (Stryker) — дорогой; гоняем только когда withMutation=true (candidate-final).
    let mutation: MutationResult | null = null;
    let strykerExit: number | null = null;
    if (withMutation) {
      strykerExit = runCmd(['stryker', 'run'], tempDir).status;
      mutation = parseMutation(tempDir);
    }

    return {
      target: targetFile,
      stage: withMutation ? 'candidate_final' : 'fast',
      tests_pass,
      flaky,
      coverage,
      mutation,
      raw: { vitest_runs: vitestStatuses, stryker_exit: strykerExit },
      temp_dir: keepTemp ? tempDir : undefined,
    };
  } finally {
    if (!keepTemp) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}
