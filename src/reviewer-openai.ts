// TestDuel — reviewer on OpenAI (ONLY for trying things out without an Anthropic key).
//
// ⚠️ Breaks the cross-model idea (the writer and the reviewer may be the same vendor).
// Use only for trial runs; in real use reviewer = Anthropic (reviewer-claude.ts).
import { REVIEWER_SCHEMA, systemPrompt, userPrompt } from './reviewer-claude.ts';
import type { ReviewerVerdict, CallReviewerOptions } from './types.ts';

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Environment variable ${name} is not set.`);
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
  previousTest,
  approved,
  model = process.env.OPENAI_REVIEWER_MODEL || process.env.OPENAI_WRITER_MODEL,
}: CallReviewerOptions): Promise<ReviewerVerdict> {
  const apiKey = requireEnv('OPENAI_API_KEY');
  if (!model) throw new Error('Model is not set: export OPENAI_REVIEWER_MODEL=<id> (or OPENAI_WRITER_MODEL).');

  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt(rules) },
      { role: 'user', content: userPrompt({ phase, target, targetSource, testCode, runResult, context, suspectedDefects, writerObjections, previousFindings, previousTest, approved }) },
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
  if (msg?.refusal) throw new Error(`Model refused: ${msg.refusal}`);
  if (!msg?.content) throw new Error('Empty model response');
  return JSON.parse(msg.content) as ReviewerVerdict;
}
