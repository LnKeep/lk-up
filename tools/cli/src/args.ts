// Small dependency-free argument parser. Deliberately not a general-purpose
// library: it only knows the two shapes every `lkup` subcommand needs —
// `--flag value` / `--flag=value` pairs, and bare boolean flags — plus
// positional arguments. `--help` and `-h` are always recognized as booleans
// so every command gets them for free.

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | true>;
  /** Flags that looked like flags (started with "-") but were not declared. */
  unknown: string[];
}

export interface ParseArgsSpec {
  /** Flags that consume the next argument, e.g. "--profile". */
  valueFlags?: string[];
  /** Flags that are just present/absent, e.g. "--dry-run". */
  booleanFlags?: string[];
}

export function parseArgs(args: string[], spec: ParseArgsSpec = {}): ParsedArgs {
  const valueFlags = new Set(spec.valueFlags ?? []);
  const booleanFlags = new Set([...(spec.booleanFlags ?? []), "--help", "-h"]);
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const unknown: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;

    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      const key = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      if (valueFlags.has(key)) {
        flags.set(key, value);
      } else {
        unknown.push(arg);
      }
      continue;
    }

    if (valueFlags.has(arg)) {
      const value = args[i + 1];
      if (value === undefined) {
        unknown.push(arg);
      } else {
        flags.set(arg, value);
        i++;
      }
      continue;
    }

    if (booleanFlags.has(arg)) {
      flags.set(arg, true);
      continue;
    }

    if (arg.startsWith("-") && arg !== "-") {
      unknown.push(arg);
      continue;
    }

    positionals.push(arg);
  }

  return { positionals, flags, unknown };
}
