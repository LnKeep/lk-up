// Contracts §95.1: a section of a page that belongs to a module renders only while the module is
// on. The wrapper reads the switch and renders nothing when it is off, so the section's own hooks
// never run in a different order.

import type { OrgModule } from "@lkup/schema";
import type { ComponentType, ReactNode } from "react";
import { useModuleEnabled } from "../lib/modules.ts";

/** `Body`, shown only while `module` is on for the organization. */
export function onlyWithModule<P extends object>(
  module: OrgModule,
  Body: ComponentType<P>,
): (props: P) => ReactNode {
  function ModuleSection(props: P): ReactNode {
    return useModuleEnabled(module) ? <Body {...props} /> : null;
  }
  ModuleSection.displayName = `${module}:${Body.displayName ?? Body.name}`;
  return ModuleSection;
}

/** Children shown only while `module` is on (for a block inside a page). */
export function ModuleOnly({ module, children }: { module: OrgModule; children: ReactNode }) {
  return useModuleEnabled(module) ? children : null;
}
