// TestDuel — markdown-отчёт о пробелах. Текст отчёта на английском: он предназначен для
// пул-реквестов целевого проекта (правила тестирования требуют английский в диагностике).
import type { ChangedFileGap, FileGap, GapReport } from './gaps.ts';
import type { LineRange } from './git.ts';

const pct = (part: number, total: number): string => (total === 0 ? 'n/a' : `${((part / total) * 100).toFixed(1)}%`);
const code = (s: string): string => `\`${s.replace(/`/g, "'")}\``;

function ranges(list: LineRange[], max = 6): string {
  const shown = list.slice(0, max).map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(', ');
  return list.length > max ? `${shown}, … (+${list.length - max})` : shown || '-';
}

function names(list: string[], max = 4): string {
  const shown = list.slice(0, max).map(code).join(', ');
  return list.length > max ? `${shown}, … (+${list.length - max})` : shown || '-';
}

function table(head: string[], rows: string[][]): string[] {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`), ''];
}

const missed = (f: FileGap): number => f.lines_total - f.lines_covered;
const byMissed = (a: FileGap, b: FileGap): number => missed(b) - missed(a) || a.file.localeCompare(b.file);

function changedSection(r: GapReport, out: string[]): void {
  const c = r.changed!;
  const measured = c.source.filter((f) => f.measured);
  const executable = measured.reduce((n, f) => n + f.executable, 0);
  const covered = measured.reduce((n, f) => n + f.covered, 0);
  out.push(`## Changed code since ${code(r.base!.ref)}`, '');
  out.push(`${c.source.length} source file(s), ${c.tests.length} test file(s) and ${c.other} other file(s) changed. `
    + `Of ${executable} changed executable line(s), ${covered} ran in at least one test (${pct(covered, executable)}).`, '');

  const gaps = measured.filter((f) => f.executable > f.covered);
  if (gaps.length > 0) {
    out.push('### Changed lines that no test executes', '');
    out.push(...table(['File', 'Kind', 'Not executed / changed', 'Lines', 'Functions never called'], gaps.map((f: ChangedFileGap) => [
      code(f.file), f.kind, `${f.executable - f.covered} / ${f.executable}`, ranges(f.uncovered), names(f.untested_functions),
    ])));
  } else if (executable > 0) {
    out.push('Every changed executable line ran in at least one test.', '');
  }
  const unmeasured = c.source.filter((f) => !f.measured);
  if (unmeasured.length > 0) {
    out.push(`Not measured (absent from coverage data, for example type-only or excluded files): ${unmeasured.map((f) => code(f.file)).join(', ')}.`, '');
  }
  if (c.tests.length > 0) out.push(`Test files changed: ${c.tests.map(code).join(', ')}.`, '');
}

function mutationSection(r: GapReport, out: string[]): void {
  const m = r.mutation!;
  out.push('## Mutation testing', '');
  if (m.status !== 'ok') {
    out.push(`**Inconclusive (${m.status}).** ${m.status === 'timeout' ? m.error : 'Stryker produced no report:'}`, '');
    if (m.status === 'failed' && m.error) out.push('```', m.error, '```', '');
    return;
  }
  const scope = r.base ? 'changed lines of files that already have tests' : `${m.files.length} file(s)`;
  out.push(`Scope: ${scope}. Took ${m.duration_s} s. A survived mutant is a code change that no test noticed.`, '');
  out.push(...table(['File', 'Score', 'Killed', 'Survived', 'No coverage', 'Ignored'], m.files.map((f) => [
    code(f.file), f.score === null ? 'n/a' : `${f.score}%`, `${f.killed}`, `${f.survived}`, `${f.no_coverage}`, `${f.ignored}`,
  ])));
  if (m.omitted_files > 0) out.push(`${m.omitted_files} more changed file(s) with tests were not mutated (file limit reached).`, '');
  const byFile = new Map<string, typeof m.survivors>();
  for (const s of m.survivors) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
  for (const [file, list] of byFile) {
    out.push(`### Survived in ${code(file)} (${list.length})`, '');
    out.push(...table(['Line', 'Mutator', 'Replacement that went unnoticed'], list.slice(0, 15).map((s) => [`${s.line}`, s.mutator, code(s.replacement || '(removed)')])));
    if (list.length > 15) out.push(`… and ${list.length - 15} more (see report.json).`, '');
  }
}

