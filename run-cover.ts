// TestDuel — missing tests for one file or for a branch's changes: GPT writes, Claude reviews, the run arbitrates.
// One file:
//   npm run cover -- --repo ../your-repo --target src/path/to/file.ts --dry-run   no models or API keys
//   npm run cover -- --repo ../your-repo --target src/path/to/file.ts             with models (API keys in .env)
//   npm run cover -- --repo ../your-repo --target <file> --draft <ready test>               loop without models or API keys
//     (several --draft — drafts by round: undetected mutants are sent back, the next one is taken)
// Branch (pull request): tests for the changed lines of every file that lacks them
//   npm run cover -- --repo ../your-repo --base origin/main --dry-run                      plan: what we take, what we skip and why
//   npm run cover -- --repo ../your-repo --base origin/main                                with models (API keys in .env)
//   npm run cover -- --repo ../your-repo --base origin/main --drafts <dir>             no models: tests from <dir>/<new test path>
//     (--target <file> with --base — only that file; --max-files N — at most N files per run, 5 by default)
// More: --report <report.json> (a ready gaps report instead of a new analysis) | --max-rounds N | --out <dir>
// The target repository is only read: everything produced lands in runs/cover/.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeGaps } from './src/gaps.ts';
import type { GapReport } from './src/gaps.ts';
import { buildContext, changeFor, gapFor, renderContext } from './src/context.ts';
import type { TargetContext, TargetGap } from './src/context.ts';
import { draftLimits, draftModels, keptPasses, renderCoverSummary, smokeProblems, smokeTest } from './src/cover.ts';
import type { Check } from './src/repo-checks.ts';
import { printEvent } from './src/events.ts';
import { SOURCE_RE, TEST_RE } from './src/files.ts';
import { formatRanges } from './src/git.ts';
import type { LineRange } from './src/git.ts';
import { runTarget } from './src/orchestrator.ts';
import type { OrchestratorResult } from './src/orchestrator.ts';
import { planChanges, renderChangeSummary } from './src/pr.ts';
import { renderCoverReport, renderIndexReport, reportHref } from './src/report-html.ts';
import type { IndexData, ReportMeta } from './src/report-html.ts';
import type { ChangeOutcome, ChangePlan, ChangeTarget } from './src/pr.ts';
import { guidelinesFile, loadRules } from './src/rules.ts';
import { detectUiSupport, uiNote } from './src/ui.ts';
import type { RunResult } from './src/types.ts';
import { callWriter, systemPrompt, userPrompt } from './src/writer-openai.ts';
import { callReviewer as reviewerClaude } from './src/reviewer-claude.ts';
import { callReviewer as reviewerOpenAI } from './src/reviewer-openai.ts';

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    target: { type: 'string' },
    base: { type: 'string' },
    report: { type: 'string' },
    'dry-run': { type: 'boolean' },
    draft: { type: 'string', multiple: true },
    drafts: { type: 'string' },
    'max-rounds': { type: 'string' },
    'max-files': { type: 'string' },
    out: { type: 'string' },
  },
});
const fail = (message: string): never => {
  console.error(message);
  process.exit(2);
};
if (!values.repo || (!values.target && !values.base)) {
  fail('Specify a repository and what to cover with tests:\n  one file: npm run cover -- --repo <path> --target <file> [--dry-run | --draft <ready test>]\n  branch changes: npm run cover -- --repo <path> --base <branch> [--dry-run | --drafts <dir>]');
}
if (values.drafts && !values.base) fail('--drafts <dir> is for branch mode (--base). For one file: --draft <ready test>.');
if (values.draft && (values.drafts || (values.base && !values.target))) fail('--draft <ready test> is for one file (--target). For a branch: --drafts <dir>, with tests in it placed at the new test paths.');

const maxFiles = values['max-files'] === undefined ? undefined : Number(values['max-files']);
if (maxFiles !== undefined && !(Number.isInteger(maxFiles) && maxFiles > 0)) fail(`--max-files: expected an integer greater than zero, got "${values['max-files']}".`);
// a value that is not a number would never stop the loop, and every round is a paid request
const maxRounds = values['max-rounds'] === undefined ? undefined : Number(values['max-rounds']);
if (maxRounds !== undefined && !(Number.isInteger(maxRounds) && maxRounds > 0)) fail(`--max-rounds: expected an integer greater than zero, got "${values['max-rounds']}".`);

