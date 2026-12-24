// TestDuel — the result of a run as one HTML page for a person: the outcome, the numbers, the course of the loop and
// what needs a look. The page is self-contained: no scripts, no network, styles inline.
// Everything that comes from the models, the repository or the run is escaped: a test, a finding or a mutant can hold any text.
import { approvalCorrected, approvalNotes, failedChecks, keptPasses } from './cover.ts';
import { describeChecks, describeProblems } from './repo-checks.ts';
import type { OrchestratorResult } from './orchestrator.ts';
import type { RunResult } from './types.ts';

export interface ReportMeta {
  draft?: boolean;       // the test came from a file: no model wrote or reviewed it
  notes?: string[];      // caveats, the same as in summary.md
  generatedAt?: string;  // when the run ended (ISO)
  models?: { writer: string; reviewer: string } | null;
  // the target before the new test, as the existing tests leave it
  baseline?: { line: number | null; branch: number | null; changed?: { covered: number; executable: number } | null } | null;
}

export interface IndexRow {
  file: string;
  status: 'accepted' | 'not_accepted' | 'blocked' | 'failed' | 'planned';
  blockers: string[];
  result: OrchestratorResult | null;
  href: string | null; // the file's own report, relative to the index
  before?: { covered: number; executable: number } | null; // changed lines run by the existing tests
}

// A changed file the run did not take. needsTests: it lacks tests like the others and was left out only by the limit of files per run.
export interface LeftOut { file: string; reason: string; needsTests?: boolean }

// What the index of a branch run is built from, apart from the results of the files. It is saved next to the index as
// index.json: the files without a result of their own (not started, failed, left out) are recorded nowhere else.
export interface IndexData {
  title: string;
  rows: { file: string; status: IndexRow['status']; blockers: string[]; dir: string | null; before: IndexRow['before'] }[];
  leftOut: LeftOut[];
  meta: ReportMeta;
}

// The link from the index to a file's report. A directory name may hold characters that mean something in a URL (#, ?, %).
export const reportHref = (dir: string): string => [...dir.split(/[\\/]/), 'report.html'].map(encodeURIComponent).join('/');

type Tone = 'good' | 'warn' | 'serious' | 'bad' | 'info' | 'mute';
interface Note { id: string; severity: string; rule: string; location: string; issue: string }
// transcript events are loose records: every field read from one is treated as possibly missing
type Loose = Record<string, any>;

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);
const e = escapeHtml;

const GLYPH: Record<Tone, string> = { good: '✓', warn: '!', serious: '!', bad: '×', info: 'i', mute: '·' };
const SEVERITY: Record<string, Tone> = { blocker: 'bad', major: 'serious', minor: 'info', nit: 'mute' };
const REASONS: Record<string, string> = {
  max_rounds: 'The loop ran out of rounds before the test was accepted.',
  subjective_deadlock_gates_green: 'The writer argued against a finding and the reviewer raised it again: the models disagree.',
  mutation_stalled: 'The writer changed the test, but no fewer mutants went unnoticed.',
  mutation_unavailable: 'The tests pass, but mutation testing produced no report.',
};

