// The organization's module switches (contracts §45 item 6, §95.1): `org.settings.modules`, read
// from the replica; a switch absent = on (decision 2 of Part VIII), so an organization made before
// §95 keeps everything, while a new one starts with the core only (the server's first-run seed).
// What "off" means is spread over the screens of the module — its menu entry (`nav-layout.ts`),
// its routes (`shell/ModuleGate.tsx`, Parts through `PartsGate`), the sections of other pages,
// its Settings cards, the scan resolver and the search for parts, and its help entries — each
// reading this one hook. Nothing is deleted: turning a module on again shows everything as it was.

import { moduleEnabled, ORG_MODULES, type OrgModule, peopleReportsOn } from "@lkup/schema";
import { hasLiveLabour } from "@lkup/schema/report-data";
import { useStore } from "../sync/replica.ts";
import { useOrgSettings } from "./custom-fields.tsx";

/** The switches as the screens use them: every one resolved to a boolean. */
export type Modules = Readonly<Record<OrgModule, boolean>>;

/**
 * `org.settings.modules` resolved (absent = on). People reports (contracts §156.2) is the one
 * module whose missing switch is derived: `hasLabour` says whether the plant has a labour entry,
 * and is called only when the settings leave it open.
 */
export function modulesOf(settings: unknown, hasLabour: () => boolean = () => false): Modules {
  const modules = {} as Record<OrgModule, boolean>;
  for (const key of ORG_MODULES) {
    modules[key] =
      key === "people_reports"
        ? peopleReportsOn(settings, hasLabour)
        : moduleEnabled(settings, key);
  }
  return modules;
}

/** The organization's modules from the replica; everything on before the org row arrives. */
export function useModules(): Modules {
  const store = useStore();
  return modulesOf(useOrgSettings(), () => hasLabourIn(store));
}

/** Whether one module is on for this organization. */
export function useModuleEnabled(key: OrgModule): boolean {
  const store = useStore();
  const settings = useOrgSettings();
  return key === "people_reports"
    ? peopleReportsOn(settings, () => hasLabourIn(store))
    : moduleEnabled(settings, key);
}

/** Whether the replica holds a live labour entry (contracts §156.2); the first one ends the scan. */
export function hasLabourIn(store: ReturnType<typeof useStore>): boolean {
  return store !== null && hasLiveLabour(store.scan("labor_entry"));
}

/** Whether the Parts module is on for this organization. */
export function usePartsEnabled(): boolean {
  return useModuleEnabled("parts");
}

/**
 * `settings.modules` with one switch changed, for a `settings` write that keeps the other keys.
 * Contracts §95.1: turning Approvals off also clears the approval threshold (`approval_over`,
 * absent = approvals off), so no work order waits for an approval nobody can see; on again, the
 * administrator sets the amount anew. Contracts §156.2: a write that creates `modules` (a plant
 * made before §95 has none: everything on) pins People reports to `peopleReportsNow`, what the
 * plant reads at that moment, so changing another switch never changes it.
 */
export function withModule(
  settings: Record<string, unknown>,
  key: OrgModule,
  on: boolean,
  peopleReportsNow?: boolean,
): Record<string, unknown> {
  const current = settings.modules;
  const had = !!current && typeof current === "object" && !Array.isArray(current);
  const modules = had ? { ...(current as Record<string, unknown>) } : {};
  if (!had && key !== "people_reports" && peopleReportsNow !== undefined) {
    modules.people_reports = peopleReportsNow;
  }
  modules[key] = on;
  const next: Record<string, unknown> = { ...settings, modules };
  if (key === "approvals" && !on) delete next.approval_over;
  return next;
}
