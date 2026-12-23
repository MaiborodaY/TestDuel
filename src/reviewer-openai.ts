// TestDuel — reviewer на OpenAI (ТОЛЬКО для теста без ключа Anthropic).
//
// ⚠️ Ломает кросс-модельную идею (writer и reviewer могут быть одним вендором).
// Использовать только для обкатки; в реале reviewer = Anthropic (reviewer-claude.ts).
import { REVIEWER_SCHEMA, systemPrompt, userPrompt } from './reviewer-claude.ts';
import type { ReviewerVerdict, CallReviewerOptions } from './types.ts';

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Не задана переменная окружения ${name}.`);
  return v;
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
  model = process.env.OPENAI_REVIEWER_MODEL || process.env.OPENAI_WRITER_MODEL,
}: CallReviewerOptions): Promise<ReviewerVerdict> {
  const apiKey = requireEnv('OPENAI_API_KEY');
  if (!model) throw new Error('Не задана модель: export OPENAI_REVIEWER_MODEL=<id> (или OPENAI_WRITER_MODEL).');

  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt(rules) },
      { role: 'user', content: userPrompt({ phase, target, targetSource, testCode, runResult, context, suspectedDefects, writerObjections, previousFindings, approved }) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'reviewer_output', strict: true, schema: REVIEWER_SCHEMA },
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
  return JSON.parse(msg.content) as ReviewerVerdict;
}
