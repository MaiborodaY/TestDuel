// TestDuel — Claude-reviewer (Anthropic SDK). Schema-conformance через structured outputs:
// forced tool use (tool_choice: tool) новые Sonnet/Opus/Fable отклоняют с 400.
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
  if (!v) throw new Error(`Не задана переменная окружения ${name}.`);
  return v;
}

const MAX_SURVIVORS = 60; // сколько выживших мутантов показываем за один разбор

function evidencePack(runResult: RunResult | null | undefined): string {
  if (!runResult) return '(run_result отсутствует)';
  const cov = runResult.coverage;
  const facts = [
    `tests_pass: ${runResult.tests_pass}`,
    `flaky: ${runResult.flaky}`,
    // без этой строки reviewer пишет, что типы и линтер никто не проверял
    ...(runResult.repo_checks ? [`проверки репозитория для файла теста (его же инструментами; с ошибками тест до ревью не доходит): ${describeChecks(runResult.repo_checks)}`] : []),
    `coverage (для понимания; в findings числа НЕ выводи): line ${cov?.target_line}, branch ${cov?.target_branch}, funcs ${cov?.target_funcs}`,
  ];
  const changed = cov?.changed;
  if (changed) {
    facts.push(`изменённые строки (область этой проверки): исполняемых ${changed.executable}, тестами выполняется ${changed.covered}`
      + (changed.uncovered.length > 0 ? `; не выполняются строки ${formatRanges(changed.uncovered)}` : ''));
  }
  const m = runResult.mutation;
  if (!m) return [...facts, 'mutation: на этой стадии не измерялась (об этом тесте данных о мутантах нет)'].join('\n');
  const shown = m.survivors.slice(0, MAX_SURVIVORS).map(describeSurvivor);
  if (m.survivors.length > MAX_SURVIVORS) shown.push(`... и ещё ${m.survivors.length - MAX_SURVIVORS}`);
  const survivors = shown.join('\n') || '(выживших мутантов нет)';
  return [
    ...facts,
    `mutation${m.mode === 'changed_lines' ? ' (только по изменённым строкам)' : ''}: killed ${m.killed}, survived ${m.survived}, no_coverage ${m.no_coverage}`,
    'выжившие мутанты (используй как evidence):',
    survivors,
  ].join('\n');
}

export function systemPrompt(rules: string): string {
  return [
    'Ты — строгий ревьюер тестов в системе TestDuel. Проверяешь Vitest-тесты по правилам.',
    '',
    'Правила:',
    rules,
    '',
    'Жёстко: НЕ выводи числовые метрики (coverage/mutation) — только ссылайся на evidence (напр. "survived_mutant: ... @ ...").',
    'Инвариант: если есть хотя бы один finding severity=blocker или major → verdict=request_changes.',
    'Стиль/нейминг → minor/nit (не блокируют). Эквивалентный мутант (поведение не меняется при валидных входах) — НЕ дыра: minor/nit с пометкой "equivalent", не требуй его убийства.',
    'Подозрения на дефект кода (suspected_defects): writer убрал тест, который считает верным по контракту, но который падает. Сверь каждое с контрактом.',
    'Если writer неверно понял контракт — finding major с требованием исправить и вернуть тест. Если подозрение обосновано — скажи об этом в summary; возвращать тест не требуй.',
    'Верни результат строго в JSON по заданной схеме.',
  ].join('\n');
}

type ReviewerPromptArgs = Pick<CallReviewerOptions, 'phase' | 'target' | 'targetSource' | 'testCode' | 'runResult' | 'context' | 'suspectedDefects' | 'writerObjections' | 'previousFindings' | 'approved'>;

function defectsBlock(defects: SuspectedDefect[]): string[] {
  if (defects.length === 0) return [];
  const items = defects.map((d) => [
    `- ${d.title} (тест "${d.test_name}")`,
    `  контракт: ${d.contract}`,
    `  наблюдается: ${d.observed}`,
    `  падение в прогоне: ${d.run_failure ?? 'не подтверждено прогоном'}`,
    `  код теста:\n\`\`\`ts\n${d.test_code}\n\`\`\``,
  ].join('\n'));
  return ['Подозрения на дефект кода от writer (тесты убраны из файла):', ...items, ''];
}

function objectionsBlock(objections: WriterObjection[]): string[] {
  if (objections.length === 0) return [];
  return [
    'Writer отклонил часть прошлых замечаний. Если его довод верен по контракту — не повторяй замечание (или понизь до minor).',
    'Если нет — повтори замечание и объясни, в чём writer ошибся:',
    ...objections.map((o) => `- замечание: ${o.issue}\n  довод writer: ${o.rationale}`),
    '',
  ];
}

// Прошлые замечания с их id: по повтору id оркестратор отличает спор (замечание не снято) от работы (замечания новые).
function previousBlock(previous: Finding[]): string[] {
  if (previous.length === 0) return [];
  return [
    'Замечания прошлого ревью этого теста (writer на них ответил и обновил тест):',
    ...previous.map((f) => `- [${f.id}] (${f.severity}) ${f.issue}`),
    'Если замечание всё ещё не исправлено — повтори его с тем же id. Исправленные не повторяй. Новым замечаниям дай новые id.',
    '',
  ];
}

