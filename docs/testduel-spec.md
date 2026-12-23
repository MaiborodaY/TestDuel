# TestDuel — MVP specification v0.2

**What it is:** a local orchestrator in which two different LLMs (a GPT writer and a Claude reviewer) write and cross-validate automated tests for a JS/TS project in a loop. The final arbiter is a real test run, not a model's opinion.
**Version:** 0.2 · **`generated_at`:** filled in automatically at runtime (we do not hardcode the date).
**Status:** your validation and v0.1 have been merged into one final plan.

---

## 0. What changed since v0.1 (and why)

Your validation was accepted almost in full. Here is the verdict on each point:

| Change | Verdict | What was done in v0.2 |
|---|---|---|
| Stryker not on every round | ✅ correct | staged gates: fast on every round, Stryker only on candidate-final (§4, §6) |
| No absolute 90/80 per unit | ✅ correct | coverage by **delta on the target**, not globally (§6) |
| Objective gates are computed by the orchestrator, not Claude | ✅✅ key point | Claude **no longer returns metrics**, only `evidence`; the truth is in `run_result` (§5) |
| `approve` + `major` contradict each other | ✅ correct | invariant: `blocker/major>0 → request_changes`, validated by the orchestrator (§5.3) |
| Custom-mutant tie-breaker is not MVP | ✅ agreed | we use the **already surviving** mutants from Stryker; mutant synthesis → roadmap (§7, §12) |
| Plan-first is needed | ✅ correct | a "plan → plan review" phase before any code (§4) |

Plus my own additions on top of your review:

1. **Flaky gate.** The fast run executes the targeted tests **twice**; a discrepancy → reject. It is cheap and catches non-determinism before any argument starts.
2. **Static gates come from ESLint, not hand-written code.** `no .only / no skip / no empty assertions` are ready-made `eslint-plugin-vitest` rules (`no-focused-tests`, `no-disabled-tests`, `expect-expect`). We do not write our own AST parser.
3. **Coverage delta is an anti-regression check, not a quality metric.** If the target has no tests yet, baseline = 0 and `delta ≥ 0` passes trivially. Therefore **the real quality gate is the mutation score on the target**, and the delta only guards against things getting worse.
4. **Models come only from config.** We do not hardcode `gpt-5.5` / `claude-opus-4`: model version lines change. At setup we check the current IDs and put them into `testduel.config.yaml` (model resolver).
5. **Date.** A small item from your review: we do not hardcode it — `generated_at` is set at runtime.

---

## 1. Goal and scope

Automatically cover JS/TS code with high-quality tests through a dialogue between two models, where the runner decides the facts.

**In MVP scope:**

```text
JS/TS project · Vitest · local repository
one target file at a time
no production code changes (writer touches only test files)
no GitHub · no Docker · no UI
```

**Out of scope (→ roadmap §12):** multi-file/whole repository, GitHub PR, Docker sandbox, web dashboard, role swapping, synthesis of custom mutants.

---

## 2. Key principle: an objective judge

> Two LLMs arguing with each other can easily reach an agreement that is wrong. So the source of truth about facts is the **orchestrator + code runner, not the model.**

| Who judges | What is assessed | How it is measured |
|---|---|---|
| **Orchestrator + Runner (objective)** | Do the tests pass? Is production code intact? Did coverage grow? Do the tests catch bugs? | vitest, eslint, coverage delta, **mutation score** (Stryker) |
| **Two LLMs (subjective)** | Readability, meaningfulness of assertions, completeness of cases, over-mocking, flakiness risks | argument by rubric + references to `evidence` |

**Mutation testing is the heart of the objective part.** Stryker breaks the source (changes `>`→`>=`, inverts conditions, deletes lines) and checks whether a test fails. A surviving mutant = uncovered behavior. This filters out hollow tests (`toBeDefined()` on everything) that produce coverage but validate nothing.

**Hard rule of v0.2:** Claude **does not report numbers** (coverage/mutation). It only refers to `evidence` (for example `survived_mutant:M3`). The numbers themselves are computed by `sandbox.js` and stored in `run_result`. This removes the risk of hallucinated metrics and makes model agreement secondary to the facts.

---

## 3. Architecture and components

