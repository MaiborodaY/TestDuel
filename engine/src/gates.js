export function gatesPass(runResult, reviewerVerdict) {
  const findings = reviewerVerdict.findings ?? [];

  const hasBlockingFindings = findings.some((finding) =>
    ["blocker", "major"].includes(finding.severity)
  );

  return (
    runResult.tests_pass === true &&
    reviewerVerdict.verdict === "approve" &&
    hasBlockingFindings === false
  );
}
