// «AI assistants (MCP)» under the token table of Settings → API (contracts §123.10): the address of
// the server's MCP endpoint, and the two ways an assistant can use it — by address (a client that
// takes a URL and a header) and by starting a program (`lkup mcp`, the stdio relay: Claude Desktop
// takes no remote server from its configuration file). The snippets are code; the sentences go
// through lingui. A snippet NEVER holds a secret (review of §123, M4): the address one names the
// variable `LKUP_API_TOKEN` in the client's own `${…}` syntax, because a client's configuration file
// is the kind of file that ends up in a repository; the program one keeps the token in a file.

import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useId, useState } from "react";

export async function copyText(text: string): Promise<boolean> {
  try {
    await globalThis.navigator?.clipboard?.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function CopyButton({ text, testId }: { text: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      onClick={() => {
        void copyText(text).then(setCopied);
      }}
      data-testid={testId}
    >
      {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
    </Button>
  );
}

/** The variable the address snippet reads the token from (Claude Code expands `${NAME}` in `headers`). */
export const MCP_TOKEN_VARIABLE = "LKUP_API_TOKEN";

/**
 * The configuration of a client that connects by address, in Claude Code's `.mcp.json` shape. The
 * token is the variable `${LKUP_API_TOKEN}`, never a secret; Help gives Cursor's and VS Code's own
 * syntax.
 */
export function mcpAddressSnippet(origin: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        "linekeeper-up": {
          type: "http",
          url: `${origin}/api/mcp`,
          headers: { Authorization: `Bearer \${${MCP_TOKEN_VARIABLE}}` },
        },
      },
    },
    null,
    2,
  );
}

/** The configuration of a client that starts a program (Claude Desktop): the token stays in a file. */
export function mcpProgramSnippet(origin: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        "linekeeper-up": {
          command: "<path to lkup>",
          args: [
            "mcp",
            "--server",
            origin,
            "--ca-file",
            "<path to lkup-ca.pem>",
            "--token-file",
            "<path to a file holding the token>",
          ],
        },
      },
    },
    null,
    2,
  );
}

export function ApiMcpBlock({ origin }: { origin: string }) {
  const headingId = useId();
  const endpoint = `${origin}/api/mcp`;
  const address = mcpAddressSnippet(origin);
  const program = mcpProgramSnippet(origin);
  return (
    <section className="api-tokens__mcp" data-testid="api-mcp" aria-labelledby={headingId}>
      <h2 className="settings__subtitle" id={headingId}>
        <Trans>AI assistants (MCP)</Trans>
      </h2>
      <p className="ui-muted settings__note">
        <Trans>
          An AI assistant that speaks MCP can use these tokens too: it reads as the token's person.
          It writes only with a “Read and write” token made with “AI assistants may make changes
          with this token” ticked.
        </Trans>
      </p>
      <div className="api-tokens__base">
        <strong>
          <Trans>Address</Trans>
        </strong>
        <code data-testid="api-mcp-endpoint">{endpoint}</code>
        <CopyButton text={endpoint} testId="api-mcp-endpoint-copy" />
      </div>

      <h3 className="api-tokens__mcp-title">
        <Trans>Assistants that connect by address</Trans>
      </h3>
      <code className="api-tokens__curl" data-testid="api-mcp-http">
        {address}
      </code>
      <p className="api-tokens__mcp-row">
        <CopyButton text={address} testId="api-mcp-http-copy" />
      </p>
      <p className="ui-muted settings__note" data-testid="api-mcp-http-env">
        <Trans>
          Set the environment variable LKUP_API_TOKEN to the token, in the environment the assistant
          starts from. Never put the token itself in this file, and never commit a configuration
          file that holds one.
        </Trans>
      </p>
      <p className="ui-muted settings__note">
        <Trans>
          The computer that runs the assistant must reach this address and trust the server
          certificate.
        </Trans>
      </p>

      <h3 className="api-tokens__mcp-title">
        <Trans>Assistants that start a program (Claude Desktop)</Trans>
      </h3>
      <code className="api-tokens__curl" data-testid="api-mcp-stdio">
        {program}
      </code>
      <p className="api-tokens__mcp-row">
        <CopyButton text={program} testId="api-mcp-stdio-copy" />
      </p>
      <p className="ui-muted settings__note">
        <Trans>
          lkup is this server's program: on the Mac it is inside the LineKeeper Up app (see Help).
        </Trans>
      </p>
      <p className="ui-muted settings__note">
        <Trans>
          Save the token, shown once when you make it, in a file only you can read, and the server
          certificate (the link above) as lkup-ca.pem; then fill in the three paths.
        </Trans>
      </p>

      <p className="api-tokens__warning" role="note" data-testid="api-mcp-warning">
        <Trans>
          An assistant reads text other people typed — anonymous reports included — and can be
          misled by it. Give it a “Read only” token unless it must write, and check what it writes.
        </Trans>
      </p>
    </section>
  );
}