```
                    ┌─────────────────────────────────────────────┐
                    │                 ORCHESTRATOR                  │
                    │  state machine (not an LLM): phases, rounds,  │
                    │  invariant validation, gate computation,      │
                    │  the single source of truth for metrics       │
                    └────┬──────────────┬──────────────┬───────────┘
            plan/code    │    review     │     run      │
                         ▼               ▼              ▼
                ┌─────────────┐  ┌──────────────┐  ┌──────────────────┐
                │ writer-     │  │ reviewer-    │  │     sandbox      │
                │ openai.js   │  │ claude.js    │  │ vitest · eslint  │
                │ (2 modes:   │  │ (2 modes:    │  │ coverage·stryker │
                │ plan/code)  │  │ plan/code)   │  │ → run_result     │
                └─────────────┘  └──────────────┘  └──────────────────┘
```

Modules (see the structure in §9):

- **orchestrator.js** — the §4 loop, validation of the §5.3 invariant, gate calls.
- **sandbox.js** — copies the project to a temp directory, applies the test file, runs vitest/eslint/coverage/stryker, parses the output into `run_result`. **The only component that produces numbers.**
- **gates.js** — the deterministic checks of §6 + the tie-breaker of §7.
- **writer-openai.js / reviewer-claude.js** — API wrappers with structured output (JSON Schema).
- **schemas.js** — zod schemas for writer/reviewer/run_result (we validate model responses).
- **context-builder.js** — assembles the minimal context for each call (target code + current test + short run_result), without the whole repository.

---

## 4. Loop protocol (v0.2)

One target at a time. Plan-first, then a code loop with staged gates.

```text
for target (MVP: set manually, e.g. src/math.ts):

  0. BASELINE
     run = Sandbox.fast(target)            # is the project green BEFORE AI? otherwise stop.

  1. PLAN  (cheap, no code)
     plan = GPT.plan(target, rules)        # intent: behavior, cases, assertions
     pv   = Claude.reviewPlan(plan, rules)
     while pv == request_changes and planRound < max_plan_rounds:
         plan = GPT.replan(pv); pv = Claude.reviewPlan(plan, rules)

  2. CODE-LOOP
     test = GPT.writeTest(target, plan, rules)
     round = 0
     loop:
        # --- fast gates (every round, cheap) ---
        run = Sandbox.fast(target, test)   # vitest targeted ×2 (flaky) + eslint static
        if not run.tests_pass or not run.static_ok:
            test = GPT.fix(run); round++; continue   # objective failure → no argument needed

        # --- subjective review (on green) ---
        verdict = Claude.reviewCode(target, test, run, rules)   # NO numbers, only evidence
        Orchestrator.validateInvariant(verdict)                 # major ⇒ request_changes

        if verdict == approve:
            # --- candidate-final gates (expensive, only here) ---
            cand = Sandbox.candidateFinal(target, test)  # coverage-delta + targeted Stryker
            if Gates.pass(cand):
                commit(test); break                       # ✅ CONSENSUS
            else:
                # the model said OK but the facts say no: the orchestrator creates findings itself
                verdict = Gates.findingsFrom(cand)        # from survived mutants / coverage gaps

        round++
        if round >= max_rounds: tiebreak(target, test, run, verdict); break
        reply   = GPT.respond(verdict)         # for each finding: accept / reject+rationale
        if reply has reject:
            verdict = Claude.reconsider(reply) # concedes (withdraws) or holds its ground
        test = reply.files ?? test
```

Why this way:

- **Plan-first** cuts off a bad direction before any code is generated — the cheapest filter.
- **Stryker only on candidate-final** — mutation testing is expensive; we do not run it on every small edit.
- **An objective failure is not argued about.** If the tests are red / there is a `.only` / there are no assertions, that is not a subject for discussion; the writer fixes it right away.
- **If Claude approves but the gates are red**, the orchestrator itself synthesizes findings from surviving mutants and coverage gaps. The runner holds the truth, not the agreement of the models.

---

## 5. Message format (JSON schemas)

Strict structured output is mandatory. Both models are called with a JSON Schema (OpenAI Structured Outputs; Anthropic strict tool use), and responses are additionally validated with zod in `schemas.js`.

### 5.1 Writer output (GPT → orchestrator)

