// The «Floor only» tag of a remark (contracts §165.7): the remark is kept from managers and viewers;
// operators, mechanics and administrators read it.

import "./remarks.css";
import { useLingui } from "@lingui/react/macro";

export function FloorOnlyTag() {
  const { t } = useLingui();
  return (
    <span
      className="remark-tag"
      title={t`Managers do not see this remark.`}
      data-testid="remark-floor-only"
    >
      {t`Floor only`}
    </span>
  );
}
