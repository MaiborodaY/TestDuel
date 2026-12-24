// Request shape and response parsing against a local HTTP server instead of Anthropic.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { callReviewer, systemPrompt, userPrompt } from '../src/reviewer-claude.ts';
import { markedReview, reviewMarks } from './helpers.ts';

const verdict = { phase: 'code_review', verdict: 'approve', summary: 'ok', findings: [] };
const reply = (stop_reason: string, content: unknown[]) => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'stub', stop_reason, stop_sequence: null, content,
  usage: { input_tokens: 1, output_tokens: 1 },
});
const good = reply('end_turn', [
  { type: 'thinking', thinking: '', signature: 's' },
  { type: 'text', text: JSON.stringify(verdict), citations: null },
]);

let replies: unknown[] = [];
let requests: any[] = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push(JSON.parse(body));
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(replies.shift()));
});

before(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = 'fake';
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { replies = []; requests = []; });

const call = () => callReviewer({ phase: 'code_review', target: 'src/math.ts', targetSource: '', testCode: '', rules: '', model: 'stub' });

test('request without forced tool use, the verdict is read after the thinking block', async () => {
  replies = [good];
  assert.deepEqual(await call(), verdict);
  assert.equal(requests[0].tool_choice, undefined);
  assert.equal(requests[0].tools, undefined);
  assert.equal(requests[0].output_config.format.type, 'json_schema');
  assert.ok(requests[0].max_tokens >= 16000);
});

test('everything the review prompt is built from reaches the request', async () => {
  replies = [good, good, good];
  await callReviewer(markedReview());
  const sent = `${requests[0].system}\n${requests[0].messages[0].content}`;
  for (const mark of reviewMarks) assert.ok(sent.includes(mark), `${mark} is missing from the request`);
  assert.equal(requests[0].system, systemPrompt('RULES-MARK'));
  assert.equal(requests[0].messages[0].content, userPrompt(markedReview()));

  // after approval the approved variant is sent as well as the one the previous review looked at
  const afterApproval = { ...markedReview(), approved: { test: 'APPROVED-MARK', findings: [] } };
  await callReviewer(afterApproval);
  assert.ok(requests[1].messages[0].content.includes('APPROVED-MARK'));
  assert.ok(requests[1].messages[0].content.includes('PREVIOUS-MARK'));
  assert.equal(requests[1].messages[0].content, userPrompt(afterApproval));

  // a plan review is a different request, not the code review under another name
  await callReviewer({ ...markedReview(), phase: 'plan_review' });
  assert.equal(requests[2].messages[0].content, userPrompt({ ...markedReview(), phase: 'plan_review' }));
  assert.match(requests[2].messages[0].content, /phase="plan_review"/);
});

test('schema_enforcement_failed is retried once', async () => {
  replies = [reply('schema_enforcement_failed', []), good];
  assert.deepEqual(await call(), verdict);
  assert.equal(requests.length, 2);
});

test('a truncated response and a refusal are errors, not a verdict', async () => {
  replies = [reply('max_tokens', [{ type: 'text', text: '{"verdict":"appr', citations: null }]), reply('refusal', [])];
  await assert.rejects(call(), /stop_reason=max_tokens/);
  await assert.rejects(call(), /stop_reason=refusal/);
});
