// TestDuel — Claude reviewer (Anthropic SDK). Schema conformance comes from structured outputs:
// the new Sonnet/Opus/Fable models reject forced tool use (tool_choice: tool) with a 400.
// Env: ANTHROPIC_API_KEY, ANTHROPIC_REVIEWER_MODEL.
import Anthropic from '@anthropic-ai/sdk';
import { describeSurvivor } from './gates.ts';
import { formatRanges } from './git.ts';
import { describeChecks } from './repo-checks.ts';
import type { ApprovedTest, ReviewerVerdict, CallReviewerOptions, Finding, RunResult, SuspectedDefect, WriterObjection } from './types.ts';

export const REVIEWER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    phase: { type: 'string', enum: ['plan_review', 'code_review'] },
    verdict: { type: 'string', enum: ['approve', 'request_changes'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
          rule: { type: 'string' },
          location: { type: 'string' },
          issue: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          suggestion: { type: 'string' },
        },
        required: ['id', 'severity', 'rule', 'location', 'issue', 'evidence', 'suggestion'],
      },
    },
  },
  required: ['phase', 'verdict', 'summary', 'findings'],
};

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Environment variable ${name} is not set.`);
  return v;
}

const MAX_SURVIVORS = 60; // how many surviving mutants are shown in one triage

function evidencePack(runResult: RunResult | null | undefined): string {
  if (!runResult) return '(no run_result)';
  const cov = runResult.coverage;
  const facts = [
    `tests_pass: ${runResult.tests_pass}`,
    `flaky: ${runResult.flaky}`,
    // without this line the reviewer writes that nobody checked the types and the linter
    ...(runResult.repo_checks ? [`repository checks for the test file (with the repository's own tools; a test with errors does not reach review): ${describeChecks(runResult.repo_checks)}`] : []),
    `coverage (for understanding; do NOT state numbers in findings): line ${cov?.target_line}, branch ${cov?.target_branch}, funcs ${cov?.target_funcs}`,
  ];
  const changed = cov?.changed;
  if (changed) {
    facts.push(`changed lines (the scope of this review): executable ${changed.executable}, executed by tests ${changed.covered}`
      + (changed.uncovered.length > 0 ? `; lines not executed: ${formatRanges(changed.uncovered)}` : ''));
  }
  const m = runResult.mutation;
  if (!m) return [...facts, 'mutation: not measured at this stage (there is no mutant data for this test)'].join('\n');
  const shown = m.survivors.slice(0, MAX_SURVIVORS).map(describeSurvivor);
  if (m.survivors.length > MAX_SURVIVORS) shown.push(`... and ${m.survivors.length - MAX_SURVIVORS} more`);
  const survivors = shown.join('\n') || '(no surviving mutants)';
  return [
    ...facts,
    `mutation${m.mode === 'changed_lines' ? ' (changed lines only)' : ''}: killed ${m.killed}, survived ${m.survived}, no_coverage ${m.no_coverage}`,
    'surviving mutants (use them as evidence):',
    survivors,
  ].join('\n');
}

export function systemPrompt(rules: string): string {
  return [
    'You are a strict test reviewer in the TestDuel system. You review Vitest tests against the rules.',
    '',
    'Rules:',
    rules,
    '',
    'Strictly: do NOT state numeric metrics (coverage/mutation); only refer to evidence (e.g. "survived_mutant: ... @ ...").',
    'Invariant: if there is at least one finding with severity=blocker or major, then verdict=request_changes.',
    'In a code review, if every finding is minor or nit, then verdict=approve: such findings are recorded as notes for a human and do not send the test back to the writer.',
    'Findings on a plan, whatever their severity, go to the writer together with the request for the first test.',
    'Style and naming go to minor/nit (they do not block). An equivalent mutant (behavior does not change on valid inputs) is NOT a hole: minor/nit with the note "equivalent"; do not demand that it be killed.',
    'Suspected code defects (suspected_defects): the writer removed a test that it believes is right by the contract but that fails. Check each one against the contract.',
    'If the writer misread the contract, raise a major finding demanding that the test be fixed and put back. If the suspicion is justified, say so in the summary; do not demand that the test be put back.',
    'Return the result strictly in JSON matching the given schema.',
  ].join('\n');
}

