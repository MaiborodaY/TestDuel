// TestDuel — общие типы оркестратора.

// ---- sandbox / run_result ----
import type { RangeCoverage } from './coverage.ts';
import type { RepoChecks } from './repo-checks.ts';

export interface Survivor {
  mutator: string;
  location: string;
  replacement?: string; // на что заменили код (изменение, которого тесты не заметили)
  status: 'Survived' | 'NoCoverage';
}

export interface MutationResult {
  mode: string;
  score: number | null;
  killed: number;
  timeout: number;
  survived: number;
  no_coverage: number;
  survivors: Survivor[];
}

export interface CoverageResult {
  target_line: number | null;
  target_branch: number | null;
  target_funcs: number | null;
  // Режим ветки: покрытие изменённых строк target (runSandbox с focus).
  changed?: RangeCoverage;
}

export interface TestFailure {
  test: string;
  message: string;
}

export interface RunResult {
  target: string;
  stage: string;
  tests_pass: boolean;
  flaky: boolean;
  tests?: { total: number; failed: number };
  failures?: TestFailure[];
  // Проверки самого репозитория (repo-checks.ts) и текст теста после форматтера: именно он запускался.
  repo_checks?: RepoChecks;
  test_content?: string;
  coverage: CoverageResult | null;
  mutation: MutationResult | null;
  raw: { vitest_runs: (number | null)[]; stryker_exit: number | null; stryker_error?: string };
  temp_dir?: string;
}

export interface TestFile {
  path: string;
  content: string;
}

// ---- writer ----
export interface TestIntent {
  behavior: string;
  cases: string[];
  assertions: string[];
}

export interface ResponseToFinding {
  finding_id: string;
  stance: 'accept' | 'reject';
  rationale: string;
  action: string;
}

export interface WriterFile {
  path: string;
  operation: 'upsert';
  content: string;
}

// Тест, который по контракту обязан проходить, а на реальном коде падает. Writer не подгоняет его под
// «зелёный», а убирает из файла и сообщает сюда; решает человек.
export interface SuspectedDefect {
  title: string;
  test_name: string;            // имя убранного теста, как в отчёте о падении
  run_failure?: string | null;  // заполняет оркестратор: сообщение о падении этого теста в прогоне (null — не подтверждено)
  contract: string;
  observed: string;
  test_code: string;
}

export interface WriterOutput {
  phase: 'plan' | 'code';
  target: string;
  test_intent: TestIntent | null;
  response_to_findings: ResponseToFinding[];
  files: WriterFile[];
  suspected_defects?: SuspectedDefect[];
}

export interface CallWriterOptions {
  phase: 'plan' | 'code';
  target: string;
  targetSource: string;
  rules: string;
  currentTest?: string | null;
  verdict?: ReviewerVerdict | null;
  plan?: TestIntent | null;   // первый тест: план, который writer составил сам
  planFindings?: Finding[];   // и замечания reviewer к этому плану
  testPath?: string;   // куда писать тест; по умолчанию рядом с target
  context?: string;    // контекст репозитория (context.ts)
  model?: string;
}

// ---- reviewer ----
export type Severity = 'blocker' | 'major' | 'minor' | 'nit';

export interface Finding {
  id: string;
  severity: Severity;
  rule: string;
  location: string;
  issue: string;
  evidence: string[];
  suggestion: string;
}

export interface ReviewerVerdict {
  phase: 'plan_review' | 'code_review';
  verdict: 'approve' | 'request_changes';
  summary: string;
  findings: Finding[];
  invariant_corrected?: boolean;
}

// Вариант теста, который ревью уже одобрило, и замечания (о мутантах), ради которых writer менял его после этого.
export interface ApprovedTest {
  test: string;
  findings: Finding[];
}

// Замечание, которое writer отклонил, и его довод: reviewer должен согласиться или объяснить, в чём writer неправ.
export interface WriterObjection {
  issue: string;
  rationale: string;
}

export interface CallReviewerOptions {
  phase: 'plan_review' | 'code_review';
  target: string;
  targetSource: string;
  testCode: string;
  runResult?: RunResult | null;
  rules: string;
  context?: string;
  suspectedDefects?: SuspectedDefect[];
  writerObjections?: WriterObjection[];
  previousFindings?: Finding[]; // замечания прошлого ревью этого теста: что не исправлено, повторяется с тем же id
  approved?: ApprovedTest | null; // прошлый вариант уже одобрен: ревью только того, что изменилось с тех пор
  model?: string;
  maxTokens?: number;
}

// ---- gates ----
export interface GateCheck {
  name: string;
  passed: boolean;
  blocking: boolean;
  detail: string;
  enforcement?: string;
}

export interface GateResult {
  passed: boolean;
  blocking_failures: string[];
  warnings: string[];
  checks: GateCheck[];
}

export interface GatesConfig {
  tests_pass?: boolean;
  coverage: { mode: string; min_line_delta: number; min_branch_delta: number };
  mutation: { min_score: number; enforcement: 'warning' | 'blocking' };
}
