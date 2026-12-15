// Components read from the replica and written through the sync queue (contracts §37): the
// instances and the installation records as rows, the wording of statuses and actions, the status
// badge, and the writer of a batch (Replace, Install, Remove write several ops in order).

import { useLingui } from "@lingui/react/macro";
import type { ComponentStatus, InstallationAction } from "@lkup/schema";
import type { LocalWrite } from "@lkup/sync";
import { StatusBadge, type StatusTone } from "@lkup/ui";
import { useCallback, useMemo } from "react";
import { useSync } from "../sync/context.tsx";
import { useReplica } from "../sync/replica.ts";
import {
  type ComponentRow,
  componentsOf,
  type InstallationRow,
  installationsOf,
  isComponentStatus,
} from "./components.ts";

/** Every component instance in the replica's view, soft-deleted ones marked. */
export function useComponents(): ComponentRow[] {
  const states = useReplica("component_instance");
  return useMemo(() => componentsOf(states), [states]);
}

/** The live installation records in the replica's view. */
export function useInstallations(): InstallationRow[] {
  const states = useReplica("installation_record");
  return useMemo(() => installationsOf(states), [states]);
}

export interface ComponentLabels {
  status: Record<ComponentStatus, string>;
  action: Record<InstallationAction, string>;
}

/** Wording for the enums; a hook because the lingui macro binds `t` to the component. */
export function useComponentLabels(): ComponentLabels {
  const { t } = useLingui();
  return {
    status: {
      installed: t`Installed`,
      removed: t({ message: "Removed", context: "component" }),
      spare: t`Spare`,
      at_repair: t`At repair`,
    },
    action: {
      installed: t`Installed`,
      removed: t({ message: "Removed", context: "component" }),
    },
  };
}

/** Installed is lit green, a unit at repair amber; a spare on the shelf and a removed one are unlit. */
export function componentStatusTone(status: string): StatusTone {
  if (status === "installed") return "run";
  return status === "at_repair" ? "warn" : "neutral";
}

export function ComponentStatusBadge({
  status,
  testId,
  className,
}: {
  status: string;
  testId?: string;
  className?: string;
}) {
  const labels = useComponentLabels();
  const known = isComponentStatus(status) ? status : "spare";
  return (
    <StatusBadge
      tone={componentStatusTone(known)}
      data-status={known}
      data-testid={testId}
      className={className}
    >
      {labels.status[known]}
    </StatusBadge>
  );
}

/**
 * Writes a batch through `useSync().writeMany`: the ops in the given order (the contract's order
 * for a replacement), queued together in one transaction with one sync round after them — the
 * position never shows "Nothing installed" between the removal and the installation.
 */
export function useWriteAll(): (writes: readonly LocalWrite[]) => Promise<void> {
  const sync = useSync();
  return useCallback(
    async (writes) => {
      await sync.writeMany(writes);
    },
    [sync],
  );
}

/** A fresh id for a component created in place, from the node's own generator. */
export function useNewId(): () => string {
  const sync = useSync();
  return useCallback(() => {
    if (!sync.node) throw new Error("the local database is not open yet");
    return sync.node.node.newId();
  }, [sync.node]);
}