type ReviewerPromptArgs = Pick<CallReviewerOptions, 'phase' | 'target' | 'targetSource' | 'testCode' | 'runResult' | 'context' | 'suspectedDefects' | 'writerObjections' | 'previousFindings' | 'previousTest' | 'approved'>;

function defectsBlock(defects: SuspectedDefect[]): string[] {
  if (defects.length === 0) return [];
  const items = defects.map((d) => [
    `- ${d.title} (test "${d.test_name}")`,
    `  contract: ${d.contract}`,
    `  observed: ${d.observed}`,
    `  failure in the run: ${d.run_failure ?? 'not confirmed by a run'}`,
    `  test code:\n\`\`\`ts\n${d.test_code}\n\`\`\``,
  ].join('\n'));
  return ['Suspected code defects from the writer (the tests were removed from the file):', ...items, ''];
}

function objectionsBlock(objections: WriterObjection[]): string[] {
  if (objections.length === 0) return [];
  return [
    'The writer rejected some of the previous findings. If its argument is right by the contract, do not repeat the finding (or lower it to minor).',
    'If not, repeat the finding and explain where the writer is wrong:',
    ...objections.map((o) => `- finding: ${o.issue}\n  writer's argument: ${o.rationale}`),
    '',
  ];
}

// Previous findings with their ids: by a repeated id the orchestrator sees that a finding still stands, and calls it a
// dispute if the writer had argued against it. The variant that review looked at shows what the writer changed since:
// in a repeat review a missing case blocks only if it is an unfixed finding or the changes created it.
function previousBlock(previous: Finding[], previousTest?: string | null): string[] {
  if (previous.length === 0) return [];
  return [
    'Findings of the previous review of this test (the writer responded to them and updated the test):',
    ...previous.map((f) => `- [${f.id}] (${f.severity}) ${f.issue}`),
    'If a finding is still not fixed, repeat it with the same id. Do not repeat fixed ones. Give new findings new ids.',
    ...(previousTest ? [`The variant that review looked at:\n\`\`\`ts\n${previousTest}\n\`\`\``] : []),
    '',
  ];
}

// The approved variant and what it was changed for: without this the reviewer judges the whole test again every round
// and finds something new in parts it has already approved.
function approvedBlock(approved: ApprovedTest | null | undefined): string[] {
  if (!approved) return [];
  return [
    'The review has already approved an earlier variant of this test. The writer then changed the test to close these findings about mutations and coverage:',
    ...approved.findings.map((f) => `- [${f.id}] ${f.issue}`),
    `Approved variant:\n\`\`\`ts\n${approved.test}\n\`\`\``,
    '',
  ];
}

const CHANGE_REVIEW = [
  'Review only what changed relative to the approved variant: whether the findings are closed by checking behavior from the contract,',
  'not by fitting the test to the implementation, and whether earlier checks were weakened. The parts that did not change are already approved:',
  'do not raise new findings above minor on them. Whether the mutant is actually detected will be shown by the next mutation run.',
  'If findings of a previous review of these changes are listed above: a case that was already missing in the variant of that review',
  'and that you did not name then is minor at most.',
  'Return verdict + findings (with evidence). phase="code_review".',
].join('\n');

// A review of the whole test has to name every missing case it sees: each later round is paid for, and a reviewer that
// finds one more in unchanged parts every round uses the rounds up before mutation is ever measured.
const FIRST_REVIEW = [
  'Review the test against the rules. Name every missing case you see in this review:',
  'in a later review a case that is already missing now and that you did not name is minor at most.',
  'Return verdict + findings (with evidence). phase="code_review".',
].join('\n');

const REPEAT_REVIEW = [
  'Review the test against the rules. This is a repeat review: check that the previous findings are closed by checking behavior from the contract,',
  'not by fitting the test to the implementation, and that the changes did not weaken earlier checks.',
  'A missing case is blocker/major only if it is a previous blocker/major finding that is still open or if the changes created it.',
  'A case that was already missing in the variant of the previous review and that you did not name then is minor at most, and a previous minor finding stays minor.',
  'A defect in what the test does assert (an assertion that contradicts the contract, cannot fail, or is not deterministic) may be raised whenever you see it.',
  'Return verdict + findings (with evidence). phase="code_review".',
].join('\n');

