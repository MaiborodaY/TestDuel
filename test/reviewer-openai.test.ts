// Request shape and response parsing with fetch replaced: no request leaves the machine.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { systemPrompt, userPrompt } from '../src/reviewer-claude.ts';
import { callReviewer } from '../src/reviewer-openai.ts';
import { markedReview, reviewMarks } from './helpers.ts';

const verdict = { phase: 'code_review', verdict: 'approve', summary: 'ok', findings: [] };
const realFetch = globalThis.fetch;
let requests: { url: string; authorization: string; body: any }[] = [];
let answer: { status: number; message: Record<string, unknown> };

beforeEach(() => {
  requests = [];
  answer = { status: 200, message: { content: JSON.stringify(verdict) } };
  process.env.OPENAI_API_KEY = 'fake';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), authorization: (init?.headers as Record<string, string>).Authorization, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ choices: [{ message: answer.message }] }), { status: answer.status });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

test('everything the review prompt is built from reaches the request', async () => {
  assert.deepEqual(await callReviewer(markedReview()), verdict);
  const [request] = requests;
  assert.equal(request.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(request.authorization, 'Bearer fake');
  assert.equal(request.body.model, 'stub');
  assert.deepEqual(request.body.messages.map((m: { role: string }) => m.role), ['system', 'user']);
  assert.equal(request.body.response_format.json_schema.strict, true);
  const sent = request.body.messages.map((m: { content: string }) => m.content).join('\n');
  for (const mark of reviewMarks) assert.ok(sent.includes(mark), `${mark} is missing from the request`);
  // this module lists the parts of the request itself: the text must be the one the other reviewer sends
  assert.equal(request.body.messages[0].content, systemPrompt('RULES-MARK'));
  assert.equal(request.body.messages[1].content, userPrompt(markedReview()));

  // after approval the approved variant is sent as well as the one the previous review looked at
  const afterApproval = { ...markedReview(), approved: { test: 'APPROVED-MARK', findings: [] } };
  await callReviewer(afterApproval);
  assert.ok(requests[1].body.messages[1].content.includes('APPROVED-MARK'));
  assert.ok(requests[1].body.messages[1].content.includes('PREVIOUS-MARK'));
  assert.equal(requests[1].body.messages[1].content, userPrompt(afterApproval));

  // a plan review is a different request, not the code review under another name
  await callReviewer({ ...markedReview(), phase: 'plan_review' });
  assert.equal(requests[2].body.messages[1].content, userPrompt({ ...markedReview(), phase: 'plan_review' }));
  assert.match(requests[2].body.messages[1].content, /phase="plan_review"/);
});

test('a refusal, an empty answer and an HTTP error are errors, not a verdict', async () => {
  answer.message = { refusal: 'cannot help with that' };
  await assert.rejects(callReviewer(markedReview()), /Model refused: cannot help with that/);
  answer.message = { content: '' };
  await assert.rejects(callReviewer(markedReview()), /Empty model response/);
  answer = { status: 429, message: {} };
  await assert.rejects(callReviewer(markedReview()), /OpenAI 429/);
});
