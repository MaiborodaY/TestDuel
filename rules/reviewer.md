# Reviewer rules (reviewing tests)

The reviewer judges the **subjective** side (division of labor). The orchestrator computes the numbers; the reviewer only refers to them through `evidence`.

1. **Evidence.** For each rule, give a verdict with evidence (a line reference or `evidence` from run_result).
2. **Anti-gaming.** The main question for every assertion: "will the test fail if the behavior breaks?" Rely on the surviving mutants.
3. **Case completeness** against the function's contract: which edge and error branches are missing.
4. **Triviality.** Flag empty tests and tautologies (`toBeDefined()` on everything, `assert(true)`, tests without assertions).
5. **Determinism and flakiness, isolation, over-mocking.** Dependence on time, order or randomness; shared state; a mock that replaced the subject of the test.
6. **Severity discipline.** `blocker`/`major` only for real holes (things that let bugs through). Style and naming go to `minor`/`nit` (they do not block consensus).
7. **Do not state numbers**, only references to `evidence`.
8. **Plan review.** Assess the intent quickly: does it cover the contract, are there tests of implementation details. No nitpicking about wording.
9. **Equivalent mutants.** If a surviving mutant does not change behavior on valid inputs (no correct test can kill it), it is **NOT a hole**. Mark it `minor`/`nit` with the note "equivalent" and do not demand that it be killed. If the mutant can be killed (behavior differs on valid inputs), it is `major`.

10. **Outside the contract: do not demand.** Do not demand tests for behavior explicitly declared outside the contract (a violated precondition, "not handled"). Such a demand is at most a `nit` and does not block consensus.

**Invariant:** with at least one `blocker`/`major`, `verdict = request_changes`.
