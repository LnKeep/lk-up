// The **Contractor link** section of a work order (contracts §99.7), for a manager at its site:
// the links made on it (live and ended: the name, «expires …», «last used …», Revoke) and
// **Make a link** — a dialog with a Vendor (the site's and the org-wide ones) or a Name and
// «Expires in» — which answers the link once, with Copy. Links live on the server only: the
// section asks the server while online and says «Available online only» otherwise; nothing of it
// is in the replica or the queue.

import "./contractor-links.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { roleAtLeast, type WoStatus } from "@lkup/schema";
import { Button, Dialog, Field, Input, Select } from "@lkup/ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  CONTRACTOR_LINK_DAYS,
  CONTRACTOR_LINK_DEFAULT_DAYS,
  CONTRACTOR_NAME_MAX,
  type ContractorLinkSummary,
  contractorLinkUrl,
  type MadeContractorLink,
  useContractorLinksApi,
} from "../lib/contractor-links.ts";
import { useOnline } from "../lib/doc-open.ts";
import { formatCalendarDate } from "../lib/skills.ts";
import { useVendorInsuranceWarning } from "../lib/vendor-docs.ts";
import { useVendors, vendorsInScope } from "../lib/vendors.ts";
import { useRoleAt } from "../sync/replica.ts";
import { isSyncError } from "../sync/transport.ts";

type Loaded =
  | { state: "loading" }
  | { state: "ready"; links: ContractorLinkSummary[] }
  | { state: "error"; code: string | null };

export function ContractorLinksSection({
  workOrderId,
  siteId,
  status,
}: {
  workOrderId: string;
  siteId: string | null;
  status: WoStatus;
}) {
  // Contracts §99.4: a manager or an admin at the work order's site (the server's own rule).
  const role = useRoleAt(siteId);
  if (!roleAtLeast(role, "manager")) return null;
  return <ContractorLinks workOrderId={workOrderId} siteId={siteId} status={status} />;
}

