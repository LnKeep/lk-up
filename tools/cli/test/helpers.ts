import type { CliIo } from "../src/index.ts";

export interface FakeIo {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
}

export function makeIo(overrides: Partial<CliIo> = {}): FakeIo {
  let out = "";
  let err = "";
  const io: CliIo = {
    stdout: {
      write: (chunk) => {
        out += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        err += chunk;
      },
    },
    env: {},
    cwd: process.cwd(),
    platform: "linux",
    ...overrides,
  };
  return { io, stdout: () => out, stderr: () => err };
}
