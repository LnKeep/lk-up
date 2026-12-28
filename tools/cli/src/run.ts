// The real `CommandRunner` (`io.run`): a child process without a shell, stdin from the terminal
// (sudo and pkexec ask there), output captured. `trust`, `setup` and the service helpers use it;
// tests inject a fake and never start anything.

import { spawnSync } from "node:child_process";
import type { CommandRunner } from "./io.ts";

export const defaultRunner: CommandRunner = async (command, args) => {
  const res = spawnSync(command, args, { stdio: ["inherit", "pipe", "pipe"], encoding: "utf8" });
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ? res.error.message : undefined,
  };
};
