export function reviewTest(runResult) {
  if (!runResult.tests_pass) {
    return {
      verdict: "request_changes",
      findings: [
        {
          id: "F1",
          severity: "blocker",
          rule: "tests-pass",
          issue: "Generated tests do not pass.",
          suggestion: "Fix failing tests before review can approve."
        }
      ]
    };
  }

  return {
    verdict: "approve",
    findings: []
  };
}
