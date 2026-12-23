import { test } from 'node:test';
import assert from 'node:assert/strict';
import { userPrompt as reviewerPrompt } from '../src/reviewer-claude.ts';
import { userPrompt as writerPrompt } from '../src/writer-openai.ts';
import path from 'node:path';
import { guidelinesFile, loadRules } from '../src/rules.ts';
import { fixtureDir } from './helpers.ts';
import type { RunResult } from '../src/types.ts';

const base = { target: 'src/a.ts', targetSource: 'export const a = 1;' };
const fastRun: RunResult = {
  target: 'src/a.ts', stage: 'fast', tests_pass: true, flaky: false,
  coverage: { target_line: 100, target_branch: 100, target_funcs: 100 }, mutation: null,
  raw: { vitest_runs: [0], stryker_exit: null },
};

test('reviewer не слышит "выживших мутантов нет", когда мутации не измерялись', () => {
  const fast = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun });
  assert.match(fast, /mutation: на этой стадии не измерялась/);
  assert.doesNotMatch(fast, /выживших мутантов нет/);

  const measured = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: {
    ...fastRun, stage: 'candidate_final',
    mutation: { mode: 'full', score: 50, killed: 1, timeout: 0, survived: 1, no_coverage: 0, survivors: [{ mutator: 'EqualityOperator', location: 'src/a.ts:1:1', status: 'Survived', replacement: 'a  <=\n b' }] },
  } });
  assert.match(measured, /survived_mutant: EqualityOperator @ src\/a\.ts:1:1 \(Survived\) -> `a <= b`/);
});

test('по выжившим мутантам reviewer получает задание разобрать каждого, а не общее ревью', () => {
  const survivor = { mutator: 'ConditionalExpression', location: 'src/a.ts:2:3', status: 'Survived' as const, replacement: 'false' };
  const withSurvivors = (n: number): RunResult => ({
    ...fastRun, stage: 'candidate_final',
    mutation: { mode: 'target_file', score: 50, killed: n, timeout: 0, survived: n, no_coverage: 0, survivors: Array.from({ length: n }, () => survivor) },
  });
  const triage = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: withSurvivors(1) });
  assert.match(triage, /Сейчас реши только по выжившим мутантам/);
  assert.doesNotMatch(triage, /Проверь тест по правилам/);

  // без выживших мутантов — обычное ревью
  assert.match(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: withSurvivors(0) }), /Проверь тест по правилам/);

  // длинный список обрезается, но reviewer знает, что это не всё
  const many = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: withSurvivors(61) });
  assert.equal(many.split('survived_mutant:').length - 1, 60);
  assert.match(many, /\.\.\. и ещё 1\n/);
});

test('reviewer видит довод writer по отклонённому замечанию', () => {
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, writerObjections: [{ issue: 'no test for zero', rationale: 'zero is rejected upstream' }] });
  assert.match(prompt, /- замечание: no test for zero\n  довод writer: zero is rejected upstream/);
  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /Writer отклонил/);
});

test('reviewer видит подозрения writer и чем они подтверждены', () => {
  const defect = { title: 'T', test_name: 'does x', contract: 'C', observed: 'O', test_code: 'it("does x")' };
  const confirmed = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, suspectedDefects: [{ ...defect, run_failure: 'expected 1 to be 2' }] });
  assert.match(confirmed, /- T \(тест "does x"\)[\s\S]*падение в прогоне: expected 1 to be 2/);
  const unconfirmed = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, suspectedDefects: [{ ...defect, run_failure: null }] });
  assert.match(unconfirmed, /падение в прогоне: не подтверждено прогоном/);
  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /Подозрения на дефект/);
});

