// What the asset and location screens share (plan 4.2, 5.8; contracts §21): rows read from the
// replica, the wording of kinds, statuses and criticality, the status lamp, the sites a person
// may write assets on, this server's instance id for the label QR, and resolving a scanned or
// typed code to an asset.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  type AssetKind,
  type AssetStatus,
  type Criticality,
  roleAt,
  roleAtLeast,
  switchedOff,
} from "@lkup/schema";
import {
  isAssetKind,
  isAssetStatus,
  isCriticality,
  toAssetRow,
  toLocationRow,
  toSiteRow,
} from "@lkup/schema/report-data";
import type { EditableState, EntityState } from "@lkup/sync";
import { EmptyState, StatusBadge, type StatusTone } from "@lkup/ui";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { atLeast } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive, useReplica, useRole } from "../sync/replica.ts";
import { type AssetQrTarget, codeKey } from "./asset-qr.ts";
import type { AssetRow, LocationRow, SiteRow } from "./asset-tree.ts";
import { fetchHealth } from "./health.ts";
import { getServerBase } from "./server.ts";

// The rows and the enums' readers live in @lkup/schema (contracts §91.3); kept here by name.
export { isAssetKind, isAssetStatus, isCriticality, toAssetRow, toLocationRow, toSiteRow };

function editable(states: readonly EntityState[]): EditableState[] {
  return states.filter((s): s is EditableState => s.cls === "editable");
}

export interface AssetData {
  sites: SiteRow[];
  locations: LocationRow[];
  assets: AssetRow[];
  siteById: Map<string, SiteRow>;
  locationById: Map<string, LocationRow>;
  assetById: Map<string, AssetRow>;
  /** Every asset and location state, soft-deleted ones included (codes stay taken). */
  allAssets: Array<AssetRow & { deleted: boolean }>;
  allLocations: Array<LocationRow & { deleted: boolean }>;
}

/** Live sites, locations and assets from the view, as rows with lookups. */
export function useAssetData(): AssetData {
  const siteStates = useLive("site");
  const locationStates = useReplica("location");
  const assetStates = useReplica("asset");
  return useMemo(() => {
    const sites = siteStates.map(toSiteRow).sort((a, b) => a.name.localeCompare(b.name));
    const allLocations = editable(locationStates).map((s) => ({
      ...toLocationRow(s),
      deleted: Boolean(s.fields.deleted_at),
    }));
    const allAssets = editable(assetStates).map((s) => ({
      ...toAssetRow(s),
      deleted: Boolean(s.fields.deleted_at),
    }));
    const locations = allLocations.filter((l) => !l.deleted);
    const assets = allAssets.filter((a) => !a.deleted);
    return {
      sites,
      locations,
      assets,
      siteById: new Map(sites.map((s) => [s.id, s])),
      locationById: new Map(locations.map((l) => [l.id, l])),
      assetById: new Map(assets.map((a) => [a.id, a])),
      allAssets,
      allLocations,
    };
  }, [siteStates, locationStates, assetStates]);
}

/**
 * The live sites where the signed-in person may write assets and locations (manager and up on
 * that site, the matrix): the forms and the import offer only these. With `edit_parts` the same for
 * parts, their limits and storerooms. A page's Add and Import ask «is there a site where I may» —
 * `useWritableSites(key).length > 0` — never the all-sites union of `switchedOff(…, null)` (contracts
 * §118.6, review L5).
 */
