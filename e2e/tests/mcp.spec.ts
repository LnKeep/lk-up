// Contracts §123 against the real server, in the smoke project: an admin sees «AI assistants (MCP)»
// on Settings → API with the plant's endpoint; a «Read and write» token for a technician speaks MCP
// to `POST /api/mcp` through the rig's request context — a legacy `initialize` (2025-06-18) then
// `tools/list` (15 tools), the modern `server/discover`, `list_work_orders` equal to the REST list of
// the same query, `create_request` twice under one key (one REQ number, shown by the browser's
// request list); a «Read only» token sees 9 tools and a write tool is -32602, and so does a «Read
// and write» token whose switch «AI assistants may make changes» is off (REST still takes its writes);
// **the relay**
// (`lkup mcp`, as a child process of Bun over real TLS with the CA from /api/trust/ca.pem) answers
// `server/discover` and `tools/call whoami` on its stdin with two lines; **the ERP script**
// (`docs/examples/erp-export.mjs`, run by Node with a manager's read token) writes both files.

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { signIn } from "./helpers.ts";
import { adminCall, createPerson, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const REPO = resolve(import.meta.dirname, "..", "..");
const rig = usePilot("MCP", SMOKE_URL, SMOKE_ADMIN_FILE);

type Json = Record<string, unknown>;

interface Made {
  id: string;
  token: string;
}

interface ToolResult {
  isError: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent: Json & { data?: Json & Array<Json>; next_cursor?: string | null };
}

interface Rpc {
  jsonrpc: string;
  id: number;
  result?: Json & { tools?: Array<{ name: string }> } & Partial<ToolResult>;
  error?: { code: number; message: string };
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** A child process that is given its input at once and waited for. */
function run(
  command: string,
  args: string[],
  opts: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env ?? process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
    child.stdin.end(opts.input ?? "");
  });
}