Phase `plan`:

```json
{
  "phase": "plan",
  "target": "src/math.ts",
  "test_intent": {
    "behavior": "sum returns correct total; clamp bounds a value to [min,max]",
    "cases": ["positive numbers", "negative numbers", "empty array", "below min", "above max", "in range"],
    "assertions": ["exact returned number"]
  },
  "response_to_findings": [],
  "files": []
}
```

Phase `code` (initial generation or a fix):

```json
{
  "phase": "code",
  "target": "src/math.ts",
  "test_intent": null,
  "response_to_findings": [
    {
      "finding_id": "F1",
      "stance": "accept",
      "rationale": "Negative-number case was indeed missing.",
      "action": "Added it('handles negatives') asserting sum([-1,-2]) === -3."
    },
    {
      "finding_id": "F2",
      "stance": "reject",
      "rationale": "Targets an internal cache (implementation detail); test would be brittle and violates no-impl-details.",
      "action": "No change."
    }
  ],
  "files": [
    {
      "path": "src/math.test.ts",
      "operation": "upsert",
      "content": "import { describe, it, expect } from 'vitest';\nimport { sum } from './math';\n// ..."
    }
  ]
}
```

- `phase`: `"plan"` | `"code"` — the orchestrator routes by phase.
- `files[].operation`: `"upsert"`; `files[].path` must fall within allowed-paths (`*.test.ts`, `*.spec.ts`, `test-utils/**`). Otherwise the orchestrator rejects it (protection of production code).
- `response_to_findings` is empty on the first generation; it is filled in when replying to a verdict.

### 5.2 Reviewer output (Claude → orchestrator) — no metrics

```json
{
  "phase": "code_review",
  "verdict": "request_changes",
  "summary": "Happy path covered; the negative-number branch is unproven.",
  "findings": [
    {
      "id": "F1",
      "severity": "major",
      "rule": "edge-cases",
      "location": "src/math.test.ts:12",
      "issue": "No test proves negative numbers are summed correctly.",
      "evidence": ["survived_mutant:M3", "coverage:branch_missing:src/math.ts:7"],
      "suggestion": "Add sum([-1,-2]) === -3."
    }
  ]
}
```

- `phase`: `"plan_review"` | `"code_review"`.
- `verdict`: `"approve"` | `"request_changes"`.
- `severity`: `"blocker"` | `"major"` | `"minor"` | `"nit"`.
- **There is no field with numbers.** There is only `evidence` — references to facts from `run_result` (surviving mutants, uncovered branches). Claude interprets the facts but is not their source.

### 5.3 Verdict invariant (validated by the orchestrator)

```text
count(severity in {blocker, major}) > 0   ⇒  verdict == "request_changes"
findings all in {minor, nit} (or empty)   ⇒  verdict == "approve" allowed
```

If the model sends `approve` with a `major`, the orchestrator **does not trust the text** and reinterprets it as `request_changes` (or asks for it to be reformatted). Consistency is not left to the model's conscience.

### 5.4 run_result (produced ONLY by sandbox.js)

```json
{
  "target": "src/math.ts",
  "round": 2,
  "stage": "candidate_final",
  "tests_pass": true,
  "flaky": false,
  "static_ok": true,
  "static": {
    "no_focused_tests": true,
    "no_skipped_tests": true,
    "no_empty_assertions": true,
    "no_production_changes": true
  },
  "coverage": { "target_line": 0.95, "target_branch": 0.88, "line_delta": 0.30, "branch_delta": 0.25 },
  "mutation": { "mode": "target_file", "score": 0.80, "survived": ["M3", "M7"] }
}
```

This is the only carrier of truth about the numbers. Model verdicts are only checked against it.

---

## 6. Objective gates (staged)

Computed by `gates.js` from `run_result`. The cheap ones run every round, the expensive ones only on candidate-final.

| Gate | Stage | Default | Purpose |
|---|---|---|---|
| `tests_pass` | fast (×2) | true | basic correctness |
| `flaky_check` | fast | runs:2, must_match | determinism |
| `no_focused_or_skipped_tests` | fast | true | via `eslint-plugin-vitest` |
| `no_empty_assertions` | fast | true | `expect-expect` |
| `no_production_changes` | fast | true | diff only within allowed-paths |
| `coverage.target_delta` | candidate-final | line ≥ 0, branch ≥ 0 | anti-regression on the target |
| `mutation.min_score` | candidate-final | 0.70 (target_file) | **real test quality** |

