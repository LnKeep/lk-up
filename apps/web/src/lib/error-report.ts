// The text behind "Copy the report" on the error screen (contracts §45 item 1): everything a
// developer needs to place a render error, as plain lines for a chat message or an email. Goes to
// the clipboard only — no endpoint, no network (decision 1 of Part VIII).

import { CLIENT_VERSION } from "./version.ts";

export interface ErrorReportInput {
  error: unknown;
  /** The route the error happened on (`pathname` + `search`). */
  route: string;
  /** This server's instance id when it is known, else null. */
  instanceId: string | null;
  /** This device's node id when the sync context is alive, else null. */
  nodeId: string | null;
  /** Unix ms of the report. */
  at: number;
}

/** The error's name and message as one line, whatever was thrown. */
export function describeError(error: unknown): { name: string; message: string; stack: string } {
  if (error instanceof Error) {
    return { name: error.name || "Error", message: error.message, stack: error.stack ?? "" };
  }
  if (typeof error === "object" && error !== null) {
    const e = error as { statusText?: unknown; status?: unknown; data?: unknown };
    // React Router's `ErrorResponse` (a thrown `Response`): status and text, no stack.
    if (typeof e.status === "number") {
      const text = typeof e.statusText === "string" && e.statusText ? ` ${e.statusText}` : "";
      const data = typeof e.data === "string" && e.data ? `: ${e.data}` : "";
      return { name: "Response", message: `${e.status}${text}${data}`, stack: "" };
    }
    try {
      return { name: "Error", message: JSON.stringify(error), stack: "" };
    } catch {
      return { name: "Error", message: String(error), stack: "" };
    }
  }
  return { name: "Error", message: String(error), stack: "" };
}

/** The report as text: one field per line, the stack last. */
export function errorReport(input: ErrorReportInput): string {
  const { name, message, stack } = describeError(input.error);
  const lines = [
    "LineKeeper Up error report",
    `Time: ${new Date(input.at).toISOString()}`,
    `App version: ${CLIENT_VERSION}`,
    `Route: ${input.route}`,
    `Instance: ${input.instanceId ?? "unknown"}`,
    `Node: ${input.nodeId ?? "unknown"}`,
    `Error: ${name}: ${message}`,
  ];
  if (stack) lines.push("Stack:", stack);
  return `${lines.join("\n")}\n`;
}