// A state is never shown by color alone: a mark with a glyph, and the words next to it in the text color.
const chip = (tone: Tone, label: string, size = ''): string => `<span class="chip ${tone}${size}"><span class="dot" aria-hidden="true">${GLYPH[tone]}</span>${e(label)}</span>`;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const lastOf = (r: OrchestratorResult, type: string): Loose | undefined => r.transcript.filter((ev) => ev.type === type).at(-1) as Loose | undefined;
const when = (iso?: string): string => (iso && !Number.isNaN(Date.parse(iso)) ? `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '');

function mutants(run: RunResult | null | undefined): { detected: number; total: number; changed: boolean } | null {
  const m = run?.mutation;
  if (!m) return null;
  return { detected: m.killed + m.timeout, total: m.killed + m.timeout + m.survived + m.no_coverage, changed: m.mode === 'changed_lines' };
}

function outcome(r: OrchestratorResult, draft: boolean): { tone: Tone; label: string; text: string } {
  const unnoticed = r.finalRun?.mutation?.survivors.length ?? 0;
  if (r.outcome === 'accepted') {
    if (!draft && approvalCorrected(r)) return { tone: 'good', label: 'Accepted', text: 'The tests pass and mutation testing ran. The reviewer asked for changes, but with minor findings only: that counts as an approval, and the findings are below as notes.' };
    if (!draft) return { tone: 'good', label: 'Accepted', text: `The tests pass, the reviewer approved${unnoticed > 0 ? ' and judged the remaining mutants harmless' : ''}, and mutation testing ran.` };
    if (unnoticed === 0) return { tone: 'good', label: 'Passed the checks', text: 'The tests pass twice in a row and every mutant was noticed.' };
    return { tone: 'warn', label: 'Passed, mutants left', text: `The tests pass, but ${plural(unnoticed, 'mutant')} went unnoticed. In draft mode nobody judges whether they matter.` };
  }
  if (draft) {
    // with several drafts the loop goes on to the next one while mutants are left, and returns the best of those it ran
    if (!keptPasses(r)) return { tone: 'bad', label: 'Did not pass the checks', text: 'No draft passed the checks.' };
    return unnoticed > 0
      ? { tone: 'warn', label: 'Passed, mutants left', text: `The draft shown passes the checks, but ${plural(unnoticed, 'mutant')} went unnoticed and no other draft closed more. In draft mode nobody judges whether they matter.` }
      : { tone: 'warn', label: 'Passed the checks', text: 'The draft shown passes the checks; another draft of this run did not.' };
  }
  const reason = String(lastOf(r, 'escalate')?.reason ?? '');
  // what a stopped run returns is the best variant it has, which is not always the last one it tried
  const kept = r.finalTest === null ? 'No usable test was produced.' : 'The test kept from this run and its numbers are below.';
  return { tone: 'warn', label: 'Needs a human decision', text: `${REASONS[reason] ?? `The loop stopped (${reason || 'no reason recorded'}).`} ${kept}` };
}

function tile(label: string, value: string, sub: string, ratio: number | null = null): string {
  const percent = ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));
  const meter = ratio === null ? '' : `<div class="meter" role="meter" aria-label="${e(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(percent)}"><span style="width:${percent.toFixed(1)}%"></span></div>`;
  return `<div class="tile"><div class="label">${e(label)}</div><div class="value">${e(value)}</div><div class="sub">${e(sub)}</div>${meter}</div>`;
}

const noteList = (notes: Note[]): string => (notes.length === 0 ? '' : `<ul class="notes">${notes.map((f) => (
  `<li>${chip(SEVERITY[f.severity] ?? 'mute', f.severity, ' small')} <span class="id">${e(f.id)}</span> ${e(f.issue)}<span class="where">${e(f.rule)} · ${e(f.location)}</span></li>`
)).join('')}</ul>`);

// The course of the loop, grouped by round, in the order things happened.
function timeline(r: OrchestratorResult, draft: boolean): string {
  const groups: { title: string; steps: string[] }[] = [];
  const group = (title: string): string[] => {
    let g = groups.find((x) => x.title === title);
    if (!g) groups.push(g = { title, steps: [] });
    return g.steps;
  };
  const step = (tone: Tone, label: string, text = '', more = ''): string => `<li>${chip(tone, label, ' small')}${text ? ` <span class="text">${e(text)}</span>` : ''}${more}</li>`;

  for (const [i, ev] of r.transcript.entries()) {
    const x = ev as Loose;
    const later = (type: string): boolean => r.transcript.slice(i + 1).some((y) => y.type === type);
    const inRound = (): string[] => group(`Round ${(typeof x.round === 'number' ? x.round : 0) + 1}`);
    switch (ev.type) {
      case 'plan_review':
        if (draft) break;
        group('Plan').push(x.verdict === 'approve'
          ? step('good', 'Plan approved', x.summary)
          : step('info', 'Plan reviewed', `${plural(Number(x.findings) || 0, 'finding')} taken into the first test. ${x.summary ?? ''}`));
        break;
      case 'run': {
        const total = x.tests?.total;
        const failed = (x.blocking_failures ?? []).length > 0 ? ` Checks that failed: ${x.blocking_failures.join(', ')}.` : '';
        const failures = (x.failures ?? []).slice(0, 3).map((f: Loose) => `<div class="fail"><code>${e(f.test)}</code> ${e(String(f.message ?? '').split('\n')[0])}</div>`).join('');
        // a run also fails with no failed test: a test file that does not load, no test found, or two runs that differ
        const count = total === undefined ? 'The run produced no test results.'
          : x.tests.failed > 0 ? `${x.tests.failed} of ${total} failed.`
            : x.flaky ? 'Two runs of the same tests gave different results.'
              : 'The run failed without a failed test: a test file did not load, or no test was found.';
        if (!x.tests_pass) inRound().push(step('bad', 'Tests failed', `${count}${failed}`, failures));
        else if (!x.gate_passed) inRound().push(step('warn', 'Checks failed', `${total ?? '?'} tests pass.${failed}`));
        else inRound().push(step('good', 'Tests passed', `${plural(Number(total ?? 0), 'test')}${x.flaky ? ', but two runs gave different results' : ''}`));
        break;
      }
      case 'review': {
        const measured = x.stage === 'candidate_final';
        if (draft) {
          if (x.verdict === 'request_changes') inRound().push(step('info', 'Undetected mutants left', later('run') ? 'the next draft is taken' : 'no further draft was run'));
          break;
        }
        // the verdict follows from the severities of the findings; when the reviewer's own verdict did not, it was corrected
        const corrected = !x.corrected ? '' : x.verdict === 'approve' ? ' (The reviewer asked for changes, but every finding is minor: counted as an approval.)' : ' (The reviewer approved, but with a blocker or major finding: counted as a request for changes.)';
        const notes = noteList(x.findings ?? []);
        const text = `${x.summary ?? ''}${corrected}`;
        if (measured) inRound().push(x.verdict === 'approve' ? step('good', x.corrected ? 'Mutants: minor findings only' : 'Mutants judged harmless', text, notes) : step('serious', 'Mutants: holes to close', text, notes));
        else inRound().push(x.verdict === 'approve' ? step('good', 'Review: approved', text, notes) : step('serious', 'Review: changes requested', text, notes));
        break;
      }
      case 'candidate_final': {
        const total = x.mutants;
        const left = Number(x.survivors ?? 0);
        if (total === null || total === undefined) inRound().push(step('warn', 'Mutation testing', 'produced no report'));
        else if (total === 0) inRound().push(step('mute', 'Mutation testing', 'no mutants were generated here'));
        else inRound().push(step(left === 0 ? 'good' : 'info', 'Mutation testing', left === 0 ? `all ${total} mutants detected` : `${total - left} of ${total} mutants detected, ${left} not`));
        if ((x.blocking_failures ?? []).length > 0) inRound().push(step('bad', 'Final checks failed', `${x.blocking_failures.join(', ')}${later('writer_reply') ? ': sent back to the writer' : ''}`));
        break;
      }
      case 'writer_reply': {
        if (draft) break;
        const replies: Loose[] = x.replies ?? [];
        const rejected = replies.filter((y) => y.stance === 'reject').length;
        inRound().push(step('info', 'Writer reworked the test', replies.length === 0 ? '' : `accepted ${replies.length - rejected} of ${plural(replies.length, 'finding')}${rejected > 0 ? `, argued against ${rejected}` : ''}`));
        break;
      }
      case 'rejected_paths':
        inRound().push(step('bad', 'Files rejected', `outside the allowed paths: ${(x.paths ?? []).join(', ')}`));
        break;
      case 'suspected_defect':
        inRound().push(step('warn', 'Suspected defect in the code', `${x.title ?? ''}${x.confirmed_by_run ? '' : ' (not confirmed by a run)'}`));
        break;
      case 'final_measure':
        group('Result').push(step('info', 'Measured after the stop', x.mutants === null || x.mutants === undefined
          ? 'mutation testing gave no numbers'
          : `${x.mutants - x.survivors} of ${x.mutants} mutants detected${x.kept ? '' : '; an earlier variant did better and is the one kept'}`));
        break;
      case 'escalate':
        group('Result').push(draft
          ? (keptPasses(r) ? step('warn', 'Stopped', 'no draft closed every mutant; the best one is shown') : step('bad', 'Not accepted', 'no draft passed the checks'))
          : step('warn', 'Stopped for a human', `${REASONS[x.reason] ?? String(x.reason ?? '')}${(x.open_findings ?? []).length > 0 ? ` Open: ${x.open_findings.join(', ')}.` : ''}`));
        break;
      case 'consensus':
        group('Result').push(step('good', draft ? 'Passed the checks' : 'Accepted'));
        break;
      default: // plan and anything a later version adds: not part of the story a person reads
    }
  }
  if (groups.length === 0) return '';
  return `<ol class="timeline">${groups.map((g) => `<li class="group"><h3>${e(g.title)}</h3><ul class="steps">${g.steps.join('')}</ul></li>`).join('')}</ol>`;
}

const section = (id: string, title: string, body: string): string => `<section class="card" id="${id}"><h2>${e(title)}</h2>${body}</section>`;
const code = (text: string): string => `<pre><code>${e(text.trimEnd())}</code></pre>`;

function header(kicker: string, title: string, meta: ReportMeta, badge: string, text: string): string {
  const { draft = false, models = null, generatedAt } = meta;
  const who = draft
    ? 'Draft mode: the test was taken from a file; no model wrote or reviewed it. The test run, coverage and mutation results are real.'
    : models ? `writer <strong>${e(models.writer)}</strong> · reviewer <strong>${e(models.reviewer)}</strong>` : '';
  return [
    '<header>',
    `<div class="kicker"><span>${e(kicker)}</span><span>${e(when(generatedAt))}</span></div>`,
    `<h1>${title}</h1>`,
    `<p class="verdict">${badge} <span>${e(text)}</span></p>`,
    who ? `<p class="who">${who}</p>` : '',
    '</header>',
  ].join('\n');
}

export function renderCoverReport(r: OrchestratorResult, meta: ReportMeta = {}): string {
  const { draft = false, notes = [], baseline = null } = meta;
  const run = r.finalRun;
  const o = outcome(r, draft);
  const m = mutants(run);
  const survivors = run?.mutation?.survivors ?? [];
  const review = draft ? undefined : lastOf(r, 'review');
  const reviewNotes: Note[] = review?.findings ?? [];
  const earlier = draft ? [] : approvalNotes(r);
  const measuredAfterStop = Boolean(lastOf(r, 'final_measure')?.kept);
  // the last mutant triage asked for changes with minor findings only, which the loop counts as an approval
  const triageCorrected = (r.transcript.filter((ev) => ev.type === 'review' && (ev as Loose).stage === 'candidate_final').at(-1) as Loose | undefined)?.corrected === true;

  // ---- numbers
  const tiles: string[] = [];
  const requests = r.transcript.filter((ev) => ['plan', 'plan_review', 'review'].includes(ev.type)).length + r.rounds;
  tiles.push(tile('Rounds', String(r.rounds), draft ? 'one draft per round' : `${plural(requests, 'request')} to the models`));
  if (run) {
    const t = run.tests;
    tiles.push(tile('Tests', t ? String(t.total) : '?', !t ? 'the run produced no results' : t.failed > 0 ? `${t.failed} failed` : run.flaky ? 'pass, but two runs differ' : !run.tests_pass ? 'the run failed, see the messages' : 'all pass'));
    const c = run.coverage;
    if (c?.changed) tiles.push(tile('Changed lines run', `${c.changed.covered} of ${c.changed.executable}`, baseline?.changed ? `was ${baseline.changed.covered} of ${baseline.changed.executable}` : 'by the tests', c.changed.executable > 0 ? c.changed.covered / c.changed.executable : null));
    const whole = c?.changed ? 'of the whole file' : 'of the target file';
    if (c && c.target_line !== null) tiles.push(tile('Line coverage', `${c.target_line}%`, typeof baseline?.line === 'number' ? `was ${baseline.line}% before` : whole, c.target_line / 100));
    if (c && c.target_branch !== null) tiles.push(tile('Branch coverage', `${c.target_branch}%`, typeof baseline?.branch === 'number' ? `was ${baseline.branch}% before` : whole, c.target_branch / 100));
    if (!m) tiles.push(tile('Mutants detected', '–', 'not measured for this result'));
    else if (m.total === 0) tiles.push(tile('Mutants detected', '–', 'none were generated here'));
    else tiles.push(tile('Mutants detected', `${m.detected} of ${m.total}`, m.changed ? 'small breaks in the changed lines' : 'small breaks made in the code', m.detected / m.total));
  }

  // ---- what needs a look, most serious first
  const attention: string[] = [];
  const checks = failedChecks(r);
  const failing = run && !run.tests_pass ? run.failures ?? [] : [];
  const repoProblems = run?.repo_checks ? [...describeProblems(run.repo_checks, 'types'), ...describeProblems(run.repo_checks, 'lint')] : [];
  if (r.finalTest === null) attention.push(`${chip('bad', 'No test', ' small')} nothing usable was produced`);
  if (checks.result.length > 0) attention.push(`${chip('bad', 'Checks failed', ' small')} ${e(checks.result.join(', '))}${checks.inFinalRun ? ': in the final run of this test; the numbers above are from its earlier run, which passed' : ''}`);
  if (checks.lastAttempt.length > 0) attention.push(`${chip('warn', 'Last attempt failed', ' small')} ${e(checks.lastAttempt.join(', '))}: the result shown here is from another round or run, and passes them`);
  if (failing.length > 0) attention.push(`${chip('bad', plural(failing.length, 'failing test'), ' small')} <a href="#failures">see the messages</a>`);
  if (repoProblems.length > 0) attention.push(`${chip('bad', plural(repoProblems.length, 'problem'), ' small')} <a href="#checks">found by the repository's own checks</a>`);
  if (r.suspectedDefects.length > 0) attention.push(`${chip('warn', plural(r.suspectedDefects.length, 'suspected defect'), ' small')} <a href="#defects">in the code: fix the code or correct the contract</a>`);
  if (survivors.length > 0) {
    // a measured variant of a stopped run went through the reviewer's triage, and the triage asked for changes: otherwise the run would have been accepted
    const judged = draft ? 'in draft mode nobody judges whether they matter'
      : r.outcome === 'accepted' ? (triageCorrected ? 'the reviewer rated its findings about them minor, which counts as an approval' : 'the reviewer judged them harmless')
        : measuredAfterStop ? 'measured after the loop stopped, so the reviewer has not judged them'
          : 'the loop stopped before they were closed';
    attention.push(`${chip(!draft && r.outcome === 'accepted' ? 'info' : 'warn', plural(survivors.length, 'mutant'), ' small')} <a href="#mutants">no test noticed</a>: ${e(judged)}`);
  }
  if (r.outcome !== 'accepted' && reviewNotes.length > 0) attention.push(`${chip('serious', plural(reviewNotes.length, 'open finding'), ' small')} <a href="#review">from the last review</a>`);
  const quiet = (r.outcome === 'accepted' ? reviewNotes.length : 0) + earlier.length;
  if (quiet > 0) attention.push(`${chip('info', plural(quiet, 'reviewer note'), ' small')} <a href="#review">that did not block the test</a>`);
  for (const note of notes) attention.push(`${chip('info', 'Note', ' small')} ${e(note)}`);

  const body: string[] = [];
  body.push(header('TestDuel · tests for', `<code>${e(r.target)}</code>`, meta, chip(o.tone, o.label, ' big'), o.text));
  body.push(`<div class="tiles">${tiles.join('')}</div>`);
  if (run?.repo_checks) body.push(`<p class="checks">Repository checks: ${e(describeChecks(run.repo_checks))}</p>`);
  if (attention.length > 0) body.push(section('attention', 'Worth a look', `<ul class="attention">${attention.map((a) => `<li>${a}</li>`).join('')}</ul>`));

  const story = timeline(r, draft);
  if (story) body.push(section('loop', 'How the loop went', story));

  if (failing.length > 0) {
    body.push(section('failures', 'Failing tests', `<ul class="plain">${failing.slice(0, 20).map((f) => `<li><code>${e(f.test)}</code> ${e(f.message.split('\n')[0])}</li>`).join('')}</ul>`));
  }
  if (repoProblems.length > 0) {
    body.push(section('checks', "Problems found by the repository's own checks", `<ul class="plain">${repoProblems.map((p) => `<li>${e(p)}</li>`).join('')}</ul>`));
  }
  if (r.suspectedDefects.length > 0) {
    const items = r.suspectedDefects.map((d) => [
      `<h3>${e(d.title)}</h3>`,
      `<dl><dt>Test</dt><dd><code>${e(d.test_name)}</code></dd><dt>Contract</dt><dd>${e(d.contract)}</dd><dt>Observed</dt><dd>${e(d.observed)}</dd>`,
      `<dt>In the run</dt><dd>${d.run_failure ? e(d.run_failure.split('\n')[0]) : 'not confirmed: no run of this test failed under that name'}</dd></dl>`,
      code(d.test_code),
    ].join('')).join('');
    body.push(section('defects', 'Suspected defects in the code', `<p class="lead">These tests follow the contract but fail on the current code. They were left out of the test file instead of being adapted to the behavior. Decide for each: fix the code, or correct the contract.</p>${items}`));
  }
  if (survivors.length > 0) {
    const rows = survivors.slice(0, 50).map((s) => `<tr><td><code>${e(s.location)}</code></td><td>${e(s.mutator)}${s.status === 'NoCoverage' ? ' <span class="where">no test runs this code</span>' : ''}</td><td>${s.replacement ? `<code>${e(s.replacement.replace(/\s+/g, ' ').slice(0, 200))}</code>` : ''}</td></tr>`).join('');
    const more = survivors.length > 50 ? `<p class="lead">… and ${survivors.length - 50} more, see result.json.</p>` : '';
    body.push(section('mutants', 'Mutants no test noticed', `<p class="lead">Each row is a small break made in the code that left every test passing.</p><div class="scroll"><table><thead><tr><th>Where</th><th>Kind of change</th><th>Replaced with</th></tr></thead><tbody>${rows}</tbody></table></div>${more}`));
  }
  if (review || earlier.length > 0) {
    const parts: string[] = [];
    if (review) parts.push(`<p><strong>Last review: ${e(review.verdict === 'approve' ? 'approved' : 'changes requested')}.</strong> ${e(review.summary)}</p>${noteList(reviewNotes)}`);
    if (earlier.length > 0) parts.push(`<h3>Notes that did not block</h3><p class="lead">An earlier review approved the test with these notes, so that review did not send them back to the writer.</p>${noteList(earlier)}`);
    body.push(section('review', 'Review', parts.join('')));
  }
  if (r.finalTest !== null) {
    const lines = r.finalTest.trimEnd().split('\n').length;
    body.push(section('test', r.outcome === 'accepted' ? 'The test' : 'The test kept from this run', `<p class="lead">Belongs at <code>${e(r.testPath)}</code>; ${plural(lines, 'line')}. Nothing was written to the repository.</p><details open><summary>Show or hide the test</summary>${code(r.finalTest)}</details>`));
  }
  body.push('<footer>Made by TestDuel from <code>result.json</code>, which lies next to this file and holds the full record of the run.</footer>');
  return page(`TestDuel: ${r.target}`, body.join('\n'));
}

