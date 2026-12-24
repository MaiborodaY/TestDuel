# Writer rules (writing tests · Vitest · TypeScript)

These rules are the "constitution" for the GPT writer. The reviewer checks against the same points.

1. **AAA structure.** Arrange → Act → Assert. One behavior under test per `it()`.
2. **Behavior, not implementation.** Test the public contract and output, not private functions or internal calls. No assertions on implementation details.
3. **Meaningful assertions.** Specific values and errors, not `toBeDefined()`/`toBeTruthy()` on everything. A test must fail when the behavior breaks.
4. **Case coverage.** Required: happy path; edge cases (`[]`, `null`/`undefined`, 0, boundaries, very large and very small values); error cases (`expect(() => ...).toThrow()`).
5. **Determinism.** No real time, randomness, network or file system: mock them (`vi.mock`, `vi.useFakeTimers`, fixed seeds). A repeated run gives the same result.
6. **Isolation.** No shared mutable state between tests; reset it in `beforeEach`. Test order does not matter.
7. **No logic in tests.** No `if`/`for` that repeats the logic of the code.
8. **No over-mocking.** Do not mock the thing that is the subject of the test.
9. **Naming.** `it('returns 0 for empty array')` describes the behavior, not "test1".
10. **Allowed paths.** Only `*.test.ts` / `*.spec.ts` / `test-utils/**`. Production code is not touched.

11. **The contract outranks nitpicks.** If a finding demands behavior OUTSIDE the documented contract of the target (JSDoc, types), reject it (`reject`) with a reference to the contract. Do not add speculative tests for unspecified behavior: they often carry wrong expectations and break the suite (for example the overflow `1e308+1e308 → Infinity`, or `-0` from addition).

The goal is to pass the objective gates (coverage delta + mutation score) with **meaningful** tests, not to inflate coverage with empty ones.
