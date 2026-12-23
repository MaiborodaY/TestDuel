// TestDuel — GPT-writer (OpenAI). Встроенный fetch, Structured Outputs (JSON Schema, strict).
// Env: OPENAI_API_KEY, OPENAI_WRITER_MODEL.
import { defaultTestPath } from './gates.ts';
import type { WriterOutput, CallWriterOptions } from './types.ts';

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

const WRITER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['phase', 'target', 'test_intent', 'response_to_findings', 'files', 'suspected_defects'],
  properties: {
    phase: { type: 'string', enum: ['plan', 'code'] },
    target: { type: 'string' },
    test_intent: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['behavior', 'cases', 'assertions'],
      properties: {
        behavior: { type: 'string' },
        cases: { type: 'array', items: { type: 'string' } },
        assertions: { type: 'array', items: { type: 'string' } },
      },
    },
    response_to_findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['finding_id', 'stance', 'rationale', 'action'],
        properties: {
          finding_id: { type: 'string' },
          stance: { type: 'string', enum: ['accept', 'reject'] },
          rationale: { type: 'string' },
          action: { type: 'string' },
        },
      },
    },
    files: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'operation', 'content'],
        properties: {
          path: { type: 'string' },
          operation: { type: 'string', enum: ['upsert'] },
          content: { type: 'string' },
        },
      },
    },
    suspected_defects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'test_name', 'contract', 'observed', 'test_code'],
        properties: {
          title: { type: 'string' },
          test_name: { type: 'string' },
          contract: { type: 'string' },
          observed: { type: 'string' },
          test_code: { type: 'string' },
        },
      },
    },
  },
};

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Не задана переменная окружения ${name}.`);
  return v;
}

export function systemPrompt(rules: string): string {
  return [
    'Ты — инженер по тестам в системе TestDuel. Пишешь Vitest-тесты (TypeScript) для одного target-модуля.',
    '',
    'Правила (соблюдай строго):',
    rules,
    '',
    'Режимы:',
    '- phase="plan": верни только test_intent (behavior, cases, assertions). files=[], response_to_findings=[].',
    '- phase="code": верни files=[{path, operation:"upsert", content}] — полный тест-файл; test_intent=null.',
    '  Если дан вердикт ревьюера — заполни response_to_findings: по каждому finding accept/reject + rationale + action.',
    '',
    'Упавший тест. Если ошибся тест — исправь его. Если же тест верен по контракту (JSDoc, типы, имена, то, на что опираются',
    'вызывающие), а код ведёт себя иначе — НЕ подгоняй ожидание под фактическое поведение. Убери этот тест из файла и опиши его',
    'в suspected_defects: title; test_name (имя теста, как в отчёте о падении); contract (на что в контракте опираешься);',
    'observed (что код делает на самом деле); test_code (код убранного теста). Решение примет человек. Иначе suspected_defects=[].',
    '',
    'Создавай только один указанный тест-файл; существующие файлы не изменяются. Ожидаемые значения выводи из контракта,',
    'а не из реализации. Код тестов, имена тестов и комментарии — на английском.',
    'Цель — осмысленные тесты, которые упадут при поломке поведения, а не накрутка coverage пустышками.',
    'Отвечай строго в JSON по заданной схеме.',
  ].join('\n');
}

type UserPromptArgs = Pick<CallWriterOptions, 'phase' | 'target' | 'targetSource' | 'currentTest' | 'verdict' | 'plan' | 'planFindings' | 'testPath' | 'context'>;

export function userPrompt({ phase, target, targetSource, currentTest, verdict, plan = null, planFindings = [], testPath = defaultTestPath(target), context }: UserPromptArgs): string {
  const importName = './' + (target.split('/').pop() ?? target).replace(/\.[cm]?[jt]sx?$/, '');
  let p = `TARGET: ${target}\n\nИсходник target:\n\`\`\`ts\n${targetSource}\n\`\`\`\n\n`;
  if (context) p += `${context}\n\n`;
  if (phase === 'plan') {
    p += 'Режим PLAN. Сформируй test_intent для публичного поведения модуля: happy path, краевые и ошибочные кейсы.';
    if (context) p += ' Не повторяй то, что уже проверяют существующие тесты.';
  } else {
    p += context
      ? `Режим CODE. Тест положи в "${testPath}"; откуда импортировать — см. контекст репозитория.`
      : `Режим CODE. Тест положи в "${testPath}", импортируя из "${importName}".`;
    if (currentTest) p += `\n\nТекущий тест:\n\`\`\`ts\n${currentTest}\n\`\`\``;
    if (verdict) {
      p += `\n\nВердикт ревьюера — ответь по каждому finding (accept/reject + rationale + action) и обнови тест:\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``;
    } else {
      // план и его ревью уже оплачены: первый тест пишется по ним, а не с нуля
      if (plan) p += `\n\nТвой план теста (test_intent) — пиши по нему:\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\``;
      if (planFindings.length > 0) {
        p += `\n\nЗамечания ревьюера к плану — учти их в тесте:\n${planFindings.map((f) => `- (${f.severity}) ${f.issue}${f.suggestion ? ` Предложение: ${f.suggestion}` : ''}`).join('\n')}`;
      }
      p += '\n\nЭто первый драфт: response_to_findings=[].';
    }
  }
  return p;
}

export async function callWriter({
  phase,
  target,
  targetSource,
  rules,
  currentTest = null,
  verdict = null,
  plan = null,
  planFindings = [],
  testPath,
  context,
  model = process.env.OPENAI_WRITER_MODEL,
}: CallWriterOptions): Promise<WriterOutput> {
  const apiKey = requireEnv('OPENAI_API_KEY');
  if (!model) throw new Error('Не задана модель: export OPENAI_WRITER_MODEL=<id>');

  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt(rules) },
      { role: 'user', content: userPrompt({ phase, target, targetSource, currentTest, verdict, plan, planFindings, testPath, context }) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'writer_output', strict: true, schema: WRITER_SCHEMA },
    },
  };

  const res = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text()}`);

  const data: any = await res.json();
  const msg = data.choices?.[0]?.message;
  if (msg?.refusal) throw new Error(`Модель отказалась: ${msg.refusal}`);
  if (!msg?.content) throw new Error('Пустой ответ модели');
  return JSON.parse(msg.content) as WriterOutput;
}
