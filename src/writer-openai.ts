// TestDuel — GPT writer (OpenAI). Built-in fetch, Structured Outputs (JSON Schema, strict).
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
  if (!v) throw new Error(`Environment variable ${name} is not set.`);
  return v;
}

export function systemPrompt(rules: string): string {
  return [
    'You are a test engineer in the TestDuel system. You write Vitest tests (TypeScript) for a single target module.',
    '',
    'Rules (follow them strictly):',
    rules,
    '',
    'Modes:',
    '- phase="plan": return only test_intent (behavior, cases, assertions). files=[], response_to_findings=[].',
    '- phase="code": return files=[{path, operation:"upsert", content}] with the complete test file; test_intent=null.',
    '  If a reviewer verdict is given, fill in response_to_findings: accept/reject + rationale + action for each finding.',
    '',
    'A failing test. If the test is wrong, fix it. But if the test is right by the contract (JSDoc, types, names, what callers',
    'rely on) and the code behaves differently, do NOT adjust the expectation to the actual behavior. Remove that test from the file and describe it',
    'in suspected_defects: title; test_name (the test name as in the failure report); contract (what in the contract you rely on);',
    'observed (what the code actually does); test_code (the code of the removed test). A human will decide. Otherwise suspected_defects=[].',
    '',
    'Create only the one named test file; existing files are not changed. Derive expected values from the contract,',
    'not from the implementation. Write test code, test names and comments in English.',
    'The goal is meaningful tests that fail when the behavior breaks, not inflating coverage with empty tests.',
    'Answer strictly in JSON matching the given schema.',
  ].join('\n');
}

type UserPromptArgs = Pick<CallWriterOptions, 'phase' | 'target' | 'targetSource' | 'currentTest' | 'verdict' | 'plan' | 'planFindings' | 'testPath' | 'context'>;

export function userPrompt({ phase, target, targetSource, currentTest, verdict, plan = null, planFindings = [], testPath = defaultTestPath(target), context }: UserPromptArgs): string {
  const importName = './' + (target.split('/').pop() ?? target).replace(/\.[cm]?[jt]sx?$/, '');
  let p = `TARGET: ${target}\n\nTarget source:\n\`\`\`ts\n${targetSource}\n\`\`\`\n\n`;
  if (context) p += `${context}\n\n`;
  if (phase === 'plan') {
    p += 'PLAN mode. Produce a test_intent for the public behavior of the module: happy path, edge cases and error cases.';
    if (context) p += ' Do not repeat what the existing tests already check.';
  } else {
    p += context
      ? `CODE mode. Put the test in "${testPath}"; see the repository context for where to import from.`
      : `CODE mode. Put the test in "${testPath}", importing from "${importName}".`;
    if (currentTest) p += `\n\nCurrent test:\n\`\`\`ts\n${currentTest}\n\`\`\``;
    if (verdict) {
      p += `\n\nReviewer verdict: respond to each finding (accept/reject + rationale + action) and update the test:\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``;
    } else {
      // the plan and its review are already paid for: the first test is written from them, not from scratch
      if (plan) p += `\n\nYour test plan (test_intent); write the test from it:\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\``;
      if (planFindings.length > 0) {
        p += `\n\nReviewer findings on the plan; take them into account in the test:\n${planFindings.map((f) => `- (${f.severity}) ${f.issue}${f.suggestion ? ` Suggestion: ${f.suggestion}` : ''}`).join('\n')}`;
      }
      p += '\n\nThis is the first draft: response_to_findings=[].';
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
  if (!model) throw new Error('Model is not set: export OPENAI_WRITER_MODEL=<id>');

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
  if (msg?.refusal) throw new Error(`Model refused: ${msg.refusal}`);
  if (!msg?.content) throw new Error('Empty model response');
  return JSON.parse(msg.content) as WriterOutput;
}
