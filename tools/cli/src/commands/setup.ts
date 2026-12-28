import { parseArgs } from "../args.ts";
import type { Command, SetupRequest } from "../command.ts";
import { isSetupStep, normalizeInviteCode, SETUP_STEPS } from "../setup/progress.ts";
import { runSetupWizard } from "../setup/wizard.ts";
import { printHelp, usageError } from "../util.ts";

const NAME = "setup";
const SUMMARY = "Walk through the first setup of the plant in this terminal (eight steps).";
const USAGE =
  "lkup setup [--check] [--url <https-url>] [--invite <XXXX-XXXX>] [--step <name>] [--data-dir <dir>]";
const DEFAULT_URL = "https://127.0.0.1:8420";

const BODY = [
  "The same eight steps as the Mac app's and the Windows Assistant's Setup tab (contracts §197),",
  "for a server PC without a desktop or an administrator who prefers the shell:",
  "  1. server        the systemd service answers (offers to start it)",
  "  2. certificate   the plant's CA in this PC's trust stores (lkup trust install)",
  "  3. admin         your email and a password",
  "  4. plant         the organization, the site, the time zone",
  "  5. people        a manager and a technician",
  "  6. phones        the technician's invite as a QR in the terminal, until the phone connects",
  "  7. first_task    a work order for the technician, until the phone finishes it",
  "  8. backup        a snapshot, then Finish",
  "",
  "The state of every step comes from the server on every pass; a prompt shows the current value",
  "as its default and Enter keeps it; Ctrl-C leaves the steps done so far done.",
  "",
  "This PC pairs as a node of kind 'station' with the first administrator invite",
  "(<data dir>/first-invite.txt: readable by root — run with sudo), or --invite, or one typed in;",
  "its key and token stay in $XDG_CONFIG_HOME/linekeeper-up/station-node.json (0600).",
  `TLS is verified against <data dir>/ca.crt. Default --url: ${DEFAULT_URL}.`,
  "",
  "  --check   print the eight states and exit: 0 when every step is done, 1 otherwise",
  `  --step    start at a step: ${SETUP_STEPS.join(", ")}`,
].join("\n");

export const setupCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io, options) {
    const parsed = parseArgs(args, {
      valueFlags: ["--url", "--invite", "--step", "--data-dir"],
      booleanFlags: ["--check"],
    });
    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, BODY);
    }
    if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
      const bad = parsed.unknown[0] ?? parsed.positionals[0];
      return usageError(io, USAGE, `unexpected argument '${bad}'`);
    }
    const url = parsed.flags.get("--url");
    const invite = parsed.flags.get("--invite");
    const step = parsed.flags.get("--step");
    const dataDir = parsed.flags.get("--data-dir");
    if (typeof invite === "string" && normalizeInviteCode(invite) === null) {
      return usageError(io, USAGE, `--invite ${invite} is not an invite code (XXXX-XXXX)`);
    }
    if (typeof step === "string" && !isSetupStep(step)) {
      return usageError(io, USAGE, `--step must be one of ${SETUP_STEPS.join(", ")}`);
    }
    if (typeof url === "string" && !/^https?:\/\/[^/\s]+/.test(url)) {
      return usageError(io, USAGE, `--url must be an https:// address, got '${url}'`);
    }
    const request: SetupRequest = {
      check: parsed.flags.has("--check"),
      ...(typeof url === "string" ? { url: url.replace(/\/+$/, "") } : {}),
      ...(typeof invite === "string" ? { invite: normalizeInviteCode(invite) ?? invite } : {}),
      ...(typeof step === "string" && isSetupStep(step) ? { step } : {}),
      ...(typeof dataDir === "string" ? { dataDir } : {}),
    };
    if (!options.setupClient) {
      io.stderr.write(
        `${BODY}\n\nlkup ${NAME}: only the server binary (lkup-server-<target>, /opt/lkup/lkup) carries this command.\n`,
      );
      return 2;
    }
    const client = await options.setupClient(request, io);
    if (typeof client === "number") return client;
    return runSetupWizard(client, io, request);
  },
};
