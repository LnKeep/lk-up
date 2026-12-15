// Reserve for a work order… on the part page (contracts §109.5), a technician and up at the act
// site: first the work order — the open, in-progress or on-hold work orders of the act site the
// person may update, theirs first — then §105's quantity step (`ReserveSheet`) for that work order,
// this part and the act storeroom (a storeroom select when the site has two or more), the total
// prefilled with what the line already reserves: a create, or the line's total set (§105.5).

import { Trans, useLingui } from "@lingui/react/macro";
import { RESERVATION_HOLDING_STATUSES } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import type { PartData, PartRow, StoreroomRow } from "../lib/parts.tsx";
import type { ReservationData } from "../lib/reservations.ts";
import { compareWorkOrders, mayUpdateWorkOrder, statusOf } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { ReserveSheet } from "./ReservedParts.tsx";

function label(wo: EditableState): string {
  const number = fieldString(wo, "number");
  const title = fieldString(wo, "title") ?? "";
  return number ? `${number} · ${title}` : title;
}

export function ReserveFromPartSheet({
  part,
  siteId,
  storeroomId,
  rooms,
  data,
  reserved,
  onDone,
}: {
  part: PartRow;
  /** The act site: its work orders reserve from its storerooms. */
  siteId: string;
  /** The act storeroom (preselected). */
  storeroomId: string;
  /** The act site's storerooms, the default first. */
  rooms: readonly StoreroomRow[];
  data: PartData;
  reserved: ReservationData;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const workOrders = useLive("work_order");
  const selectId = useId();
  const [choice, setChoice] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const { mine, others } = useMemo(() => {
    const open = workOrders
      .filter(
        (wo) =>
          wo.fields.site_id === siteId &&
          RESERVATION_HOLDING_STATUSES.has(statusOf(wo)) &&
          mayUpdateWorkOrder(actor, wo.fields, {}),
      )
      .sort(compareWorkOrders);
    const me = sync.personId;
    return {
      mine: open.filter((wo) => me !== null && wo.fields.assignee_id === me),
      others: open.filter((wo) => me === null || wo.fields.assignee_id !== me),
    };
  }, [workOrders, siteId, actor, sync.personId]);

  if (picked) {
    return (
      <div className="part__sheet" data-testid="reserve-wo-sheet">
        <ReserveSheet
          part={part}
          workOrderId={picked}
          siteId={siteId}
          storeroomId={storeroomId}
          rooms={rooms}
          data={data}
          reserved={reserved}
          onBack={() => setPicked(null)}
          onDone={onDone}
        />
      </div>
    );
  }

  const title = t`Reserve for a work order`;
  return (
    <form
      className="part__sheet"
      noValidate
      aria-label={title}
      data-testid="reserve-wo-sheet"
      onSubmit={(e) => {
        e.preventDefault();
        if (choice === "") {
          setProblem(t`Choose a work order.`);
          return;
        }
        setPicked(choice);
      }}
    >
      <h3 className="wo__sheet-title">{title}</h3>
      {mine.length === 0 && others.length === 0 ? (
        <p className="ui-muted part__note" data-testid="reserve-wo-none">
          <Trans>No open work order on this site yet. Create one first.</Trans>
        </p>
      ) : null}
      <div className="part__fields">
        <Field
          label={t`Work order`}
          htmlFor={selectId}
          error={problem ?? undefined}
          className="part__wide"
        >
          <Select
            id={selectId}
            value={choice}
            invalid={problem !== null}
            data-testid="reserve-wo-select"
            onChange={(e) => {
              setChoice(e.target.value);
              setProblem(null);
            }}
          >
            <option value="">{t`Choose a work order`}</option>
            {mine.length > 0 ? (
              <optgroup label={t`Assigned to me`}>
                {mine.map((wo) => (
                  <option key={wo.entity_id} value={wo.entity_id}>
                    {label(wo)}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {others.length > 0 ? (
              <optgroup label={mine.length > 0 ? t`Other open work orders` : t`Open work orders`}>
                {others.map((wo) => (
                  <option key={wo.entity_id} value={wo.entity_id}>
                    {label(wo)}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
        </Field>
      </div>
      <div className="wo__buttons">
        <Button type="submit" variant="primary" data-testid="reserve-wo-next">
          <Trans>Next</Trans>
        </Button>
        <Button onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}