function repoSection(r: GapReport, out: string[], full: boolean): void {
  const t = r.totals;
  out.push('## Repository coverage', '');
  out.push(`${t.files} source file(s) measured; ${t.files_never_loaded} of them are never loaded by any test. `
    + `Line coverage: ${pct(t.lines_covered, t.lines_total)} (${t.lines_covered} of ${t.lines_total}).`, '');
  if (!full) return;

  const start = r.files.filter((f) => f.kind === 'logic' && missed(f) >= 5).sort(byMissed).slice(0, 15);
  if (start.length > 0) {
    out.push('### Where to start (heuristic)', '');
    out.push('Plain logic modules (no JSX, React, browser or network APIs) with the most unexecuted lines: usually the cheapest to cover with unit tests.', '');
    out.push(...table(['File', 'Not executed / lines', 'State'], start.map((f) => [
      code(f.file), `${missed(f)} / ${f.lines_total}`,
      f.lines_covered === 0 ? 'never loaded by a test' : `partly covered; never called: ${names(f.untested_functions)}`,
    ])));
  }
  const partial = r.files.filter((f) => f.lines_covered > 0 && missed(f) > 0).sort(byMissed).slice(0, 20);
  if (partial.length > 0) {
    out.push('### Partially covered files', '');
    out.push(...table(['File', 'Kind', 'Covered', 'Not executed lines'], partial.map((f) => [code(f.file), f.kind, pct(f.lines_covered, f.lines_total), ranges(f.uncovered)])));
  }
  const never = r.files.filter((f) => f.lines_covered === 0);
  if (never.length > 0) {
    const dirs = new Map<string, { files: number; lines: number }>();
    for (const f of never) {
      const dir = f.file.includes('/') ? f.file.slice(0, f.file.lastIndexOf('/')) : '.';
      const d = dirs.get(dir) ?? { files: 0, lines: 0 };
      dirs.set(dir, { files: d.files + 1, lines: d.lines + f.lines_total });
    }
    const top = [...dirs].sort((a, b) => b[1].lines - a[1].lines).slice(0, 15);
    const kinds = (['logic', 'io', 'hook', 'ui'] as const).map((k) => `${never.filter((f) => f.kind === k).length} ${k}`).join(', ');
    out.push('### Files never loaded by any test', '');
    out.push(`${never.length} file(s): ${kinds}. Largest directories:`, '');
    out.push(...table(['Directory', 'Files', 'Lines'], top.map(([dir, d]) => [code(dir), `${d.files}`, `${d.lines}`])));
  }
}

export function renderGapReport(r: GapReport): string {
  const g = r.repo.git;
  const out: string[] = [`# Test gap report: ${r.repo.name}`, ''];
  out.push(...table(['', ''], [
    ['Repository', g ? `${r.repo.name} @ ${g.branch ?? 'detached'} (${g.commit})${g.dirty ? ', with uncommitted changes' : ''}` : `${r.repo.name} (not a git repository)`],
    ['Mode', r.base ? `changes since ${code(r.base.ref)} (merge base ${r.base.merge_base})` : 'whole repository'],
    ['Generated', r.generated_at.replace('T', ' ').slice(0, 16) + ' UTC'],
    ['Tools', `vitest ${r.tools.vitest}, coverage-v8 ${r.tools.coverage ?? 'n/a'}, Stryker ${r.tools.stryker ?? 'n/a'}${r.tools.from_cache ? ' (analysis tools from the TestDuel cache, not installed into the repository)' : ''}`],
    ['Sandbox', r.tools.sandbox],
  ]));

  const t = r.tests;
  out.push('## Test run', '');
  out.push(`${t.total} test(s) in ${t.files} file(s): ${t.passed} passed, ${t.failed} failed, ${t.skipped} skipped (${t.duration_s} s).`, '');
  if (t.failed > 0) {
    out.push('**Some tests fail on this code as is.** Coverage below still reflects what ran, but fix or explain these first:', '');
    out.push(...t.failures.slice(0, 20).map((f) => `- ${code(f.file)}: ${f.name}`), '');
  }

  if (r.changed) changedSection(r, out);
  if (r.mutation) mutationSection(r, out);
  repoSection(r, out, !r.changed);

  out.push('## How to read this report', '');
  out.push('- Coverage shows which lines ran, not whether their results are checked. It locates gaps; it is not a target.');
  out.push('- Only Vitest tests were run. Playwright or other end-to-end suites are not part of this measurement.');
  out.push('- For files never loaded by a test, the line count includes non-executable lines.');
  out.push('- Type declarations, config files and mock data (`mocks/`, `mock.*`) are left out.');
  if (r.mutation?.static_ignored) out.push('- Mutants in module-level (static) code were skipped to keep the run short; they are listed as ignored.');
  out.push('- "Kind" is a heuristic from file names and imports (logic, io = browser or network APIs, hook, ui), meant only to sort candidates.');
  out.push('');
  return out.join('\n');
}
