// TestDuel — the target repository's own checks for a new test: formatting (Prettier), linter
// (ESLint) and types (tsc). Tools and settings are the project's; what it lacks is not checked.
// Formatting and linter autofixes are applied to the file directly: no point running a model for them.
import fs from 'node:fs';
import path from 'node:path';
import { runTool } from './sandbox.ts';
import type { Workspace } from './sandbox.ts';

export interface Problem {
  line: number;
  column: number;
  code: string;    // TS2322, ESLint rule name
  message: string;
}

export interface Check {
  status: 'ok' | 'failed' | 'skipped';
  reason?: string; // why it was not checked
  problems: Problem[];
}

export interface RepoChecks {
  format: 'applied' | 'unchanged' | 'skipped';
  lint: Check;
  types: Check;
}

export interface RepoTools {
  prettier: boolean;
  eslint: boolean;
  tsc: boolean;
}

const PRETTIER_CONFIG = /^(\.prettierrc(\.(json5?|ya?ml|toml|[cm]?js|ts))?|prettier\.config\.[cm]?[jt]s)$/;
const ESLINT_CONFIG = /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.(json|ya?ml|[cm]?js))?)$/;
const TIMEOUT_MS = 5 * 60 * 1000;

// Which checks the project has: needs both the tool itself and its config in the root.
export function detectRepoTools(projectDir: string, nodeModules: string): RepoTools {
  const files = fs.readdirSync(projectDir);
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
  } catch { /* no package.json — no settings in it either */ }
  const bin = (name: string): boolean => fs.existsSync(path.join(nodeModules, '.bin', name));
  return {
    prettier: bin('prettier') && (files.some((f) => PRETTIER_CONFIG.test(f)) || 'prettier' in pkg),
    eslint: bin('eslint') && (files.some((f) => ESLINT_CONFIG.test(f)) || 'eslintConfig' in pkg),
    tsc: bin('tsc') && files.includes('tsconfig.json'),
  };
}

const skipped = (reason: string): Check => ({ status: 'skipped', reason, problems: [] });
const verdict = (problems: Problem[]): Check => ({ status: problems.length > 0 ? 'failed' : 'ok', problems });
const tail = (output: string): string => output.trim().split('\n').slice(-3).join(' ').slice(-300);

function lint(ws: Workspace, testPath: string): Check {
  const res = runTool(ws, 'eslint', ['--fix', '--format', 'json', testPath], { timeoutMs: TIMEOUT_MS });
  const json = res.output.split('\n').find((l) => l.startsWith('[{') || l.trim() === '[]');
  let report: { messages: { ruleId: string | null; severity: number; message: string; line?: number; column?: number }[] }[];
  try {
    report = JSON.parse(json ?? '');
  } catch {
    return skipped(`ESLint did not produce a report: ${res.timedOut ? 'timed out' : tail(res.output)}`);
  }
  const messages = report.flatMap((f) => f.messages);
  if (report.length === 0 || messages.some((m) => m.ruleId === null && /File ignored/.test(m.message))) {
    return skipped("the repository's ESLint configuration ignores this file");
  }
  // warnings do not break the build: only errors block
  return verdict(messages.filter((m) => m.severity === 2).map((m) => ({ line: m.line ?? 0, column: m.column ?? 0, code: m.ruleId ?? 'parse', message: m.message })));
}

function types(ws: Workspace, testPath: string): Check {
  const res = runTool(ws, 'tsc', ['--noEmit', '--pretty', 'false', '--listFiles', '-p', 'tsconfig.json'], { timeoutMs: TIMEOUT_MS });
  if (res.timedOut) return skipped('tsc timed out');
  const lines = res.output.split('\n');
  // tsc checks the whole project; we care only about the new file, and only if the project includes it
  if (!lines.some((l) => l.trim().endsWith(`/${testPath}`))) {
    const config = lines.find((l) => /^error TS\d+/.test(l));
    return skipped(config ? `tsc could not check the project: ${config.slice(0, 200)}` : 'tsconfig.json does not include this file');
  }
  const problems: Problem[] = [];
  for (const line of lines) {
    const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
    if (m && path.posix.normalize(m[1]) === testPath) problems.push({ line: Number(m[2]), column: Number(m[3]), code: m[4], message: m[5] });
  }
  return verdict(problems);
}

// Run after writing the test into the working copy. Prettier and `eslint --fix` may change the file.
export function runRepoChecks(ws: Workspace, testPath: string): RepoChecks {
  const tools = detectRepoTools(ws.dir, ws.depsDir);
  const file = path.join(ws.dir, testPath);
  const before = fs.readFileSync(file, 'utf8');

  // same order as in a typical `check`: Prettier first, then linter autofixes
  const formatted = tools.prettier && runTool(ws, 'prettier', ['--write', testPath], { timeoutMs: TIMEOUT_MS }).status === 0;
  const lintResult = tools.eslint ? lint(ws, testPath) : skipped('the repository has no ESLint configuration');
  const typesResult = tools.tsc ? types(ws, testPath) : skipped('the repository has no TypeScript configuration');

  return {
    format: !formatted ? 'skipped' : fs.readFileSync(file, 'utf8') === before ? 'unchanged' : 'applied',
    lint: lintResult,
    types: typesResult,
  };
}

// One line for the report: what was checked and how it ended.
export function describeChecks(checks: RepoChecks): string {
  const one = (name: string, c: Check): string => (c.status === 'skipped' ? `${name} not checked (${c.reason})` : `${name} ${c.status === 'ok' ? 'ok' : `FAILED (${c.problems.length})`}`);
  const format = { applied: "formatted with the repository's Prettier", unchanged: "already matches the repository's Prettier", skipped: 'not formatted (no Prettier configuration, or the file does not parse)' }[checks.format];
  return `${one('types', checks.types)}; ${one('lint', checks.lint)}; ${format}`;
}

const where = (p: Problem): string => `${p.line}:${p.column} ${p.code}: ${p.message}`;

// Evidence lines for the writer and the report.
export function describeProblems(checks: RepoChecks, kind: 'types' | 'lint'): string[] {
  return checks[kind].problems.slice(0, 20).map((p) => `${kind === 'types' ? 'type_error' : 'lint_error'} at ${where(p)}`);
}
