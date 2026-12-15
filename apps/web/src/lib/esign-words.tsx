// The words of electronic records mode (contracts §108): what a signature means, and why the
// server refused a signing or a change.

import { useLingui } from "@lingui/react/macro";
import type { SignatureMeaning } from "@lkup/schema";

/** «Performed by», «Reviewed by» … — a signature's meaning in the person's language. */
export function useMeaningWords(): Record<SignatureMeaning, string> {
  const { t } = useLingui();
  return {
    performed: t`Performed by`,
    reviewed: t`Reviewed by`,
    approved: t`Approved by`,
    verified: t`Verified by`,
  };
}

/** Why `POST /api/esign/proof` said no, in words. */
export function useEsignErrorWords(): (code: string) => string {
  const { t } = useLingui();
  return (code) => {
    switch (code) {
      case "wrong_password":
        return t`That password is not right. Try again.`;
      case "no_password":
        return t`You have no password yet. Ask an administrator to set one, then sign.`;
      case "too_many_attempts":
        return t`Too many wrong passwords. Wait a few minutes and try again.`;
      case "offline":
        return t`Signing needs a connection to the server in electronic records mode.`;
      case "mode_off":
        return t`Electronic records mode was turned off. Sign again.`;
      case "not_signature":
      case "not_found":
      case "forbidden":
        return t`You cannot sign this item.`;
      default:
        return t`The server could not check the password. Try again.`;
    }
  };
}
