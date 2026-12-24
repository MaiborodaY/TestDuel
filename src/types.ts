// TestDuel — shared orchestrator types.

// ---- sandbox / run_result ----
import type { RangeCoverage } from './coverage.ts';
import type { RepoChecks } from './repo-checks.ts';

export interface Survivor {
  mutator: string;
  location: string;
  replacement?: string; // what the code was replaced with (a change the tests did not detect)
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
  // Branch mode: coverage of the changed lines of target (runSandbox with focus).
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
  // The repository's own checks (repo-checks.ts) and the test text after the formatter: that is what ran.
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

// A test that must pass per the contract but fails on the real code. The writer does not bend it to
// "green" but removes it from the file and reports it here; a human decides.
export interface SuspectedDefect {
  title: string;
  test_name: string;            // name of the removed test, as in the failure report
  run_failure?: string | null;  // filled by the orchestrator: this test's failure message in the run (null — not confirmed)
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
  plan?: TestIntent | null;   // first test: the plan the writer made itself
  planFindings?: Finding[];   // and the reviewer's findings on that plan
  testPath?: string;   // where to write the test; next to target by default
  context?: string;    // repository context (context.ts)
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

// A test variant the review already approved, and the (mutant) findings the writer changed it for since.
export interface ApprovedTest {
  test: string;
  findings: Finding[];
}

// A finding the writer rejected, with its argument: the reviewer must agree or explain where the writer is wrong.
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
  previousFindings?: Finding[]; // findings of the previous review of this test: unfixed ones repeat with the same id
  previousTest?: string | null; // the variant that review looked at: shows what the writer changed since
  approved?: ApprovedTest | null; // previous variant already approved: review only what changed since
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
