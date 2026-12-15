// Settings → Scheduled reports (contracts §91.3): every saved report mailed on a schedule that the
// person may see — managers and admins, the schedules of the reports they can read — with the
// rule, who gets it, the next run and the last sending; «Send me a copy now» and Delete here, a
// change on the report's own page (**Send by email…**). Online: the schedules are server-only rows.

import { Trans, useLingui } from "@lingui/react/macro";
import { EmptyState, PageHeader } from "@lkup/ui";
import "../../components/report-builder/report-builder.css";
import {
  ScheduleList,
  useReportSchedules,
} from "../../components/report-builder/ReportSchedules.tsx";
import { useOnline } from "../../lib/doc-open.ts";
import { RoleGate } from "./shared.tsx";

export function ReportSchedulesPage() {
  return (
    <RoleGate minimum="manager">
      <ReportSchedulesScreen />
    </RoleGate>
  );
}

function ReportSchedulesScreen() {
  const { t } = useLingui();
  const online = useOnline();
  const { list, error, reload } = useReportSchedules();
  return (
    <>
      <PageHeader
        title={t`Scheduled reports`}
        essential
        description={t`Saved reports sent by email every week or every month. Schedule one from the report's page: Send by email…`}
      />
      {!online ? (
        <p className="ui-muted settings__note">
          <Trans>Schedules are kept on the server: connect to see or change them.</Trans>
        </p>
      ) : null}
      {list?.email === "off" ? (
        <p className="settings__note" data-testid="rs-email-off">
          <Trans>
            Email is not set up on this server, so nothing will be sent. An administrator sets it up
            under Settings → Notifications.
          </Trans>
        </p>
      ) : null}
      {error ? (
        <p className="ui-error" role="alert">
          {error}
        </p>
      ) : null}
      {list && list.schedules.length > 0 ? (
        <ScheduleList schedules={list.schedules} showReport onChanged={reload} />
      ) : list ? (
        <EmptyState
          title={<Trans>No scheduled reports</Trans>}
          description={
            <Trans>
              Open a saved report under Reports and choose Send by email… to send it on a schedule.
            </Trans>
          }
        />
      ) : null}
    </>
  );
}
