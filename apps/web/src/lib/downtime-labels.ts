// Wording of the downtime reasons (contracts §29) as message descriptors, so the pure history
// builder can hand them to the page and the forms can list them; `i18n._(descriptor)` renders.

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { DowntimeReason } from "@lkup/schema";

export const DOWNTIME_REASON_LABELS: Record<DowntimeReason, MessageDescriptor> = {
  unspecified: msg`Not specified`,
  breakdown: msg`Breakdown`,
  planned: msg`Planned stop`,
  changeover: msg`Changeover`,
  no_operator: msg`No operator`,
  no_material: msg`No material`,
  operator_error: msg`Operator error`,
  bad_material: msg`Bad material`,
  other: msg`Other`,
};
