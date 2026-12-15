import { Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, PageHeader } from "@lkup/ui";
import { Link, useLocation } from "react-router";

export function NotFoundPage() {
  const { t } = useLingui();
  const { pathname } = useLocation();
  return (
    <>
      <PageHeader title={t`Page not found`} label="404" />
      <EmptyState
        title={<Trans>There is nothing at this address</Trans>}
        description={
          <Trans>
            <code className="ui-mono">{pathname}</code> does not exist on this server.
          </Trans>
        }
        action={
          <Link to="/">
            <Button variant="secondary">
              <Trans>Back to the dashboard</Trans>
            </Button>
          </Link>
        }
      />
    </>
  );
}
