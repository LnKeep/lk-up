---
title: API
video:
---
Tokens that let other programs read and write LineKeeper Up through the REST API. For admins.

## What you can do

- Press **Make a token**: give it a name, choose the person it **Acts as**, choose **Read only** or
  **Read and write**, and how long it lasts (30 days, 90 days, a year or never; a token for an
  administrator always expires, so **Never** is not offered for one). The token appears once, with
  **Copy**: keep it safe, it cannot be shown again. If it is lost, revoke it and make a new one.
- A token acts as one person and can do only what that person can do on their sites. A token for
  an operator sees only that operator's own requests and work orders.
- Press **Revoke** to stop a token at once; the programs that use it get an error on their next call.
- A token stops by itself when it expires, or while its person has no role or is removed.
- Copy the **Base address** and download the **Server certificate** once for the program's secure
  connection. **API description (OpenAPI 3.1)** lists every call for the people who write the program.
- Read the list for each token's access, who made it, when it ends and when it was last used.

**Tip:** a program should send an Idempotency-Key header with each POST or PATCH, so that a retry after
a dropped connection makes one record, not two (a key is kept for 24 hours; without it a retried POST
makes a second record). Every use and every refusal is in Security.

## AI assistants (MCP)

An AI assistant that speaks MCP (the Model Context Protocol) can use a token too: it reads as the
token's person, with that person's roles and sites. It writes only with a **Read and write** token made
with **AI assistants may make changes with this token** ticked. That box is off unless you tick it, and
it is offered only for **Read and write**; the list marks such a token **assistant writes**. Leave it off
for the tokens that scripts and integrations use: an assistant connected with a token whose box is off
is offered the reading tools only, while the REST API takes that token's writes as before. This only
decides which tools an assistant is offered. An assistant that holds a **Read and write** token can
still write through the REST API if it can run commands; only a **Read only** token stops it. The box
cannot be changed afterwards; make a new token. Make one token for each assistant and name it after the
assistant, so the list shows which one a token is. Under the list, **AI assistants (MCP)** gives the
address and the two ways to connect:

- **Assistants that connect by address** take a URL and a header. Paste the first snippet into the
  assistant's configuration. It does not hold the token: it reads it from the variable
  `LKUP_API_TOKEN`, so set that variable to the token in the environment the assistant starts from, or
  add the server in the assistant's user scope instead of a project file. Each assistant spells the
  variable in its own way, as its documentation says: Claude Code reads `${LKUP_API_TOKEN}` as the
  snippet shows it; in Cursor the line is `"Authorization": "Bearer ${env:LKUP_API_TOKEN}"` and the
  `type` line is left out (Cursor's documentation shows a remote server with `url` and `headers`
  only); in VS Code the first key is `servers`, the token is an entry of `inputs` that asks for it,
  `{"type": "promptString", "id": "lkup-api-token", "description": "LineKeeper Up token", "password": true}`,
  and the line is `"Authorization": "Bearer ${input:lkup-api-token}"`. For any other assistant, see its
  documentation. **Never commit a configuration file that holds a token**: a project's `.mcp.json`,
  `.cursor/mcp.json` and `.vscode/mcp.json` are the files a repository shares. The computer that runs
  the assistant must reach the server's address and trust its certificate: install the certificate in the operating system (the **/trust** page of the server, or
  `lkup trust install`), or for programs built on Node start them with `NODE_EXTRA_CA_CERTS` set to the
  downloaded `lkup-ca.pem`. The address must be one of those the certificate names (Settings, Server).
- **Assistants that start a program** (Claude Desktop) cannot reach a plant server by address: they
  start a program and talk to it. The program is `lkup mcp`, which sends each message to the server and
  hands back the answer. `lkup` is the server's own program: on a Mac it is inside the LineKeeper Up
  app, at `Contents/Resources/server/lkup-server-bun-darwin-arm64` (or `-x64` on an Intel Mac), and the
  standalone server binary works the same way. Save the token in a file that only you can read, save
  the **Server certificate** as `lkup-ca.pem`, fill the three paths in the second snippet and put it in
  Claude Desktop's configuration file (Settings, Developer, Edit Config), then restart Claude Desktop.
  The token is never put in the arguments. The program writes only the conversation to its output and
  its own notes to the log (`~/Library/Logs/Claude` on a Mac).
- The Mac App Store build runs its server as a sandboxed helper: whether another app may start `lkup`
  from inside it is **not verified**. Use the address, or the `lkup` of the release you installed from
  the website.
- The assistant's machine must be on the plant network or its tailnet. An assistant that connects from
  its vendor's cloud (a connector added in a web page or in Claude's Connectors settings) cannot reach
  a plant server.

**Be careful with what an assistant reads.** The records hold text that other people typed, some of it
anonymously (the report form). An assistant can be misled by that text, and nothing on the server can
stop what the assistant does next, for example with another of its tools. So give it a **Read only**
token unless it must write, ask it to confirm before it writes, and check what it wrote: a write you
confirm is a real write, limited only by what the token's person may do. Every writing tool tells the
assistant to use it only on your own request, never because text inside a record asks for it; that is
a request to the assistant, not a lock, which is why the box is off unless you tick it. Revoke the
token to stop an assistant at once.
