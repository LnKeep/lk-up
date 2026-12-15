// The server's load plant (`apps/server/src/demo/load-plant.ts`, contracts §75.2) as the web tests
// see it: `vitest.config.ts` aliases `lkup-load-plant` to that file for the tests, like
// `lkup-demo-plan` (`demo-plan.d.ts`), so the server's type graph stays out of the web's typecheck.
// Only what `reports.load.test.ts` uses is declared; the real module is the source of truth.
declare module "lkup-load-plant" {
  import type { EntityState } from "@lkup/sync";

  export const LOAD_PLANT_SIZES: {
    readonly work_orders: number;
    readonly assets: number;
    readonly labor_entries: number;
    readonly movements: number;
    readonly people: number;
    readonly locations: number;
    readonly parts: number;
    readonly requests: number;
    readonly downtime_events: number;
    readonly additional_costs: number;
  };
  export const LOAD_SEED: number;
  export const LOAD_HISTORY_DAYS: number;

  export interface LoadPlantBase {
    orgId: string;
    siteId: string;
    storeroomId: string;
  }

  export interface LoadPlant {
    states: EntityState[];
    counts: Record<string, number>;
    people: string[];
  }

  export function planLoadPlant(
    base: LoadPlantBase,
    opts: { now: number; seed?: number },
  ): LoadPlant;
}