const projectDir = path.resolve(values.repo!);
const base = values.base ?? null;
let only: string | null = null;
if (values.target) {
  only = path.relative(projectDir, path.resolve(projectDir, values.target)).split(path.sep).join('/');
  if (only.startsWith('..') || !fs.statSync(path.join(projectDir, only), { throwIfNoEntry: false })?.isFile()) fail(`No such file in the repository: ${values.target}`);
  if (!SOURCE_RE.test(only) || TEST_RE.test(only)) fail(`A code file is required (not a test): ${only}`);
}

const dryRun = values['dry-run'] === true;
// Ready tests instead of the writer; the reviewer is then not called either.
const draftFiles = values.draft ? values.draft.map((f) => fs.readFileSync(path.resolve(f), 'utf8')) : null; // one per round
const draftsDir = values.drafts ? path.resolve(values.drafts) : null;                                       // one per file
if (draftsDir && !fs.statSync(draftsDir, { throwIfNoEntry: false })?.isDirectory()) fail(`No such directory: ${values.drafts}`);
const withoutModels = draftFiles !== null || draftsDir !== null;
const provider = (process.env.REVIEWER_PROVIDER || 'anthropic').toLowerCase();
const needed = ['OPENAI_API_KEY', 'OPENAI_WRITER_MODEL', ...(provider === 'openai' ? [] : ['ANTHROPIC_API_KEY', 'ANTHROPIC_REVIEWER_MODEL'])];
const missing = needed.filter((name) => !process.env[name]);
if (!dryRun && !withoutModels && missing.length > 0) {
  fail(`Not set in .env: ${missing.join(', ')}. Without models: add --dry-run or ${base && !only ? '--drafts <dir with ready tests>' : '--draft <ready test>'}.`);
}

// 1. Where the gaps are: a ready report or a fresh analysis. For one file — repository coverage and mutations
//    of this file; for a branch — coverage and mutations of the changed lines only.
let report: GapReport;
if (values.report) {
  report = JSON.parse(fs.readFileSync(values.report, 'utf8')) as GapReport;
  if (report.repo.path !== projectDir) fail(`Report ${values.report} was built from another directory: ${report.repo.path}`);
  if (base && report.base?.ref !== base) fail(`Report ${values.report} was built ${report.base ? `against ${report.base.ref}` : 'without --base'}, but the one needed is against ${base}.`);
  console.log(`Taking gaps from the report of ${report.generated_at}.`);
} else {
  try {
    report = analyzeGaps({ projectDir, ...(base ? { base } : { mutate: [only!] }), onProgress: (m) => console.log(m) });
  } catch (e) {
    report = fail((e as Error).message);
  }
}

interface Job {
  target: string;
  gap: TargetGap | null;
  focus: LineRange[] | null;    // branch mode: changed lines of the file
  planned: ChangeTarget | null;
}
let plan: ChangePlan | null = null;
let jobs: Job[];
if (base) {
  plan = planChanges(report, { maxFiles, only: only ?? undefined, ui: detectUiSupport(projectDir).mode });
  if (only && plan.targets.length + plan.skipped.length === 0) fail(`File ${only} has not changed relative to ${base}.`);
  const changed = report.changed!;
  console.log(`\nComparison with ${base} (merge base ${report.base?.merge_base}): code files changed ${changed.source.length}, test files ${changed.tests.length}, other ${changed.other}.`);
  if (report.mutation && report.mutation.status !== 'ok') console.log(`[!] Mutation testing of the existing tests did not complete (${report.mutation.status}): weak tests on changed lines may be missing from the list.`);
  else if (report.mutation?.omitted_files) console.log(`[!] Mutation testing of the existing tests left out ${report.mutation.omitted_files} changed file(s) (one analysis takes a limited number): weak tests there may be missing from the list.`);
  console.log(`Need tests (${plan.targets.length}):`);
  for (const t of plan.targets) console.log(`  ${t.file} — changed lines without tests: ${t.missed} of ${t.executable}${t.survivors > 0 ? `, undetected mutants: ${t.survivors}` : ''}`);
  console.log(`Left without tests (${plan.skipped.length}):`);
  for (const s of plan.skipped) console.log(`  ${s.file} — ${s.reason}`);
  jobs = plan.targets.map((t) => ({ target: t.file, ...changeFor(report, t.file)!, planned: t }));
} else {
  jobs = [{ target: only!, gap: gapFor(report, only!), focus: null, planned: null }];
}

