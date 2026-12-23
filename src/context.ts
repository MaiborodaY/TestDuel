// TestDuel — repository context for the models: where and how tests are written in this project, what
// the target imports, which tests it already has and where the gaps are. Without it the model writes blind.
import fs from 'node:fs';
import path from 'node:path';
import { classify, listFiles, SOURCE_RE, TEST_RE } from './files.ts';
import type { FileKind } from './files.ts';
import { detectUiSupport, uiFacts } from './ui.ts';
import type { UiSupport } from './ui.ts';
import { packageVersion } from './tools.ts';
import { detectRepoTools } from './repo-checks.ts';
import type { GapReport } from './gaps.ts';
import { formatRanges, overlaps } from './git.ts';
import type { LineRange } from './git.ts';

export interface Snippet {
  file: string;
  source: string;
  truncated: boolean;
}

export interface TargetGap {
  uncovered: LineRange[];
  untested_functions: string[];
  survivors: { line: number; mutator: string; replacement: string }[];
}

export interface TargetContext {
  target: string;
  targetSource: string;
  kind: FileKind;
  ui: UiSupport | null;    // for a component or hook: what the project can test them with
  testPath: string;        // a new file; existing tests are not overwritten
  importSpecifier: string; // how this project's tests import the target
  related: Snippet[];      // local modules that the target imports
  existingTests: Snippet[];
  styleSample: Snippet | null;
  facts: string[];
  gap: TargetGap | null;
  // Branch mode: target lines changed in the branch. Then the gaps in gap are only in these lines,
  // and the test is accepted on them too (mutations and coverage — runSandbox with focus).
  focus: LineRange[] | null;
}

interface Alias {
  prefix: string; // '@app/'
  dir: string;    // 'src/app/'
}

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.json', '/index.ts', '/index.tsx', '/index.js'];
const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

const read = (projectDir: string, file: string): string => fs.readFileSync(path.join(projectDir, file), 'utf8');

function snippet(projectDir: string, file: string, maxLines: number): Snippet {
  const lines = read(projectDir, file).split('\n');
  return { file, source: lines.slice(0, maxLines).join('\n'), truncated: lines.length > maxLines };
}

function loadAliases(projectDir: string): Alias[] {
  try {
    // tsconfig is JSON with comments and trailing commas
    const text = read(projectDir, 'tsconfig.json')
      .replace(/\/\*[\s\S]*?\*\/|(^|[^:"'])\/\/.*$/gm, '$1')
      .replace(/,(\s*[}\]])/g, '$1');
    const options = JSON.parse(text).compilerOptions ?? {};
    const aliases: Alias[] = [];
    for (const [key, targets] of Object.entries<string[]>(options.paths ?? {})) {
      if (!key.endsWith('/*') || !targets[0]?.endsWith('/*')) continue;
      const dir = path.posix.normalize(path.posix.join(options.baseUrl ?? '.', targets[0].slice(0, -1)));
      if (!dir.startsWith('..')) aliases.push({ prefix: key.slice(0, -1), dir });
    }
    return aliases.sort((a, b) => b.dir.length - a.dir.length);
  } catch {
    return [];
  }
}

function importsOf(source: string): string[] {
  return [...new Set([...source.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2] ?? m[3]))];
}

