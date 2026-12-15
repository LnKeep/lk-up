import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { defaultPlatformDataDir } from "../paths.ts";
import { notImplemented, printHelp, usageError } from "../util.ts";

const SUPPORTED_PLATFORMS = new Set(["win32", "darwin", "linux"]);

function platformOf(io: { platform?: string }): string {
  return io.platform ?? process.platform;
}

function installSteps(platform: string): string {
  const dataDir = defaultPlatformDataDir(platform);
  if (platform === "win32") {
    return [
      "Windows (WinSW), matching installers/windows/lkup.iss:",
      "  1. Copy lkup.exe, lkup-service.exe (WinSW) and lkup-service.xml into {autopf}\\LineKeeper Up.",
      `  2. Set the service environment LKUP_DATA_DIR=${dataDir}.`,
      "  3. Run 'lkup-service.exe install' then 'lkup-service.exe start' (its command line is 'lkup serve').",
      '  4. Add a firewall rule: netsh advfirewall firewall add rule name="LineKeeper Up" dir=in action=allow protocol=TCP localport=8420',
      `  5. Wait for ${dataDir}\\ca.crt to appear, then trust it: certutil -addstore root ${dataDir}\\ca.crt`,
      "",
      "The Inno Setup installer (installers/windows/lkup.iss) performs all five steps for you.",
    ].join("\n");
  }
  if (platform === "darwin") {
    return [
      "macOS (launchd), matching installers/macos/install-macos.sh:",
      "  1. Copy the lkup binary to /usr/local/lkup/lkup.",
      `  2. Create the data directory ${dataDir}.`,
      "  3. Install /Library/LaunchDaemons/net.linekeeper.up.plist (ProgramArguments:",
      `     /usr/local/lkup/lkup serve; EnvironmentVariables LKUP_DATA_DIR=${dataDir}; KeepAlive).`,
      "  4. launchctl bootstrap system /Library/LaunchDaemons/net.linekeeper.up.plist",
      "  5. Once it exists, trust the local CA: security add-trusted-cert -d -r trustRoot",
      `     -k /Library/Keychains/System.keychain ${dataDir}/ca.crt`,
      "",
      "installers/macos/install-macos.sh performs all five steps for you.",
    ].join("\n");
  }
  return [
    "Linux (systemd), matching installers/linux/install.sh:",
    "  1. Copy the lkup binary to /opt/lkup/lkup.",
    `  2. Create the system user/group 'lkup' and the data directory ${dataDir} (mode 0750, owned by lkup:lkup).`,
    "  3. Install /etc/systemd/system/lkup.service (ExecStart=/opt/lkup/lkup serve,",
    `     Environment=LKUP_DATA_DIR=${dataDir}, Restart=always, User=lkup).`,
    "  4. systemctl daemon-reload && systemctl enable --now lkup",
    `  5. Once it exists, trust the local CA: cp ${dataDir}/ca.crt /usr/local/share/ca-certificates/lkup-ca.crt`,
    "     && update-ca-certificates",
    "",
    "installers/linux/install.sh performs all five steps for you.",
  ].join("\n");
}

function uninstallSteps(platform: string): string {
  const dataDir = defaultPlatformDataDir(platform);
  if (platform === "win32") {
    return [
      "Windows: stop and uninstall the service (lkup-service.exe stop, lkup-service.exe uninstall),",
      'remove the firewall rule ("LineKeeper Up"), and leave the data dir in place:',
      `  ${dataDir}`,
      "An uninstall never deletes data — that is a separate, explicit decision for the operator.",
    ].join("\n");
  }
  if (platform === "darwin") {
    return [
      "macOS: launchctl bootout system/net.linekeeper.up, remove the LaunchDaemon plist and the",
      "copied binary, and leave the data dir in place:",
      `  ${dataDir}`,
      "An uninstall never deletes data — that is a separate, explicit decision for the operator.",
    ].join("\n");
  }
  return [
    "Linux: systemctl disable --now lkup, then remove /etc/systemd/system/lkup.service and the",
    "binary at /opt/lkup/lkup, and leave the data dir in place:",
    `  ${dataDir}`,
    "An uninstall never deletes data — that is a separate, explicit decision for the operator.",
  ].join("\n");
}

function makeCommand(
  name: "install-service" | "uninstall-service",
  summary: string,
  steps: (platform: string) => string,
): Command {
  const usage = `lkup ${name}`;
  return {
    name,
    summary,
    usage,
    run(args, io) {
      const parsed = parseArgs(args, {});
      const platform = platformOf(io);
      if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
        return printHelp(io, name, summary, usage, steps(platform));
      }
      if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
        const bad = parsed.unknown[0] ?? parsed.positionals[0];
        return usageError(io, usage, `unexpected argument '${bad}'`);
      }
      if (!SUPPORTED_PLATFORMS.has(platform)) {
        io.stderr.write(
          `lkup ${name}: unsupported platform '${platform}'. Supported: windows, macOS, linux.\n`,
        );
        return 1;
      }
      return notImplemented(io, name, steps(platform));
    },
  };
}

export const installServiceCommand = makeCommand(
  "install-service",
  "Install lkup as an OS service (WinSW / systemd / launchd).",
  installSteps,
);

export const uninstallServiceCommand = makeCommand(
  "uninstall-service",
  "Remove the lkup OS service installed by install-service.",
  uninstallSteps,
);
