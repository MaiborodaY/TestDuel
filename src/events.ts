// TestDuel — prints the progress of the writer ↔ reviewer cycle to the console.
import type { OrchestratorEvent } from './orchestrator.ts';
import { describeProblems } from './repo-checks.ts';
import type { RepoChecks } from './repo-checks.ts';
import type { RangeCoverage } from './coverage.ts';
import type { TestFailure } from './types.ts';

export function printEvent(e: OrchestratorEvent): void {
  switch (e.type) {
    case 'plan':
      console.log('PLAN:', (e.test_intent as { behavior?: string } | null)?.behavior ?? '(none)');
      break;
    case 'plan_review':
      console.log(`  plan_review -> ${e.verdict} (${e.findings} findings)`);
      break;
    case 'run':
      console.log(`\n[round ${e.round}] (fast) tests_pass=${e.tests_pass} gate_passed=${e.gate_passed} blocking=${JSON.stringify(e.blocking_failures)}`);
      for (const f of ((e.failures as TestFailure[] | undefined) ?? []).slice(0, 5)) console.log(`  failed: ${f.test}: ${f.message.split('\n')[0]}`);
      if (e.changed) console.log(`  changed lines: tests execute ${(e.changed as RangeCoverage).covered} of ${(e.changed as RangeCoverage).executable}`);
      if (e.repo_checks) for (const kind of ['types', 'lint'] as const) for (const p of describeProblems(e.repo_checks as RepoChecks, kind).slice(0, 5)) console.log(`  ${p}`);
      break;
    case 'candidate_final':
      console.log(`  candidate-final: mutation=${e.mutants === 0 ? 'no mutants' : e.mutants === null ? 'not measured' : `${e.mutation_score}%`} survivors=${e.survivors} gate_passed=${e.gate_passed} blocking=${JSON.stringify(e.blocking_failures)}`);
      break;
    case 'review':
      console.log(`  review${e.stage === 'candidate_final' ? ' (mutants)' : ''} -> ${e.verdict}${e.corrected ? ' (corrected: the verdict follows from the severities of the findings)' : ''}; findings=${JSON.stringify((e.findings as { id: string; severity: string; rule: string }[]).map((f) => `${f.id}:${f.severity}:${f.rule}`))}`);
      break;
    case 'writer_reply':
      console.log(`  writer -> ${JSON.stringify(e.replies)}`);
      break;
    case 'suspected_defect':
      console.log(`  [!] suspected code defect: ${e.title} (test "${e.test_name}", ${e.confirmed_by_run ? 'failure confirmed by a run' : 'not confirmed by a run'})`);
      break;
    case 'rejected_paths':
      console.log(`\n[round ${e.round}] rejected non-test paths: ${JSON.stringify(e.paths)}`);
      break;
    case 'consensus':
      console.log(`\n=== CONSENSUS at round ${e.round} ===`);
      break;
    case 'final_measure':
      console.log(`  mutations of the last green variant: ${e.mutants === null ? 'could not be measured' : e.mutants === 0 ? 'no mutants' : `${e.mutation_score}%, survivors: ${e.survivors}`}${e.kept ? '' : ' — the result is the earlier measured variant, it is no worse'}`);
      break;
    case 'escalate':
      console.log(`\n=== ESCALATION (${e.reason}); open: ${JSON.stringify(e.open_findings)} ===`);
      break;
    default:
      break;
  }
}