```yaml
gates:
  tests_pass: true
  no_production_changes: true
  no_focused_or_skipped_tests: true
  no_empty_assertions: true
  flaky_check: { runs: 2, must_match: true }

  coverage:
    mode: target_delta          # not a global 90%, but an improvement of the specific file
    min_line_delta: 0
    min_branch_delta: 0

  mutation:
    mode: target_file           # Stryker `mutate` is limited to the target file
    min_score: 0.70
    run_only_on_candidate_final: true
    enforcement: warning        # MVP: warning first, after calibration → blocking

  review:
    allow_minor_nits: true
    block_on: ["blocker", "major"]
```

`mutation.enforcement: warning` at the start, so that the MVP does not fail until the threshold has been calibrated; later we switch to `blocking`.

### 6.3 Lesson from the runs (M0–M5): a mutant's "equivalence" cannot be asserted by eye

On `sample-project`, both by hand (M0) and with a weak model (M3), the test gave **coverage 100%, mutation 83%** — two `EqualityOperator` mutants in `clamp` survived (`<`→`<=`, `>`→`>=`). We (and this spec) hastily called them "equivalent": the reasoning was that with `min ≤ max`, the behavior at the point `value == min/max` is the same.

**This turned out to be wrong.** At M5 the writer (even nano) raised mutation to **100%**, killing them legitimately and within the contract — with a signed-zero test: for `clamp(-0, 0, 0)`, `-0` lies in the range `[0,0]`, the original returns `value` (`-0`), while the `<=`/`>=` mutant returns `min`/`max` (`+0`); `Object.is(-0, +0) === false` → the mutant is killed. This is a **real (if tiny) deviation**, not an equivalent.

Conclusions for the design:

1. **A mutant's "equivalence" is almost impossible to assert reliably by eye** (akin to the halting problem). The authority is the runner, not reasoning (including mine in this spec): the machine found a killer where a human had written the mutant off as "equivalent".
2. **The mutation gate is still `warning`, not a hard 100%** — true equivalents exist (and cannot be killed), but a survivor must not be hastily written off as "equivalent"; disputed cases go to a human.
3. **A fine line with the contract.** The `-0` test is legitimate (the input is in range), but it pins down behavior that the JSDoc says nothing about (signed zero) — a slight over-specification. Whether "we care about `-0`" is a question for the contract.
4. **v8 branch coverage lies:** in M1, with `clamp` uncovered, v8 showed `branch: 100%`. Rely on line delta + mutation, not branch; if branch-level accuracy is needed → the `istanbul` provider.

> Practical takeaway: `survived` ≠ automatically "equivalent". A survivor is the question "should this behavior be pinned by the contract?"; a human decides disputed cases. (`survived` and `no_coverage` are different signals; both count as not detected in the score.)

---

## 7. Exit conditions and tie-breaker

**Consensus (normal exit):**

```text
verdict == approve
  AND tests_pass AND static_ok AND not flaky
  AND coverage delta gates passed
  AND mutation.score >= min_score (or enforcement=warning)
```

Model agreement is **necessary but not sufficient** — the gates have the final say.

**Tie-breaker (no consensus within `max_rounds`):**

1. All disputed points are subjective **and** the objective gates passed → accept, log the disagreement as a warning.
2. The dispute is objective ("case not covered" vs "covered") → look at the **already surviving mutants** in the Stryker report (scope = target). A mutant for the disputed behavior survived → the reviewer is right; it was killed → the writer is right. The report decides, not rhetoric.
3. Otherwise → escalate to a human: save the transcript + both verdicts + `run_result`.

> Synthesizing a custom mutant for a specific dispute is a strong idea, but it is **v1.1** (§12). For the MVP, the mutants Stryker generates anyway are enough.

### 7.1 The contract is the source of truth (disputes about fact vs about intent)

A survived mutant or an uncovered branch is a "real gap" only if closing it **is required by the contract** of the code under test (its requirements / JSDoc / types). Without a contract the reviewer guesses and goes to extremes: either misses important things or demands junk tests. That is why the contract **is passed to both models** as the yardstick (in the MVP, via `targetSource`: the JSDoc and types are directly visible).

