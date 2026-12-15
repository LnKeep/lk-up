// «Washdown left» on the scan landing of every role (contracts §172.3): what the last washdown of the
// machine left open — one row per No of its newest run whose remark is still `new`, the item's words
// linking to the remark and, once a mechanic pressed Seen, a muted «Seen by Tom · 14:05». It is the
// operator ↔ mechanic loop made visible at the machine: the crew says what they could not put back, the
// mechanic answers, and the line stays until the remark leaves `new` (Fixed, a work order, declined,
// merged), is deleted, or a newer run answers the item Yes. **Seen does not clear it** (§172.1 e): a
// mechanic who has seen a guard off has not put it back. Offline-first: it reads the replica (operators
// read the site's remarks, §165.2), and no notice is sent — the scan is the place.

import "./remarks.css";
import { useLingui } from "@lingui/react/macro";
import { Link } from "react-router";
import { washdownLeftOf } from "../lib/inspections.ts";
import { remarkAnswer } from "../lib/remarks.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";
import { RemarkAnswerNote } from "./RemarkAnswer.tsx";

export function WashdownLeft({ assetId }: { assetId: string }) {
  const { t } = useLingui();
  const inspections = useReplica("inspection");
  const requests = useLive("request");
  const comments = useReplica("comment");
  const names = usePersonNames();
  const left = washdownLeftOf(inspections, requests, assetId);
  if (left.length === 0) return null;
  return (
    <section
      className="home-sec scan-landing__sec"
      aria-labelledby="washdown-left-title"
      data-testid="washdown-left"
    >
      <div className="home-sec__head">
        <h3 id="washdown-left-title" className="home-sec__title">
          {t`Washdown left`}
        </h3>
        <span className="ui-mono home-sec__count">{left.length}</span>
      </div>
      <ul className="home-list">
        {left.map((item) => {
          const remark = requests.find((r) => r.entity_id === item.remarkId);
          // Contracts §166.6: «Seen by Tom · 14:05» while the remark is new.
          const answer = remark
            ? remarkAnswer(item.remarkId, fieldString(remark, "status") ?? "new", comments, names, {
                triagedBy: fieldString(remark, "triaged_by"),
                workOrderId: fieldString(remark, "work_order_id"),
              })
            : null;
          return (
            <li key={item.itemId} className="home-row" data-testid="washdown-left-row">
              <div className="home-row__body">
                <span className="home-row__line">
                  <Link
                    to={`/requests/${item.remarkId}`}
                    className="home-row__title home-row__name"
                    data-testid="washdown-left-item"
                  >
                    {item.label}
                  </Link>
                </span>
                {answer ? (
                  <span className="home-row__meta">
                    <RemarkAnswerNote answer={answer} testId="washdown-left-answer" />
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