test('writer получает путь теста из контекста проекта, а без контекста — рядом с target', () => {
  const withContext = writerPrompt({ ...base, phase: 'code', testPath: 'tests/a.test.ts', context: '## Repository context' });
  assert.match(withContext, /## Repository context[\s\S]*Тест положи в "tests\/a\.test\.ts"/);
  assert.doesNotMatch(withContext, /импортируя из/);

  assert.match(writerPrompt({ ...base, phase: 'code' }), /Тест положи в "src\/a\.test\.ts", импортируя из "\.\/a"/);
  assert.match(writerPrompt({ ...base, target: 'src/B.tsx', phase: 'code' }), /Тест положи в "src\/B\.test\.tsx", импортируя из "\.\/B"/);
});

test('правила роли: общие принципы плюс правила writer или reviewer', () => {
  const guidelines = path.join(fixtureDir({ 'team.md': '# Team testing principles\n\nTest behavior, not implementation.\n' }), 'team.md');
  const writer = loadRules('writer', guidelines);
  assert.match(writer, /^# Team testing principles\n\nTest behavior, not implementation\.\n\n/);
  assert.match(writer, /# Правила writer'а/);
  assert.doesNotMatch(writer, /# Правила reviewer'а/);
  assert.match(loadRules('reviewer', guidelines), /# Правила reviewer'а/);

  // общих принципов нет — уходят только правила роли
  assert.match(loadRules('writer', null), /^# Правила writer'а/);

  // файл назван в настройках: берётся он; названный и не найденный — ошибка, а не молчаливая работа без правил
  assert.equal(guidelinesFile({ TESTDUEL_GUIDELINES: guidelines }), guidelines);
  assert.throws(() => guidelinesFile({ TESTDUEL_GUIDELINES: `${guidelines}.missing` }), /TESTDUEL_GUIDELINES: файл не найден/);
});

test('reviewer знает, что типы и линтер проверены инструментами репозитория', () => {
  const checked: RunResult = { ...fastRun, repo_checks: { format: 'applied', types: { status: 'ok', problems: [] }, lint: { status: 'skipped', reason: 'no ESLint configuration', problems: [] } } };
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: checked });
  assert.match(prompt, /tests_pass: true\nflaky: false\nпроверки репозитория для файла теста \(его же инструментами; с ошибками тест до ревью не доходит\): types ok; lint not checked \(no ESLint configuration\); formatted with the repository's Prettier\n/);

  // проверок не было — и строки о них нет
  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /проверки репозитория/);
});

test('reviewer видит замечания прошлого ревью и повторяет неисправленное с тем же id', () => {
  const finding = (id: string, severity: 'major' | 'minor', issue: string) => ({ id, severity, rule: 'cases', location: 'a.test.ts', issue, evidence: [], suggestion: '' });
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, previousFindings: [finding('F1', 'major', 'zero is not tested'), finding('F2', 'minor', 'vague test name')] });
  assert.match(prompt, /Замечания прошлого ревью этого теста \(writer на них ответил и обновил тест\):\n- \[F1\] \(major\) zero is not tested\n- \[F2\] \(minor\) vague test name\nЕсли замечание всё ещё не исправлено — повтори его с тем же id\. Исправленные не повторяй\. Новым замечаниям дай новые id\.\n/);

  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /прошлого ревью/);
});

test('первый тест writer пишет по своему плану и замечаниям к нему', () => {
  const plan = { behavior: 'fee is one percent, at least 1', cases: ['500 -> 5'], assertions: ['toBe(5)'] };
  const planFindings = [
    { id: 'P1', severity: 'major' as const, rule: 'cases', location: 'plan', issue: 'the minimum fee is missing', evidence: [], suggestion: 'add an amount below 100' },
    { id: 'P2', severity: 'minor' as const, rule: 'cases', location: 'plan', issue: 'no negative amount', evidence: [], suggestion: '' },
  ];
  const first = writerPrompt({ ...base, phase: 'code', plan, planFindings });
  assert.ok(first.includes(`Твой план теста (test_intent) — пиши по нему:\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\``), first);
  assert.ok(first.includes('Замечания ревьюера к плану — учти их в тесте:\n- (major) the minimum fee is missing Предложение: add an amount below 100\n- (minor) no negative amount\n\nЭто первый драфт'), first);

  // план одобрен без замечаний — раздела замечаний нет
  assert.doesNotMatch(writerPrompt({ ...base, phase: 'code', plan }), /Замечания ревьюера к плану/);
  // следующие раунды идут по вердикту ревью кода, а не по плану
  const next = writerPrompt({ ...base, phase: 'code', plan, planFindings, currentTest: 'it()', verdict: { phase: 'code_review', verdict: 'request_changes', summary: 's', findings: [] } });
  assert.doesNotMatch(next, /Твой план теста|Замечания ревьюера к плану/);
});

test('после одобрения reviewer судит только то, что изменилось', () => {
  const approved = { test: "it('old')", findings: [{ id: 'M1', severity: 'major' as const, rule: 'mutation', location: 'src/a.ts:1:1', issue: 'the minimum fee is not tested', evidence: [], suggestion: '' }] };
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: "it('new')", runResult: fastRun, approved });
  assert.ok(prompt.includes("Прошлый вариант этого теста ревью уже одобрило. После этого writer менял тест только затем, чтобы закрыть замечания по мутациям и покрытию:\n- [M1] the minimum fee is not tested\nОдобренный вариант:\n```ts\nit('old')\n```\n"), prompt);
  assert.match(prompt, /Проверь только то, что изменилось относительно одобренного варианта[\s\S]*Части, которые не менялись, уже одобрены:\nновых замечаний к ним выше minor не поднимай\./);
  assert.doesNotMatch(prompt, /Проверь тест по правилам/);

  // первое ревью — всего теста
  const first = reviewerPrompt({ ...base, phase: 'code_review', testCode: "it('new')", runResult: fastRun });
  assert.match(first, /Проверь тест по правилам/);
  assert.doesNotMatch(first, /уже одобрило|Проверь только то, что изменилось/);
});
