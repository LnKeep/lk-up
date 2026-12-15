// Free tasks on screen (contracts §168): the pool of the signed-in person from the replica, and the
// two Takes. A Take of a work order is `takeWrite` (the assignee and the marker, nothing else); a Take
// of a request is Accept's own batch (`acceptRequestWrites`) with the person as assignee. Both queue
// offline like every write; a Take that loses the race comes back through Needs attention.

import { haptic } from "@lkup/mobile";
import type { EditableState } from "@lkup/sync";
import { takeWrite } from "@lkup/sync";
import { useCallback, useMemo, useState } from "react";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive, useReplica } from "../sync/replica.ts";
import { acceptRequestWrites } from "./accept-request.ts";
import { useCategories } from "./categories.tsx";
import { valuesOf } from "./custom-fields.ts";
import { useCustomFieldDefs } from "./custom-fields.tsx";
import { useDowntimeEvents } from "./downtime-hooks.ts";
import { type FreeTask, freeTasks, isMechanic } from "./free-tasks.ts";
import { machinesDown } from "./manager-board.ts";
import { teamsOf, useTeams } from "./teams.ts";
import { priorityOf } from "./work-orders.tsx";

export interface FreeData {
  /** The person is a mechanic at some site: the page is theirs. */
  mechanic: boolean;
  tasks: FreeTask[];
}

/** The pool of the signed-in person (contracts §168.1), live with the replica and offline. */
export function useFreeTasks(): FreeData {
  const sync = useSync();
  const actor = useActor();
  const workOrders = useLive("work_order");
  const requests = useLive("request");
  const teams = useTeams();
  const downtime = useDowntimeEvents();
  return useMemo(() => {
    const live = teams.live;
    return {
      mechanic: isMechanic(actor),
      tasks: freeTasks({
        workOrders,
        requests,
        actor,
        liveTeams: new Set(live.map((team) => team.id)),
        myTeams: new Set(teamsOf(live, sync.personId).map((team) => team.id)),
        stoppedAssets: new Set(machinesDown(downtime).map((m) => m.asset_id)),
      }),
    };
  }, [workOrders, requests, actor, teams, downtime, sync.personId]);
}

/** The two Takes, with what a button needs to show: which one is running and what went wrong. */
export function useTake() {
  const sync = useSync();
  const actor = useActor();
  const customDefs = useCustomFieldDefs();
  const customValues = useReplica("custom_field_value");
  const categories = useCategories();
  const downtime = useDowntimeEvents();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (id: string, write: () => Promise<void>): Promise<boolean> => {
    setBusy(id);
    setError(null);
    try {
      await write();
      haptic("success");
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  }, []);

  /** Take it on a work order: the assignee is the person, and nothing else changes. */
  const takeWorkOrder = useCallback(
    async (workOrderId: string): Promise<boolean> => {
      const personId = sync.personId;
      if (personId === null) return false;
      return run(workOrderId, () =>
        sync.write(takeWrite(workOrderId, personId)).then(() => undefined),
      );
    },
    [sync, run],
  );

  /** Take it on a request: Accept's batch with the person as assignee; resolves with the work order's id. */
  const takeRequest = useCallback(
    async (request: EditableState): Promise<string | null> => {
      const node = sync.node;
      if (node === null) return null;
      const workOrderId = node.node.newId();
      const categoryId = request.fields.category_id;
      const ok = await run(request.entity_id, () =>
        sync
          .writeMany(
            acceptRequestWrites({
              request,
              workOrderId,
              input: { assigneeId: sync.personId, priority: priorityOf(request), dueAt: null },
              liveCategoryId:
                typeof categoryId === "string" && categories.byId.get(categoryId)?.deleted === false
                  ? categoryId
                  : null,
              customDefs: customDefs.all,
              requestValues: valuesOf(customValues, "request", request.entity_id),
              downtime,
              actor,
              personId: sync.personId,
              now: Date.now(),
            }),
          )
          .then(() => undefined),
      );
      return ok ? workOrderId : null;
    },
    [sync, run, categories, customDefs, customValues, downtime, actor],
  );

  return { busy, error, takeWorkOrder, takeRequest };
}
