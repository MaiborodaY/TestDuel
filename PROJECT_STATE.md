# TestDuel — project state (handoff / memory)

> **This is the development journal.** How to use the tool is in `README.md`; the full original spec is in `docs/testduel-spec.md`.
> Here: what was done and why, what was verified and what was not. Read it in order after a break.
>
> Status (December 2026): the tool finds code without tests in a repository and writes the missing tests — for a file or for the changes on a branch (§4.2–4.5). With real models there have been five runs on one file. Two tests were accepted: one in §4.6 and one in the latest run, the first after the fixes of §4.8. The run before it, the first after the whole repository including the prompts was translated to English (§4.7), stopped at the round limit one test case short. After that run the result got a page a person can read (§4.9), and an independent review of the loop fixes led to a second set of them (§4.10), which has not met real models yet, and a review of the page corrected what it stated wrongly (§4.11). No test the tool has written has yet gone through an ordinary review in a work repository; what comes next is in §6.

---

## 1. TL;DR — what this is and why

**TestDuel** is a local Node orchestrator in which two different LLMs cross-validate each other while covering JS/TS code with automated tests:

- **GPT-writer** writes tests according to rules;
- **Claude-reviewer** checks them against rules;
- they argue until consensus, then move on to the next target.

**The main idea:** the real arbiter is not a model's opinion but an **actual run** (Vitest + coverage + Stryker mutation). The LLMs argue about what is subjective (readability, completeness of cases, meaningfulness of asserts), while the facts (do the tests pass, did coverage grow, do the tests catch bugs) are computed by the orchestrator.

Full details, schemas and rules are in `docs/testduel-spec.md`.

---

## 2. Key principles (summary; details are in the spec)

- **Objective judge.** ONLY the orchestrator/sandbox computes the numbers (coverage, mutation). The model does not return them — Claude gives only `evidence` references (e.g. `survived_mutant:M3`). This removes hallucinated metrics.
- **Division of labor.** Runner = facts; LLM = subjective judgment.
- **Mutation testing is the core.** Coverage lies (proven on our project: 100% coverage, but 83% mutation score).
- **Verdict invariant.** `blocker/major > 0 ⇒ request_changes`; the orchestrator checks it without trusting the model's text.
- **Staged gates.** Cheap ones every round (vitest ×2 for flakiness + eslint static); the expensive one (Stryker) only on a candidate-final.
- **Plan-first.** GPT first writes its intent → Claude reviews the plan → then the code. A cheap filter against a bad direction.
- **Coverage as a delta on the target**, not global percentages. The real quality gate is mutation, not coverage.
- **The mutation gate does NOT require 100%** (equivalent mutants cannot be killed); `enforcement: warning` → later `blocking`.
- **Limits:** `max_rounds=4`, `max_plan_rounds=2`; once the reviewer has approved a test, the work on it may go up to 2 rounds past `max_rounds` (§4.8). Tie-breaker: a dispute about a fact is settled by the Stryker survivors already at hand; otherwise it escalates to a human.
- **Models come from config**, not hardcoded (versions change).
- **The contract is the source of truth** (spec §7.1). A "real gap" = something the target's contract requires (JSDoc/types/requirements). Disputes: a dispute "about a fact" (is X covered?) is settled by the runner; a dispute "about intent" (should X be tested?) is settled by the contract, and if the contract is silent → a human. In the MVP the contract is read from `targetSource`. The contract of `clamp` = `min ≤ max`, NaN passthrough (in JSDoc).

---

## 3. Environment (important for reproduction)

- **Where the project lives:** WSL Ubuntu, `~/work/testduel` (GitHub: `MaiborodaY/TestDuel`, public).
- **Docker is required.** Generated tests are executed in a container (`node:22-bookworm`): no network, without the orchestrator's env, and of the files they see only a temp copy of the project and `node_modules` (read-only). The image is not `-slim`: Stryker needs `ps`. Without Docker, use `TESTDUEL_ISOLATION=process`, but then a test can read files on the host (the keys from env are still not passed to it).
- **Keys are in `.env`** (template `.env.example`); `npm run cover` and the demos `m3`–`m5` read it themselves. Keys never get into the chat or into git.
- **Node:** **≥ 20** is needed (we use **22 LTS** via `nvm`). With Node 18, Stryker 9 crashed (`styleText` from `node:util`). If it comes up again, check `node -v` and switch to 22 (`nvm use 22`).
- **vitest and @vitest/coverage-v8 MUST be the same version.** There was a mismatch (`3.2.6` vs `4.1.8`) → both were aligned to `^3.2.6`. When upgrading, change the two together.
- **How we work:** the assistant (Claude Code) runs the commands in this folder itself. Paid runs (`cover` with models, `m3`–`m5`) only with Yevhenii's consent.

---

## 4. Status by milestone

| M | What | Status |
|---|---|---|
| **M0** | sample-project green without AI | ✅ done |
| **M1** | `src/sandbox.ts` — pipeline run without an LLM | ✅ done (`npm run m1`) |
| **M2** | `src/gates.ts` — objective gates | ✅ done (`npm run m2`) |
| **M3** | GPT-writer (`src/writer-openai.ts`) | ✅ done — green run on gpt-5.4-nano |
| **M4** | reviewer (`src/reviewer-claude.ts` + `src/reviewer-openai.ts`) | ✅ mechanics done (run in test mode on OpenAI) |
| **M5** | orchestrator (`src/orchestrator.ts`), `npm run m5` | ✅ ACCEPTED (2 rounds, mutation 100%); mutation only on candidate-final |

**Confirmed figures from runs:**

- M0: 6 tests green, coverage of `math.ts` 100/100/100, mutation **83%** (2 equivalent mutants of `clamp` survived — `<`→`<=`, `>`→`>=`; they cannot be killed when `min ≤ max`).
- M1 (mock test for `sum` only): `tests_pass: true`, line coverage 50%, mutation **25%**, 9 `NoCoverage` mutants. Proven: the pipeline assembles `run_result` programmatically.
- M3 (writer `gpt-5.4-nano`): PLAN+CODE → the test passed all gates: coverage 100%, mutation **83%** (the same 2 equivalent mutants), `GATES passed=true`. An LLM was wired into the pipeline for the first time.
- M4 (reviewer, test mode `gpt-5.4-nano` via OpenAI, `REVIEWER_PROVIDER=openai`): a valid structured verdict, the invariant worked (`request_changes` with 2 `major`). Observation: the weak same-vendor reviewer marked equivalent mutants as `major` (did not apply the rule in §6.3) — but along the way uncovered a real contract question (`NaN` / `min>max`). This motivates M5 (the argument) + a strong cross-vendor reviewer.