// Path of a local module by import specifier; null — a package or a file outside the project.
function resolveImport(projectDir: string, from: string, spec: string, aliases: Alias[]): string | null {
  let base: string;
  if (spec.startsWith('.')) {
    base = path.posix.join(path.posix.dirname(from), spec);
  } else {
    const alias = aliases.filter((a) => spec.startsWith(a.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
    if (!alias) return null;
    base = path.posix.join(alias.dir, spec.slice(alias.prefix.length));
  }
  if (base.startsWith('..')) return null;
  for (const ext of EXTENSIONS) {
    if (fs.statSync(path.join(projectDir, base + ext), { throwIfNoEntry: false })?.isFile()) return base + ext;
  }
  return null;
}

const withoutExtension = (file: string): string => file.replace(/(\/index)?\.[cm]?[jt]sx?$/, '');

export function gapFor(report: GapReport, target: string): TargetGap | null {
  const file = report.files.find((f) => f.file === target);
  if (!file) return null;
  return {
    uncovered: file.uncovered,
    untested_functions: file.untested_functions,
    survivors: (report.mutation?.survivors ?? []).filter((s) => s.file === target).map(({ line, mutator, replacement }) => ({ line, mutator, replacement })),
  };
}

// The same for branch mode: gaps only in lines changed relative to the base branch.
export function changeFor(report: GapReport, target: string): { gap: TargetGap; focus: LineRange[] } | null {
  const file = report.changed?.source.find((f) => f.file === target);
  if (!file) return null;
  return {
    focus: file.changed,
    gap: {
      uncovered: file.uncovered,
      untested_functions: file.untested_functions,
      // the report may have been built with whole-file mutations: other lines are not in scope
      survivors: (report.mutation?.survivors ?? []).filter((s) => s.file === target && overlaps([s.line, s.line], file.changed)).map(({ line, mutator, replacement }) => ({ line, mutator, replacement })),
    },
  };
}

export function buildContext(projectDir: string, target: string, gap: TargetGap | null = null, focus: LineRange[] | null = null): TargetContext {
  const targetSource = read(projectDir, target);
  const aliases = loadAliases(projectDir);
  const files = listFiles(projectDir);
  const existing = new Set(files);
  // git also lists files deleted in the working tree: we skip them
  const tests = files.filter((f) => TEST_RE.test(f) && fs.existsSync(path.join(projectDir, f))).map((file) => {
    const source = read(projectDir, file);
    const specs = importsOf(source);
    return { file, source, specs, local: specs.map((s) => resolveImport(projectDir, file, s, aliases)) };
  });

  // Where tests live in the project: a separate directory (if most are there and it has no sources) or next to the code.
  const perDir = new Map<string, number>();
  for (const t of tests) perDir.set(path.posix.dirname(t.file), (perDir.get(path.posix.dirname(t.file)) ?? 0) + 1);
  const [mainDir, mainCount] = [...perDir].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
  const dedicated = tests.length > 0 && mainCount / tests.length >= 0.6
    && !files.some((f) => path.posix.dirname(f) === mainDir && SOURCE_RE.test(f) && !TEST_RE.test(f));
  const testDir = dedicated ? mainDir : path.posix.dirname(target);

  const kind = classify(target, targetSource);
  const ui = kind === 'ui' || kind === 'hook' ? detectUiSupport(projectDir) : null;

  const ext = SOURCE_RE.exec(target)?.[0] ?? '.ts';
  const stem = path.posix.basename(target, ext);
  const name = stem === 'index' ? path.posix.basename(path.posix.dirname(target)) : stem;
  // a hook test needs markup (a wrapper with a provider, a probe component), though the hook itself is in .ts
  const testExt = kind === 'hook' && /^\.[jt]s$/.test(ext) ? `${ext}x` : ext;
  const testPath = [`${name}.test${testExt}`, `${name}.extra.test${testExt}`].map((f) => path.posix.join(testDir, f)).find((f) => !existing.has(f));
  if (!testPath) throw new Error(`Cannot add a test file for ${target}: ${name}.test${testExt} and ${name}.extra.test${testExt} both exist already.`);

  // How tests import code: through aliases or relative paths.
  const usedAliases = aliases.filter((a) => tests.some((t) => t.specs.some((s) => s.startsWith(a.prefix))));
  const targetAlias = usedAliases.find((a) => target.startsWith(a.dir));
  const relative = path.posix.relative(testDir, withoutExtension(target)) || './index';
  const importSpecifier = targetAlias
    ? targetAlias.prefix + withoutExtension(target).slice(targetAlias.dir.length)
    : relative.startsWith('.') ? relative : `./${relative}`;

  let budget = 500;
  const related: Snippet[] = [];
  for (const spec of importsOf(targetSource)) {
    const file = resolveImport(projectDir, target, spec, aliases);
    if (!file || file === target || related.some((r) => r.file === file) || budget <= 0) continue;
    if (!SOURCE_RE.test(file) && !file.endsWith('.json')) continue; // styles, images
    const s = snippet(projectDir, file, Math.min(file.endsWith('.json') ? 80 : 150, budget));
    budget -= s.source.split('\n').length;
    related.push(s);
  }

  const existingTests = tests.filter((t) => t.local.includes(target)).map((t) => snippet(projectDir, t.file, 200));
  const siblings = tests.filter((t) => !t.local.includes(target) && t.local.some((f) => f && path.posix.dirname(f) === path.posix.dirname(target)));
  // for a component the best sample is another component test: it shows what is used to render here and what gets mocked
  const rendering = ui ? tests.filter((t) => !t.local.includes(target) && t.specs.some((s) => s === 'react-dom/server' || s.startsWith('@testing-library/'))) : [];
  const sample = [...(rendering.length > 0 ? rendering : siblings.length > 0 ? siblings : tests.filter((t) => !t.local.includes(target)))]
    .filter((t) => t.source.split('\n').length >= 10)
    .sort((a, b) => a.source.length - b.source.length)[0];

  const facts: string[] = [];
  const vitest = packageVersion(path.join(projectDir, 'node_modules'), 'vitest');
  if (vitest) facts.push(`Test runner: Vitest ${vitest}.`);
  if (tests.length > 0) {
    const explicit = tests.filter((t) => t.specs.includes('vitest')).length;
    facts.push(explicit * 2 >= tests.length
      ? "Tests import `describe`, `it` and `expect` from 'vitest' explicitly."
      : 'Tests rely on Vitest globals and do not import `describe`, `it` or `expect`.');
    facts.push(dedicated ? `Test files live in \`${mainDir}/\`, apart from the code they test.` : 'Test files live next to the code they test.');
  }
  if (ui) facts.push(...uiFacts(kind, ui));
  const tools = detectRepoTools(projectDir, path.join(projectDir, 'node_modules'));
  const checks = [tools.tsc && 'type-checked with `tsc` (tsconfig.json)', tools.eslint && 'linted with its ESLint configuration (where that configuration covers test files)'].filter(Boolean);
  if (checks.length > 0) facts.push(`The new test file is ${checks.join(' and ')} by the repository's own tools; errors block acceptance, and suppressing them (\`@ts-ignore\`, \`@ts-nocheck\`, \`eslint-disable\`) is not allowed.`);
  if (tools.prettier) facts.push("Formatting is applied automatically with the repository's Prettier configuration.");
  if (usedAliases.length > 0) facts.push(`Tests import project code through path aliases: ${usedAliases.map((a) => `\`${a.prefix}*\` is \`${a.dir}*\``).join(', ')}.`);

  return {
    target, targetSource, kind, ui, testPath, importSpecifier, related, existingTests,
    styleSample: sample ? snippet(projectDir, sample.file, 80) : null,
    facts, gap, focus: focus?.length ? focus : null,
  };
}

function block(s: Snippet): string[] {
  const lang = s.file.endsWith('.json') ? 'json' : 'ts';
  return [`#### \`${s.file}\`${s.truncated ? ' (truncated)' : ''}`, '', `\`\`\`${lang}`, s.source, '```', ''];
}

const MAX_EXCERPT = 150;

// Changed lines with numbers: the source goes into the request unnumbered, yet "lines 12-20" must be findable.
function excerpt(source: string, focus: LineRange[]): string[] {
  const lines = source.split('\n');
  const out: string[] = [];
  let shown = 0;
  for (const [start, end] of focus) {
    if (out.length > 0) out.push('     ⋮');
    for (let n = start; n <= Math.min(end, lines.length); n++) {
      if (shown === MAX_EXCERPT) return [...out, `     ⋮ (the excerpt stops here; changed lines continue to ${focus.at(-1)![1]})`];
      out.push(`${String(n).padStart(4)} | ${lines[n - 1]}`);
      shown++;
    }
  }
  return out;
}

function scopeBlock(ctx: TargetContext, focus: LineRange[]): string[] {
  const total = ctx.targetSource.replace(/\n$/, '').split('\n').length;
  const out = ['### Scope of this run: the change under review', ''];
  if (focus.length === 1 && focus[0][0] <= 1 && focus[0][1] >= total) {
    out.push(`\`${ctx.target}\` is new in this branch, so the scope is the whole file.`, '');
  } else {
    out.push(
      `This run is about the lines of \`${ctx.target}\` that changed in this branch: ${formatRanges(focus)}. Write tests for the behavior these lines implement or alter. `
      + 'The rest of the file is out of scope, except where a test has to pass through it to reach the change.', '',
      '```ts', ...excerpt(ctx.targetSource, focus), '```', '',
    );
  }
  out.push('At acceptance, mutation testing runs on the changed lines only.', '');
  return out;
}

// Prompt block: the same for writer and reviewer.
export function renderContext(ctx: TargetContext): string {
  const out: string[] = ['## Repository context', ''];
  out.push(...ctx.facts.map((f) => `- ${f}`));
  out.push(`- Write the new test file at \`${ctx.testPath}\`. It does not exist yet; do not modify any other file.`);
  out.push(`- Import the module under test from \`${ctx.importSpecifier}\`.`, '');

  if (ctx.existingTests.length > 0) {
    out.push('### Existing tests for this module', '', 'They stay as they are and run together with the new file. Do not repeat their cases.', '');
    for (const t of ctx.existingTests) out.push(...block(t));
  }
  if (ctx.focus) out.push(...scopeBlock(ctx, ctx.focus));
  if (ctx.gap) {
    const g = ctx.gap;
    out.push(`### Known gaps${ctx.focus ? ' in the changed lines' : ''} (measured by the runner; they locate gaps and are not targets in themselves)`, '');
    if (g.uncovered.length > 0) out.push(`- Lines no test executes: ${formatRanges(g.uncovered)}.`);
    if (g.untested_functions.length > 0) out.push(`- Functions no test calls: ${g.untested_functions.map((n) => `\`${n}\``).join(', ')}.`);
    for (const s of g.survivors.slice(0, 30)) out.push(`- Survived mutant at line ${s.line}: ${s.mutator}, replaced with \`${s.replacement.replace(/`/g, "'")}\`; no test noticed.`);
    if (g.uncovered.length + g.untested_functions.length + g.survivors.length === 0) out.push('- None measured.');
    out.push('');
  }
  if (ctx.related.length > 0) {
    out.push('### Modules the target imports', '');
    for (const r of ctx.related) out.push(...block(r));
  }
  if (ctx.styleSample) {
    out.push('### Style sample: an existing test from this repository', '', ...block(ctx.styleSample));
  }
  return out.join('\n');
}