const here = path.dirname(url.fileURLToPath(import.meta.url));
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const slug = (file: string): string => file.replace(/\.[^.]+$/, '').split('/').slice(-2).join('-');
const outDir = path.resolve(values.out ?? path.join(here, 'runs', 'cover', `${report.repo.name}-${base ? 'changes' : slug(only!)}-${stamp}`));
fs.mkdirSync(outDir, { recursive: true });
const save = (name: string, content: string): void => {
  fs.mkdirSync(path.dirname(path.join(outDir, name)), { recursive: true });
  fs.writeFileSync(path.join(outDir, name), content);
};

interface FileRun {
  status: ChangeOutcome['status'];
  blockers: string[];
  context: TargetContext | null;
  smoke: RunResult | null;
  result: OrchestratorResult | null;
}
const notes = new Set<string>(); // caveats for the overall branch summary
const guidelines = guidelinesFile();
const writerRules = loadRules('writer', guidelines);
const reviewerRules = loadRules('reviewer', guidelines);
console.log(guidelines ? `Rules: guidelines from ${guidelines} and role rules from rules/.` : 'Rules: only role rules from rules/ (no guidelines file, see README).');
const modelEvents = new Set(['plan', 'plan_review', 'review', 'writer_reply', 'consensus', 'escalate']);
// How many mutants the tests detected; null — mutations were not measured.
const detected = (run: RunResult | null | undefined): string | null => {
  const m = run?.mutation;
  if (!m) return null;
  const total = m.killed + m.timeout + m.survived + m.no_coverage;
  return total === 0 ? 'Stryker mutates nothing here, test strength is not measured by mutations' : `tests detected ${m.killed + m.timeout} of ${total}`;
};

