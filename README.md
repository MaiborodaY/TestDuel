# TestDuel

TestDuel finds untested code in a repository and writes the missing tests.
One model writes a test and another reviews it, but neither decides: every test is run, and what it actually catches is measured.

**Status:** a prototype for manual local runs. It works with TypeScript and JavaScript projects whose tests are written in Vitest.

## How it works

```mermaid
flowchart TD
    A[Analysis: which lines the existing tests do not execute] --> B[The writer writes a test by the rules]
    B --> C[Run in a container: tests twice, types, formatting, coverage]
    C -->|failed| B
    C -->|passed| D[The reviewer reviews the test]
    D -->|findings| B
    D -->|approved| E[Mutations: the code is deliberately broken in small ways]
    E -->|an important break went undetected| B
    E -->|everything detected or the rest is harmless| F[Test accepted]
    B -.->|out of rounds or the models are deadlocked| G[Stop: a human decides]
```

1. **Analysis.** TestDuel runs the project's existing tests and sees which lines they do not execute. No model is needed at this step.
2. **Test.** The writer (an OpenAI model) writes a new test file by the rules in `rules/`.
3. **Run.** The test runs in a container without network access: does it pass twice in a row, do the types check, what does it cover. The test is formatted and checked with the project's own tools (Prettier, ESLint, `tsc`) if the project has them set up.
4. **Review.** The reviewer (an Anthropic model or a second OpenAI model) reviews the test against the rules. It is told to name every missing case in its first review: in a later review the rules let it hold the test back for a missing case only if it named that case before or the writer's changes created it. A case that an undetected mutant exposes (step 5) can still send the test back. Findings rated minor are kept as notes for a human and do not cost a round.
5. **Mutations.** Stryker makes small breaks in the code, for example it changes `<` to `<=`. Each such break is called a mutant. If the tests still pass after it, they do not check that place. The reviewer decides which undetected mutants matter, and those go back to the writer.

The loop ends with an accepted test or with a stop, after which a human decides. Either way the result comes with numbers: how many lines are executed and how many mutants are detected.

## Requirements

- Node.js 22, Docker (running) and git.
- In the target repository: installed dependencies (`node_modules`) and tests in Vitest.
- Model API keys: OpenAI for the writer and Anthropic for the reviewer. One OpenAI key is enough (`REVIEWER_PROVIDER=openai`), but then the same company writes and reviews.

You do not need to install coverage or Stryker in the target project: TestDuel keeps them in its own cache (`~/.cache/testduel`), downloads them through npm on the first run and does not add them to the project.

The gap report and the trial modes (`--dry-run`, `--draft`) work without keys.

## Installation

```bash
git clone https://github.com/MaiborodaY/TestDuel.git
cd TestDuel
npm ci
(cd sample-project && npm ci)   # needed for npm test and the demos
cp .env.example .env            # fill in the keys and models; .env is not committed
```

## Commands

In every command `--repo` is the path to the target repository. It is only read.

### Gap report (no models)

```bash
npm run gaps -- --repo ../your-repo                      # the whole repository
npm run gaps -- --repo ../your-repo --base origin/main   # only the changes of the current branch, as in a pull request
```

The result is `report.md` and `report.json` in `runs/gaps/`: which files and lines the tests do not execute and, for some of the files, which mutants they do not detect.

| Option | What it does |
|---|---|
| `--mutate a.ts,b.ts` | mutation testing only for these files |
| `--mutation-top N` | mutation testing for the N files in which the tests execute the most lines |
| `--no-mutation` | no mutation testing, coverage only (faster) |
| `--out <dir>` | where to put the report |

### A test for one file

```bash
npm run cover -- --repo ../your-repo --target src/path/to/file.ts --dry-run   # no models: what would go into the request
npm run cover -- --repo ../your-repo --target src/path/to/file.ts             # with models, costs money
```

### Tests for the changes of a branch

```bash
npm run cover -- --repo ../your-repo --base origin/main --dry-run   # the plan: which files are taken, which are not and why
npm run cover -- --repo ../your-repo --base origin/main             # with models, costs money
```

In this mode only the changed lines are checked: both coverage and mutations are counted on them.

| Option | What it does |
|---|---|
| `--dry-run` | no model is called; the exact text of the first request is saved |
| `--max-files N` | at most N files per run (5 by default) |
| `--max-rounds N` | at most N rounds per file (4 by default; a whole number above zero). Once the reviewer has approved a test, closing what mutations then show may take up to 2 more rounds |
| `--target <file>` together with `--base` | only this file out of the branch changes |
| `--draft <test>` | a ready test file is used instead of the writer; the reviewer is not called |
| `--drafts <dir>` | the same for a branch: the tests lie in the directory under the paths of the new tests |
| `--report <report.json>` | a ready `gaps` report instead of a new analysis |
| `--out <dir>` | where to put the results |

With `--draft` you can also run a test of your own: it goes through the same checks as a test from a model.

## Output

Everything goes to `runs/cover/…`; TestDuel writes nothing to the target repository.