export function useWritableSites(key: "edit_assets" | "edit_parts" = "edit_assets"): SiteRow[] {
  const actor = useActor();
  const sites = useLive("site");
  return useMemo(() => {
    // Contracts §68.2: the role at each site (an admin is admin at every site of theirs).
    // Contracts §118.6: …unless the person's custom role took the switch away at that site.
    const ids = new Set(
      (actor?.site_ids ?? []).filter(
        (s) => actor && roleAtLeast(roleAt(actor, s), "manager") && !switchedOff(actor, key, s),
      ),
    );
    return sites
      .filter((s) => ids.has(s.entity_id))
      .map(toSiteRow)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [actor, sites, key]);
}

export interface AssetLabels {
  kind: Record<AssetKind, string>;
  status: Record<AssetStatus, string>;
  criticality: Record<Criticality, string>;
}

/** Wording for the enums; a hook because the lingui macro binds `t` to the component. */
export function useAssetLabels(): AssetLabels {
  const { t } = useLingui();
  return {
    kind: {
      machine: t`Machine`,
      sub_assembly: t`Sub-assembly`,
      position: t`Position`,
    },
    status: {
      operational: t`Running`,
      degraded: t`Degraded`,
      down: t`Stopped`,
      retired: t`Retired`,
    },
    criticality: {
      low: t`Low criticality`,
      medium: t`Medium criticality`,
      high: t`High criticality`,
    },
  };
}

/** Running is green, degraded amber, down red, retired unlit (DESIGN_NAV item 4: lamps in badges). */
export function assetStatusTone(status: string): StatusTone {
  switch (status) {
    case "operational":
      return "run";
    case "degraded":
      return "warn";
    case "down":
      return "stop";
    default:
      return "neutral";
  }
}

export function AssetStatusBadge({
  status,
  testId,
  className,
}: {
  status: string;
  testId?: string;
  className?: string;
}) {
  const labels = useAssetLabels();
  const known = isAssetStatus(status) ? status : "operational";
  return (
    <StatusBadge
      tone={assetStatusTone(known)}
      data-status={known}
      data-testid={testId}
      className={className}
    >
      {labels.status[known]}
    </StatusBadge>
  );
}

const INSTANCE_KEY = "lkup.instance_id";

function instanceKey(): string {
  return `${INSTANCE_KEY}@${getServerBase() || "same-origin"}`;
}

function readCachedInstance(): string | null {
  try {
    return globalThis.localStorage?.getItem(instanceKey()) ?? null;
  } catch {
    return null;
  }
}

/** The instance id last seen from this server, without a request (the error report, §45). */
export function cachedInstanceId(): string | null {
  return readCachedInstance();
}

/**
 * This server's instance id for the label QR (`GET /api/health`), remembered per server so the
 * QR still draws offline. Null until known.
 */
export function useInstanceId(): string | null {
  const [id, setId] = useState<string | null>(readCachedInstance);
  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((health) => {
        if (controller.signal.aborted || !health.instance_id) return;
        setId(health.instance_id);
        try {
          globalThis.localStorage?.setItem(instanceKey(), health.instance_id);
        } catch {
          // Storage blocked: the id still holds for this screen.
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  return id;
}

/**
 * The fields of `next` that differ from `start` (both as the columns store them): an edit form
 * writes only what the person changed since it opened (the UI sends patches, never whole forms).
 */
export function changedFields<T extends Record<string, string | null>>(
  start: T,
  next: T,
): Partial<T> {
  const patch: Partial<T> = {};
  for (const key of Object.keys(next) as Array<keyof T>) {
    if ((start[key] ?? null) !== (next[key] ?? null)) patch[key] = next[key];
  }
  return patch;
}

export type ResolvedTarget =
  | { kind: "asset"; id: string }
  | { kind: "not_found"; code: string | null }
  | { kind: "other_instance" };

/**
 * Where a scanned or typed target leads: an id of this replica, a code of a live asset (any
 * case), a label printed by another server, or nothing.
 */
export function resolveAssetTarget(
  target: AssetQrTarget,
  assets: readonly AssetRow[],
  instanceId: string | null,
): ResolvedTarget {
  if ("id" in target) {
    if (assets.some((a) => a.id === target.id)) return { kind: "asset", id: target.id };
    if (target.instance_id && instanceId && target.instance_id !== instanceId) {
      return { kind: "other_instance" };
    }
    const asCode = assets.find((a) => a.code && codeKey(a.code) === codeKey(target.id));
    return asCode ? { kind: "asset", id: asCode.id } : { kind: "not_found", code: null };
  }
  const key = codeKey(target.code);
  const found = assets.find((a) => a.code && codeKey(a.code) === key);
  return found ? { kind: "asset", id: found.id } : { kind: "not_found", code: target.code };
}

/**
 * Asset and location writes are the manager's and the admin's (the matrix): the forms and the
 * import show an empty state to everyone else, and wait while the role is still unknown.
 */
export function ManagerGate({
  children,
  back = "/assets",
}: {
  children: ReactNode;
  back?: string;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const role = useRole();
  if (!sync.ready || (role === null && sync.state.lastSyncAt === null && !sync.state.lastError)) {
    return (
      <p className="shell-note ui-muted" aria-live="polite">
        <Trans>Waiting for the first sync…</Trans>
      </p>
    );
  }
  if (atLeast(role, "manager")) return children;
  return (
    <EmptyState
      title={<Trans>Managers and admins only</Trans>}
      description={<Trans>Assets and locations are added and changed by managers.</Trans>}
      action={
        <Link to={back} className="ui-btn ui-btn--secondary">
          {t`Back to assets`}
        </Link>
      }
    />
  );
}
