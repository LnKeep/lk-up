import type { Command } from "./command.ts";
import { backupCommand } from "./commands/backup.ts";
import { demoCommand } from "./commands/demo.ts";
import { installServiceCommand, uninstallServiceCommand } from "./commands/installService.ts";
import { mcpCommand } from "./commands/mcp.ts";
import { migrateCommand } from "./commands/migrate.ts";
import { pairCommand } from "./commands/pair.ts";
import { resetSecondFactorCommand } from "./commands/resetSecondFactor.ts";
import { restoreCommand } from "./commands/restore.ts";
import { restoreKeysCommand } from "./commands/restoreKeys.ts";
import { serveCommand } from "./commands/serve.ts";
import { setupCommand } from "./commands/setup.ts";
import { statusCommand } from "./commands/status.ts";
import { trustCommand } from "./commands/trust.ts";
import { versionCommand } from "./commands/versionCommand.ts";

// Order here is display order in `lkup --help`.
export const registry: Command[] = [
  serveCommand,
  setupCommand,
  installServiceCommand,
  uninstallServiceCommand,
  backupCommand,
  restoreCommand,
  restoreKeysCommand,
  resetSecondFactorCommand,
  migrateCommand,
  trustCommand,
  pairCommand,
  demoCommand,
  statusCommand,
  mcpCommand,
  versionCommand,
];
