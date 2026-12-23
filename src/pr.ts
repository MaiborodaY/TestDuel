// TestDuel — режим ветки (пул-реквеста): каким изменённым файлам нужны тесты и общий итог по ветке.
// Пробелы считаются только в строках, изменённых относительно базовой ветки (отчёт gaps с --base).
import type { FileKind, GapReport } from './gaps.ts';
import { overlaps } from './git.ts';
import { unsupportedReason } from './ui.ts';
import type { UiSupport } from './ui.ts';
import type { OrchestratorResult } from './orchestrator.ts';

export interface ChangeTarget {
  file: string;
  kind: FileKind;
  executable: number; // исполняемых изменённых строк
  missed: number;     // из них не выполняет ни один существующий тест
  survivors: number;  // мутантов в изменённых строках, которых тесты не заметили
}

export interface ChangePlan {
  targets: ChangeTarget[];
  skipped: { file: string; reason: string }[];
}

export interface PlanOptions {
  maxFiles?: number;
  only?: string;           // пользователь назвал файл сам (--target): берётся только он, и вид файла не ограничивается
  ui?: UiSupport['mode'];  // чем проект может тестировать компоненты и хуки (ui.ts); не задано — ничем
}

export function planChanges(report: GapReport, { maxFiles = 5, only, ui = 'none' }: PlanOptions = {}): ChangePlan {
  if (!report.changed) throw new Error('В отчёте нет сравнения с базовой веткой: он снят без --base.');
  // файл → сколько мутантов в его изменённых строках проверено; файла нет — мутации по нему не запускались
  const mutants = new Map(report.mutation?.status === 'ok' ? report.mutation.files.map((f) => [f.file, f.killed + f.survived + f.no_coverage] as const) : []);

  const omitted = report.mutation?.omitted_files ?? 0;

  const targets: ChangeTarget[] = [];
  const skipped: ChangePlan['skipped'] = [];
  for (const c of report.changed.source) {
    if (only && c.file !== only) continue;
    const missed = c.executable - c.covered;
    // только в изменённых строках: отчёт мог быть снят с мутациями по целым файлам
    const survivors = (report.mutation?.survivors ?? []).filter((s) => s.file === c.file && overlaps([s.line, s.line], c.changed)).length;
    const skip = (reason: string): void => { skipped.push({ file: c.file, reason }); };

    if (!c.measured) skip("not in the coverage data (excluded by the project's coverage settings, or it has no executable code)");
    else if (c.executable === 0) skip('no executable lines changed');
    else if (missed === 0 && survivors === 0) {
      const checked = mutants.get(c.file);
      skip(checked === undefined ? `existing tests run every changed line (mutants in them were not measured${omitted > 0 ? ': the analysis mutates a limited number of files per run' : ''})`
        : checked === 0 ? 'existing tests run every changed line, and there is nothing to mutate in them'
          : 'already tested: existing tests run every changed line and notice every mutant in them');
    } else if (!only && unsupportedReason(c.kind, ui)) skip(unsupportedReason(c.kind, ui)!);
    else targets.push({ file: c.file, kind: c.kind, executable: c.executable, missed, survivors });
  }

  // сначала то, где тесты не доходят до изменений вовсе
  targets.sort((a, b) => b.missed - a.missed || b.survivors - a.survivors || a.file.localeCompare(b.file));
  for (const t of targets.splice(Math.max(0, maxFiles))) skipped.push({ file: t.file, reason: `over the limit of ${maxFiles} file(s) per run (--max-files)` });
  return { targets, skipped };
}

export interface ChangeOutcome {
  target: ChangeTarget;
  status: 'accepted' | 'not_accepted' | 'blocked' | 'planned'; // planned — пробный режим, до моделей не дошло
  blockers: string[];             // почему не начинали (blocked)
  testPath: string | null;
  result: OrchestratorResult | null;
  dir: string;                    // каталог с подробностями по файлу, относительно общего итога
}

function mutantsCell(o: ChangeOutcome): string {
  const m = o.result?.finalRun?.mutation;
  if (!m) return 'not measured';
  const total = m.killed + m.timeout + m.survived + m.no_coverage;
  return total === 0 ? 'no mutants generated' : `${m.killed + m.timeout} of ${total}`;
}