// Several files in one run (a branch): one row per file and a link to its own report.
export function renderIndexReport(title: string, rows: IndexRow[], meta: ReportMeta = {}, leftOut: LeftOut[] = []): string {
  const { draft = false, notes = [] } = meta;
  const count = (status: IndexRow['status']): number => rows.filter((row) => row.status === status).length;
  const cells = rows.map((row) => {
    const run = row.result?.finalRun;
    const m = mutants(run);
    const reason = String(row.result ? lastOf(row.result, 'escalate')?.reason ?? '' : '');
    const state = row.status === 'accepted' ? chip(draft && run?.mutation?.survivors.length ? 'warn' : 'good', draft ? (run?.mutation?.survivors.length ? 'Passed, mutants left' : 'Passed') : 'Accepted', ' small')
      : row.status === 'not_accepted' ? `${chip(draft ? 'bad' : 'warn', draft ? 'Did not pass' : 'Needs a human', ' small')}${!draft && reason ? `<span class="where">${e(REASONS[reason] ?? reason)}</span>` : ''}`
        : row.status === 'blocked' ? `${chip('mute', 'Not started', ' small')}<span class="where">${e((row.blockers[0] ?? '').split('\n')[0])}</span>`
          : row.status === 'failed' ? `${chip('bad', 'Failed during the run', ' small')}<span class="where">${e((row.blockers[0] ?? '').split('\n')[0])}</span>`
            : chip('mute', 'Planned', ' small');
    const after = run?.coverage?.changed;
    const changed = after ? `${row.before ? `${row.before.covered} of ${row.before.executable} → ` : ''}${after.covered} of ${after.executable}` : '';
    return [
      '<tr>',
      `<td><code>${e(row.file)}</code></td>`,
      `<td>${state}</td>`,
      `<td class="num">${row.result ? e(row.result.rounds) : ''}</td>`,
      `<td class="num">${run?.tests ? e(`${run.tests.total}${run.tests.failed > 0 ? `, ${run.tests.failed} failed` : !run.tests_pass ? ', the run failed' : ''}`) : ''}</td>`,
      `<td class="num">${e(changed)}</td>`,
      `<td class="num">${!row.result ? '' : !m ? 'not measured' : m.total === 0 ? 'none generated' : e(`${m.detected} of ${m.total}`)}</td>`,
      `<td>${row.href ? `<a href="${e(row.href)}">report</a>` : ''}</td>`,
      '</tr>',
    ].join('');
  }).join('');

  const totals = [
    count('accepted') > 0 ? chip('good', `${count('accepted')} ${draft ? 'passed the checks' : 'accepted'}`) : '',
    count('not_accepted') > 0 ? chip(draft ? 'bad' : 'warn', `${count('not_accepted')} ${draft ? 'did not pass' : 'need a human'}`) : '',
    count('blocked') > 0 ? chip('mute', `${count('blocked')} not started`) : '',
    count('failed') > 0 ? chip('bad', `${count('failed')} failed during the run`) : '',
    count('planned') > 0 ? chip('mute', `${count('planned')} planned`) : '',
  ].filter(Boolean).join(' ');
  const allGood = rows.length > 0 && rows.every((row) => row.status === 'accepted');
  // files that lack tests like the ones in the table, and were left out only by the limit of files per run
  const waiting = leftOut.filter((f) => f.needsTests).length;
  const verdict = rows.length === 0 ? chip('mute', waiting > 0 ? 'Nothing was run' : 'Nothing to do', ' big')
    : !allGood ? chip('warn', 'Some files need a look', ' big')
      : waiting > 0 ? chip('warn', 'Done, but more files wait', ' big') : chip('good', 'All files done', ' big');
  const attention = [
    waiting > 0 ? `${chip('warn', `${plural(waiting, 'more file')} need${waiting === 1 ? 's' : ''} tests`, ' small')} left out over the limit of files per run (<code>--max-files</code>): <a href="#left-out">see the list</a>` : '',
    ...notes.map((note) => `${chip('info', 'Note', ' small')} ${e(note)}`),
  ].filter(Boolean);
  const body = [
    header('TestDuel · tests for the changes', e(title), meta, verdict, `${plural(rows.length, 'file')} in this run.${leftOut.length > 0 ? ` ${plural(leftOut.length, 'changed file')} left out, listed below.` : ''}`),
    totals ? `<p class="totals">${totals}</p>` : '',
    attention.length > 0 ? section('attention', 'Worth a look', `<ul class="attention">${attention.map((a) => `<li>${a}</li>`).join('')}</ul>`) : '',
    rows.length > 0 ? section('files', 'Files', `<div class="scroll"><table><thead><tr><th>File</th><th>Result</th><th>Rounds</th><th>Tests</th><th>Changed lines run</th><th>Mutants detected</th><th></th></tr></thead><tbody>${cells}</tbody></table></div>`) : '',
    leftOut.length > 0 ? section('left-out', 'Changed files left out', `<ul class="plain">${leftOut.map((f) => `<li><code>${e(f.file)}</code> ${e(f.reason)}</li>`).join('')}</ul>`) : '',
    '<footer>Made by TestDuel. Each file has its own report and <code>result.json</code> in its directory; nothing was written to the repository.</footer>',
  ].filter(Boolean);
  return page(`TestDuel: ${title}`, body.join('\n'));
}