- M5 (full loop, reviewer=nano via OpenAI): the loop went through completely (plan→review→rebut→gates→escalation). Escalated: the weak same-vendor reviewer over-nitpicked (demanded out-of-contract tests + the killing of equivalent mutants); the writer added speculative tests with WRONG expectations (`1e308+1e308→Infinity`, `-0` through reduce→`+0`) → `tests_pass=false` → the runner caught it objectively. Lessons: (1) a strong cross-vendor reviewer is needed (this is the root of the disagreement); (2) the orchestrator now keeps the best-green and does not regress; (3) early escalation on "gates are green, the reviewer keeps complaining"; (4) mutation is now ONLY on candidate-final (fast rounds = vitest+coverage), as in §6.
- M5 (run #2, after the fixes): **ACCEPTED in 2 rounds, mutation 100%**. A surprise: two "equivalent" mutants of `clamp` turned out to be legitimately KILLABLE — the test `clamp(-0,0,0)` distinguishes `-0`/`+0` through `Object.is` (original → `-0`, mutant → `+0`). Lesson: do not assert "equivalence" by eye, the runner is the authority (my statement in §6.3 was wrong, I fixed it). Nuance: the test pins `-0` outside the explicit contract → a new open question.

### 4.1 Hardening (December 2026, branch `feat/test-gaps-and-cover`, at the time named `fix/sandbox-and-reviewer-hardening`)

Found using stubs instead of models; each hole is closed with a test in `test/` (`npm test`, no keys, ~15 s):

1. **`accepted` without mutation.** A crashed Stryker gave `mutation=null`, and the gates let it through. Now on a candidate-final the `mutation_measured` gate is blocking under any `enforcement`; with green tests and a crashed Stryker the result is the escalation `mutation_unavailable` (the writer cannot fix this), and the tail of Stryker's output goes into `raw.stryker_error`.
2. **The writer could overwrite any file** (including the target itself — and mutations were then computed against the substituted code). Now the allowed-paths from spec §5.1 are checked (`isAllowedTestPath`): a file outside the tests is not run, and the writer receives a blocker finding `allowed_paths`.
3. **Tests were executed on the host with the keys in env.** Now Docker (see §3). This is the "Docker-sandbox" from roadmap §12 — done ahead of schedule.
4. **The reviewer did not work on the new Sonnet/Opus** (forced `tool_choice` → 400). Moved to the Anthropic SDK + structured outputs (`output_config.format`), `max_tokens` 16000 (thinking counts toward it). A strong cross-vendor reviewer is now possible: set `ANTHROPIC_REVIEWER_MODEL=claude-sonnet-5-6` or `claude-opus-5-6`.

Along the way: Stryker is run with `--mutate <target>` (before, it mutated whatever was written in `stryker.config.json`, not the target).

Not done: `npm audit` in `sample-project` — 23 vulnerabilities in dev dependencies (vitest 3 / stryker 9). The `engine/` folder (an old prototype on stubs) was deleted during cleanup before the first push of this branch; it remains in git history.

### 4.2 Test gap report (December 2026) — the first step toward work repositories

**Where we are going.** TestDuel should be able to take a pull request or a repository, first find with analyzers where tests are missing, and then write the missing tests according to the team's rules (general, language-independent testing guidelines; they are not part of this repository, see §4.3). The first application is the author's work repositories. The pilot project is a private web application in React and TypeScript with Vitest; it is referred to by that name from here on, and its real name, file paths and pull request numbers are not given here. Decided: start with unit tests, run manually and locally, publish nothing without an explicit command.

**What was done — analysis only, no LLMs and no keys:** `npm run gaps -- --repo <path> [--base <branch>]`.

- Runs the project's tests with coverage in the same Docker sandbox. The target repository is only read: what git sees is copied (without `.env*`), and `node_modules` is mounted read-only.
- If the project has no coverage and no Stryker (as in the pilot project), they are installed into the cache `~/.cache/testduel/tools/…` and attached only inside the container (`src/tools.ts`). `vitest` meanwhile remains the project's own, in a single instance.
- `--base` mode ("as in a pull request"): lines changed relative to the fork point (including uncommitted work) → which of them no test executes; mutations only on the changed lines of files that already have tests.
- Repository mode: files by number of unexecuted lines, "where to start" (pure logic without React/browser/network), files that no test loads; mutations on request (`--mutate a.ts,b.ts` or `--mutation-top N`).
- Report: `report.md` (in English — it is meant for pull requests) and `report.json`, by default in `runs/gaps/`.
- A run that did not happen (no tests, broken config, timeout) is an error, not a report full of zeros; failing tests are listed in the report.

**First figures from the pilot project:** 149 tests in 18 files, all green; line coverage 8.1%; 222 of 265 files are not loaded by any test. The latest pull request: of 140 changed executable lines, tests execute 11. "Covered" does not mean "checked": for one component 82.6% of lines are executed, but the tests detect only 22 of 145 mutants; for another, 100% of lines and 12 of 39. A report without mutations takes about 30 s, with mutations on 5 files about 1 min 45 s. The reports are in `runs/gaps/` (not committed to git).

**Limitations:** Vitest only (Go/Rust/Solidity are separate adapters, not started); e2e/Playwright are not measured; a pull request is analyzed as a local branch (the tool does not fetch the PR itself from GitHub); the logic/io/hook/ui classification is a heuristic based on names and imports.

**What's next:** the items about connecting to the loop, gathering context and the third outcome are done — see §4.3.

### 4.3 Missing tests for a repository file (December 2026)

`npm run cover -- --repo <path> --target <file> [--dry-run] [--report <report.json>] [--max-rounds N]` — the gap report is connected to the writer↔reviewer loop. Not committed, same branch.

**What the command does, in order.**

1. Gaps for the file: a fresh analysis (coverage across the repository, mutations only on this file) or a ready `report.json` from `npm run gaps`.
2. Repository context (`src/context.ts`): where tests live in the project, how they import code (aliases from `tsconfig.json`), which tests for this file already exist, which local modules it imports, a style sample, the gaps from the report. The writer and the reviewer get the very same text.
3. A check before the first paid request (`smokeTest`): an empty test placed where the future file will be can see the module, and the file's existing tests pass. If it fails, the models are not called.
4. `--dry-run` stops here and puts into `runs/cover/…` `context.md` and `writer-request.md` — exactly what will be sent to the writer; the console shows the list of repository files whose content will go into the requests.
5. `--draft <test file>` — the loop without models and keys: a ready file is taken instead of the writer, the reviewer is not called, and what remains is the run, the gates and the mutations (`draftModels` in `src/cover.ts`). It is also suitable for checking your own test. Several `--draft` are drafts by rounds: while there is a next one, every undetected mutant is sent back "for rework", so the course of the loop can be seen without keys. Drafts for the pilot project are in `runs/demo/` (not committed to git: they contain names from the private repository).
6. Otherwise, the loop with models; the result is in `runs/cover/…`: `summary.md` (English), `result.json`, the test itself. Nothing is written to the target repository; the command prints a ready `cp`.

**What changed in the loop.**

- The test is always a new file: `<name>.test.ts`, or, if that is taken, `<name>.extra.test.ts`. Existing tests are not modified and go into the run together with the new one; an attempt by the writer to write to another file is rejected without running it.
- A failed test reaches the writer with its name and message (before, it received only `tests_pass=false`). The result of the run is taken from vitest's JSON report.
- A third outcome, "the test is right, the code is suspicious": the writer does not bend the expectation to fit, but removes the test and describes it in `suspected_defects`. The orchestrator attaches that test's failure message from a run (or marks it "not confirmed"), the reviewer checks the suspicion against the contract, and a human sees it in `summary.md`. The outcome of the loop still remains `accepted` or `escalated` — suspicions go in a separate list.
- **Surviving mutants are fed back into the loop.** After the final run the reviewer is called a second time, now with the Stryker data, and goes through each survivor: a gap in the test (`major`, goes to the writer for rework) or equivalent / out of contract (`minor`, does not prevent acceptance). The `mutation.min_score` threshold remains a warning: the triage decides, not the percentage. If after the writer's reply there are not fewer survivors, the escalation `mutation_stalled` follows (one attempt, not an argument); on any escalation the best variant with measured mutations is returned. In one triage the reviewer sees no more than 60 mutants.
- **The repository's own checks** (`src/repo-checks.ts`). In every round, before the tests are run, the new file goes through the project's tools, if the project has them and they are configured: `prettier --write` and `eslint --fix` (formatting and autofixes are applied automatically — the model is not invoked for them), then `tsc --noEmit` against `tsconfig.json`. From then on the text after the formatter is used everywhere: it is what gets run, what the reviewer sees, and what becomes the result. Type and linter errors in the new file are the blocking gates `types_ok` / `lint_ok`; they go to the writer with the position and error code, and the reviewer does not see such a draft. Errors in other files of the project are not counted; "not checked" (the tool is absent, the file is excluded by the settings, the tool crashed) is not a failure, and the reason is visible in `summary.md`. The checks cannot be bypassed with a comment: `@ts-ignore`, `@ts-nocheck`, `eslint-disable` trigger the `no_check_suppressions` gate (`@ts-expect-error` is allowed). Linter warnings do not block.
- The writer's argument for a rejected finding (`reject` + rationale) now reaches the reviewer: the reviewer either agrees or repeats the finding with an explanation. Before, the reviewer did not see objections.
- The reviewer no longer receives "there are no surviving mutants" at a stage where mutations were not measured; for each mutant it is visible what the code was replaced with.
- Rules for the models = `rules/AUTOMATED_TESTING_GUIDELINES.md` (the team's general testing guidelines, English; a local file, not part of git, and without it only the role rules apply) + the previous `rules/writer.md` / `rules/reviewer.md` (unchanged). `src/rules.ts` assembles them; the demos `m3`–`m5` read only the role rules, as before.
- `sandbox.ts` runs vitest and Stryker with explicit parameters, so it also works in projects without their own coverage and Stryker settings (the tools come from the cache, §4.2).

**Verified without keys.** 55 tests in `npm test` (32 new: context, loop, mutants in the loop, repository checks, prompts, rules) plus negative controls — without each of the thirteen new safeguards the corresponding test fails. Prettier and ESLint in the tests are fakes (`sample-project` does not have them); with the real ones it was checked manually on the pilot project. There, on a file with pure logic: `--dry-run` takes about 50 s; the loop with hand-written drafts (`runs/demo/`) and stubs instead of models: a weak draft gets 58 of 60 mutants, both undetected ones are sent back, the second gets 60 of 60; a draft with a type error stops at `types_ok`; file coverage 41% → 100%, 32 tests. The results are in `runs/cover/` (not committed to git).

**What was learned about the pilot project.** ESLint there excludes `src/tests` entirely, i.e. tests are not checked by the linter in CI; test types are checked by `tsc` in `bun run build`; formatting by the `pre-push` hook (`bun run check`). A type check of the whole project in the container takes about 16 s, Prettier about a second. A hand-written test passed the type check, and Prettier reformatted it: without that, `pre-push` would not have let it through.

**Not verified** (at that time; the first run with models is in §4.6)**:** there had not been a single request to real models on this branch (the keys in `.env` were empty) — neither the new writer response schema with `suspected_defects` nor the prompts with context had been tried out in practice.

**Limitations and what's next.** (1) The mutant triage costs one more request to the reviewer for every final run with survivors; how well real models tell equivalent mutants from gaps has not been verified. (2) Repository checks are taken only from the project root (`tsconfig.json`, ESLint/Prettier settings); monorepos with per-package settings, `tsc -b` and `--max-warnings` are not supported. (3) A suspected defect is confirmed only by a match on the name of a failed test, not by a separate run of the removed test. (4) Pull request mode (`--base`) is not connected to the loop: the target is given as a single file. (5) At that point the prompts to the models were in Russian and the guidelines and context in English; since §4.7 everything is in English. (6) Decided at the first push: the general guidelines file is not part of the public repository (it is in `.gitignore`); the tool picks it up if it is in `rules/` or its path is set in `TESTDUEL_GUIDELINES`. (7) From before: Go/Rust/Solidity adapters, running from CI.

### 4.4 Branch mode — tests for a pull request's changes (December 2026)

`npm run cover -- --repo <path> --base <branch> [--dry-run | --drafts <dir>] [--target <file>] [--max-files N]` — the same as §4.3, but for all changed files of the branch at once and only for the changed lines. The branch must be checked out locally; the comparison is against the common point of `<branch>` and `HEAD`, and uncommitted work counts too.

- **Queue** (`src/pr.ts`, `planChanges`). From the gaps report with `--base`, the files are taken where changed lines are not executed by tests or a mutant survived in them; first those the tests do not reach at all. For each of the other files a reason is named: already checked; nothing to mutate; no executable lines changed; the file is absent from the coverage data; a component or hook that the project has nothing to test with (§4.5); over the limit (`--max-files`, 5 by default). `--target` together with `--base` takes one file and lifts the restriction by file kind.
- **Scope** (`context.focus`). The models are shown the changed lines with numbers and the gaps only in them; a new file is taken whole. The run (`runSandbox` with `focus`) computes coverage of the changed lines and runs mutations only on them, so old gaps in the file do not prevent acceptance. The reviewer sees that the measurement is for the change, not for the file.
- **The queue does not break off.** Files are processed one at a time; if a file has no place to put a test, the trial test fails or a tool crashes, that is recorded and the work goes on.
- **Result** — `runs/cover/<repository>-changes-<time>/`: `summary.md` (overall table: outcome, changed lines "before → after", mutants, path of the new test; list of the files left out with reasons), `files/NN-<file>/` (details for each), `tests/` (passed tests laid out by repository paths), `not-accepted/`, `gaps.json`. The exit code is 0 only if all files in the queue are accepted.
- **Without models:** `--dry-run` (the plan and the first requests) and `--drafts <dir>` (ready tests placed at the paths of the new tests, one per file).

**Fixed along the way in the analysis (§4.2).** (1) If tests execute not a single mutant in the scope, Stryker is left without coverage data, runs all tests on every mutant and marks them all as Survived; the report presented unexecuted code as "weak checking". Now such a mutant is counted as NoCoverage (`mutantStatus` in `sandbox.ts`: a real survivor has `static` or a non-empty `coveredBy`). (2) A file with nothing to mutate in its changed lines gets a row in the mutation report (before, it looked unmeasured). (3) A new file of N lines gave the range 1–N+1. (4) A mutation score of `null` (there are no mutants) is no longer treated as a low score.

**Verified without keys.** 69 tests in `npm test` (14 new: planner, scope in the prompts, run on changed lines, loop, the whole command through `--drafts` and `--dry-run`, failures) plus thirteen negative controls. On the pilot project, the latest pull request (`--base HEAD~1`): 16 changed files with code → 1 taken into work (an API layer file), 7 are `.tsx`, 6 have no executable changes, 2 are already checked. A hand-written test (`runs/demo/pr/`) passed: changed lines 0 of 1 → 1 of 1, about 80 s for everything. On this line (of the form `(a ?? []) as T[]`) Stryker creates no mutants at all, so the strength of the test there is not measured by mutations — the summary says so directly. A trial run over the last eight commits (`--base HEAD~8`): 109 changed files with code → 5 into work (the limit), 15 over the limit, 52 are `.tsx`, 14 are hooks, the rest are checked or without executable changes; 4.5 minutes, of which 2.5 are mutations of existing tests (436 mutants).

**Not verified, and limitations.** (1) The mode has not been run with real models. (2) Hooks in the pilot project are not taken into the queue: there is no DOM environment there (§4.5). (3) Added and modified lines are counted; code removed without replacement is not considered a gap. (4) Executable lines are counted the way v8 counts them: every line of a function body, including the closing brace. (5) Where Stryker creates no mutants, acceptance relies on the run and on the reviewer. (6) Tests for the files are written independently: a test shared by two files will not come out of this. (7) The mutation analysis of existing tests takes no more than 25 changed files per invocation; it does not reach the rest, and this is stated in the reason and in the overall summary.

### 4.5 Tests for React components and hooks (December 2026)

The rule: we do not add dependencies to someone else's project — the test must pass in its CI as is, so it is written with what is already installed in the project (`src/ui.ts`, `detectUiSupport`):

- **dom** — there is `@testing-library/react` and jsdom or happy-dom: `render`/`screen`, events (`user-event` if installed, otherwise `fireEvent`), hooks through `renderHook`. If the environment is not set as the default in the vitest settings, the model is told to put `// @vitest-environment …` as the first line.
- **static** — there is only `react-dom` (as in the pilot project): rendering to a string through `renderToStaticMarkup` and checking the markup, as in the two existing component tests of the pilot project. This is the first render, without events and effects. Hooks are not taken into the queue in this mode.
- **none** — nothing to render with: components and hooks are not taken into the queue.

What changed:
- File kind (`classify` in `files.ts`): a component is a `.tsx` with markup, not just any `.tsx` (a store in a `.tsx` is now ordinary code).
- Context (`context.ts`): the models are told what to render with, what to replace (`vi.mock` at the module boundary), and to check what is visible to the user, not CSS classes. In static mode they are also told that handlers and effects are unreachable and that mutants in them are not a gap in the test. Another component test is taken as the style sample for a component. A hook test is `.test.tsx`.
- The branch queue (`pr.ts`) takes components if there is something to render them with, and hooks only in dom mode; otherwise it names the reason.
- The per-file and per-branch summaries carry a caveat about what tests in static mode cannot check.

**Verified without keys.** 75 tests in `npm test` (6 new) plus ten negative controls. On the pilot project: (1) all 60 components changed in the last eight commits can be imported in the test environment as is; (2) mutations on components are meaningful: on a component with an existing test, 22 of 145 mutants are detected, the display conditions survive, and Stryker does not mutate the lines with `className`; 31 mutants sit in handlers; (3) the plan for the latest pull request now includes components; (4) a hand-written test of a simple component (`runs/demo/pr/`) passed: changed lines 0 of 11 → 11 of 11, mutants 14 of 18, the remaining four are focus handlers, as expected.

**Not verified, and limitations.** (1) The dom mode has been checked only at the level of detection and prompt text: no project with Testing Library was at hand, and not a single such test has been run. (2) Real models have not been run; how they will cope with the replacements needed for heavy components (the largest changed one has dozens of imports) is unknown. (3) In static mode the reviewer has to classify unreachable mutants as "not a gap" itself; they are not separated automatically, and in the mode without models they stay in the list of undetected ones. The share of detected mutants for components will be low because of this; it does not block acceptance (`mutation.enforcement: warning`), but this will have to be taken into account when switching to `blocking`. (4) React only. (5) The default environment is determined from the text of the vitest/vite settings by a regular expression.

⚙️ Single-key mode: `src/reviewer-openai.ts` + `REVIEWER_PROVIDER=openai` — reviewer on OpenAI without Anthropic. It breaks the cross-model property and is only for trying things out; in real use, switch back to Anthropic.

**Test models (cheap, for trying things out):** writer `gpt-5.4-nano` (OpenAI — we have the key); reviewer `claude-haiku-4-5` (Anthropic — the key is still needed). For real use: GPT-5.4/5.5 + Claude Sonnet 4.6 / Opus 4.8.

---

### 4.6 First run with real models (2026-12-23)

Until that day all checks were done without models. The first run: one file of the pilot project with pure logic, both roles on OpenAI (`REVIEWER_PROVIDER=openai`): `gpt-6-luna` writes, `gpt-6.1-terra` reviews. The requests of both models in TestDuel's format (chat completions, strict response schema) go through.

- The loop ran in full: plan, plan review, two rounds of code, repository checks, the writer's replies to findings. Six requests, about three minutes.
- Outcome: `escalated` (`subjective_deadlock_gates_green`) after two rounds. The test was nevertheless green, the types checked out, file coverage was 100% of lines and branches.
- The same test, measured separately through `--draft`: 58 of 60 mutants detected (the hand-written test gets 60 of 60).

**What the run showed about the loop itself, and what was done about it (the same day):**
1. The reviewer did not know that types and linter had been checked, and wrote that there was no confirmation. The results of the repository checks are now part of the run data given to it.
2. The early stop "two rounds of request_changes in a row with green gates" fired, although the writer had accepted and fixed the first finding and in the second round the findings were new. Now a deadlock is when the reviewer holds **the same substantial** finding for a second round in a row (same `id`, blocker or major). New findings after fixed ones are work, and `max_rounds` limits it. So that the `id`s stay stable, the reviewer receives the findings of the previous review and repeats an unfixed one with the same `id`. (This rule was changed again in §4.10: a repeated finding is a dispute only if the writer argued against it.)
3. Mutations were measured only after the reviewer approved, so on a stop the human got a result without them. Now on any stop with a green test for whose mutants there is no data, they are measured before exiting (the `final_measure` event), and the summary says that the reviewer did not triage these mutants.
4. The plan and the reviewer's findings on it were paid for with two requests but did not make it into the first test (in the spec §4 it is `writeTest(target, plan, rules)`). Now the first request for code contains both the plan and the findings on it.

5. (From the second run.) After approving and after a fix for mutants, the reviewer judged the whole test anew and found new things in parts it had itself already approved; the mutant fix never got as far as measurement. Now it receives the approved variant and the findings for which the test was changed, and checks only the changes; on unchanged parts it does not raise new findings above minor.
6. (From the second run.) On a stop the previous measured variant was returned, while a newer green one (after a mutant fix) was lost unmeasured. Now the last green variant is measured even when a measured one already exists; the result is the one whose share of detected mutants is not lower (on a tie, the new one).

The rule from item 2 had not been covered by tests at all before. Now: 87 tests in `npm test` (12 new: `test/review-loop.test.ts` and the requests to models) and thirteen negative controls.

**Three runs of one and the same file** (same models, 60 mutants; the hand-written test gets 60 of 60):

| Run | Loop | Outcome | Mutants detected |
|---|---|---|---|
| 1 | before the fixes | `escalated` (`subjective_deadlock_gates_green`), 2 rounds | 58 (measured separately) |
| 2 | fixes 1–4 | `escalated` (`max_rounds`), 4 rounds: approval on the third, then items 5 and 6 | 59 |
| 3 | fixes 1–6 | **`accepted`**, 2 rounds, about three minutes, 31 tests | 60 |

In the third run the reviewer approved the very first variant, pointed, based on the mutation data, to exactly the case that was missing (a dot at the end of the amount with zero precision), and checked the fix as a change and approved it.

**Caveats.** Three runs are not statistics: the models' answers change from one time to the next, and part of the improvement in the third run may be luck. The "new findings → the loop continues" and "measurement on stop" branches did not fire at all in the third run: the first is visible in the second run, the second has been verified only by tests on stubs.

**Not verified:** a reviewer on Claude; components and branch mode with models; other files; cost (the tool has no token accounting).

### 4.7 Everything in English (December 2026)

The rule for this repository is English only, and until then the comments, messages, prompts and documents were in Russian. Translated: code comments, console and error messages, the prompts to the models (`src/writer-openai.ts`, `src/reviewer-claude.ts`), the role rules (`rules/writer.md`, `rules/reviewer.md`), test names and expectations, `README.md`, this journal and the spec.

**How it was checked.** Every TypeScript file was compared with its previous version token by token: the same code tokens on the same lines, with differences only in text that contained Russian. Test expectations of message text were aligned with the new wording, the negative ones were compared with the source by hand, and the tool's own tests pass (87 of 87). A separate line-by-line comparison of the whole translation with the Russian originals found five inaccuracies (one in this journal, one in the spec and three in code comments); they were corrected. It found none in the prompts, the rules or the test expectations. (A later comparison, made after the first run on the English prompts, found three small shifts of wording in the rules and prompts: §4.8.)

**Not verified.** The loop has not been run with real models since. The prompts and rules say the same things in another language, but models may respond to them differently, so the result of §4.6 does not carry over to the English prompts by itself. The trial in §6 will show. (The first run on the English prompts came within the hour: §4.8.)

### 4.8 First run on the English prompts, and the fixes after it (2026-12-24)

The owner ran the loop on the same file of the pilot project with the same models as in §4.6. It is the fourth run on that file and the first after the translation (§4.7).

- Outcome: `escalated` (`max_rounds`) after 4 rounds, between five and six minutes in all. The test passes, the types check, line coverage of the file went from 41% to 100% (branch coverage is 100% as well; no branch figure was recorded before the run), 58 of 60 mutants detected.
- What was missing: one case (a dot at the end of the amount with zero precision), the same one that mutation testing pointed to in run 3. With that single case added by hand, the same test measured through `--draft` detects 60 of 60.
- Cost, from the owner's usage page at the provider: about 6 US cents for this run (11 requests) and about 12 cents for the three runs of §4.6 together.

**Why the rounds ran out.**
1. The reviewer handed its findings out in portions: 3 in the first review, then 2, then 1. The three later ones concerned gaps that were already in the first variant, in parts the writer had not touched. Every review judged the whole test anew and did not see the previous variant.
2. The round limit was shared. Mutation is measured only after the reviewer approves; the approval came on the fourth round, so no round was left for what mutation found.
3. Not every demand was needed. Of the six findings before approval, an independent reading counted one clear hole, two defensible ones, two borderline ones and one that was not a hole (more falsy values where the code treats them all alike). About 8 of the 43 assertions in the final test repeat a class of input that another assertion already covers.

**Was it the translation?** Not as far as reading can tell. The rules say the same in both languages; a comparison found three small shifts of wording, and two of them are fixed below. The same pattern had already appeared with the Russian prompts:

| Run | Prompts | Loop | Outcome |
|---|---|---|---|
| 1 | Russian | before the fixes of §4.6 | `escalated`, 2 rounds |
| 2 | Russian | fixes 1–4 | `escalated` (`max_rounds`), 4 rounds |
| 3 | Russian | fixes 1–6 | **`accepted`**, 2 rounds |
| 4 | English | fixes 1–6 | `escalated` (`max_rounds`), 4 rounds |
| 5 | English | with the fixes of this section | **`accepted`**, 2 rounds |

The first variants of runs 3 and 4 looked very different in size (30 tests against 16 in the run, two of them from the module's existing test file), but that was packaging: run 3 used `it.each` tables, whose rows Vitest counts one by one, and run 4 put several assertions into one test. The final files hold 34 and 43 assertions. The accepted test of run 3 has a gap of its own, which the reviewer of run 4 caught and no mutant points to: it never checks that an amount with a zero integer part, such as `0.5`, is accepted at positive precision.

**What was changed.**
1. **Rounds after the approval.** Once the reviewer has approved a variant, the work on it may go past the round limit by up to two rounds (`maxMutantRounds`, 2 by default), whatever those rounds are spent on: the fix for a mutant may itself fail a check. Before the first approval the limit is as hard as before, and `mutation_stalled` still stops a fix that removes no mutant. With ready drafts (`--draft`, `--drafts`) there are no extra rounds.
2. **All missing cases in the first review.** The reviewer is told to name every missing case when it reviews the whole test. A repeat review receives the variant that the previous review looked at, and may raise `blocker`/`major` for a missing case only if it is a previous finding that is still open or the writer's changes created it; a case that was already missing and was not named is `minor` at most (reviewer rule 11). A defect in what the test already asserts may still be raised in any review. Until now a restriction of this kind applied only after an approval (item 5 of §4.6).
3. **What a missing case is.** Reviewer rule 3 now says that a missing case is a hole only when no test exercises that class of input or that boundary. One more value of a class that a test already exercises is `minor` at most.
4. **Two wordings from the translation.** Writer rule 1 said "one thing under test per `it()`", which can be read as one function per test; it now says "one behavior". Mutant triage said "one by one", and the reviewer wrote two findings for one missing case; it now says "for each of them", and that mutants exposing the same missing case make one finding. The third shift was left as it is: the review instruction says "Review" where the Russian said "Check", which changes nothing in what is asked.

Found while doing item 2: the reviewer on OpenAI lists the fields of the request separately from the reviewer on Claude, so a field added to one did not reach the other. Each of them now has a test in which every part of the request carries its own mark.

**Checks.** 97 tests in `npm test` (10 new). Thirteen negative controls: each fix was broken in turn, and the test written for it failed.

**The run after the fixes (run 5, the same day).** The owner ran the same file again with the same models: `accepted` after 2 rounds and 7 requests, about four minutes, about 4 US cents. 38 new tests, file coverage 100%, 60 of 60 mutants. The first review approved the first variant and put the extra values it would have liked into one `minor` note. Mutation testing then left 3 mutants; the reviewer turned them into two findings, and the writer closed both in one round.

**Not verified.** That run did not need a round past the limit, because the approval came on the first round: that fix is still covered only by the tool's own tests. Its first variant was also much fuller than in run 4 (38 tests against 16), so one run cannot tell how much of the result is the new rule and how much a lucky draft. Whether the reviewer follows rules 3 and 11 on harder files, and how often a run now ends in `accepted`, only further runs will show. The price of item 2: a missing case that the reviewer notices only in a later review no longer blocks the test; it is recorded as a `minor` finding.

### 4.9 A report a person can read (2026-12-24)

Asked for by the owner after run 5: the result should be something a person can look at, with colors, and the reviewer's notes should not be lost.

- **Notes that did not block.** `summary.md` showed only the last review. In run 5 the first review approved the test with one `minor` note; the last review had none, so the note stayed only in `result.json`. The summary now has a section "Reviewer notes that did not block": the findings of approving reviews before the last one, which nobody sent back to the writer. A finding from a review that requested changes is not a note: it went to the writer.
- **`report.html`** (`src/report-html.ts`) is written next to `summary.md`. At the top the verdict in words with a mark (accepted, needs a human decision, passed the checks, did not pass); then tiles with the numbers (rounds and requests to the models, tests, line and branch coverage with what it was before, mutants detected); a list of what needs a look; the course of the loop round by round with the reviewer's findings; undetected mutants; suspected defects; the review; the test itself. In branch mode the top `report.html` is a table of the files with links to their reports. Light and dark mode follow the system setting.
- **`npm run report -- <run folder>`** (`run-report.ts`) builds the page again from `result.json`: for the runs made before this section, and after a change to the page. `result.json` now also holds `meta` (draft mode, the notes, the models, coverage before the run), which the page needs and the loop does not know. For an older result without `meta`, draft mode is told from the record and the "was … before" figures are left out.
- **Safety of the page.** A test, a finding or a mutant can hold any text, so every value from the run is escaped; the page has no scripts and loads nothing, and a content security policy in it forbids both. Status is never shown by color alone: each mark has a glyph and a word.
- **Privacy.** The page holds the test and names from the repository under test. It is written into the result folder of the run: under `runs/`, which git ignores, unless `--out` names another place.

**Checks.** 105 tests in `npm test` (8 new, and the branch-mode test now also reads the pages and rebuilds them). The page was built for runs 4 and 5 and looked at in a headless Chromium: light and dark mode, a window as narrow as a phone, and the table of a branch run built from sample data. Two things were corrected after looking: for a stopped run the line about undetected mutants said that nobody had judged them, although the reviewer had; and a path in a table broke in the middle of a word.

**Not verified.** Branch mode with real models has not been run, so its table has been built only from draft-mode results and sample data. The page was looked at in one browser engine only, and not on paper.

### 4.10 Second pass over the loop, after an independent review (2026-12-24)

The fixes of §4.8 were given to independent readers (four areas: the loop, the prompts and rules, the tests, the documents), and what each reader found went to a second one whose task was to refute it. The readers ran the loop on a stand-in for the sandbox, with scripted models, to see what it does in situations the real runs have not reached. What they confirmed, and what was done:

1. **A dispute needs an objection.** The loop called it a deadlock when the reviewer raised the same substantial finding in two reviews in a row. §4.8 then told the reviewer to name every missing case in the first review and to repeat an open one with the same `id`. Together: six findings, the writer accepts all and closes five, the reviewer repeats the sixth as told, and the run stops in round 2 as a deadlock although nobody disagreed. Now a repeated finding is a dispute only if the writer had rejected it (`stance: reject`), so the reviewer raised it again with the writer's argument in front of it. A finding the writer accepted and has not closed yet is work, and the round limit bounds it.
2. **Minor findings do not cost a round.** Rule 11 lowers a late missing case to `minor`, but a review that said `request_changes` with only minor findings still sent the test back, and mutation was never measured. The verdict now follows from the severities both ways: a blocker or major finding means `request_changes` (as before), and findings that are all `minor`/`nit` mean `approve`. The findings stay in the result as notes (§4.9). The same sentence is in the reviewer rules and in the request. A corrected verdict is marked in the transcript, on the console and in the report.
3. **The writer's objections reach the next review.** They were replaced on every round, so after a round whose run failed (no review) the reviewer no longer saw that the writer had rejected a finding, and repeated it as if ignored. They are now kept until the review they are meant for has seen them: an objection to a finding of the review goes to the next review, an objection to a finding about a mutant to the next mutant triage (see the addition below).
4. **Failed final checks are not a review.** When the review approved and the final run then failed its checks, the orchestrator's own findings were stored as "the previous review" and, repeated once, were reported as a deadlock between the models. They are now treated like findings about mutants: no dispute, and the next review compares with the approved variant.
5. **The round limit is checked.** `--max-rounds 4x` became `NaN`, and a limit that is not a number never stops the loop: every round is a paid request. The command line and `runTarget` now refuse anything but a whole number (above zero for the rounds).
6. **Which checks failed.** The summary took "Checks that failed" from the last candidate-final event, even when the variant returned was a later one that passed them. The line is now computed for the variant returned; what failed only in the loop's last attempt is a second line that says so. The report shows both, and the failed final checks in the round where they happened.
7. **Reviewer rules and requests.** Rule 3 says it is for reviews without mutation data (a mutant that a test can kill is a hole by rule 9 even when the killing case is one more value of a class already exercised). Rule 11 now says: only a previous `blocker`/`major` finding may block as "still open", and a previous `minor` one stays `minor`; a missing case is a correct assertion that needs one more input, while an assertion that contradicts the contract, cannot fail or is not deterministic is a defect that may be raised in any review before the approval; after the approval the request's closing instruction decides. A second review of the changes made after an approval now also sees the variant the first one looked at, with the same limit on late findings.
8. **Tests that could not fail.** The default of two rounds past the limit was pinned only from below; the texts of the rule files were not asserted at all; the limit of one round per draft rested on one untested line (now a helper, `draftLimits`, used by the command and by the tests; the loop also stops earlier, when a draft closes no more mutants than the one before); the two reviewer modules are now compared with the shared request text in both phases, and the target has its own mark.

Also corrected in this journal and the README: run 1 stopped on the early stop, not at a limit; the 41% baseline was for lines only; the counts "30 against 16" include two existing tests; the third wording shift of the translation is named.

**Left as it is.** A `request_changes` verdict without a single finding (allowed by the response schema) leaves nothing to compare the next review with, and that review is told to review the whole test. A final check that keeps failing after approvals ends at the round limit with no reason of its own.

**Addition after a check of this pass.** The changes above were themselves given to two readers with verifiers. Confirmed and corrected:

- The sentence about minor findings was added to every reviewer request, and in a plan review it is false: findings on a plan all go to the writer with the first test. The sentence is now about code reviews, and the request says what happens to plan findings.
- The writer's objections went to both reviews of a round. The mutant triage then read "repeat the finding" about a missing case next to "decide only on the surviving mutants", and a finding repeated there would have been counted as a mutant finding. Each objection now goes only to the kind of review that raised the finding.
- After a triage the next review was told that the writer changed the test to close all triage findings, the ones marked "equivalent" included. It is now told only the blocker and major ones.
- The line "failed in the last attempt; the result passes them" was wrong when the result is the same text: a variant that passed its fast run and failed its final run, with no other variant measured. Its failures are now listed as the result's own, with a note that the numbers come from its earlier run.
- A verdict corrected to an approval was marked in the page but not in `summary.md`, which said "the reviewer approved". Both now say that the reviewer asked for changes with minor findings only.
- Five clauses added to the rules and requests had no assertion; the README named two of the four ways the loop stops; the list of suspected defects handed to a reviewer changed after the call.

**Checks.** 121 tests in `npm test` (16 new), all passing; one more after the addition. For the new behavior of the loop, the old code was the control: the new tests of items 1, 3 and 4 describe exactly the scenarios the readers ran against it. Then each fix was broken in a copy of the repository, one at a time (30 ways), and each time a test failed.

**Not verified.** None of these changes has met real models. Whether a real reviewer lowers late findings to `minor`, and whether a real writer says `reject` when it disagrees instead of accepting and doing nothing, will show only in runs (§6 item 1).

### 4.11 The report after an independent review (2026-12-24)

Three readers went over the page of §4.9 (does it say what happened; can text from a run break it; can its tests fail), each followed by a second reader whose task was to refute the findings. The page had been looked at only for the two real runs, both of which went smoothly, and most of what was found concerns results that did not:

1. **"All pass" for a run that failed.** A run fails without a failed test when the test file does not load or no test is found. The tile said "all pass" and the timeline "0 of 0 failed". They now say that the run failed.
2. **"The last version of the test".** A stopped run returns the best variant it has, which may be an earlier one. The page now says "the test kept from this run", and "no usable test was produced" when there is none.
3. **Draft mode with several drafts.** The run also stops when a draft passed and a later one failed or closed no more mutants; the page, the summary and the console said that the draft did not pass. They now look at the result itself.
4. **`npm run report` on a branch run** built the index from the directories of the files, which exist only for files with a result: a file that was not started vanished, and the page could say "All files done". The run now saves `index.json` (the rows, the files left out, the notes, the title) and the index is rebuilt from it. For a run without that file only the pages of the files are rebuilt and the index is left as it is.
5. **Files left out.** The index was built from the files of the run alone, so with more changed files than `--max-files` it said "All files done". It now lists the changed files left out with the reasons, and says "Done, but more files wait" when some of them need tests.
6. **"Not started" after paid rounds.** A file on which the loop broke off (a model error, a sandbox failure) had the same status as a file that never reached the models. It is now "failed during the run", in the index, the summary and the console.
7. **Notes matched by `id` alone.** A note of an earlier approving review was dropped when the last review used the same `id` for something else; reviews that are not shown each other's findings may number their own from the start. A note is now the same only with the same `id` and the same text.
8. **Smaller ones.** Three numbers in the index went into the page unescaped (they are numbers by type, but a result is read back from a file); the link to a file's report was a path and not a URL; a damaged `result.json` gave an error that did not name the file; an older draft result whose draft had failed was shown as a run with models; trimming a test took quadratic time on a long run of spaces; "sent back to the writer" was printed after final checks even when the loop stopped there.
9. **Tests that could not fail.** The assertion on the rebuilt index was true before the rebuild; the escaping test never fed the repository's own messages or checked `&`; the sections for failing tests, repository checks and suspected defects had no assertion that they appear; the mutant numbers passed with a wrong formula; the command for one file had no test of its own.

**Left as it is.** The tile "N requests to the models" counts one request per turn of a model; the Claude reviewer repeats a request once when the response did not match the schema, and that repeat is not counted.

**Checks.** 125 tests in `npm test`, all passing. Each fix of this section and of the addition to §4.10 was then broken in a copy of the repository, one at a time, to see that a test fails. The pages of runs 4 and 5 were rebuilt with the new code.

**Not verified.** The index of a branch with files left out and with a file that failed during the run has been built from sample data only (and looked at in a headless Chromium); no real run has produced one.

## 5. Files in the project

```text
~/work/testduel/
├─ README.md               ← what this is and how to run it
├─ PROJECT_STATE.md        ← this file: the development journal
├─ docs/
│  └─ testduel-spec.md     ← original spec v0.2 (there are departures from it, described in §4)
├─ package.json · tsconfig.json   ← orchestrator in TypeScript (run via tsx)
├─ src/
│  ├─ types.ts            ← shared types (RunResult, WriterOutput, ReviewerVerdict, ...)
│  ├─ sandbox.ts          ← M1: temp copy → Docker → vitest+coverage(×2 flaky)+stryker → run_result
│  ├─ gates.ts            ← M2: evaluateGates(...) + validateVerdict (invariant §5.3)
│  ├─ writer-openai.ts    ← M3: GPT-writer (fetch→OpenAI, structured output, plan/code)
│  ├─ reviewer-claude.ts  ← M4: Claude-reviewer (Anthropic SDK, structured outputs)
│  ├─ reviewer-openai.ts  ← test variant of the reviewer on OpenAI (REVIEWER_PROVIDER=openai)
│  ├─ orchestrator.ts     ← M5: full loop (plan→code-loop→consensus/escalate)
│  ├─ gaps.ts · gaps-report.ts ← gap report (§4.2): analysis and markdown
│  ├─ context.ts · cover.ts ← §4.3: repository context for the models; pre-run check and summary
│  ├─ repo-checks.ts      ← §4.3: the project's own Prettier, ESLint and tsc for the new test
│  ├─ pr.ts               ← §4.4: which changed files of the branch need tests, branch-wide summary
│  ├─ report-html.ts      ← §4.9: the result of a run as a page for a person (report.html)
│  ├─ ui.ts               ← §4.5: what the project can test React components and hooks with
│  ├─ rules.ts · events.ts · files.ts ← rule assembly, printing loop progress, project file lists
│  └─ tools.ts · git.ts · coverage.ts ← tools cache, reading git, coverage parsing
├─ test/                   ← tests of the orchestrator itself on stubs (npm test)
├─ rules/
│  ├─ AUTOMATED_TESTING_GUIDELINES.md ← team's general testing guidelines: local file, not in git
│  ├─ writer.md           ← writer rules (§8.1)
│  └─ reviewer.md         ← reviewer rules (§8.2 + equivalent mutants)
├─ demos/m1.ts … m5.ts     ← milestone demos on sample-project (npm run m1..m5)
├─ run-gaps.ts             ← gap report (npm run gaps)
├─ run-cover.ts            ← missing tests for a file or for branch changes (npm run cover)
├─ run-report.ts           ← report.html for a finished run, from its result.json and index.json (npm run report)
├─ runs/                   ← run results: reports, tests, summaries (not committed to git)
└─ sample-project/         ← small project that the tests and demos work on
   ├─ package.json, tsconfig.json, vitest.config.ts, stryker.config.json
   └─ src/ math.ts, math.test.ts
```

✅ **Orchestrator language: TypeScript** (the port from `.mjs` is done). Root `package.json` (`type: module`) + `tsconfig.json` (strict). Run via `tsx` (no build step), type check with `npm run typecheck`. Orchestrator dependencies: `@anthropic-ai/sdk` and dev `typescript`, `tsx`, `@types/node` (vitest/stryker are taken from `sample-project` through a symlink in the sandbox and are not needed at the root).

---

## 6. What's next

Decided in December 2026: add no new features until the tool has been proven in practice.

1. **Runs on other, harder files,** to see the fixes of §4.8 and §4.10 under load: the first have met one run that went smoothly, the second none. The same runs will show the report (§4.9, §4.11) on results that are not smooth.
2. **A trial on a real pull request of a work repository.** Take one or two accepted tests and put them through the team's ordinary review. Based on the outcome, decide whether to develop the tool further or simplify it.
3. **Delivering tests as pull requests.** At present the tests are put into `runs/`, and a human copies them manually. What is needed is a branch with the tests and a pull request, with large sets split into parts of a manageable size. Under discussion, not done.
4. **Project knowledge as context for the models.** Today the models see the target file, the modules it imports, its existing tests and one sample test; they do not see what the project is for. To be added: the README and the documentation of the repository under test; in branch mode, the description of the pull request and of the issue it closes, which say most directly what the code is meant to do; later perhaps neighboring repositories, which is harder. How to read the pull request and the issue is open: the `gh` CLI or the GitHub API called by the tool itself, or an MCP connection to GitHub (the owner's idea). Asked for by the owner on 2026-12-24; not designed yet.
5. **A run by a pull request link.** Today the repository under test has to be cloned and installed by hand, and the tool is pointed at the folder. With a link, the tool would fetch the code and the pull request itself through `gh`, under the person's own GitHub login, so that someone else needs only TestDuel, Docker, model keys and that login. Raised by the owner on 2026-12-24; not designed yet.
6. **Rules that learn from the runs.** Today a lesson of a run reaches `rules/writer.md` and `rules/reviewer.md` only when a person reads the run and edits the rule (as in §4.8). To be added: after a run the tool collects what repeated (the same kind of finding, a missing case that only mutation testing showed, a note that did not block) and proposes a change to a rule with the evidence next to it. A person decides whether the rule changes: a model that rewrites its own rules unchecked would drift toward what is easy to pass.
7. Reviewer on Claude (envisaged in the spec, not verified with a real key: for now both roles are on OpenAI).
8. Cost accounting: tokens and money per file and per invocation, shown in the report (the first figures, read off the provider's usage page, are in §4.8).
9. Running from CI; other languages (currently only TypeScript/JavaScript with Vitest); hooks and component events where the project has no DOM environment.

---

## 7. Open questions (to be decided along the way)

1. `mutation.min_score` for **blocking** mode (0.70 is fine for warning).
2. Target granularity — a whole file or a single function.
3. Whether a cost limit per target (a token cut-off) is needed in addition to `max_rounds`.
4. ✅ DECIDED: the contract of `clamp` = precondition `min ≤ max`, NaN passthrough (recorded in JSDoc). Under this contract 2 mutants are equivalent.
5. ✅ DECIDED: the orchestrator is entirely in TypeScript (`.ts`).
6. Should the `clamp` contract (sample-project) specify the behavior with signed zero (`-0`)? The M5 tests pin it, although JSDoc is silent (over-spec vs mutation 100%).

---

## 8. Useful commands (more in the README)

```bash
cd ~/work/testduel
npm ci && (cd sample-project && npm ci)   # once
npm run typecheck       # type check
npm test                # orchestrator tests (Docker needed, no keys needed)
npm run m1              # sandbox demo (no LLM)
npm run m2              # gates demo (warning vs blocking)
# gap report for another repository (no keys, the repository is not modified):
npm run gaps -- --repo ../your-repo                      # the whole repository
npm run gaps -- --repo ../your-repo --base origin/main   # changes of the current branch, as in a PR
# missing tests for one file; --dry-run works without keys and shows what would be sent to the models:
npm run cover -- --repo ../your-repo --target src/path/to/file.ts --dry-run
npm run cover -- --repo ../your-repo --target src/path/to/file.ts --draft first.test.ts --draft second.test.ts   # loop without models, two rounds
npm run cover -- --repo ../your-repo --target src/path/to/file.ts   # paid, keys from .env
# the same for the changes of a branch (pull request): only changed lines, one file at a time
npm run cover -- --repo ../your-repo --base origin/main --dry-run          # plan: what we take, what we leave and why
npm run cover -- --repo ../your-repo --base origin/main --drafts <dir>     # loop without models on ready tests
npm run cover -- --repo ../your-repo --base origin/main                    # paid, keys from .env
# the result of a finished run as a page for the browser (no models, nothing is run again):
npm run report -- runs/cover/<run folder>
# M3–M5 are paid, keys and models are taken from .env:
npm run m3
npm run m5                          # full loop, reviewer = Anthropic
REVIEWER_PROVIDER=openai npm run m5 # test mode without Anthropic

cd sample-project
npm run test:cov        # tests + coverage
npm run mutation        # Stryker mutation testing
```
