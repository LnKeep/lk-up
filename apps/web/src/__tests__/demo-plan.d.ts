// The server's demo plan (`apps/server/src/demo/plan.ts`) as the web tests see it (contracts §49).
// `vitest.config.ts` aliases `lkup-demo-plan` to that file for the tests; this declaration keeps
// the server's type graph — which reaches `runtime.ts` and Bun's types through a type-only import
// — out of the web's typecheck. Only what `demo-plant.ts` uses is declared; the real module is the
// source of truth, and a changed shape fails the golden test at run time, not silently.
declare module "lkup-demo-plan" {
  import type { OpKind, Payload } from "@lkup/sync";

  /** The seed `lkup demo` and `LKUP_DEMO=1` use unless told otherwise. */
  export const DEMO_SEED: number;

  /** One instance-signed op of the plan. */
  export interface DemoOp {
    entity: string;
    entity_id: string;
    kind: OpKind;
    payload: Payload;
    op_id: string;
  }

  /** What the plant already holds: the first-run seed's org, site, storeroom and administrator. */
  export interface DemoBase {
    orgId: string;
    orgSettings: Record<string, unknown> | null;
    siteId: string;
    storeroomId: string;
    admin: { id: string; name: string; rename: boolean } | null;
  }

  export interface DemoPlanPerson {
    key: string;
    person_id: string;
    name: string;
    role: string;
    email: string | null;
  }

  export interface DemoPlan {
    /** Every op but the marker, in commit order (oldest first). */
    ops: DemoOp[];
    /** `org.settings.demo = true`: committed last, after everything else went through. */
    marker: DemoOp;
    /** Everyone of the demo plant, the administrator first. */
    people: DemoPlanPerson[];
  }

  export function planDemoPlant(base: DemoBase, opts: { now: number; seed: number }): DemoPlan;
}