// One file from context to result. dir — where to put details (in branch mode each file has its own directory).
async function coverFile(job: Job, dir: string): Promise<FileRun> {
  const { target } = job;
  const at = (name: string): string => path.join(dir, name);
  const notStarted = (blockers: string[], context: TargetContext | null = null, smoke: RunResult | null = null): FileRun => {
    // for one file this is a failure of the command, for a branch — an ordinary result for one of the files
    const print = base ? console.log : console.error;
    print('Not started, no models were called:');
    for (const b of blockers) print(`  ${b.split('\n').slice(0, 6).join('\n    ')}`);
    return { status: 'blocked', blockers, context, smoke, result: null };
  };

  // 2. Repository context for the models.
  let context: TargetContext;
  try {
    context = buildContext(projectDir, target, job.gap, job.focus);
  } catch (e) {
    return notStarted([(e as Error).message]);
  }
  const contextText = renderContext(context);
  const sent = [target, ...context.related.map((s) => s.file), ...context.existingTests.map((s) => s.file), ...(context.styleSample ? [context.styleSample.file] : [])];
  console.log(`New test: ${context.testPath} (imports from '${context.importSpecifier}')`);
  console.log(`Existing tests of this file: ${context.existingTests.map((t) => t.file).join(', ') || 'none'}`);
  if (context.focus) console.log(`Changed lines: ${formatRanges(context.focus)}.`);
  if (context.ui) {
    const what = context.kind === 'ui' ? 'Component' : 'Hook';
    console.log(context.ui.mode === 'dom' ? `${what}: tested with Testing Library, environment: ${context.ui.environment}.`
      : context.ui.mode === 'static' ? `${what}: the project has no DOM environment or Testing Library, so the test renders to a string (react-dom/server); clicks and effects cannot be checked.`
        : `${what}: the project has no react-dom, nothing can render it in a test.`);
  }
  const note = uiNote(context.kind, context.ui); // caveat for the summaries: what a test cannot check here
  if (note) notes.add(note);
  const before = job.planned ? `${job.planned.executable - job.planned.missed} of ${job.planned.executable}` : null; // by the existing tests
  if (before) console.log(`Changed lines executed by the existing tests: ${before}.`);
  if (context.gap) {
    const lines = context.gap.uncovered.reduce((n, [s, e]) => n + e - s + 1, 0);
    console.log(`Gaps${context.focus ? ' in changed lines' : ''}: lines not executed ${lines}, functions never called ${context.gap.untested_functions.length}, surviving mutants ${context.gap.survivors.length}.`);
  }

  let drafts = draftFiles;
  let draftSource = values.draft?.join(', then from ') ?? '';
  if (draftsDir) {
    draftSource = path.join(draftsDir, context.testPath);
    if (!fs.existsSync(draftSource)) return notStarted([`no draft for this file: expected ${draftSource}`], context);
    drafts = [fs.readFileSync(draftSource, 'utf8')];
  }

  // 3. Before the first paid request: a test in the chosen place runs, the existing tests pass,
  //    and the repository's own checks (format, linter, types) are clean on an empty test.
  console.log('\nChecking that a test in this place runs and passes the repository checks...');
  const smoke = smokeTest(projectDir, context);
  const blockers = smokeProblems(smoke);
  if (blockers.length > 0) return notStarted(blockers, context, smoke);
  console.log(`It runs: ${smoke.tests?.total} test(s), line coverage of the file is now ${smoke.coverage?.target_line ?? '?'}%.`);
  if (smoke.repo_checks) {
    const active = (name: string, check: Check): string => (check.status === 'skipped' ? `${name} — no (${check.reason})` : `${name} — yes`);
    const { types, lint, format } = smoke.repo_checks;
    console.log(`Repository checks for the new test: ${active('types', types)}; ${active('linter', lint)}; formatting — ${format === 'skipped' ? 'no' : 'with Prettier from the project'}.`);
  }
  save(at('context.md'), contextText);

  if (dryRun) {
    const request = { system: systemPrompt(writerRules), user: userPrompt({ phase: 'code', target, targetSource: context.targetSource, testPath: context.testPath, context: contextText }) };
    save(at('writer-request.md'), `# System\n\n${request.system}\n\n# User\n\n${request.user}\n`);
    console.log('\nDry run: no models were called.');
    console.log(`Contents of these files will go into model requests: ${sent.join(', ')}.`);
    console.log(`First request to the writer: ${request.system.length + request.user.length} characters, in full at ${path.join(outDir, at('writer-request.md'))}`);
    return { status: 'planned', blockers: [], context, smoke, result: null };
  }

  // 4. The writer ↔ reviewer loop (or a ready test instead of models).
  const scope = context.focus ? 'the changed lines' : 'the file';
  if (drafts !== null) {
    console.log(`\nNo models: the test is taken from ${draftSource}. Two test runs, then mutations of ${scope}...`);
  } else {
    console.log(`\nwriter=${process.env.OPENAI_WRITER_MODEL}, reviewer=${provider === 'openai' ? process.env.OPENAI_REVIEWER_MODEL || process.env.OPENAI_WRITER_MODEL : process.env.ANTHROPIC_REVIEWER_MODEL}`);
    if (provider === 'openai') console.log('[!] reviewer on OpenAI: the same company writes and reviews (test mode).');
  }
  const models = drafts !== null
    ? draftModels(context.testPath, drafts)
    : { callWriter, callReviewer: provider === 'openai' ? reviewerOpenAI : reviewerClaude };
  const result = await runTarget(models, {
    projectDir, target, context, writerRules, reviewerRules,
    ...(drafts !== null ? draftLimits(drafts) : { maxRounds }), // with ready drafts: at most one round per draft
    onEvent: (e) => {
      if (drafts === null || !modelEvents.has(e.type)) printEvent(e);
      else if (e.type === 'review' && e.verdict === 'request_changes') console.log(`  undetected mutants (${(e.findings as unknown[]).length}) sent back for rework: the next draft is taken`);
    },
  });

  // what the report needs besides the result itself; kept in result.json so the report can be rebuilt later (npm run report)
  const meta: ReportMeta = {
    draft: drafts !== null, notes: note ? [note] : [], generatedAt: new Date().toISOString(),
    models: drafts !== null ? null : { writer: process.env.OPENAI_WRITER_MODEL ?? '?', reviewer: (provider === 'openai' ? process.env.OPENAI_REVIEWER_MODEL || process.env.OPENAI_WRITER_MODEL : process.env.ANTHROPIC_REVIEWER_MODEL) ?? '?' },
    baseline: { line: smoke.coverage?.target_line ?? null, branch: smoke.coverage?.target_branch ?? null, changed: job.planned ? { covered: job.planned.executable - job.planned.missed, executable: job.planned.executable } : null },
  };
  save(at('result.json'), JSON.stringify({ ...result, meta }, null, 2));
  save(at('summary.md'), renderCoverSummary(result, { draft: meta.draft, notes: meta.notes }));
  save(at('report.html'), renderCoverReport(result, meta));

  const accepted = result.outcome === 'accepted';
  console.log(drafts !== null
    ? `\nRESULT: ${!accepted && keptPasses(result) ? 'no draft closed every mutant; the best one passes the checks and is the one kept' : !accepted ? 'the test did NOT pass the checks' : result.finalRun?.mutation?.survivors.length ? 'the test passes, but some mutants were not detected (without models nobody can decide whether they matter)' : 'the test passed the checks'}.`
    : `\nRESULT: ${result.outcome.toUpperCase()} after ${result.rounds} round(s).`);
  const final = result.finalRun;
  const after = final?.coverage?.changed;
  if (after) console.log(`Changed lines: tests execute ${after.covered} of ${after.executable} (before: ${before ?? '?'}).`);
  if (final?.coverage) console.log(`File coverage: lines ${final.coverage.target_line}%, branches ${final.coverage.target_branch}% (lines before: ${smoke.coverage?.target_line ?? '?'}%).`);
  if (final?.mutation) {
    console.log(`Mutations${context.focus ? ' in changed lines' : ''}: ${detected(final)}.`);
    for (const s of final.mutation.survivors.slice(0, 5)) console.log(`  not detected: ${s.location} ${s.mutator}${s.replacement ? ` -> ${s.replacement.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`);
  }
  if (final?.raw.stryker_error) console.log(`Stryker produced no report:\n${final.raw.stryker_error}`);
  if (result.suspectedDefects.length > 0) console.log(`Suspected defects in the code: ${result.suspectedDefects.length}. They are in summary.md, the call is yours.`);
  console.log(`Details: ${path.join(outDir, at('summary.md'))}`);
  console.log(`Report to open in a browser: ${path.join(outDir, at('report.html'))}`);
  return { status: accepted ? 'accepted' : 'not_accepted', blockers: [], context, smoke, result };
}

if (!base) {
  // One file: everything sits directly in the result directory.
  const job = jobs[0];
  console.log(`\nFile: ${job.target}`);
  const run = await coverFile(job, '');
  if (run.status === 'blocked') process.exit(1);
  if (run.status === 'planned') {
    console.log(`Not set in .env for a real run: ${missing.join(', ') || 'everything is set'}.`);
    process.exit(0);
  }
  const result = run.result!;
  if (result.finalTest !== null) save(result.testPath, result.finalTest);
  if (result.finalTest !== null && run.status === 'accepted') {
    console.log(`Test: ${path.join(outDir, result.testPath)}`);
    console.log(`It was not written to the repository. To take it: cp ${path.join(outDir, result.testPath)} ${path.join(projectDir, result.testPath)}`);
  } else if (result.finalTest !== null) {
    console.log(`The test kept from this run (not accepted): ${path.join(outDir, result.testPath)}`);
  }
  process.exit(run.status === 'accepted' ? 0 : 1);
}

// Branch: files one by one; a failure on one does not stop the rest.
const outcomes: ChangeOutcome[] = [];
for (const [i, job] of jobs.entries()) {
  console.log(`\n───── [${i + 1}/${jobs.length}] ${job.target}`);
  const dir = path.join('files', `${String(i + 1).padStart(2, '0')}-${slug(job.target)}`);
  let run: FileRun;
  try {
    run = await coverFile(job, dir);
  } catch (e) {
    // a tool or model failure on one file: record it and move on. Not "not started": the loop may have run paid rounds before it broke off
    console.error(`Failure on this file: ${(e as Error).message}`);
    run = { status: 'failed', blockers: [(e as Error).message], context: null, smoke: null, result: null };
  }
  const test = run.result?.finalTest ?? null;
  if (test !== null) save(path.join(run.status === 'accepted' ? 'tests' : 'not-accepted', run.result!.testPath), test);
  outcomes.push({
    target: job.planned!, status: run.status, blockers: run.blockers, testPath: run.context?.testPath ?? null, result: run.result, dir,
  });
}

save('gaps.json', JSON.stringify(report, null, 2));
save('summary.md', renderChangeSummary(report, plan!, outcomes, { draft: withoutModels, dryRun, notes: [...notes] }));
if (!dryRun) {
  // index.json holds what the index is built from besides the results of the files, so that `npm run report` can rebuild it
  const index: IndexData = {
    title: `${report.repo.name}, changes against ${base}`,
    rows: outcomes.map((o) => ({
      file: o.target.file, status: o.status, blockers: o.blockers, dir: o.result ? o.dir.split(path.sep).join('/') : null,
      before: { covered: o.target.executable - o.target.missed, executable: o.target.executable },
    })),
    leftOut: plan!.skipped,
    meta: { draft: withoutModels, notes: [...notes], generatedAt: new Date().toISOString() },
  };
  save('index.json', JSON.stringify(index, null, 2));
  save('report.html', renderIndexReport(index.title, index.rows.map((row, i) => ({
    file: row.file, status: row.status, blockers: row.blockers, result: outcomes[i].result, href: row.dir ? reportHref(row.dir) : null, before: row.before,
  })), index.meta, index.leftOut));
}

const count = (status: ChangeOutcome['status']): number => outcomes.filter((o) => o.status === status).length;
console.log('\n═════ RESULT for the changes');
if (jobs.length === 0) {
  console.log('By these measurements there is nothing for new tests to do: see the list of files left out above.');
} else if (dryRun) {
  console.log(`Dry run: files ready for work ${count('planned')} of ${jobs.length}, not started ${count('blocked')}. No models were called.`);
  console.log(`Not set in .env for a real run: ${missing.join(', ') || 'everything is set'}.`);
} else {
  console.log(`Total files ${jobs.length}: ${withoutModels ? 'passed the checks' : 'accepted'} ${count('accepted')}, ${withoutModels ? 'did not pass' : 'need a human'} ${count('not_accepted')}, not started ${count('blocked')}${count('failed') > 0 ? `, failed during the run ${count('failed')}` : ''}.`);
  for (const o of outcomes) {
    const after = o.result?.finalRun?.coverage?.changed;
    const label = { accepted: withoutModels ? 'passed the checks' : 'accepted', not_accepted: withoutModels ? 'did not pass' : 'needs a human', blocked: 'not started', failed: 'failed during the run', planned: 'planned' }[o.status];
    const lines = after ? `; changed lines: ${o.target.executable - o.target.missed} of ${o.target.executable} → ${after.covered} of ${after.executable}` : '';
    const mutants = detected(o.result?.finalRun);
    console.log(`  ${o.target.file}: ${label}${lines}${mutants ? `; mutants: ${mutants}` : ''}`);
  }
}
console.log(`Overall summary: ${path.join(outDir, 'summary.md')}`);
if (!dryRun) console.log(`Report to open in a browser: ${path.join(outDir, 'report.html')}`);
if (count('accepted') > 0) {
  console.log(`Tests that passed the checks: ${path.join(outDir, 'tests')}. They were not written to the repository.`);
  console.log(`To take them all at once: cp -r ${path.join(outDir, 'tests')}/. ${projectDir}/`);
}
process.exit(dryRun || outcomes.every((o) => o.status === 'accepted') ? 0 : 1);