function ContractorLinks({
  workOrderId,
  siteId,
  status,
}: {
  workOrderId: string;
  siteId: string | null;
  status: WoStatus;
}) {
  const { t, i18n } = useLingui();
  const api = useContractorLinksApi();
  const online = useOnline();
  const titleId = useId();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [making, setMaking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const finished = status === "done" || status === "closed";

  const reload = useCallback(() => {
    let live = true;
    api
      .list(workOrderId)
      .then((links) => {
        if (live) setLoaded({ state: "ready", links });
      })
      .catch((e: unknown) => {
        if (live) setLoaded({ state: "error", code: isSyncError(e) ? e.code : null });
      });
    return () => {
      live = false;
    };
  }, [api, workOrderId]);

  useEffect(() => {
    if (!online) return;
    return reload();
  }, [online, reload]);

  const when = (ms: number) =>
    new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeStyle: "short" }).format(ms);

  async function revoke(link: ContractorLinkSummary): Promise<void> {
    if (busy) return;
    setBusy(link.id);
    setFailure(null);
    try {
      await api.revoke(link.id);
      reload();
    } catch (e) {
      const code = isSyncError(e) ? e.code : null;
      setFailure(
        code === null
          ? t`Could not reach the server. Check the connection and try again.`
          : t`The server refused the request (${code}).`,
      );
    } finally {
      setBusy(null);
    }
  }

  let body: React.ReactNode;
  if (!online || (loaded.state === "error" && loaded.code === null)) {
    body = (
      <p className="ui-muted wo__desc" role="status" data-testid="contractor-links-offline">
        <Trans>Available online only.</Trans>
      </p>
    );
  } else if (loaded.state === "loading") {
    body = (
      <p className="ui-muted wo__desc" aria-live="polite">
        <Trans>Loading…</Trans>
      </p>
    );
  } else if (loaded.state === "error") {
    body = (
      <p className="ui-field__error" role="alert">
        {t`The server refused the request (${loaded.code}).`}
      </p>
    );
  } else if (loaded.links.length === 0) {
    body = (
      <p className="ui-muted wo__desc" data-testid="contractor-links-empty">
        <Trans>
          No link yet. A link lets a contractor open this work order in a browser without an
          account.
        </Trans>
      </p>
    );
  } else {
    body = (
      <ul className="contractor-links__list" data-testid="contractor-link-list">
        {loaded.links.map((link) => {
          const expires = when(link.expires_at);
          const used = link.last_used_at === null ? null : when(link.last_used_at);
          return (
            <li key={link.id} className="contractor-links__row" data-testid="contractor-link-row">
              <span className="contractor-links__name">{link.name}</span>
              <span className="contractor-links__meta ui-muted">
                {link.live
                  ? t`Expires ${expires}`
                  : link.revoked_at !== null
                    ? t`Revoked`
                    : t`Ended`}
                {used ? ` · ${t`Last used ${used}`}` : ` · ${t`Not opened yet`}`}
              </span>
              {link.live ? (
                <Button
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void revoke(link)}
                  data-testid="contractor-link-revoke"
                >
                  <Trans>Revoke</Trans>
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section className="wo__section" aria-labelledby={titleId} data-testid="contractor-links">
      <h2 id={titleId} className="wo__section-title">
        <Trans>Contractor link</Trans>
      </h2>
      {body}
      {failure ? (
        <p className="ui-field__error" role="alert">
          {failure}
        </p>
      ) : null}
      {online && !finished && loaded.state === "ready" ? (
        <Button size="sm" onClick={() => setMaking(true)} data-testid="contractor-link-make">
          <Trans>Make a link</Trans>
        </Button>
      ) : null}
      {making ? (
        <MakeLinkDialog
          workOrderId={workOrderId}
          siteId={siteId}
          onClose={() => {
            setMaking(false);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}

function MakeLinkDialog({
  workOrderId,
  siteId,
  onClose,
}: {
  workOrderId: string;
  siteId: string | null;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const api = useContractorLinksApi();
  const vendors = useVendors();
  const choices = useMemo(() => vendorsInScope(vendors.live, siteId), [vendors.live, siteId]);
  const ids = { vendor: useId(), name: useId(), days: useId(), url: useId() };
  const [vendorId, setVendorId] = useState("");
  const [name, setName] = useState("");
  const [days, setDays] = useState(CONTRACTOR_LINK_DEFAULT_DAYS);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<MadeContractorLink | null>(null);
  const [copied, setCopied] = useState(false);

  const errorText = (code: string | null): string => {
    switch (code) {
      case "too_many_links":
        return t`This work order already has five live links. Revoke one first.`;
      case "work_order_closed":
        return t`The work order is finished; a link is no longer possible.`;
      case "vendor_not_found":
        return t`That vendor is not available for this site any more.`;
      case null:
        return t`Could not reach the server. Check the connection and try again.`;
      default:
        return t`The server refused the request (${code}).`;
    }
  };

  async function make(): Promise<void> {
    if (busy) return;
    const trimmed = name.trim();
    if (!vendorId && trimmed.length === 0) {
      setProblem(t`Choose a vendor or type a name.`);
      return;
    }
    if (!vendorId && trimmed.length > CONTRACTOR_NAME_MAX) {
      setProblem(t`At most ${CONTRACTOR_NAME_MAX} characters.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const res = await api.make(
        workOrderId,
        vendorId
          ? { vendor_id: vendorId, expires_days: days }
          : { name: trimmed, expires_days: days },
      );
      setMade(res);
    } catch (e) {
      setProblem(errorText(isSyncError(e) ? e.code : null));
    } finally {
      setBusy(false);
    }
  }

  async function copy(url: string): Promise<void> {
    try {
      await globalThis.navigator?.clipboard?.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  if (made) {
    const url = contractorLinkUrl(made);
    const expires = new Intl.DateTimeFormat(i18n.locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(made.expires_at);
    return (
      <Dialog
        title={t`The link for the contractor`}
        onClose={onClose}
        closeLabel={t`Close`}
        data-testid="contractor-link-made"
        actions={
          <>
            <Button
              variant="primary"
              onClick={() => void copy(url)}
              data-testid="contractor-link-copy"
            >
              {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
            </Button>
            <Button onClick={onClose} data-testid="contractor-link-done">
              <Trans>Done</Trans>
            </Button>
          </>
        }
      >
        <Field
          label={t`Web address`}
          htmlFor={ids.url}
          hint={t`Shown once. Revoke it and make a new one if it is lost.`}
        >
          <Input
            id={ids.url}
            readOnly
            value={url}
            onFocus={(e) => e.currentTarget.select()}
            data-testid="contractor-link-url"
          />
        </Field>
        <p className="ui-muted">{t`Works until ${expires}. Anyone with the link can open this work order.`}</p>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={t`Make a link for a contractor`}
      onClose={onClose}
      closeLabel={t`Cancel`}
      busy={busy}
      data-testid="contractor-link-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void make()}
            data-testid="contractor-link-save"
          >
            <Trans>Make the link</Trans>
          </Button>
          <Button disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p className="ui-muted">
        <Trans>
          The contractor sees this work order only — title, asset, description, checklist, photos
          and its documents — and can start it, answer, comment, add photos and mark it done.
        </Trans>
      </p>
      {choices.length > 0 ? (
        <Field label={t`Vendor`} htmlFor={ids.vendor}>
          <Select
            id={ids.vendor}
            value={vendorId}
            disabled={busy}
            data-testid="contractor-link-vendor"
            onChange={(e) => {
              setVendorId(e.target.value);
              setProblem(null);
            }}
          >
            <option value="">{t`None — type a name`}</option>
            {choices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {/* Contracts §101.8 (tail done by track SRV): a warning about the vendor's insurance. */}
      <InsuranceWarning vendorId={vendorId || null} />
      {vendorId ? null : (
        <Field label={t`Name`} htmlFor={ids.name} error={problem ?? undefined}>
          <Input
            id={ids.name}
            value={name}
            maxLength={CONTRACTOR_NAME_MAX}
            disabled={busy}
            data-testid="contractor-link-name"
            onChange={(e) => {
              setName(e.target.value);
              setProblem(null);
            }}
          />
        </Field>
      )}
      <Field label={t`Expires in`} htmlFor={ids.days}>
        <Select
          id={ids.days}
          value={String(days)}
          disabled={busy}
          data-testid="contractor-link-days"
          onChange={(e) => setDays(Number(e.target.value))}
        >
          {CONTRACTOR_LINK_DAYS.map((d) => (
            <option key={d} value={d}>
              {d === 1 ? t`1 day` : t`${d} days`}
            </option>
          ))}
        </Select>
      </Field>
      {vendorId && problem ? (
        <p className="ui-field__error" role="alert">
          {problem}
        </p>
      ) : null}
    </Dialog>
  );
}

/**
 * Contracts §101.8 (the hand-off of track VP, wired by track SRV): the vendor's certificate of
 * insurance is missing, expired or expires within 30 days — said to the manager making the link.
 * A warning only: the link is made all the same.
 */
function InsuranceWarning({ vendorId }: { vendorId: string | null }) {
  const { t, i18n } = useLingui();
  const warning = useVendorInsuranceWarning(vendorId);
  if (!warning) return null;
  const date = warning.valid_until ? formatCalendarDate(warning.valid_until, i18n.locale) : "";
  return (
    <p
      className="contractor-links__warning"
      role="status"
      data-testid="contractor-link-insurance"
      data-state={warning.state}
    >
      {warning.state === "missing" ? (
        <Trans>This vendor has no certificate of insurance on file.</Trans>
      ) : warning.state === "expired" ? (
        t`This vendor's insurance expired on ${date}.`
      ) : warning.days === 0 ? (
        t`This vendor's insurance expires today.`
      ) : (
        <Plural
          value={warning.days ?? 0}
          one="This vendor's insurance expires in # day."
          other="This vendor's insurance expires in # days."
        />
      )}{" "}
      <Trans>You can still make the link.</Trans>
    </p>
  );
}
