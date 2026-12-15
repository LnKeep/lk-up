import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { printHelp, usageError } from "../util.ts";

const NAME = "status";
const SUMMARY = "Query a running server's /api/health.";
const USAGE = "lkup status [--url <https-url>]";
const DEFAULT_URL = "https://127.0.0.1:8420";

const FIELDS = ["version", "schema_v", "instance_id", "epoch", "fingerprint", "mode"] as const;
type Field = (typeof FIELDS)[number];

const BODY = [
  "Sends GET <url>/api/health and prints the six fields the server always answers with:",
  `  ${FIELDS.join(", ")}`,
  "",
  "TLS verification is disabled for this request: the server's certificate is signed by its",
  "own local CA (plan 5.3), which most callers have not installed into their trust store.",
  "",
  `Default --url: ${DEFAULT_URL}`,
].join("\n");

type HealthResponse = Record<Field, string | number>;

function isHealthResponse(value: unknown): value is HealthResponse {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return FIELDS.every((field) => field in record);
}

/** Bun's fetch accepts this per-request TLS override; standard RequestInit does not declare it. */
interface FetchInitWithTls extends RequestInit {
  tls?: { rejectUnauthorized?: boolean };
}

export const statusCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io) {
    const parsed = parseArgs(args, { valueFlags: ["--url"] });

    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, BODY);
    }
    if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
      const bad = parsed.unknown[0] ?? parsed.positionals[0];
      return usageError(io, USAGE, `unexpected argument '${bad}'`);
    }

    const urlFlag = parsed.flags.get("--url");
    const base = (typeof urlFlag === "string" ? urlFlag : DEFAULT_URL).replace(/\/+$/, "");
    const target = `${base}/api/health`;
    const fetchImpl = io.fetch ?? fetch;
    const init: FetchInitWithTls = { tls: { rejectUnauthorized: false } };

    let response: Response;
    try {
      response = await fetchImpl(target, init);
    } catch (err) {
      io.stderr.write(`lkup status: could not reach ${target}: ${(err as Error).message}\n`);
      return 1;
    }

    if (!response.ok) {
      io.stderr.write(
        `lkup status: ${target} responded ${response.status} ${response.statusText}\n`,
      );
      return 1;
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (err) {
      io.stderr.write(
        `lkup status: ${target} did not return valid JSON: ${(err as Error).message}\n`,
      );
      return 1;
    }

    if (!isHealthResponse(payload)) {
      io.stderr.write(`lkup status: ${target} response is missing one of: ${FIELDS.join(", ")}\n`);
      return 1;
    }

    const width = Math.max(...FIELDS.map((field) => field.length));
    for (const field of FIELDS) {
      io.stdout.write(`${field.padEnd(width)}  ${payload[field]}\n`);
    }
    return 0;
  },
};
