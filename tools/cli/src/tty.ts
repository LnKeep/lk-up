// Reading a secret from the terminal without echoing it (contracts §31: the passphrase of the
// keys file). Only `bin.ts` and the server binary's `main()` call this, to build their `CliIo`;
// commands receive the reader as `io.readSecret` and never touch `process` themselves.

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
