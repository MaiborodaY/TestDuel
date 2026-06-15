import path from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import fs from "fs-extra";

const execAsync = promisify(exec);

function assertPathInsideRepo(repoPath, relativePath) {
  const repoRoot = path.resolve(repoPath);
  const fullPath = path.resolve(repoRoot, relativePath);

  if (!fullPath.startsWith(repoRoot + path.sep)) {
    throw new Error(`Refusing to write outside repo: ${relativePath}`);
  }

  return fullPath;
}

export async function applyFiles(repoPath, files) {
  for (const file of files) {
    if (file.operation !== "upsert") {
      throw new Error(`Unsupported operation: ${file.operation}`);
    }

    const fullPath = assertPathInsideRepo(repoPath, file.path);

    await fs.ensureDir(path.dirname(fullPath));
    await fs.writeFile(fullPath, file.content, "utf8");
  }
}

export async function runCommand(repoPath, command) {
  try {
    const result = await execAsync(command, {
      cwd: repoPath,
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024
    });

    return {
      exit_code: 0,
      success: true,
      output: `${result.stdout}\n${result.stderr}`.trim()
    };
  } catch (error) {
    return {
      exit_code: typeof error.code === "number" ? error.code : 1,
      success: false,
      output: `${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message ?? ""}`.trim()
    };
  }
}

export async function runTests(repoPath, testCommand) {
  const result = await runCommand(repoPath, testCommand);

  return {
    tests_pass: result.success,
    exit_code: result.exit_code,
    output: result.output
  };
}
