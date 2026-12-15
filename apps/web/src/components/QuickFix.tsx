// The Quick fix without a remark (contracts §166.8): «the operator told me out loud, I fixed it» —
// recorded without anyone having written anything down first. A technician (or a manager or an
// administrator) taps **Quick fix** on the scan landing's tile row or the machine page's action bar;
// the sheet of **Fixed…** opens with the machine already chosen and 15 minutes picked (`RemarkFixedSheet`
// with `remark={null}`), and Confirm records a finished work order marked Quick fix with that labour.
// This file is the part both places share: `QuickFixPanel` shows the sheet while it is open and, once
// the work order is written, «Quick fix — work order saved» with a link to it.

import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Link } from "react-router";
import { RemarkFixedSheet } from "./RemarkFixedSheet.tsx";

export function QuickFixPanel({
  asset,
  open,
  onClose,
  testId = "quick-fix-saved",
}: {
  asset: { id: string; site_id: string };
  /** Whether the sheet is on screen; the trigger (a tile or a button) belongs to the page. */
  open: boolean;
  onClose: () => void;
  testId?: string;
}) {
  const { t } = useLingui();
  // The work order the last quick fix made: shown once the sheet is closed again.
  const [saved, setSaved] = useState<string | null>(null);
  if (open) {
    return (
      <RemarkFixedSheet
        remark={null}
        asset={asset}
        onCancel={onClose}
        onSaved={(done) => {
          setSaved(done.workOrderId);
          onClose();
        }}
      />
    );
  }
  if (saved === null) return null;
  return (
    <p className="remark-sent" role="status" data-testid={testId}>
      <Link to={`/work-orders/${saved}`}>{t`Quick fix — work order saved`}</Link>
    </p>
  );
}