Two types of dispute:

1. **About fact** ("is case X covered?") — objective: the runner/mutation testing decides, no human needed.
2. **About intent** ("SHOULD X be tested at all?") — concerns the contract: the contract decides; if it is silent/ambiguous → **a human** (tie-breaker item 3).

**Source of the contract:** in the MVP, the target itself (JSDoc + types). Roadmap: a separate contract/requirements file per target, or an "extract the contract" step before the loop.

> Example (M0–M4): the two `EqualityOperator` mutants of `clamp` are equivalent **under the contract `min ≤ max`** — by the contract there is no need to kill them. The contract is recorded in the JSDoc of `clamp` (precondition `min ≤ max`; `NaN` passthrough), and both models read it straight from the source.

---

## 8. Rules (rubrics) — the "constitution"

Shared by both models, versioned in `rules/`.

### 8.1 Writer — writing tests (Vitest, JS/TS)

1. **AAA structure**, one checked idea per `it()`.
2. **Behavior, not implementation** — the public contract, not private functions/internal calls.
3. **Meaningful assertions** — concrete values/errors; the test fails if the behavior breaks.
4. **Case coverage** — happy path; edge cases (`[]`, `null/undefined`, 0, boundaries); error cases (`toThrow`).
5. **Determinism** — mock time/random/network/fs (`vi.mock`, `vi.useFakeTimers`).
6. **Isolation** — no shared state; reset in `beforeEach`.
7. **No logic in tests** — no `if/for` that repeats the code.
8. **No over-mocking** — do not mock the subject under test.
9. **Naming** — describes the behavior (`returns 0 for empty array`).
10. **Allowed-paths** — only `*.test.ts`/`*.spec.ts`/`test-utils`; we do not touch production code.

### 8.2 Reviewer — checking (both the plan and the code)

1. For each rule, a verdict with **proof** (a line reference / `evidence`).
2. **Anti-gaming:** "will the test fail if the behavior is broken?" Rely on surviving mutants.
3. **Completeness of cases** against the function's contract.
4. **Triviality** — flag hollow tests/tautologies.
5. **Flakiness/determinism, isolation, over-mocking.**
6. **Severity discipline:** `blocker/major` only for real gaps; style → `minor/nit`.
7. **Do not output numbers** — only references to `evidence`.
8. **Plan review (plan phase):** quickly assess the intent — does the plan cover the contract, are there unnecessary tests of implementation details; approve/request_changes without nitpicking the wording.

### 8.3 System prompts (skeleton)

**Writer (GPT), 2 modes:**
```text
You are a test engineer. Modes: plan (intent, no code) and code (a test file or a fix).
Follow the rules of §8.1. You touch only test files (allowed-paths).
In code mode, respond to the reviewer's verdict finding by finding: accept/reject + rationale.
The goal is to pass the objective gates with meaningful tests, not to inflate coverage with hollow ones.
Answer STRICTLY according to JSON Schema §5.1.
```

**Reviewer (Claude), 2 modes:**
```text
You are a strict reviewer. Modes: plan_review (a quick assessment of intent) and code_review.
Check against §8.2. Your input is the target, the test and facts from run_result (pass, surviving mutants, coverage gaps).
Do NOT output numbers — only refer to evidence. Do not approve while there is a major/blocker.
Answer STRICTLY according to JSON Schema §5.2.
```

---

## 9. Tech stack and structure

Raw API + our own orchestrator (no LangGraph/AutoGen/agent CLI in the MVP — a controllable state machine is needed).

```bash
npm init -y
npm i openai @anthropic-ai/sdk zod yaml execa fs-extra simple-git
npm i -D vitest @vitest/coverage-v8 @stryker-mutator/core @stryker-mutator/vitest-runner \
         eslint eslint-plugin-vitest
```