| File or folder | What is in it |
|---|---|
| `report.html` | the same outcome as a page to open in a browser: the verdict, the numbers, the course of the loop round by round, what needs a look, and the test itself |
| `summary.md` | the outcome as text: what was accepted and what was not, coverage and mutation numbers, undetected mutants, the reviewer's last findings and its notes that did not block the test |
| `result.json` | the full record of a file's run; the two files above are made from it |
| `index.json` | branch mode only: the list of files behind the top `report.html`, including those not started or left out |
| `tests/` | accepted tests under the paths where they belong in the repository |
| `not-accepted/` | tests the loop did not accept: a human looks at them |
| `files/NN-…/` | for each file: the context for the models, the outcome and the full course of the loop; with `--dry-run`, the text of the first request |

In single-file mode there are no `tests/` and `files/` folders: the test lies in the result folder under its own path. To take the accepted tests, copy them into the repository; TestDuel prints the exact command at the end of the run.

In branch mode the top `report.html` is a table of the files with a link to each file's own report; it also lists the changed files the run left out, and does not call the run complete while some of them still need tests. A file is shown as not started when no model was called for it, and as failed during the run when the loop broke off on an error. The page is one file with no scripts and no network requests, so it can be opened straight from the disk. It holds the test and names from the repository under test: treat it like the code itself when you pass it on.

```bash
npm run report -- runs/cover/<run folder>   # builds report.html again for a finished run; calls no models and runs nothing
                                            # (a branch run made before index.json existed: only the pages of its files)
```

A file ends in one of two ways:

- **accepted**: the test passes, the reviewer approved it, mutations were measured.
- **escalated**: the loop stopped and the decision is up to a human. It stops when the rounds run out, when the models are deadlocked (the writer argued against a finding and the reviewer raised it again), when a fix by the writer left no fewer undetected mutants, or when mutation testing produced no report. The best test it has and its numbers are saved.

## Rules for the models

- `rules/writer.md` and `rules/reviewer.md` are the role rules; they are part of the repository.
- Your team's testing guidelines are a separate, optional file. Put it at `rules/AUTOMATED_TESTING_GUIDELINES.md` (the path is in `.gitignore`) or name it in `TESTDUEL_GUIDELINES`. It is added to the rules of both roles.

Besides the rules, the models get the context of the project: where the tests live, how they are usually written, which path aliases the project has and what it tests components with.

## Security

- Generated tests are executed in Docker: no network, no keys in the environment, the project is a temporary copy, `node_modules` is read-only.
- The target repository is only read.
- The model providers receive: the source of the target file, the modules related to it (up to 500 lines), the existing tests of that file, one sample test and the rules. `--dry-run` saves the exact text of the request, so you can read it before a paid run.
- Keys are read only from `.env`.
- `TESTDUEL_ISOLATION=process` runs the tests without Docker. Generated code can then read your files, so this mode is suitable only for debugging.

## Limitations

- TypeScript and JavaScript with Vitest only.
- The tool has had little testing with real models: five runs on one file of one project. Two tests were accepted; the other three runs stopped and were left to a human: one on an early stop that fired wrongly, two at the round limit. The reviewer on Claude has not been tried with a real key.
- The round limit and the reviewer rules were changed before the latest run (the journal, §4.8). That run was accepted, but it did not need the rounds past the limit, so that part is covered only by the tool's own tests. After that run the rule for when the models are deadlocked and several reviewer instructions were changed again (§4.10); those changes have not met real models yet.
- React components are tested with what the project has installed. With Testing Library and jsdom or happy-dom, the test is written with them (this mode has not been verified by a run). With only `react-dom`, the test renders the component to a string: no events and no effects. Hooks are taken only when a DOM environment is available.
- One new test file is written per source file; existing tests are not changed.
- ESLint, Prettier and `tsc` settings are taken only from the project root; monorepos with per-package settings are not supported.
- The tool does not count cost. The five runs so far took three to six minutes each and cost about 22 US cents together at the provider (about 6 for a run of four rounds, about 4 for a run of two), with `gpt-6-luna` writing and `gpt-6.1-terra` reviewing.
- Tests are not delivered to the repository automatically: TestDuel creates neither a branch nor a pull request.

## Development

```bash
npm test            # the tool's own tests, with stubs instead of models; needs Docker, no keys, about seven minutes
npm run typecheck   # type check
npm run m1          # a demo on sample-project: a run in a container without models (m2: the gates, m3–m5: with models)
```

| Where | What |
|---|---|
| `run-gaps.ts`, `run-cover.ts` | the two commands |
| `run-report.ts`, `src/report-html.ts` | the page with the result of a run |
| `src/gaps.ts`, `src/gaps-report.ts` | gap analysis and the report |
| `src/orchestrator.ts` | the loop: writer → run → reviewer → mutations |
| `src/sandbox.ts`, `src/repo-checks.ts` | the run in a container and the checks with the project's tools |
| `src/gates.ts` | the conditions a test must meet to be accepted |
| `src/context.ts`, `src/ui.ts` | the project context for the models |
| `src/pr.ts` | which changed files of a branch need tests |
| `src/writer-openai.ts`, `src/reviewer-claude.ts`, `src/reviewer-openai.ts` | the requests to the models |
| `test/` | the tool's tests |
| `sample-project/` | a small project for the tests and demos |

## Documents

- [PROJECT_STATE.md](PROJECT_STATE.md): the development journal. What was built and why, what has been verified and what has not.
- [docs/testduel-spec.md](docs/testduel-spec.md): the original specification. The implementation departs from it in places; the departures are described in the journal.
