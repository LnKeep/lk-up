#!/usr/bin/env bun
// Thin bin: wires runCli() to the real process. Keep this file free of logic
// so the server binary can call runCli() directly instead of shelling out here.
import { runCli, terminalLineReader, terminalSecretReader } from "./index.ts";

async function main(): Promise<void> {
  const io = {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    readSecret: terminalSecretReader(),
    readLine: terminalLineReader(),
    stdin: process.stdin,
  };
  const code = await runCli(process.argv.slice(2), io);
  process.exit(code);
}

await main();
