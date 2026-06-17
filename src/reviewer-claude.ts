// TestDuel — Claude-reviewer (Anthropic). Встроенный fetch, schema-conformance через forced tool use.
// Env: ANTHROPIC_API_KEY, ANTHROPIC_REVIEWER_MODEL.
import type { ReviewerVerdict, CallReviewerOptions, RunResult } from './types.ts';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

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

function evidencePack(runResult: RunResult | null | undefined): string {
  if (!runResult) return '(run_result отсутствует)';
  const cov = runResult.coverage;
  const survivors = (runResult.mutation?.survivors ?? [])
    .map((s) => `survived_mutant: ${s.mutator} @ ${s.location} (${s.status})`)
    .join('\n') || '(выживших мутантов нет)';
  return [
    `tests_pass: ${runResult.tests_pass}`,
    `flaky: ${runResult.flaky}`,
    `coverage (для понимания; в findings числа НЕ выводи): line ${cov?.target_line}, branch ${cov?.target_branch}, funcs ${cov?.target_funcs}`,
    `mutation: killed ${runResult.mutation?.killed}, survived ${runResult.mutation?.survived}, no_coverage ${runResult.mutation?.no_coverage}`,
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
    'Верни результат строго через инструмент submit_review.',
  ].join('\n');
}

interface ReviewerPromptArgs {
  phase: 'plan_review' | 'code_review';
  target: string;
  targetSource: string;
  testCode: string;
  runResult?: RunResult | null;
}

export function userPrompt({ phase, target, targetSource, testCode, runResult }: ReviewerPromptArgs): string {
  if (phase === 'plan_review') {
    return [
      `TARGET: ${target}`,
      '',
      `Исходник:\n\`\`\`ts\n${targetSource}\n\`\`\``,
      '',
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
    `Тест на ревью:\n\`\`\`ts\n${testCode}\n\`\`\``,
    '',
    `Факты из прогона (run_result):\n${evidencePack(runResult)}`,
    '',
    'Проверь тест по правилам. Верни verdict + findings (с evidence). phase="code_review".',
  ].join('\n');
}

export async function callReviewer({
  phase,
  target,
  targetSource,
  testCode,
  runResult = null,
  rules,
  model = process.env.ANTHROPIC_REVIEWER_MODEL,
  maxTokens = 2000,
}: CallReviewerOptions): Promise<ReviewerVerdict> {
  const apiKey = requireEnv('ANTHROPIC_API_KEY');
  if (!model) throw new Error('Не задана модель: export ANTHROPIC_REVIEWER_MODEL=<id>');

  const body = {
    model,
    max_tokens: maxTokens,
    system: systemPrompt(rules),
    messages: [{ role: 'user', content: userPrompt({ phase, target, targetSource, testCode, runResult }) }],
    tools: [{ name: 'submit_review', description: 'Вернуть вердикт ревью строго по схеме TestDuel.', input_schema: REVIEWER_SCHEMA }],
    tool_choice: { type: 'tool', name: 'submit_review' },
  };

  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);

  const data: any = await res.json();
  const toolUse = (data.content || []).find((c: any) => c.type === 'tool_use' && c.name === 'submit_review');
  if (!toolUse) throw new Error('Модель не вернула tool_use submit_review: ' + JSON.stringify(data).slice(0, 500));
  return toolUse.input as ReviewerVerdict;
}
