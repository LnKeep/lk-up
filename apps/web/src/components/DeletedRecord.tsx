// "This record was deleted" (contracts §46): what a work-order, request, asset, location or
// PM-schedule page shows for a soft-deleted record opened by URL — a notification, a label, a
// bookmark — with who deleted it and when, and the way back to the list; never the editor.

import { Trans, useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { EmptyState, PageHeader } from "@lkup/ui";
import { Link } from "react-router";
import { type DeletableEntity, LIST_PATH, recordLabel } from "../lib/deletion.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { fieldString } from "../sync/replica.ts";

/** The page's title and its "Back to …" link per entity. */
function useEntityTexts(): Record<DeletableEntity, { title: string; back: string }> {
  const { t } = useLingui();
  return {
    work_order: { title: t`Work order`, back: t`Back to work orders` },
    request: { title: t`Request`, back: t`Back to requests` },
    asset: { title: t`Asset`, back: t`Back to assets` },
    location: { title: t`Location`, back: t`Back to assets` },
    pm_schedule: { title: t`PM schedule`, back: t`Back to preventive maintenance` },
    procedure: { title: t`Procedure`, back: t`Back to procedures` },
    meter: { title: t`Meter`, back: t`Back to assets` },
  };
}

export function DeletedRecord({
  entity,
  record,
}: {
  entity: DeletableEntity;
  record: EditableState;
}) {
  const { t, i18n } = useLingui();
  const texts = useEntityTexts()[entity];
  const people = usePersonNames();
  const by = fieldString(record, "deleted_by");
  // Contracts §124.2: a deleter whose row this replica does not hold is left out, not named by id.
  const who = by ? (people.get(by) ?? null) : null;
  const at = record.fields.deleted_at;
  const when = formatDateTime(typeof at === "number" ? at : null, i18n.locale);
  const label = recordLabel(entity, record);
  return (
    <div data-testid="deleted-record" data-entity={entity}>
      <PageHeader
        title={texts.title}
        label={label ? <span className="ui-mono">{label}</span> : undefined}
      />
      <EmptyState
        title={<Trans>This record was deleted</Trans>}
        description={who ? t`Deleted by ${who} on ${when}.` : t`Deleted on ${when}.`}
        action={
          <Link to={LIST_PATH[entity]} className="ui-btn ui-btn--secondary">
            {texts.back}
          </Link>
        }
      />
    </div>
  );
}
