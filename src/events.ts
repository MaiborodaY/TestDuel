// TestDuel — печать хода цикла writer ↔ reviewer в консоль.
import type { OrchestratorEvent } from './orchestrator.ts';
import { describeProblems } from './repo-checks.ts';
import type { RepoChecks } from './repo-checks.ts';
import type { RangeCoverage } from './coverage.ts';
import type { TestFailure } from './types.ts';

export function printEvent(e: OrchestratorEvent): void {
  switch (e.type) {
    case 'plan':
      console.log('PLAN:', (e.test_intent as { behavior?: string } | null)?.behavior ?? '(нет)');
      break;
    case 'plan_review':
      console.log(`  plan_review -> ${e.verdict} (${e.findings} замечаний)`);
      break;
    case 'run':
      console.log(`\n[round ${e.round}] (fast) tests_pass=${e.tests_pass} gate_passed=${e.gate_passed} blocking=${JSON.stringify(e.blocking_failures)}`);
      for (const f of ((e.failures as TestFailure[] | undefined) ?? []).slice(0, 5)) console.log(`  упал: ${f.test}: ${f.message.split('\n')[0]}`);
      if (e.changed) console.log(`  изменённые строки: тесты выполняют ${(e.changed as RangeCoverage).covered} из ${(e.changed as RangeCoverage).executable}`);
      if (e.repo_checks) for (const kind of ['types', 'lint'] as const) for (const p of describeProblems(e.repo_checks as RepoChecks, kind).slice(0, 5)) console.log(`  ${p}`);
      break;
    case 'candidate_final':
      console.log(`  candidate-final: mutation=${e.mutants === 0 ? 'мутантов нет' : e.mutants === null ? 'не измерено' : `${e.mutation_score}%`} выжило=${e.survivors} gate_passed=${e.gate_passed} blocking=${JSON.stringify(e.blocking_failures)}`);
      break;
    case 'review':
      console.log(`  review${e.stage === 'candidate_final' ? ' (мутанты)' : ''} -> ${e.verdict}; findings=${JSON.stringify((e.findings as { id: string; severity: string; rule: string }[]).map((f) => `${f.id}:${f.severity}:${f.rule}`))}`);
      break;
    case 'writer_reply':
      console.log(`  writer -> ${JSON.stringify(e.replies)}`);
      break;
    case 'suspected_defect':
      console.log(`  [!] подозрение на дефект кода: ${e.title} (тест "${e.test_name}", ${e.confirmed_by_run ? 'падение подтверждено прогоном' : 'прогоном не подтверждено'})`);
      break;
    case 'rejected_paths':
      console.log(`\n[round ${e.round}] отклонены пути вне тестов: ${JSON.stringify(e.paths)}`);
      break;
    case 'consensus':
      console.log(`\n=== КОНСЕНСУС на раунде ${e.round} ===`);
      break;
    case 'final_measure':
      console.log(`  мутации последнего зелёного варианта: ${e.mutants === null ? 'измерить не удалось' : e.mutants === 0 ? 'мутантов нет' : `${e.mutation_score}%, выжило ${e.survivors}`}${e.kept ? '' : ' — в итог идёт прежний измеренный вариант, он не хуже'}`);
      break;
    case 'escalate':
      console.log(`\n=== ЭСКАЛАЦИЯ (${e.reason}); открытые: ${JSON.stringify(e.open_findings)} ===`);
      break;
    default:
      break;
  }
}
