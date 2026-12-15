// The audit of single sign-on in words (contracts §120.13): the reason of a refused sign-in
// (`sso_sign_in_failed`, §120.7 step 3) that Settings → Security would otherwise show as a bare code.
// Reasons the page has no sentence for fall through to the generic «key: value» line.

import { useLingui } from "@lingui/react/macro";

/** The words for the detail of `sso_sign_in_failed` when its reason is one an administrator can act on; null otherwise. */
export function useSsoAuditText(): (
  what: string,
  detail: Record<string, unknown> | null,
) => string | null {
  const { t } = useLingui();
  return (what, detail) => {
    if (what !== "sso_sign_in_failed" || !detail) return null;
    switch (detail.reason) {
      case "email_self_written":
        return t`The address was entered by the person: change it on their card to make it count.`;
      case "email_no_history":
        return t`The server does not know who wrote the address on the card: enter it again on their card to make it count.`;
      case "admin_must_link":
        return t`An administrator is never linked by email: they unlink, then link their own account on their person page.`;
      default:
        return null;
    }
  };
}
