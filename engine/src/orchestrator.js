import path from "node:path";
import fs from "fs-extra";
import YAML from "yaml";

import { writeInitialTest } from "./mock-writer.js";
import { reviewTest } from "./mock-reviewer.js";
import { applyFiles, runTests } from "./sandbox.js";
import { gatesPass } from "./gates.js";

async function main() {
  const configPath = path.resolve("testduel.config.yaml");
  const configRaw = await fs.readFile(configPath, "utf8");
  const config = YAML.parse(configRaw);

  const repoPath = path.resolve(config.target.repo);
  const runsDir = path.resolve(config.output.runs_dir);

  await fs.ensureDir(runsDir);

  console.log("TestDuel fake MVP");
  console.log("Target repo:", repoPath);
  console.log("Target unit:", config.target.unit);
  console.log("");

  const writerOutput = writeInitialTest();

  await applyFiles(repoPath, writerOutput.files);

  const runResult = await runTests(repoPath, config.commands.test);
  const reviewerVerdict = reviewTest(runResult);

  const accepted = gatesPass(runResult, reviewerVerdict);

  const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");

  const report = {
    run_id: runId,
    target: config.target,
    writer_output: writerOutput,
    run_result: runResult,
    reviewer_verdict: reviewerVerdict,
    accepted,
    created_at: new Date().toISOString()
  };

  const reportPath = path.join(runsDir, `${runId}.json`);

  await fs.writeJson(reportPath, report, {
    spaces: 2
  });

  console.log("Tests pass:", runResult.tests_pass);
  console.log("Reviewer verdict:", reviewerVerdict.verdict);
  console.log("Accepted:", accepted);
  console.log("Report:", reportPath);

  if (!accepted) {
    console.log("");
    console.log("Test output:");
    console.log(runResult.output);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
