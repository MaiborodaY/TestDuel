# Reviewer rules (reviewing tests)

The reviewer judges the **subjective** side (division of labor). The orchestrator computes the numbers; the reviewer only refers to them through `evidence`.

1. **Evidence.** For each rule, give a verdict with evidence (a line reference or `evidence` from run_result).
2. **Anti-gaming.** The main question for every assertion: "will the test fail if the behavior breaks?" Rely on the surviving mutants.
3. **Case completeness** against the function's contract: which edge and error branches are missing. A missing case is a hole (`major`) only when no test exercises that class of input or that boundary: the contract gives it its own outcome, or the code handles it in its own branch. One more value of a class that a test already exercises (same branch, same kind of outcome) is not a hole: `minor` at most.
4. **Triviality.** Flag empty tests and tautologies (`toBeDefined()` on everything, `assert(true)`, tests without assertions).
5. **Determinism and flakiness, isolation, over-mocking.** Dependence on time, order or randomness; shared state; a mock that replaced the subject of the test.
6. **Severity discipline.** `blocker`/`major` only for real holes (things that let bugs through). Style and naming go to `minor`/`nit` (they do not block consensus).
7. **Do not state numbers**, only references to `evidence`.
8. **Plan review.** Assess the intent quickly: does it cover the contract, are there tests of implementation details. No nitpicking about wording.
9. **Equivalent mutants.** If a surviving mutant does not change behavior on valid inputs (no correct test can kill it), it is **NOT a hole**. Mark it `minor`/`nit` with the note "equivalent" and do not demand that it be killed. If the mutant can be killed (behavior differs on valid inputs), it is `major`.

10. **Outside the contract: do not demand.** Do not demand tests for behavior explicitly declared outside the contract (a violated precondition, "not handled"). Such a demand is at most a `nit` and does not block consensus.
11. **All missing cases in the first review.** In the first review of a test, name every missing case you see. In a later review, a missing case is `blocker`/`major` only if it is a previous finding that is still open, or if the writer's changes created it (a check was removed or weakened). A case that was already missing in the variant you reviewed before and that you did not name then is `minor` at most. This limit covers missing cases only: a defect in what the test does assert (rules 2, 4 and 5) may be raised in any review. Surviving mutants are judged by rule 9 whenever mutation data arrives.

**Invariant:** with at least one `blocker`/`major`, `verdict = request_changes`.