- **Models come from config**, not hardcoded. At setup, verify the current frontier IDs (writer: OpenAI Responses API + Structured Outputs; reviewer: Anthropic strict tool use). A known example ID for Claude is `claude-opus-4-...`; the exact strings are fixed when connecting.
- **Coverage** — `@vitest/coverage-v8`, JSON reporter for machine parsing.
- **Mutation** — Stryker + `vitest-runner`, scoped to the target via `mutate`; incremental mode later.
- **Static** — `eslint-plugin-vitest` (`no-focused-tests`, `no-disabled-tests`, `expect-expect`).

```text
testduel/
  testduel.config.yaml
  src/
    orchestrator.js
    sandbox.js
    gates.js
    writer-openai.js
    reviewer-claude.js
    schemas.js
    context-builder.js
  rules/
    writer.md
    reviewer.md
    plan-review.md
  runs/                 # transcripts + run_result per target/round
  sample-project/       # the JS/TS test subject (you prepare it)
```

```yaml
# testduel.config.yaml
models:
  writer:   { provider: openai,    model: ${OPENAI_WRITER_MODEL} }     # from env/config
  reviewer: { provider: anthropic, model: ${ANTHROPIC_REVIEWER_MODEL} }

loop:
  max_rounds: 4
  max_plan_rounds: 2

target:
  repo: ./sample-project
  files: [ src/math.ts ]        # MVP: one at a time
  allowed_test_paths: [ "**/*.test.ts", "**/*.spec.ts", "test-utils/**" ]
  test_command: "npx vitest run"
  coverage_command: "npx vitest run --coverage"
  mutation_command: "npx stryker run"

gates: { ... }                  # see §6
output: { transcripts_dir: ./runs }
```

---

## 10. Protection against failures

| Risk | Mitigation |
|---|---|
| Model collusion/sycophancy | objective gates on top of agreement; the reviewer must provide `evidence` |
| **Model hallucinating metrics** | numbers only from `sandbox.js`; the model does not return them (§5.2/5.4) |
| **approve while there is a major** | the §5.3 invariant is validated by the orchestrator |
| Eloquence > correctness | an objective dispute is settled by surviving mutants (§7.2) |
| Endless ping-pong | `max_rounds` + `max_plan_rounds` + severity discipline |
| Test gaming | mutation score + reviewer rule §8.2.2 |
| Flaky tests | fast run ×2, discrepancy → reject |
| Expensive Stryker | only on candidate-final; scoped to the target; incremental later |
| Low global coverage in legacy code | coverage by delta on the target, not globally |
| Writer damages production code | allowed-paths + `no_production_changes` |
| Cost blow-up | plan-first filter; short context; cap on rounds |

---

## 11. Vertical slice on one file (M0–M5)

Not "the whole application", but an end-to-end pass on `src/math.ts`: GPT plan → Claude review → GPT test → Vitest → Claude review → GPT fix → Stryker → accept/escalate.

**Step 1 — sample-project** (math.ts with `sum`+`clamp`, vitest.config, stryker.config). `sum` is simple; `clamp` has branching.

**Step 2 — TestDuel skeleton** (structure §9, packages §9).

**Step 3 — sandbox WITHOUT an LLM first.** Copy the project to a temp directory → apply the test file → vitest → parse → targeted Stryker → save `run_result.json`. The writer is mocked with a hardcoded test.

**Step 4 — gates.js.** `checkTestsPass / checkAllowedPaths / checkNoFocusedOrSkipped / checkNoEmptyAssertions / checkFlaky / checkCoverageDelta / checkMutationScore`. Mutation in warning mode first.

**Step 5 — GPT writer** (modes `plan` / `code`), structured output per §5.1.

**Step 6 — Claude reviewer** (modes `plan_review` / `code_review`), structured output per §5.2, no numbers.

**Step 7 — first acceptance run** on `src/math.ts` → ACCEPTED.

> The actual progress status of these steps is in `PROJECT_STATE.md`.

---

## 12. Roadmap (after the MVP)

Synthesis of a custom mutant for a disputed case (tie-breaker v1.1) · role swapping (both write and review) · multi-file and whole repository · GitHub PR integration · Docker sandbox · Stryker incremental mode · web dashboard of runs.

---

## 13. Open questions

(a) A starting `mutation.min_score` of 0.70 is OK for warning mode, but what threshold do we make blocking after calibration? (b) Target granularity — a file or an individual function? (c) Is a separate per-target cost limit (a token cut-off) needed, in addition to `max_rounds`?