test("an assistant works through MCP: the page, the endpoint, the relay and the ERP script", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const dir = mkdtempSync(join(tmpdir(), "lkup-mcp-e2e-"));
  try {
    const techName = `Tech ${p.tag}`;
    const techId = await createPerson(p, techName, "technician");
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    // §123.12 (4): an assistant writes only with a «Read and write» token whose switch is on
    const token = async (
      personId: string,
      scope: "read" | "write",
      name: string,
      assistantWrites?: boolean,
    ) =>
      (
        await adminCall<Made>(p, "POST", "/api/admin/api-tokens", {
          name: `${name} ${p.tag}`,
          person_id: personId,
          scope,
          ...(assistantWrites === undefined ? {} : { assistant_writes: assistantWrites }),
        })
      ).token;
    const writer = await token(techId, "write", "Assistant", true);
    const script = await token(techId, "write", "Script");
    const reader = await token(techId, "read", "Reader");
    const managerRead = await token(managerId, "read", "ERP");

    // ----- the admin's page: Settings → API → AI assistants (MCP) -----
    await signIn(page);
    await page.goto("/settings/api");
    const block = page.getByTestId("api-mcp");
    await expect(block.getByRole("heading", { name: "AI assistants (MCP)" })).toBeVisible();
    await expect(block.getByTestId("api-mcp-endpoint")).toHaveText(`${SMOKE_URL}/api/mcp`);
    await expect(block.getByTestId("api-mcp-http")).toContainText(`"url": "${SMOKE_URL}/api/mcp"`);
    // the snippet reads the token from a variable; no secret is ever in it (review of §123 M4)
    await expect(block.getByTestId("api-mcp-http")).toContainText(`Bearer \${LKUP_API_TOKEN}`);
    await expect(block.getByTestId("api-mcp-stdio")).toContainText('"command": "<path to lkup>"');
    await expect(block.getByTestId("api-mcp-warning")).toContainText("can be misled by it");
    await expect(page.locator("body")).not.toContainText(writer);

    // ----- the endpoint, as the rig's request context speaks to it -----
    let nextId = 0;
    const mcp = async (
      secret: string,
      method: string,
      params: Json,
      opts: { name?: string; legacy?: string } = {},
    ) => {
      const headers: Record<string, string> = opts.legacy
        ? { "MCP-Protocol-Version": opts.legacy }
        : { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method };
      if (opts.name) headers["Mcp-Name"] = opts.name;
      const body = {
        jsonrpc: "2.0",
        id: ++nextId,
        method,
        params: opts.legacy ? params : { ...params, _meta: META },
      };
      return p.stand.call<Rpc>("POST", "/api/mcp", { token: secret, headers, body });
    };
    const tool = async (secret: string, name: string, args: Json): Promise<ToolResult> => {
      const r = await mcp(secret, "tools/call", { name, arguments: args }, { name });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body?.error, JSON.stringify(r.body)).toBeUndefined();
      return r.body?.result as ToolResult;
    };

    // the legacy handshake, then the list: a «Read and write» token is offered all fifteen
    const init = await p.stand.call<Rpc>("POST", "/api/mcp", {
      token: writer,
      body: {
        jsonrpc: "2.0",
        id: ++nextId,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "e2e", version: "1" },
        },
      },
    });
    expect(init.status).toBe(200);
    expect(init.body?.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "lkup" },
    });
    const noted = await p.stand.call("POST", "/api/mcp", {
      token: writer,
      headers: { "MCP-Protocol-Version": "2025-06-18" },
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    expect(noted.status).toBe(202);
    const listed = await mcp(writer, "tools/list", {}, { legacy: "2025-06-18" });
    expect(listed.body?.result?.tools).toHaveLength(15);

    // the modern, stateless revision
    const discover = await mcp(writer, "server/discover", {});
    expect(discover.status).toBe(200);
    expect(discover.body?.result?.supportedVersions).toEqual(
      expect.arrayContaining(["2026-07-28", "2025-11-25", "2025-06-18"]),
    );

    // list_work_orders is the REST list of the same query
    const titles = [`MCP order A ${p.tag}`, `MCP order B ${p.tag}`];
    for (const title of titles) {
      const made = await p.stand.call("POST", "/api/v1/work-orders", {
        token: writer,
        body: { site_id: p.site_id, title, priority: "medium" },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
    }
    const viaTool = await tool(writer, "list_work_orders", { status: ["open"], q: p.tag });
    const viaRest = await p.stand.call<{ data: Json[]; next_cursor: string | null }>(
      "GET",
      `/api/v1/work-orders?status=open&q=${encodeURIComponent(p.tag)}&order=desc&limit=20`,
      { token: writer },
    );
    expect(viaRest.status).toBe(200);
    expect(viaTool.isError).toBe(false);
    expect(viaTool.structuredContent.data).toEqual(viaRest.body?.data);
    expect(viaTool.structuredContent.next_cursor).toBe(viaRest.body?.next_cursor);
    expect(viaTool.structuredContent.data?.map((r) => r.title)).toEqual([...titles].reverse());

    // create_request twice: one request, the second answer says it was replayed
    const requestTitle = `MCP request ${p.tag}`;
    const args = { site_id: p.site_id, title: requestTitle, priority: "medium" };
    const first = await tool(writer, "create_request", args);
    expect(first.isError, JSON.stringify(first)).toBe(false);
    const number = String((first.structuredContent.data as unknown as Json | undefined)?.number);
    expect(number).toMatch(/^REQ-\d+$/);
    expect(first.content[0]?.text).toContain(`(${number})`);
    const again = await tool(writer, "create_request", args);
    expect(again.content[0]?.text).toContain("Replayed");
    expect((again.structuredContent.data as unknown as Json | undefined)?.id).toBe(
      (first.structuredContent.data as unknown as Json | undefined)?.id,
    );
    await page.goto("/requests");
    const row = page.getByRole("tabpanel").getByRole("row").filter({ hasText: requestTitle });
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await expect(row).toContainText(number);

    // a «Read and write» token made for a script (the switch off) is a reader to an assistant: nine
    // tools, a write tool is refused like a read token's — and REST takes its write as it always did
    const scripted = await mcp(script, "tools/list", {});
    expect(scripted.body?.result?.tools).toHaveLength(9);
    const scriptRefused = await mcp(
      script,
      "tools/call",
      { name: "create_request", arguments: args },
      { name: "create_request" },
    );
    expect(scriptRefused.body?.error).toMatchObject({ code: -32602, message: "Unknown tool" });
    const byScript = await p.stand.call("POST", "/api/v1/requests", {
      token: script,
      body: { site_id: p.site_id, title: `Script request ${p.tag}` },
    });
    expect(byScript.status, JSON.stringify(byScript.body)).toBe(201);

    // a «Read only» token: nine tools, and a write tool is not there to call
    const readOnly = await mcp(reader, "tools/list", {});
    expect(readOnly.body?.result?.tools).toHaveLength(9);
    const refused = await mcp(
      reader,
      "tools/call",
      { name: "create_request", arguments: args },
      { name: "create_request" },
    );
    expect(refused.body?.error?.code).toBe(-32602);

    // ----- the relay: lkup mcp over real TLS, a CA from the server, the token in a file -----
    const ca = await page.request.get("/api/trust/ca.pem");
    expect(ca.status()).toBe(200);
    const caFile = join(dir, "ca.pem");
    writeFileSync(caFile, await ca.text());
    const tokenFile = join(dir, "token.txt");
    writeFileSync(tokenFile, `${writer}\n`, { mode: 0o600 });
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "whoami", arguments: {}, _meta: META },
      },
    ];
    const relay = await run(
      "bun",
      [
        join(REPO, "tools/cli/src/bin.ts"),
        "mcp",
        "--server",
        SMOKE_URL,
        "--ca-file",
        caFile,
        "--token-file",
        tokenFile,
      ],
      { input: `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, cwd: REPO },
    );
    expect(relay.code, relay.stderr).toBe(0);
    expect(relay.stderr).not.toContain(writer);
    const out = relay.stdout.trim().split("\n");
    expect(out, relay.stdout).toHaveLength(2);
    const answers = out.map((l) => JSON.parse(l) as Rpc);
    expect(answers.find((a) => a.id === 1)?.result?.supportedVersions).toBeTruthy();
    const who = answers.find((a) => a.id === 2)?.result as ToolResult;
    expect(who.isError).toBe(false);
    expect(JSON.stringify(who.structuredContent)).toContain(techName);
    expect(relay.stdout).not.toContain(writer);

    // ----- the ERP script: Node, a manager's read token, the server's CA -----
    const managerFile = join(dir, "manager.txt");
    writeFileSync(managerFile, `${managerRead}\n`, { mode: 0o600 });
    const outDir = join(dir, "erp");
    const erp = await run(process.execPath, [
      join(REPO, "docs/examples/erp-export.mjs"),
      "--server",
      SMOKE_URL,
      "--out",
      outDir,
      "--ca",
      caFile,
      "--token-file",
      managerFile,
    ]);
    expect(erp.code, erp.stderr).toBe(0);
    expect(erp.stderr).toMatch(/costs: \d+ rows, purchase orders: \d+ lines/);
    expect(erp.stderr).not.toContain(managerRead);
    const folders = readdirSync(outDir).filter((n) => /^\d{8}T\d{6}Z/.test(n));
    expect(folders).toHaveLength(1);
    const folder = join(outDir, folders[0] as string);
    expect(readFileSync(join(folder, "costs.csv"), "utf8")).toContain(
      "source,at,work_order_number",
    );
    expect(readFileSync(join(folder, "purchase-orders.csv"), "utf8")).toContain("po_number,vendor");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
