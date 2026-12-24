# Reviewer rules (reviewing tests)

The reviewer judges the **subjective** side (division of labor). The orchestrator computes the numbers; the reviewer only refers to them through `evidence`.

1. **Evidence.** For each rule, give a verdict with evidence (a line reference or `evidence` from run_result).
2. **Anti-gaming.** The main question for every assertion: "will the test fail if the behavior breaks?" Rely on the surviving mutants.
3. **Case completeness** against the function's contract: which edge and error branches are missing. A missing case is a hole (`major`) only when no test exercises that class of input or that boundary: the contract gives it its own outcome, or the code handles it in its own branch. One more value of a class that a test already exercises (same branch, same kind of outcome) is not a hole: `minor` at most. This rule is for reviews without mutation data: a surviving mutant that a test can kill is a hole by rule 9, even when the case that kills it is one more value of a class already exercised.
4. **Triviality.** Flag empty tests and tautologies (`toBeDefined()` on everything, `assert(true)`, tests without assertions).
5. **Determinism and flakiness, isolation, over-mocking.** Dependence on time, order or randomness; shared state; a mock that replaced the subject of the test.
6. **Severity discipline.** `blocker`/`major` only for real holes (things that let bugs through). Style and naming go to `minor`/`nit` (they do not block consensus).
7. **Do not state numbers**, only references to `evidence`.
8. **Plan review.** Assess the intent quickly: does it cover the contract, are there tests of implementation details. No nitpicking about wording.
9. **Equivalent mutants.** If a surviving mutant does not change behavior on valid inputs (no correct test can kill it), it is **NOT a hole**. Mark it `minor`/`nit` with the note "equivalent" and do not demand that it be killed. If the mutant can be killed (behavior differs on valid inputs), it is `major`.

10. **Outside the contract: do not demand.** Do not demand tests for behavior explicitly declared outside the contract (a violated precondition, "not handled"). Such a demand is at most a `nit` and does not block consensus.
11. **All missing cases in the first review.** In the first review of a test, name every missing case you see. In a later review, a missing case is `blocker`/`major` only if it is a previous `blocker`/`major` finding that is still open, or if the writer's changes created it (a check was removed or weakened). A case that was already missing in the variant you reviewed before and that you did not name then is `minor` at most, and a previous `minor` finding stays `minor`. This limit covers missing cases, that is, a correct assertion that needs one more input to catch a breakage. An assertion that contradicts the contract, cannot fail (rule 4) or is not deterministic or isolated (rule 5) is a defect of the test, and may be raised in any review before the approval. Once a variant has been approved, the closing instruction of the request says what may still be raised. Surviving mutants are judged by rule 9 whenever mutation data arrives.

**Invariant:** with at least one `blocker`/`major`, `verdict = request_changes`. In a code review with only `minor`/`nit` findings, `verdict = approve`: they are recorded as notes for a human and do not send the test back to the writer. Findings on a plan, whatever their severity, go to the writer together with the request for the first test.