// Одобренный вариант и то, ради чего его меняли: без этого reviewer каждый раунд судит весь тест заново
// и находит новое в частях, которые сам уже одобрил.
function approvedBlock(approved: ApprovedTest | null | undefined): string[] {
  if (!approved) return [];
  return [
    'Прошлый вариант этого теста ревью уже одобрило. После этого writer менял тест только затем, чтобы закрыть замечания по мутациям и покрытию:',
    ...approved.findings.map((f) => `- [${f.id}] ${f.issue}`),
    `Одобренный вариант:\n\`\`\`ts\n${approved.test}\n\`\`\``,
    '',
  ];
}

const CHANGE_REVIEW = [
  'Проверь только то, что изменилось относительно одобренного варианта: закрыты ли замечания проверкой поведения по контракту,',
  'а не подгонкой под реализацию, и не ослаблены ли прежние проверки. Части, которые не менялись, уже одобрены:',
  'новых замечаний к ним выше minor не поднимай. Замечен ли мутант на деле, покажет следующий прогон мутаций.',
  'Верни verdict + findings (с evidence). phase="code_review".',
].join('\n');

// Тест уже одобрен без данных о мутациях; остаётся решить по выжившим мутантам.
const MUTANT_TRIAGE = [
  'Тест уже прошёл ревью без данных о мутациях. Сейчас реши только по выжившим мутантам, по каждому:',
  '- дыра в тесте (мутант меняет поведение, которое определяет контракт, а тесты этого не замечают) — finding major:',
  '  какой случай добавить, строка survived_mutant в evidence;',
  '- мутант эквивалентен на валидных входах или касается поведения вне контракта — minor/nit с пометкой "equivalent" или "out of contract".',
  'NoCoverage — код, который не выполняет ни один тест. Замечания о стиле не повторяй. Верни verdict + findings. phase="code_review".',
].join('\n');

export function userPrompt({ phase, target, targetSource, testCode, runResult, context, suspectedDefects = [], writerObjections = [], previousFindings = [], approved = null }: ReviewerPromptArgs): string {
  if (phase === 'plan_review') {
    return [
      `TARGET: ${target}`,
      '',
      `Исходник:\n\`\`\`ts\n${targetSource}\n\`\`\``,
      '',
      ...(context ? [context, ''] : []),
      `Намерение теста (план writer'а):\n${testCode}`,
      '',
      'Быстро оцени план: покрывает ли контракт, нет ли тестов на детали реализации. verdict + findings. phase="plan_review".',
    ].join('\n');
  }
  return [
    `TARGET: ${target}`,
    '',
    `Исходник target:\n\`\`\`ts\n${targetSource}\n\`\`\``,
    '',
    ...(context ? [context, ''] : []),
    `Тест на ревью:\n\`\`\`ts\n${testCode}\n\`\`\``,
    '',
    `Факты из прогона (run_result):\n${evidencePack(runResult)}`,
    '',
    ...defectsBlock(suspectedDefects),
    ...approvedBlock(approved),
    ...previousBlock(previousFindings),
    ...objectionsBlock(writerObjections),
    runResult?.mutation?.survivors.length ? MUTANT_TRIAGE : approved ? CHANGE_REVIEW : 'Проверь тест по правилам. Верни verdict + findings (с evidence). phase="code_review".',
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
  approved,
  model = process.env.ANTHROPIC_REVIEWER_MODEL,
  maxTokens = 16000, // сюда же входит thinking, на новых моделях он включён по умолчанию
}: CallReviewerOptions): Promise<ReviewerVerdict> {
  const apiKey = requireEnv('ANTHROPIC_API_KEY');
  if (!model) throw new Error('Не задана модель: export ANTHROPIC_REVIEWER_MODEL=<id>');

  const client = new Anthropic({ apiKey });
  const request: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: maxTokens,
    system: systemPrompt(rules),
    messages: [{ role: 'user', content: userPrompt({ phase, target, targetSource, testCode, runResult, context, suspectedDefects, writerObjections, previousFindings, approved }) }],
    output_config: { format: { type: 'json_schema', schema: REVIEWER_SCHEMA } },
  };

  let res = await client.messages.create(request);
  // Модель не уложилась в схему: ответ непригоден, но повтор того же запроса может пройти.
  if (res.stop_reason === 'schema_enforcement_failed') res = await client.messages.create(request);
  if (res.stop_reason !== 'end_turn') {
    throw new Error(`Нет пригодного вердикта от ${model}: stop_reason=${res.stop_reason}`);
  }
  const text = res.content.filter((b) => b.type === 'text').at(-1)?.text;
  if (!text) throw new Error('Пустой ответ модели');
  return JSON.parse(text) as ReviewerVerdict;
}
