// TestDuel — общие типы оркестратора.

// ---- sandbox / run_result ----
export interface Survivor {
  mutator: string;
  location: string;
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
}

export interface RunResult {
  target: string;
  stage: string;
  tests_pass: boolean;
  flaky: boolean;
  coverage: CoverageResult | null;
  mutation: MutationResult | null;
  raw: { vitest_runs: (number | null)[]; stryker_exit: number | null };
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

export interface WriterOutput {
  phase: 'plan' | 'code';
  target: string;
  test_intent: TestIntent | null;
  response_to_findings: ResponseToFinding[];
  files: WriterFile[];
}

export interface CallWriterOptions {
  phase: 'plan' | 'code';
  target: string;
  targetSource: string;
  rules: string;
  currentTest?: string | null;
  verdict?: ReviewerVerdict | null;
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

export interface CallReviewerOptions {
  phase: 'plan_review' | 'code_review';
  target: string;
  targetSource: string;
  testCode: string;
  runResult?: RunResult | null;
  rules: string;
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