function outcomeCell(o: ChangeOutcome, draft: boolean): string {
  if (o.status === 'accepted') return o.result?.finalRun?.mutation?.survivors.length && draft ? 'passed, mutants left' : draft ? 'passed' : 'accepted';
  if (o.status === 'blocked') return 'not started';
  if (o.status === 'planned') return 'planned';
  const reason = (o.result?.transcript.filter((e) => e.type === 'escalate').at(-1) as { reason?: string } | undefined)?.reason;
  return draft ? 'not accepted' : `needs a human (\`${reason ?? 'escalated'}\`)`;
}

// Общий итог по ветке (английский: уходит в отчёты и пул-реквесты).
export function renderChangeSummary(report: GapReport, plan: ChangePlan, outcomes: ChangeOutcome[], { draft = false, dryRun = false, notes = [] }: { draft?: boolean; dryRun?: boolean; notes?: string[] } = {}): string {
  const git = report.repo.git;
  const changed = report.changed!;
  const count = (status: ChangeOutcome['status']): number => outcomes.filter((o) => o.status === status).length;
  const out = [`# TestDuel: tests for the changes in \`${git?.branch ?? report.repo.name}\``, ''];

  if (dryRun) out.push('> Dry run: no model was called and no test was written. This is the plan.', '');
  else if (draft) out.push('> Draft mode: the tests were taken from files; no model wrote or reviewed them. The test runs, coverage and mutation results are real.', '');

  out.push(`- Repository: \`${report.repo.name}\`${git ? ` at \`${git.commit}\`${git.dirty ? ' with uncommitted changes' : ''}` : ''}, compared with \`${report.base?.ref}\` (merge base \`${report.base?.merge_base}\`)`);
  out.push(`- Changed: ${changed.source.length} source file(s), ${changed.tests.length} test file(s), ${changed.other} other`);
  out.push(`- Files that need tests: ${plan.targets.length}; left out: ${plan.skipped.length} (reasons below)`);
  if (!dryRun && outcomes.length > 0) {
    out.push(`- Result: ${count('accepted')} ${draft ? 'passed' : 'accepted'}, ${count('not_accepted')} ${draft ? 'not accepted' : 'need a human'}, ${count('blocked')} not started`);
  }
  for (const note of notes) out.push(`- ${note}`);
  if (report.mutation && report.mutation.status !== 'ok') out.push(`- Mutation testing of the existing tests did not complete (${report.mutation.status}), so weak tests on changed lines may be missing from this list`);
  else if (report.mutation?.omitted_files) out.push(`- Mutation testing of the existing tests left out ${report.mutation.omitted_files} changed file(s) (it takes a limited number per run), so weak tests there may be missing from this list`);
  out.push('');

  if (outcomes.length > 0) {
    out.push('## Files', '');
    out.push('| File | Outcome | Changed lines run by tests | Mutants noticed in changed lines | New test | Details |', '|---|---|---|---|---|---|');
    for (const o of outcomes) {
      // «до» — по существующим тестам, «после» — вместе с новым
      const after = o.result?.finalRun?.coverage?.changed;
      const before = `${o.target.executable - o.target.missed} of ${o.target.executable}`;
      const lines = o.result ? `${before} → ${after ? `${after.covered} of ${after.executable}` : '?'}` : before;
      const mutants = o.result ? mutantsCell(o) : o.target.survivors > 0 ? `${o.target.survivors} unnoticed now` : '';
      const notes = o.result?.suspectedDefects.length ? `, ${o.result.suspectedDefects.length} suspected defect(s)` : '';
      out.push(`| \`${o.target.file}\` | ${outcomeCell(o, draft)}${notes} | ${lines} | ${mutants} | ${o.testPath ? `\`${o.testPath}\`` : ''} | [${o.dir}](${o.dir}/) |`);
    }
    out.push('');
  } else {
    out.push('No changed file needs new tests by these measurements.', '');
  }

  const blocked = outcomes.filter((o) => o.status === 'blocked');
  if (blocked.length > 0) {
    out.push('## Not started', '');
    for (const o of blocked) out.push(`- \`${o.target.file}\`: ${o.blockers.map((b) => b.split('\n')[0]).join('; ')}`);
    out.push('');
  }

  if (plan.skipped.length > 0) {
    out.push('## Changed files left out', '');
    for (const s of plan.skipped) out.push(`- \`${s.file}\`: ${s.reason}`);
    out.push('');
  }
  if (changed.tests.length > 0) out.push('## Tests changed in this branch', '', ...changed.tests.map((t) => `- \`${t}\``), '');

  if (count('accepted') > 0) {
    out.push('## Taking the tests', '');
    out.push('Nothing was written to the repository. The tests that passed are in `tests/` under their repository paths; copy the ones you want after reading them.', '');
  }
  return out.join('\n');
}