// Colors: a neutral page, one accent for the meters, and the four fixed status colors, each with a glyph and a label.
// Dark values are chosen for the dark surface, not inverted; the viewer's system setting picks the mode.
const DARK = '--page:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--line:#303030;--axis:#474747;--border:rgba(255,255,255,0.10);--accent:#338ced;--track:#0e3d7e;--code:#222222;color-scheme:dark;';
const STYLE = `
:root{--page:#f9f9f9;--surface:#ffffff;--ink:#191919;--ink2:#666666;--line:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,0.10);--accent:#257de0;--track:#cce3fd;--code:#f4f4f4;--good:#0aac23;--warning:#fbb315;--serious:#f18a59;--critical:#dc3c3d;color-scheme:light}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])){${DARK}}}
:root[data-theme="dark"]{${DARK}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 20px 64px}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
code{overflow-wrap:anywhere}
a{color:var(--accent)}
header{margin-bottom:24px}
.kicker{display:flex;justify-content:space-between;gap:16px;color:var(--ink2);font-size:13px}
h1{margin:4px 0 14px;font-size:26px;line-height:1.25;font-weight:600}
h1 code{font-size:24px}
h2{margin:0 0 14px;font-size:17px;font-weight:600}
h3{margin:18px 0 6px;font-size:14px;font-weight:600}
p{margin:0 0 10px}
.verdict{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin:0 0 8px}
.who,.checks,.lead,.where,footer{color:var(--ink2);font-size:13px}
.checks{margin:12px 2px 0}
.totals{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}
.chip{--c:var(--axis);--on:#ffffff;display:inline-flex;align-items:center;gap:7px;padding:3px 11px 3px 5px;border-radius:999px;border:1px solid var(--border);background:var(--surface);background:color-mix(in srgb,var(--c) 13%,var(--surface));font-weight:600;white-space:nowrap}
.chip .dot{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:50%;background:var(--c);color:var(--on);font-size:12px;font-weight:700;line-height:1}
.chip.big{font-size:17px;padding:6px 16px 6px 8px;gap:9px}
.chip.big .dot{width:22px;height:22px;font-size:14px}
.chip.small{font-size:13px;padding:1px 9px 1px 3px;gap:6px}
.chip.small .dot{width:16px;height:16px;font-size:11px}
.good{--c:var(--good)}
.warn{--c:var(--warning);--on:#0b0b0b}
.serious{--c:var(--serious)}
.bad{--c:var(--critical)}
.info{--c:var(--accent)}
.mute{--c:var(--axis);--on:var(--ink)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:12px}
.tile,.card{background:var(--surface);border:1px solid var(--border);border-radius:12px}
.tile{padding:14px 16px 16px}
.tile .label{color:var(--ink2);font-size:13px}
.tile .value{font-size:27px;font-weight:600;line-height:1.25}
.tile .sub{color:var(--ink2);font-size:13px}
.meter{height:8px;margin-top:10px;border-radius:999px;background:var(--track);overflow:hidden}
.meter span{display:block;height:100%;border-radius:999px;background:var(--accent)}
.card{margin-top:16px;padding:20px 24px}
ul,ol{margin:0;padding:0;list-style:none}
.attention li,.plain li{padding:6px 0}
.attention li+li,.plain li+li{border-top:1px solid var(--line)}
.timeline .group{display:grid;grid-template-columns:88px 1fr;gap:16px;padding:12px 0}
.timeline .group+.group{border-top:1px solid var(--line)}
.timeline h3{margin:3px 0 0;color:var(--ink2);font-weight:500}
.steps>li{padding:3px 0}
.notes{margin:6px 0 4px 8px;padding-left:14px;border-left:2px solid var(--line)}
.notes li{padding:4px 0}
.id{font-weight:600}
.where{display:block}
.fail{margin:4px 0 0 8px;color:var(--ink2);font-size:13px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:14px}
td code{overflow-wrap:normal}
td:first-child code{white-space:nowrap}
th{padding:0 10px 8px 0;text-align:left;color:var(--ink2);font-weight:500;border-bottom:1px solid var(--axis)}
td{padding:9px 10px 9px 0;vertical-align:top;border-bottom:1px solid var(--line)}
td.num{font-variant-numeric:tabular-nums;white-space:nowrap}
dl{display:grid;grid-template-columns:96px 1fr;gap:4px 12px;margin:0 0 10px}
dt{color:var(--ink2)}
dd{margin:0}
pre{margin:8px 0 0;padding:14px 16px;border-radius:8px;background:var(--code);overflow:auto;line-height:1.5}
summary{cursor:pointer;color:var(--ink2);font-size:13px}
footer{margin-top:24px}
@media (max-width:560px){.timeline .group{grid-template-columns:1fr;gap:4px}.card{padding:16px}}
@media print{body{background:#ffffff}.card,.tile{break-inside:avoid}}
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${e(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}
