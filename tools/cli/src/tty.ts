// Reading a secret from the terminal without echoing it (contracts §31: the passphrase of the
// keys file), and a plain line with echo (contracts §197: the answers of `lkup setup`). Only
// `bin.ts` and the server binary's `main()` call these, to build their `CliIo`; commands receive
// the readers as `io.readSecret` / `io.readLine` and never touch `process` themselves.

import { createInterface } from "node:readline";

/** A line reader over the process's terminal, or undefined when stdin is not a terminal. */
export function terminalLineReader(): ((prompt: string) => Promise<string | null>) | undefined {
  if (!process.stdin.isTTY) return undefined;
  return (prompt) =>
    new Promise((resolve) => {
      // One interface per question: the secret reader needs the raw stdin between questions.
      const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      let done = false;
      const finish = (value: string | null): void => {
        if (done) return;
        done = true;
        rl.close();
        resolve(value);
      };
      // Ctrl-C and Ctrl-D close the interface without an answer: that is the cancel.
      (rl as unknown as NodeJS.EventEmitter).on("close", () => finish(null));
      rl.question(prompt, (answer) => finish(answer));
    });
}

/** A reader over the process's terminal, or undefined when stdin is not a terminal. */
export function terminalSecretReader(): ((prompt: string) => Promise<string | null>) | undefined {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return undefined;
  return (prompt) =>
    new Promise((resolve) => {
      process.stderr.write(prompt);
      let value = "";
      const finish = (result: string | null): void => {
        stdin.off("data", onData);
        stdin.setRawMode(false);
        stdin.pause();
        process.stderr.write("\n");
        resolve(result);
      };
      const onData = (chunk: Buffer | string): void => {
        for (const ch of typeof chunk === "string" ? chunk : chunk.toString("utf8")) {
          if (ch === "\r" || ch === "\n") {
            finish(value);
            return;
          }
          // Ctrl-C, or Ctrl-D on an empty line: cancelled.
          if (ch === "\u0003" || (ch === "\u0004" && value === "")) {
            finish(null);
            return;
          }
          if (ch === "\u007f" || ch === "\b") {
            value = [...value].slice(0, -1).join("");
            continue;
          }
          if (ch >= " ") value += ch;
        }
      };
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onData);
    });
}