// The test is already approved without mutation data; what remains is to decide on the surviving mutants.
const MUTANT_TRIAGE = [
  'The test has already passed review without mutation data. Now decide only on the surviving mutants, for each of them:',
  '- a hole in the test (the mutant changes behavior that the contract defines, and the tests do not detect it): a major finding',
  '  saying which case to add, with the survived_mutant line in evidence;',
  '- the mutant is equivalent on valid inputs or concerns behavior outside the contract: minor/nit with the note "equivalent" or "out of contract".',
  'Mutants that expose the same missing case make one finding, with the survived_mutant line of each of them in evidence.',
  'NoCoverage means code that no test executes. Do not repeat style findings. Return verdict + findings. phase="code_review".',
].join('\n');

export function userPrompt({ phase, target, targetSource, testCode, runResult, context, suspectedDefects = [], writerObjections = [], previousFindings = [], previousTest = null, approved = null }: ReviewerPromptArgs): string {
  if (phase === 'plan_review') {
    return [
      `TARGET: ${target}`,
      '',
      `Source:\n\`\`\`ts\n${targetSource}\n\`\`\``,
      '',
      ...(context ? [context, ''] : []),
      `Test intent (the writer's plan):\n${testCode}`,
      '',
      'Assess the plan quickly: does it cover the contract, are there tests of implementation details. verdict + findings. phase="plan_review".',
    ].join('\n');
  }
  return [
    `TARGET: ${target}`,
    '',
    `Target source:\n\`\`\`ts\n${targetSource}\n\`\`\``,
    '',
    ...(context ? [context, ''] : []),
    `Test under review:\n\`\`\`ts\n${testCode}\n\`\`\``,
    '',
    `Facts from the run (run_result):\n${evidencePack(runResult)}`,
    '',
    ...defectsBlock(suspectedDefects),
    ...approvedBlock(approved),
    // after an approval both may be present: the approved variant, and the variant a later review of the changes looked at
    ...previousBlock(previousFindings, previousTest),
    ...objectionsBlock(writerObjections),
    runResult?.mutation?.survivors.length ? MUTANT_TRIAGE : approved ? CHANGE_REVIEW : previousFindings.length > 0 ? REPEAT_REVIEW : FIRST_REVIEW,
  ].join('\n');
}

export async function callReviewer({
  phase,
  target,
  targetSource,
  testCode,
  runResult = null,
  rules,
  context,
  suspectedDefects,
  writerObjections,
  previousFindings,
  previousTest,
  approved,
  model = process.env.ANTHROPIC_REVIEWER_MODEL,
  maxTokens = 16000, // thinking counts towards this too; on the new models it is on by default
}: CallReviewerOptions): Promise<ReviewerVerdict> {
  const apiKey = requireEnv('ANTHROPIC_API_KEY');
  if (!model) throw new Error('Model is not set: export ANTHROPIC_REVIEWER_MODEL=<id>');

  const client = new Anthropic({ apiKey });
  const request: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: maxTokens,
    system: systemPrompt(rules),
    messages: [{ role: 'user', content: userPrompt({ phase, target, targetSource, testCode, runResult, context, suspectedDefects, writerObjections, previousFindings, previousTest, approved }) }],
    output_config: { format: { type: 'json_schema', schema: REVIEWER_SCHEMA } },
  };

  let res = await client.messages.create(request);
  // The model did not fit the schema: the answer is unusable, but repeating the same request may succeed.
  if (res.stop_reason === 'schema_enforcement_failed') res = await client.messages.create(request);
  if (res.stop_reason !== 'end_turn') {
    throw new Error(`No usable verdict from ${model}: stop_reason=${res.stop_reason}`);
  }
  const text = res.content.filter((b) => b.type === 'text').at(-1)?.text;
  if (!text) throw new Error('Empty model response');
  return JSON.parse(text) as ReviewerVerdict;
}
