// «Remarks on this machine» on the scan landing (contracts §165.7): the machine's `new` remarks,
// newest first — what was noticed, who noticed it and how long ago, with a «Floor only» tag on one
// kept from managers — at most five, and «All remarks» for the rest. The replica holds exactly the
// remarks its person may read (the matrix: operators and technicians read the whole site's, a
// manager or a viewer never a floor-only one), so the list is a plain filter and works offline.
// Technicians and viewers meet it first on the landing, operators after their tiles, managers and
// admins after the counters. Contracts §166.6: each row says «Seen by Tom · 14:05» once a mechanic
// pressed Seen, and carries the Seen and Fixed… buttons for whoever may answer (a mechanic, a
// manager, an administrator; never the remark's writer). Fixed… opens its sheet under the list; once
// it is written the row leaves the list (the remark is accepted) and «Fixed — work order saved»
// links the work order. **Make a work order** (§166.7) is a link to the New work order form filled
// from the remark, for whoever may change its status and create a work order there.

import "./remarks.css";
import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Link } from "react-router";
import {
  isFloorOnlyState,
  MACHINE_REMARKS_SHOWN,
  remarkAnswer,
  remarksListPath,
  remarksOf,
} from "../lib/remarks.ts";
import { formatAge, useReporterName } from "../lib/requests.tsx";
import { usePersonNames } from "../lib/work-orders.tsx";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";
import { FloorOnlyTag } from "./FloorOnlyTag.tsx";
import { FixedButton, MakeWorkOrderButton, RemarkAnswerNote, SeenButton } from "./RemarkAnswer.tsx";
import { RemarkFixedSheet } from "./RemarkFixedSheet.tsx";

export function MachineRemarks({ assetId }: { assetId: string }) {
  const { t, i18n } = useLingui();
  const requests = useLive("request");
  const reporter = useReporterName();
  const comments = useReplica("comment");
  const names = usePersonNames();
  // The remark whose Fixed… sheet is open, and the work order the last quick fix made.
  const [fixing, setFixing] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const remarks = remarksOf(requests, assetId);
  const savedNote = saved ? (
    <p className="remark-sent" role="status" data-testid="landing-remark-fixed-saved">
      <Link to={`/work-orders/${saved}`}>{t`Fixed — work order saved`}</Link>
    </p>
  ) : null;
  if (remarks.length === 0) return savedNote;
  const now = Date.now();
  const shown = remarks.slice(0, MACHINE_REMARKS_SHOWN);
  const sheetFor = fixing === null ? undefined : remarks.find((r) => r.entity_id === fixing);
  return (
    <section
      className="home-sec scan-landing__sec"
      aria-labelledby="landing-remarks-title"
      data-testid="landing-remarks"
    >
      <div className="home-sec__head">
        <h3 id="landing-remarks-title" className="home-sec__title">
          {t`Remarks on this machine`}
        </h3>
        <span className="ui-mono home-sec__count">{remarks.length}</span>
        {remarks.length > shown.length ? (
          <Link
            to={remarksListPath(assetId)}
            className="home-sec__all"
            data-testid="landing-remarks-all"
          >
            {t`All remarks`}
          </Link>
        ) : null}
      </div>
      <ul className="home-list">
        {shown.map((r) => {
          // Contracts §166.6: «Seen by Tom · 14:05» for the writer; the button for who may answer.
          const answer = remarkAnswer(
            r.entity_id,
            fieldString(r, "status") ?? "new",
            comments,
            names,
          );
          return (
            <li key={r.entity_id} className="home-row" data-testid="landing-remark-row">
              <div className="home-row__body">
                <span className="home-row__line remark-row__line">
                  <Link to={`/requests/${r.entity_id}`} className="home-row__title home-row__name">
                    {fieldString(r, "title") ?? ""}
                  </Link>
                  {isFloorOnlyState(r) ? <FloorOnlyTag /> : null}
                  <span className="remark-row__actions">
                    <SeenButton
                      remark={r}
                      size="sm"
                      className="home-row__end"
                      testId="landing-remark-seen"
                    />
                    <FixedButton
                      remark={r}
                      size="sm"
                      className="home-row__end"
                      onOpen={() => {
                        setSaved(null);
                        setFixing(r.entity_id);
                      }}
                      testId="landing-remark-fixed"
                    />
                    <MakeWorkOrderButton
                      remark={r}
                      size="sm"
                      className="home-row__end"
                      testId="landing-remark-make-wo"
                    />
                  </span>
                </span>
                <span className="home-row__meta">
                  <span>
                    {reporter(r)} · {formatAge(Number(r.fields.created_at), now, i18n.locale)}
                  </span>
                  {answer ? (
                    <RemarkAnswerNote answer={answer} testId="landing-remark-answer" />
                  ) : null}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      {sheetFor ? (
        <RemarkFixedSheet
          key={sheetFor.entity_id}
          remark={sheetFor}
          onCancel={() => setFixing(null)}
          onSaved={(done) => {
            setFixing(null);
            setSaved(done.workOrderId);
          }}
        />
      ) : null}
      {savedNote}
    </section>
  );
}
