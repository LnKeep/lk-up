// `/certificates/:personId` (plan 6.1 П2; contracts §87): one person's certificates — **My
// certificates** for the person themselves (Settings → My certificates, the iPhone's Profile
// place), the person's page for their site's managers and admins. The target of a
// `certification_expiring` notification. Someone who cannot read the person's certificates (the
// matrix: the person, or a manager or an admin of a site they belong to) sees why, not an empty list.

import { Trans, useLingui } from "@lingui/react/macro";
import { EmptyState, PageHeader } from "@lkup/ui";
import { useParams } from "react-router";
import { CertificationsSection } from "../components/Certifications.tsx";
import { mayKnowCertsOf, usePersonSites } from "../lib/skills.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useRecord } from "../sync/replica.ts";

export function CertificatesPage() {
  const { t } = useLingui();
  const { personId } = useParams<{ personId: string }>();
  const sync = useSync();
  const actor = useActor();
  const personSites = usePersonSites();
  const person = useRecord("person", personId);
  const self = personId !== undefined && personId === sync.personId;
  const name = person ? (fieldString(person, "name") ?? "") : "";
  const title = self ? t`My certificates` : name ? t`${name}: certificates` : t`Certificates`;
  const knows = personId !== undefined && mayKnowCertsOf(actor, personId, personSites);
  // Contracts §182.2: your own certificates lead up to Settings, the route's own parent; someone
  // else's lead up to their page (Settings › People › the person).
  useCrumbs(
    self || !personId
      ? null
      : [
          { label: t`Settings`, to: "/settings" },
          { label: t`People`, to: "/settings/people" },
          { label: name || t`Person`, to: `/settings/people/${personId}` },
        ],
  );
  return (
    <>
      <PageHeader
        title={title}
        description={
          self
            ? t`Your skills and how long each certificate is valid. Your manager keeps them up to date.`
            : t`Skills, how long each certificate is valid, and its scans.`
        }
      />
      {!personId || !knows ? (
        <EmptyState
          title={<Trans>Nothing to show</Trans>}
          description={
            <Trans>Certificates are seen by the person and by the managers of their sites.</Trans>
          }
        />
      ) : (
        <section className="settings__section" aria-label={title}>
          <CertificationsSection personId={personId} />
        </section>
      )}
    </>
  );
}
